/*
 * rqpin: makes SQLite's clock and random functions deterministic inside rqlite transactions, and gives a request's
 * reads the same clock as its writes.
 *
 * rqlite replicates SQL statements, and every node executes them itself. 'now', CURRENT_*, random() and
 * randomblob() evaluated inside column DEFAULTs, triggers and views therefore differ per node; rqlite only
 * rewrites them in statement text. With this extension loaded on every node, the D1 adapter (pinClock) starts each
 * write request with  SELECT rq_pin(<unix ms>, '<64 hex: 256-bit key>')  — literals in the replicated Raft entry —
 * and turns rqlite's own rewriting off (norwtime, norwrandom). The adapter pins reads too (v4): every 'now' one
 * request sees comes from that caller's clock, so a caller's reads and writes agree (same-caller parity). Different
 * callers (worker pods) still use different clocks; D1 used one. For the rest of that transaction, on that
 * connection only:
 *   - every 'now' (statements, bound parameters, DEFAULTs, triggers, views, CURRENT_*) is the pinned time;
 *   - random() and randomblob(N) come from ChaCha20 keyed by the pin, so each row still gets its own value.
 * Every node replays the same entry, including after restarts, so every node computes the same values.
 *
 * Per connection, not per process: the date/time functions are overridden and evaluated by a private in-memory helper
 * connection, which substitutes the pinned time for 'now' only while this connection is pinned. rqlite runs a
 * linearizable read request in a transaction on either its writable or its read-only connections, so all load the
 * extension and all can be pinned; a pin on one never affects another.
 *
 * The pin ends with its transaction.
 *   - Writable connection: rq_pin writes a TEMP marker, so every pinned transaction (even SELECT-only) is a write
 *     transaction and fires the commit/rollback hook, which unpins.
 *   - Read-only connection (rqlite opens its readers mode=ro with query_only, where even TEMP cannot be written, and
 *     a read transaction fires no commit/rollback hook): a statement trace hook (SQLITE_TRACE_STMT) runs before every
 *     statement; one that starts outside a transaction (BEGIN itself, or an autocommit statement) clears the pin.
 *     rq_pin on a reader is refused if the trace hook has not run since the last pin on that connection (as when the
 *     hook is replaced before any statement). That is a narrow check, not a guarantee: a hook replaced after a statement
 *     inside a transaction leaves the flag set, so one untraced pin is accepted and a pin can outlive its transaction.
 * Hooks are installed once, when the extension loads. SQLite cannot chain hooks: loading REPLACES any hook already set
 * (that hook stops firing; on the writer rq_pin then refuses pins, on a reader pins are still accepted), and a hook
 * installed later replaces ours, which is detected only in some orders. None of this is fail-closed protection:
 * rqlite CDC (commit/rollback hooks) and rqlite query logging (trace hook) must stay off.
 *
 * Clock time-values: 'now', and 'subsec'/'subsecond' (SQLite 3.42+: 'now' with fractional seconds).
 *
 * Unpinned, on the writable connection, inside a write transaction: 'now', CURRENT_*, random() and randomblob()
 * raise an error, so a writer that bypasses the adapter fails the same way on every node instead of diverging.
 * Unpinned reads (no write transaction) get the live clock and stock random(); a pin outside a transaction is ignored.
 *
 * D1 limits: every connection gets D1's compound-SELECT limit (5 terms), so SQL that D1 refuses is refused here too.
 * Build with -Wl,-z,nodelete (ext/build.sh).
 */
#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define RQPIN_VERSION 4
#define MAX_ARGS 8
#define D1_LIMIT_COMPOUND_SELECT 5 /* workerd's D1 (Miniflare: 'too many terms in compound SELECT') */

/* Date/time functions overridden on writable connections. time_args: bitmask of argument positions that are a
 * time-value ('now' is replaced there); for no-argument forms the pinned time is passed instead. */
