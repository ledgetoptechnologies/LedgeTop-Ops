/*
 * rqpin: makes SQLite's clock and random functions deterministic inside rqlite write transactions.
 *
 * rqlite replicates SQL statements, and every node executes them itself. 'now', CURRENT_*, random() and
 * randomblob() evaluated inside column DEFAULTs, triggers and views therefore differ per node; rqlite only
 * rewrites them in statement text. With this extension loaded on every node, the D1 adapter (pinClock) starts each
 * request with  SELECT rq_pin(<unix ms>, '<64 hex: 256-bit key>')  — literals in the replicated Raft entry — and
 * turns rqlite's own rewriting off (norwtime, norwrandom). Then, for the rest of that transaction on the writable
 * connection:
 *   - every 'now' (statements, DEFAULTs, triggers, views, CURRENT_*) is the pinned time;
 *   - random() and randomblob(N) come from ChaCha20 keyed by the pin, so each row still gets its own value and
 *     one output reveals nothing about the others.
 * Every node replays the same entry, including after restarts, so every node computes the same values.
 * The pin ends with its transaction (commit or rollback hook).
 *
 * Outside a pinned transaction:
 *   - reads and other connections see the live clock and stock random();
 *   - on the writable connection random()/randomblob() raise an error, so a write that bypasses the adapter fails
 *     the same way on every node instead of diverging. ('now' cannot be refused there: the VFS clock is
 *     process-wide. An unpinned writer gets the live clock, as on stock rqlite.)
 * Limit: while a pinned write transaction is open, the process-wide VFS clock is pinned, so a concurrent read on
 * another connection sees 'now' as of the pin (stale by at most that transaction's duration).
 * Build with -Wl,-z,nodelete (ext/build.sh): the VFS keeps pointers into this library.
 */
#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define RQPIN_VERSION 2
#define JD_UNIX_EPOCH_MS 210866760000000LL /* Julian day of 1970-01-01 in ms */

typedef struct Conn {
  sqlite3 *db;
  int seeded;
  uint32_t key[8], counter;
  unsigned char buf[64];
  int used; /* bytes of buf consumed; 64 = empty */
} Conn;

static sqlite3_mutex *g_mutex;
static sqlite3 *g_pinned_db;      /* connection holding the pin, only while it is inside a transaction */
static sqlite3_int64 g_pinned_jd; /* pinned time, Julian day in ms */

typedef struct Saved { sqlite3_vfs *vfs; int (*now64)(sqlite3_vfs *, sqlite3_int64 *); int (*now)(sqlite3_vfs *, double *); } Saved;
static Saved g_saved[16];
static int g_nsaved, g_patched;

static int pinned_time(sqlite3_int64 *out) {
  int ok = 0;
  sqlite3_mutex_enter(g_mutex);
  if (g_pinned_db && !sqlite3_get_autocommit(g_pinned_db)) { *out = g_pinned_jd; ok = 1; }
  sqlite3_mutex_leave(g_mutex);
  return ok;
}

static Saved *saved_for(sqlite3_vfs *vfs) {
  for (int i = 0; i < g_nsaved; i++) if (g_saved[i].vfs == vfs) return &g_saved[i];
  return 0;
}

static int hook_now64(sqlite3_vfs *vfs, sqlite3_int64 *out) {
  if (pinned_time(out)) return SQLITE_OK;
  Saved *s = saved_for(vfs);
  if (s && s->now64) return s->now64(vfs, out);
  double d = 0; int rc = s && s->now ? s->now(vfs, &d) : SQLITE_ERROR;
  *out = (sqlite3_int64)(d * 86400000.0);
  return rc;
}

static int hook_now(sqlite3_vfs *vfs, double *out) {
  sqlite3_int64 t;
  if (pinned_time(&t)) { *out = t / 86400000.0; return SQLITE_OK; }
  Saved *s = saved_for(vfs);
  return s && s->now ? s->now(vfs, out) : SQLITE_ERROR;
}

static void patch_vfs_once(void) {
  sqlite3_mutex_enter(g_mutex);
  if (!g_patched) {
    for (sqlite3_vfs *v = sqlite3_vfs_find(0); v && g_nsaved < 16; v = v->pNext) {
      if (v->xCurrentTime == hook_now) continue; /* already ours */
      Saved *s = &g_saved[g_nsaved++];
      s->vfs = v; s->now = v->xCurrentTime; v->xCurrentTime = hook_now;
      if (v->iVersion >= 2) { s->now64 = v->xCurrentTimeInt64; v->xCurrentTimeInt64 = hook_now64; }
    }
    g_patched = 1;
  }
  sqlite3_mutex_leave(g_mutex);
}

