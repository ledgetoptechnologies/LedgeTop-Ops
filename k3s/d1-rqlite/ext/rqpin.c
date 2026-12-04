/*
 * rqpin: makes SQLite's clock and random functions deterministic inside rqlite write transactions.
 *
 * rqlite replicates SQL statements, and every node executes them itself. 'now', CURRENT_*, random() and
 * randomblob() evaluated inside column DEFAULTs, triggers and views therefore differ per node; rqlite only
 * rewrites them in statement text. With this extension loaded on every node, the D1 adapter (pinClock) starts each
 * request with  SELECT rq_pin(<unix ms>, <seed>)  — literals in the replicated Raft entry — and turns rqlite's own
 * rewriting off (norwtime, norwrandom). Then, for the rest of that transaction on the writable connection:
 *   - every 'now' (statements, DEFAULTs, triggers, views, CURRENT_*) is the pinned time;
 *   - random() and randomblob(N) come from a PRNG seeded by the pin, so each row still gets its own value.
 * Every node replays the same entry, including after restarts, so every node computes the same values.
 *
 * Outside a pinned transaction (reads, other connections) everything behaves as stock SQLite.
 * Limit: while a pinned write transaction is open, the process-wide VFS clock is pinned, so a concurrent read on
 * another connection sees 'now' as of the pin (stale by at most that transaction's duration).
 */
#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define JD_UNIX_EPOCH_MS 210866760000000LL /* Julian day of 1970-01-01 in ms */

typedef struct Conn { sqlite3 *db; int seeded; uint64_t state; } Conn;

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
  else g_pinned_db = 0; /* the pinned transaction ended (commit or rollback): drop the pin */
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
      Saved *s = &g_saved[g_nsaved++];
      s->vfs = v; s->now = v->xCurrentTime; v->xCurrentTime = hook_now;
      if (v->iVersion >= 2) { s->now64 = v->xCurrentTimeInt64; v->xCurrentTimeInt64 = hook_now64; }
    }
    g_patched = 1;
  }
  sqlite3_mutex_leave(g_mutex);
}

static uint64_t next_u64(Conn *c) { /* splitmix64 */
  uint64_t z = (c->state += 0x9E3779B97F4A7C15ULL);
  z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
  z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
  return z ^ (z >> 31);
}

static int pinned_conn(Conn *c) { return c->seeded && !sqlite3_get_autocommit(c->db); }

/* rq_pin(unix_ms, seed): pins clock and PRNG for the current write transaction. Returns 1 if pinned, 0 if ignored
 * (read-only connection, or not inside a transaction). */
static void fn_pin(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  Conn *c = (Conn *)sqlite3_user_data(ctx);
  if (sqlite3_db_readonly(c->db, "main") != 0 || sqlite3_get_autocommit(c->db)) { sqlite3_result_int(ctx, 0); return; }
  sqlite3_int64 ms = sqlite3_value_int64(argv[0]);
  c->state = (uint64_t)sqlite3_value_int64(argv[1]) ^ (uint64_t)ms;
  c->seeded = 1;
  sqlite3_mutex_enter(g_mutex);
  g_pinned_db = c->db; g_pinned_jd = ms + JD_UNIX_EPOCH_MS;
  sqlite3_mutex_leave(g_mutex);
  sqlite3_result_int(ctx, 1);
}

static void fn_random(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc; (void)argv;
  Conn *c = (Conn *)sqlite3_user_data(ctx);
  sqlite3_int64 r;
  if (pinned_conn(c)) r = (sqlite3_int64)next_u64(c); else sqlite3_randomness(sizeof r, &r);
  if (r < 0) r = -(r & 0x7fffffffffffffffLL); /* as SQLite's random(): never the minimum integer */
  sqlite3_result_int64(ctx, r);
}

static void fn_randomblob(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  Conn *c = (Conn *)sqlite3_user_data(ctx);
  sqlite3_int64 n = sqlite3_value_int64(argv[0]);
  if (n < 1) n = 1;
  unsigned char *p = sqlite3_malloc64((sqlite3_uint64)n);
  if (!p) { sqlite3_result_error_nomem(ctx); return; }
  if (pinned_conn(c)) {
    for (sqlite3_int64 i = 0; i < n; i += 8) { uint64_t v = next_u64(c); memcpy(p + i, &v, (size_t)(n - i < 8 ? n - i : 8)); }
  } else sqlite3_randomness((int)n, p);
  sqlite3_result_blob64(ctx, p, (sqlite3_uint64)n, sqlite3_free);
}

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
  memset(c, 0, sizeof *c); c->db = db;
  /* rq_pin owns the Conn (destroyed with the connection); random/randomblob share it. */
  int rc = sqlite3_create_function_v2(db, "rq_pin", 2, SQLITE_UTF8 | SQLITE_DIRECTONLY, c, fn_pin, 0, 0, conn_destroy);
  if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "random", 0, SQLITE_UTF8, c, fn_random, 0, 0, 0);
  if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "randomblob", 1, SQLITE_UTF8, c, fn_randomblob, 0, 0, 0);
  return rc;
}