typedef struct TimeFn { const char *name; int n_arg; unsigned time_args; const char *zero_arg_sql; } TimeFn;
static const TimeFn TIME_FNS[] = {
  { "date", -1, 1u, 0 }, { "time", -1, 1u, 0 }, { "datetime", -1, 1u, 0 }, { "julianday", -1, 1u, 0 },
  { "unixepoch", -1, 1u, 0 }, { "strftime", -1, 2u, 0 }, { "timediff", 2, 3u, 0 },
  { "current_date", 0, 0, "date" }, { "current_time", 0, 0, "time" }, { "current_timestamp", 0, 0, "datetime" },
};
#define N_TIME_FNS (int)(sizeof TIME_FNS / sizeof TIME_FNS[0])

typedef struct Conn {
  sqlite3 *db;
  int seeded;                   /* pinned: set by rq_pin, cleared by the commit/rollback hook */
  int hook_conflict;            /* another commit/rollback hook was present when the connection opened */
  int reader;                   /* read-only connection (mode=ro or query_only): scoped by the trace hook */
  int traced;                   /* reader: the trace hook saw the current statement start inside a transaction */
  sqlite3_int64 pinned_ms;
  char pinned_text[32];         /* "YYYY-MM-DD HH:MM:SS.SSS" */
  uint32_t key[8], counter;
  unsigned char buf[64];
  int used;                     /* bytes of buf consumed; 64 = empty */
  sqlite3 *helper;              /* private :memory: connection that evaluates the stock date functions */
  sqlite3_stmt *cache[N_TIME_FNS][MAX_ARGS + 2];
} Conn;

typedef struct FnCtx { Conn *c; int fn; } FnCtx;

static __thread int t_opening_helper; /* do not load ourselves into our own helper connection */

/* ---------- ChaCha20 (RFC 8439 block function, nonce 0) ---------- */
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

/* ---------- pin state ---------- */
static void unpin(Conn *c) { c->seeded = 0; memset(c->key, 0, sizeof c->key); }
static int pinned(Conn *c) {
  if (c->seeded && sqlite3_get_autocommit(c->db)) unpin(c); /* belt and braces: no transaction, no pin */
  return c->seeded;
}
static int writing(Conn *c) { return sqlite3_txn_state(c->db, "main") == SQLITE_TXN_WRITE; }
static int on_commit(void *p) { unpin(p); return 0; }
static void on_rollback(void *p) { unpin(p); }
/* Reader scoping: runs before every statement on the connection. */
static int on_trace(unsigned type, void *p, void *stmt, void *sql) {
  (void)type; (void)stmt; (void)sql;
  Conn *c = p;
  if (sqlite3_get_autocommit(c->db)) { unpin(c); c->traced = 0; } else c->traced = 1;
  return 0;
}

static int refuse_unpinned(sqlite3_context *ctx, Conn *c, const char *what) {
  if (pinned(c) || !writing(c)) return 0;
  char msg[160];
  sqlite3_snprintf(sizeof msg, msg, "rq_pin: %s in a write without rq_pin (writes to a pinned cluster must use pinClock)", what);
  sqlite3_result_error(ctx, msg, -1);
  return 1;
}

static int hexval(int ch) { return ch >= '0' && ch <= '9' ? ch - '0' : ch >= 'a' && ch <= 'f' ? ch - 'a' + 10 : ch >= 'A' && ch <= 'F' ? ch - 'A' + 10 : -1; }

/* Unix ms -> "YYYY-MM-DD HH:MM:SS.SSS" (proleptic Gregorian, UTC). */
static void format_ms(sqlite3_int64 ms, char *out, size_t n) {
  sqlite3_int64 days = ms / 86400000, rem = ms % 86400000;
  if (rem < 0) { rem += 86400000; days--; }
  sqlite3_int64 z = days + 719468, era = (z >= 0 ? z : z - 146096) / 146097;
  sqlite3_int64 doe = z - era * 146097, yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  sqlite3_int64 y = yoe + era * 400, doy = doe - (365 * yoe + yoe / 4 - yoe / 100), mp = (5 * doy + 2) / 153;
  int d = (int)(doy - (153 * mp + 2) / 5 + 1), m = (int)(mp < 10 ? mp + 3 : mp - 9);
  if (m <= 2) y++;
  snprintf(out, n, "%04lld-%02d-%02d %02d:%02d:%02d.%03d", (long long)y, m, d, (int)(rem / 3600000), (int)(rem / 60000 % 60),
           (int)(rem / 1000 % 60), (int)(rem % 1000));
}