/* ChaCha20 block (RFC 8439), nonce 0, as a keyed stream for random()/randomblob(). */
#define ROTL(a, b) (((a) << (b)) | ((a) >> (32 - (b))))
#define QR(a, b, c, d) (a += b, d ^= a, d = ROTL(d, 16), c += d, b ^= c, b = ROTL(b, 12), a += b, d ^= a, d = ROTL(d, 8), c += d, b ^= c, b = ROTL(b, 7))
static void chacha_block(Conn *c) {
  uint32_t in[16] = { 0x61707865, 0x3320646e, 0x79622d32, 0x6b206574 }, x[16];
  memcpy(in + 4, c->key, 32);
  in[12] = c->counter++; in[13] = in[14] = in[15] = 0;
  memcpy(x, in, sizeof x);
  for (int i = 0; i < 10; i++) {
    QR(x[0], x[4], x[8], x[12]); QR(x[1], x[5], x[9], x[13]); QR(x[2], x[6], x[10], x[14]); QR(x[3], x[7], x[11], x[15]);
    QR(x[0], x[5], x[10], x[15]); QR(x[1], x[6], x[11], x[12]); QR(x[2], x[7], x[8], x[13]); QR(x[3], x[4], x[9], x[14]);
  }
  for (int i = 0; i < 16; i++) { uint32_t v = x[i] + in[i]; c->buf[4 * i] = v; c->buf[4 * i + 1] = v >> 8; c->buf[4 * i + 2] = v >> 16; c->buf[4 * i + 3] = v >> 24; }
  c->used = 0;
}
static void stream(Conn *c, unsigned char *out, sqlite3_int64 n) {
  while (n > 0) {
    if (c->used == 64) chacha_block(c);
    int k = 64 - c->used; if (k > n) k = (int)n;
    memcpy(out, c->buf + c->used, (size_t)k); c->used += k; out += k; n -= k;
  }
}

static int pinned_conn(Conn *c) { return c->seeded && !sqlite3_get_autocommit(c->db); }
static int writable(Conn *c) { return sqlite3_db_readonly(c->db, "main") == 0; }

static void unpin(Conn *c) {
  c->seeded = 0;
  memset(c->key, 0, sizeof c->key);
  sqlite3_mutex_enter(g_mutex);
  if (g_pinned_db == c->db) g_pinned_db = 0;
  sqlite3_mutex_leave(g_mutex);
}
static int on_commit(void *p) { unpin(p); return 0; }
static void on_rollback(void *p) { unpin(p); }

static int hexval(int ch) { return ch >= '0' && ch <= '9' ? ch - '0' : ch >= 'a' && ch <= 'f' ? ch - 'a' + 10 : ch >= 'A' && ch <= 'F' ? ch - 'A' + 10 : -1; }

/* rq_pin(unix_ms, key_hex64): pins clock and PRNG for the current write transaction. Returns 1 if pinned, 0 if
 * ignored (read-only connection, or not inside a transaction). */