/* rq_pin(unix_ms, key_hex64): pins clock and PRNG for the current transaction on this connection (writable or read-only).
 * Returns 1 if pinned, 0 if ignored (not inside a transaction). */
static void fn_pin(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  Conn *c = (Conn *)sqlite3_user_data(ctx);
  if (sqlite3_get_autocommit(c->db)) { sqlite3_result_int(ctx, 0); return; }
  if (c->hook_conflict) { sqlite3_result_error(ctx, "rq_pin: the connection had another commit/rollback hook (rqlite CDC?); unsupported", -1); return; }
  if (c->seeded) { sqlite3_result_error(ctx, "rq_pin: a pin is already set (called twice in one transaction, or the commit hook was replaced)", -1); return; }
  const unsigned char *hex = sqlite3_value_text(argv[1]);
  unsigned char key[32];
  if (sqlite3_value_type(argv[0]) != SQLITE_INTEGER || !hex || sqlite3_value_bytes(argv[1]) != 64) { sqlite3_result_error(ctx, "rq_pin: expects (integer unix ms, 64 hex digits)", -1); return; }
  for (int i = 0; i < 32; i++) {
    int hi = hexval(hex[2 * i]), lo = hexval(hex[2 * i + 1]);
    if (hi < 0 || lo < 0) { sqlite3_result_error(ctx, "rq_pin: expects (integer unix ms, 64 hex digits)", -1); return; }
    key[i] = (unsigned char)(hi << 4 | lo);
  }
  if (c->reader) {
    /* The trace hook must have run for this statement; otherwise nothing would end the pin. Consumed here. */
    if (!c->traced) { sqlite3_result_error(ctx, "rq_pin: the statement trace hook is not in force on this read-only connection (rqlite query logging?); unsupported", -1); return; }
    c->traced = 0;
  }
  /* Writer: make this a write transaction (TEMP, not replicated) so COMMIT always fires the hook, even if nothing else writes. */
  char *err = 0;
  if (!c->reader && sqlite3_exec(c->db, "INSERT INTO temp.rq_pin_txn(id, n) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET n = n + 1", 0, 0, &err) != SQLITE_OK) {
    char msg[200]; sqlite3_snprintf(sizeof msg, msg, "rq_pin: marker write failed: %s", err ? err : "?"); sqlite3_free(err);
    sqlite3_result_error(ctx, msg, -1); return;
  }
  for (int i = 0; i < 8; i++) c->key[i] = (uint32_t)key[4 * i] | (uint32_t)key[4 * i + 1] << 8 | (uint32_t)key[4 * i + 2] << 16 | (uint32_t)key[4 * i + 3] << 24;
  c->counter = 0; c->used = 64;
  c->pinned_ms = sqlite3_value_int64(argv[0]);
  format_ms(c->pinned_ms, c->pinned_text, sizeof c->pinned_text);
  c->seeded = 1;
  sqlite3_result_int(ctx, 1);
}

/* ---------- date/time overrides ---------- */
static sqlite3_stmt *helper_stmt(sqlite3_context *ctx, Conn *c, int fn, const char *name, int n) {
  if (!c->helper) {
    t_opening_helper = 1;
    int rc = sqlite3_open_v2(":memory:", &c->helper, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX, 0);
    t_opening_helper = 0;
    if (rc != SQLITE_OK) { sqlite3_result_error(ctx, "rq_pin: helper connection failed", -1); sqlite3_close(c->helper); c->helper = 0; return 0; }
  }
  sqlite3_stmt **slot = &c->cache[fn][n];
  if (!*slot) {
    char sql[96]; int k = snprintf(sql, sizeof sql, "SELECT %s(", name);
    for (int i = 0; i < n; i++) k += snprintf(sql + k, sizeof sql - (size_t)k, i ? ",?" : "?");
    snprintf(sql + k, sizeof sql - (size_t)k, ")");
    if (sqlite3_prepare_v2(c->helper, sql, -1, slot, 0) != SQLITE_OK) { sqlite3_result_error(ctx, sqlite3_errmsg(c->helper), -1); return 0; }
  }
  return *slot;
}

/* A time-value that reads the clock: 1 for 'now'; 2 for 'subsec'/'subsecond', which SQLite (3.42+) also accepts as the
 * time-value, meaning 'now' with fractional seconds (unixepoch('subsec')). Case-insensitive, as in SQLite. */
static int clock_arg(sqlite3_value *v) {
  if (sqlite3_value_type(v) != SQLITE_TEXT) return 0;
  const char *z = (const char *)sqlite3_value_text(v);
  if (sqlite3_stricmp(z, "now") == 0) return 1;
  return sqlite3_stricmp(z, "subsec") == 0 || sqlite3_stricmp(z, "subsecond") == 0 ? 2 : 0;
}

static void fn_time(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  FnCtx *f = (FnCtx *)sqlite3_user_data(ctx);
  Conn *c = f->c; const TimeFn *t = &TIME_FNS[f->fn];
  if (argc > MAX_ARGS) { sqlite3_result_error(ctx, "rq_pin: too many arguments", -1); return; }
  int pin = pinned(c);
  /* Does this call read the clock? No-argument forms, strftime(fmt), or a 'now' time-value. */
  int uses_now = t->zero_arg_sql != 0 || argc == 0 || (f->fn == 5 && argc == 1);
  int subsec = 0; /* a pinned 'subsec' time-value becomes the pin plus a trailing 'subsec' modifier (not for timediff) */
  for (int i = 0; i < argc; i++) if ((t->time_args >> i) & 1u) {
    int k = clock_arg(argv[i]);
    if (k) uses_now = 1;
    if (k == 2 && t->n_arg != 2) subsec = 1;
  }
  if (uses_now && refuse_unpinned(ctx, c, "'now'")) return;
  /* current_date/time/timestamp -> date/time/datetime(<time>); date() etc. and strftime(fmt) get the time appended.
   * The appended time is the pin, or 'now' (live) when unpinned. */
  const char *now = pin ? c->pinned_text : "now";
  int fn = f->fn, append = t->zero_arg_sql != 0 || argc == 0 || (f->fn == 5 && argc == 1);
  if (t->zero_arg_sql) fn = f->fn == 7 ? 0 : f->fn == 8 ? 1 : 2;
  subsec = subsec && pin;
  int n = argc + append + subsec;
  sqlite3_stmt *s = helper_stmt(ctx, c, fn, TIME_FNS[fn].name, n);
  if (!s) return;
  for (int i = 0; i < argc; i++) {
    if (pin && (t->time_args >> i) & 1u && clock_arg(argv[i])) sqlite3_bind_text(s, i + 1, c->pinned_text, -1, SQLITE_STATIC);
    else sqlite3_bind_value(s, i + 1, argv[i]);
  }
  if (append) sqlite3_bind_text(s, n, now, -1, SQLITE_STATIC);
  if (subsec) sqlite3_bind_text(s, n, "subsec", -1, SQLITE_STATIC);
  if (sqlite3_step(s) == SQLITE_ROW) sqlite3_result_value(ctx, sqlite3_column_value(s, 0));
  else sqlite3_result_error(ctx, sqlite3_errmsg(c->helper), -1);
  sqlite3_reset(s); sqlite3_clear_bindings(s);
}

/* ---------- random ---------- */
static void fn_random(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc; (void)argv;
  Conn *c = (Conn *)sqlite3_user_data(ctx);
  if (refuse_unpinned(ctx, c, "random()")) return;
  sqlite3_int64 r;
  if (pinned(c)) stream(c, (unsigned char *)&r, sizeof r); else sqlite3_randomness(sizeof r, &r);
  if (r < 0) r = -(r & 0x7fffffffffffffffLL); /* as SQLite's random(): never the minimum integer */
  sqlite3_result_int64(ctx, r);
}