static void fn_pin(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  Conn *c = (Conn *)sqlite3_user_data(ctx);
  if (!writable(c) || sqlite3_get_autocommit(c->db)) { sqlite3_result_int(ctx, 0); return; }
  const unsigned char *hex = sqlite3_value_text(argv[1]);
  unsigned char key[32];
  if (!hex || sqlite3_value_bytes(argv[1]) != 64) { sqlite3_result_error(ctx, "rq_pin: key must be 64 hex digits", -1); return; }
  for (int i = 0; i < 32; i++) {
    int hi = hexval(hex[2 * i]), lo = hexval(hex[2 * i + 1]);
    if (hi < 0 || lo < 0) { sqlite3_result_error(ctx, "rq_pin: key must be 64 hex digits", -1); return; }
    key[i] = (unsigned char)(hi << 4 | lo);
  }
  for (int i = 0; i < 8; i++) c->key[i] = (uint32_t)key[4 * i] | (uint32_t)key[4 * i + 1] << 8 | (uint32_t)key[4 * i + 2] << 16 | (uint32_t)key[4 * i + 3] << 24;
  c->counter = 0; c->used = 64; c->seeded = 1;
  /* (Re)install the end-of-transaction hooks each time. SQLite cannot chain hooks (it returns only the previous
   * argument), so if rqlite has its own (CDC enabled) refuse rather than silently replace it. */
  void *pca = sqlite3_commit_hook(c->db, on_commit, c), *pra = sqlite3_rollback_hook(c->db, on_rollback, c);
  if ((pca && pca != c) || (pra && pra != c)) {
    unpin(c);
    sqlite3_result_error(ctx, "rq_pin: the connection already had a commit/rollback hook (rqlite CDC?); unsupported", -1);
    return;
  }
  sqlite3_mutex_enter(g_mutex);
  g_pinned_db = c->db; g_pinned_jd = sqlite3_value_int64(argv[0]) + JD_UNIX_EPOCH_MS;
  sqlite3_mutex_leave(g_mutex);
  sqlite3_result_int(ctx, 1);
}

static int refuse_unpinned(sqlite3_context *ctx, Conn *c, const char *fn) {
  if (pinned_conn(c) || !writable(c)) return 0;
  char msg[128];
  sqlite3_snprintf(sizeof msg, msg, "rq_pin: %s() in a write without rq_pin (writes to a pinned cluster must use pinClock)", fn);
  sqlite3_result_error(ctx, msg, -1);
  return 1;
}

static void fn_random(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc; (void)argv;
  Conn *c = (Conn *)sqlite3_user_data(ctx);
  if (refuse_unpinned(ctx, c, "random")) return;
  sqlite3_int64 r;
  if (pinned_conn(c)) stream(c, (unsigned char *)&r, sizeof r); else sqlite3_randomness(sizeof r, &r);
  if (r < 0) r = -(r & 0x7fffffffffffffffLL); /* as SQLite's random(): never the minimum integer */
  sqlite3_result_int64(ctx, r);
}

static void fn_randomblob(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  Conn *c = (Conn *)sqlite3_user_data(ctx);
  if (refuse_unpinned(ctx, c, "randomblob")) return;
  sqlite3_int64 n = sqlite3_value_int64(argv[0]);
  if (n < 1) n = 1;
  unsigned char *p = sqlite3_malloc64((sqlite3_uint64)n);
  if (!p) { sqlite3_result_error_nomem(ctx); return; }
  if (pinned_conn(c)) stream(c, p, n); else sqlite3_randomness((int)n, p);
  sqlite3_result_blob64(ctx, p, (sqlite3_uint64)n, sqlite3_free);
}

static void fn_version(sqlite3_context *ctx, int argc, sqlite3_value **argv) { (void)argc; (void)argv; sqlite3_result_int(ctx, RQPIN_VERSION); }

static void conn_destroy(void *p) {
  Conn *c = (Conn *)p;
  sqlite3_mutex_enter(g_mutex);
  if (g_pinned_db == c->db) g_pinned_db = 0;
  sqlite3_mutex_leave(g_mutex);
  sqlite3_free(c);
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_rqpin_init(sqlite3 *db, char **err, const sqlite3_api_routines *api) {
  (void)err;
  SQLITE_EXTENSION_INIT2(api);
  g_mutex = sqlite3_mutex_alloc(SQLITE_MUTEX_STATIC_APP1);
  patch_vfs_once();
  Conn *c = sqlite3_malloc(sizeof *c);
  if (!c) return SQLITE_NOMEM;
  memset(c, 0, sizeof *c); c->db = db; c->used = 64;
  /* rq_pin owns the Conn (destroyed with the connection); the others share it. */
  int rc = sqlite3_create_function_v2(db, "rq_pin", 2, SQLITE_UTF8 | SQLITE_DIRECTONLY, c, fn_pin, 0, 0, conn_destroy);
  if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "rq_pin_version", 0, SQLITE_UTF8 | SQLITE_INNOCUOUS, c, fn_version, 0, 0, 0);
  if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "random", 0, SQLITE_UTF8 | SQLITE_INNOCUOUS, c, fn_random, 0, 0, 0);
  if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "randomblob", 1, SQLITE_UTF8 | SQLITE_INNOCUOUS, c, fn_randomblob, 0, 0, 0);
  return rc;
}