static void fn_randomblob(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  Conn *c = (Conn *)sqlite3_user_data(ctx);
  if (refuse_unpinned(ctx, c, "randomblob()")) return;
  sqlite3_int64 n = sqlite3_value_int64(argv[0]);
  if (n < 1) n = 1;
  unsigned char *p = sqlite3_malloc64((sqlite3_uint64)n);
  if (!p) { sqlite3_result_error_nomem(ctx); return; }
  if (pinned(c)) stream(c, p, n); else sqlite3_randomness((int)n, p);
  sqlite3_result_blob64(ctx, p, (sqlite3_uint64)n, sqlite3_free);
}

static void fn_version(sqlite3_context *ctx, int argc, sqlite3_value **argv) { (void)argc; (void)argv; sqlite3_result_int(ctx, RQPIN_VERSION); }

static void conn_destroy(void *p) {
  Conn *c = (Conn *)p;
  for (int i = 0; i < N_TIME_FNS; i++) for (int j = 0; j < MAX_ARGS + 2; j++) sqlite3_finalize(c->cache[i][j]);
  if (c->helper) sqlite3_close(c->helper);
  sqlite3_free(c);
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_rqpin_init(sqlite3 *db, char **err, const sqlite3_api_routines *api) {
  (void)err;
  SQLITE_EXTENSION_INIT2(api);
  if (t_opening_helper) return SQLITE_OK;
  Conn *c = sqlite3_malloc(sizeof *c);
  if (!c) return SQLITE_NOMEM;
  memset(c, 0, sizeof *c); c->db = db; c->used = 64;
  /* rq_pin owns the Conn (destroyed with the connection); the other functions share it. */
  int rc = sqlite3_create_function_v2(db, "rq_pin", 2, SQLITE_UTF8 | SQLITE_DIRECTONLY, c, fn_pin, 0, 0, conn_destroy);
  if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "rq_pin_version", 0, SQLITE_UTF8 | SQLITE_INNOCUOUS, c, fn_version, 0, 0, 0);
  if (rc != SQLITE_OK) return rc;
  sqlite3_limit(db, SQLITE_LIMIT_COMPOUND_SELECT, D1_LIMIT_COMPOUND_SELECT);
  /* rqlite's readers: mode=ro, then PRAGMA query_only before extensions load. Either one makes this a reader. */
  sqlite3_stmt *q = 0;
  c->reader = sqlite3_db_readonly(db, "main") == 1;
  if (sqlite3_prepare_v2(db, "PRAGMA query_only", -1, &q, 0) == SQLITE_OK && sqlite3_step(q) == SQLITE_ROW && sqlite3_column_int(q, 0)) c->reader = 1;
  sqlite3_finalize(q);
  if (!c->reader) rc = sqlite3_exec(db, "CREATE TEMP TABLE IF NOT EXISTS rq_pin_txn(id INTEGER PRIMARY KEY, n INTEGER NOT NULL)", 0, 0, 0);
  if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "random", 0, SQLITE_UTF8 | SQLITE_INNOCUOUS, c, fn_random, 0, 0, 0);
  if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "randomblob", 1, SQLITE_UTF8 | SQLITE_INNOCUOUS, c, fn_randomblob, 0, 0, 0);
  for (int i = 0; i < N_TIME_FNS && rc == SQLITE_OK; i++) {
    FnCtx *f = sqlite3_malloc(sizeof *f);
    if (!f) return SQLITE_NOMEM;
    f->c = c; f->fn = i;
    /* DETERMINISTIC like the built-ins (CHECK constraints and indexes use them on stored values). */
    rc = sqlite3_create_function_v2(db, TIME_FNS[i].name, TIME_FNS[i].n_arg, SQLITE_UTF8 | SQLITE_DETERMINISTIC | SQLITE_INNOCUOUS, f, fn_time, 0, 0, sqlite3_free);
  }
  if (rc != SQLITE_OK) return rc;
  /* Installed once, at load; this replaces any existing hook (SQLite cannot chain them), so then refuse every pin. */
  if (c->reader) return sqlite3_trace_v2(db, SQLITE_TRACE_STMT, on_trace, c);
  if (sqlite3_commit_hook(db, on_commit, c) || sqlite3_rollback_hook(db, on_rollback, c)) c->hook_conflict = 1;
  return SQLITE_OK;
}
