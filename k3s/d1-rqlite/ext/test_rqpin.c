/* Native tests for rqpin.so on real SQLite: two connections in one process, as rqlite has (writer + reader).
 * Built and run by ext/build.sh. Exit 0 = all pass. */
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int fails;
#define CHECK(cond, ...) do { if (!(cond)) { fails++; printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } else printf("ok   %s\n", #cond); } while (0)
#define KEY "'0001020304050607080910111213141516171819202122232425262728293031'"

/* As rqlite (mattn/go-sqlite3) does: open, run the DSN's pragmas (pre), then load extensions. */
static sqlite3 *open_db(const char *path, int flags, const char *pre, const char *so) {
  sqlite3 *db; char *err = 0;
  if (sqlite3_open_v2(path, &db, flags, 0) != SQLITE_OK) { printf("open %s\n", sqlite3_errmsg(db)); exit(2); }
  if (pre && sqlite3_exec(db, pre, 0, 0, &err) != SQLITE_OK) { printf("pre: %s\n", err); exit(2); }
  sqlite3_enable_load_extension(db, 1);
  if (sqlite3_load_extension(db, so, "sqlite3_rqpin_init", &err) != SQLITE_OK) { printf("load: %s\n", err); exit(2); }
  return db;
}
/* First column of the first row as text into out (or the error message); returns the sqlite rc of the step. */
static int one(sqlite3 *db, const char *sql, char *out, size_t n) {
  sqlite3_stmt *s; out[0] = 0;
  int rc = sqlite3_prepare_v2(db, sql, -1, &s, 0);
  if (rc != SQLITE_OK) { snprintf(out, n, "ERR %s", sqlite3_errmsg(db)); return rc; }
  rc = sqlite3_step(s);
  if (rc == SQLITE_ROW) snprintf(out, n, "%s", sqlite3_column_text(s, 0) ? (const char *)sqlite3_column_text(s, 0) : "NULL");
  else if (rc != SQLITE_DONE) snprintf(out, n, "ERR %s", sqlite3_errmsg(db));
  sqlite3_finalize(s);
  return rc;
}
static int ex(sqlite3 *db, const char *sql) { char *e = 0; int rc = sqlite3_exec(db, sql, 0, 0, &e); if (e) { printf("   (exec: %s)\n", e); sqlite3_free(e); } return rc; }

int main(int argc, char **argv) {
  const char *so = argc > 1 ? argv[1] : "./rqpin.so";
  remove("/tmp/rqpin-test.db"); remove("/tmp/rqpin-test.db-wal"); remove("/tmp/rqpin-test.db-shm");
  sqlite3 *w = open_db("/tmp/rqpin-test.db", SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, 0, so);
  ex(w, "PRAGMA journal_mode=WAL");
  sqlite3 *r = open_db("file:/tmp/rqpin-test.db?mode=ro", SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, "PRAGMA query_only=1", so); /* rqlite's reader DSN */
  char v[256], v2[256];
  ex(w, "CREATE TABLE t(id INTEGER PRIMARY KEY, at TEXT DEFAULT CURRENT_TIMESTAMP, ms INTEGER DEFAULT (unixepoch('now','subsec')*1000), r BLOB DEFAULT (randomblob(8)), "
        "d TEXT CHECK (d IS NULL OR datetime(d) IS NOT NULL))");
  ex(w, "CREATE INDEX t_day ON t(date(at))");
  ex(w, "CREATE TABLE lease(id INTEGER PRIMARY KEY, expires_at TEXT)");
  ex(w, "CREATE TRIGGER lease_guard BEFORE UPDATE ON lease WHEN OLD.expires_at > strftime('%Y-%m-%d %H:%M:%f','now') BEGIN SELECT RAISE(ABORT,'lease live'); END");

  one(w, "SELECT rq_pin_version()", v, sizeof v); CHECK(!strcmp(v, "4"), "version %s", v);
  one(r, "SELECT rq_pin_version()", v, sizeof v); CHECK(!strcmp(v, "4"), "reader version %s", v);

  /* 1. Pinned values: every form of 'now' gives the pin (1970-01-02 03:04:05.678 = 97445678 ms). */
  ex(w, "BEGIN");
  one(w, "SELECT rq_pin(97445678, " KEY ")", v, sizeof v); CHECK(!strcmp(v, "1"), "pin returned %s", v);
  one(w, "SELECT strftime('%Y-%m-%d %H:%M:%f','now')", v, sizeof v); CHECK(!strcmp(v, "1970-01-02 03:04:05.678"), "strftime %s", v);
  one(w, "SELECT unixepoch('NOW','subsec')*1000", v, sizeof v); CHECK(!strcmp(v, "97445678.0"), "unixepoch subsec %s", v);
  /* 'subsec'/'subsecond' as the time-value is also 'now' (Hermes recheck: unixepoch('subsec') read the live clock). */
  one(w, "SELECT unixepoch('subsec') || '|' || unixepoch('SUBSECOND') || '|' || datetime('subsec') || '|' || unixepoch('subsec','+1 day') || '|' || (julianday('subsec') = julianday('now'))", v, sizeof v);
  CHECK(!strcmp(v, "97445.678|97445.678|1970-01-02 03:04:05.678|183845.678|1"), "subsec time-value %s", v);
  one(w, "SELECT timediff('subsec','1970-01-01 00:00:00')", v, sizeof v); CHECK(strstr(v, "0000-00-01 03:04:05.678") != 0, "timediff subsec %s", v);
  one(w, "SELECT datetime() || '|' || date() || '|' || time() || '|' || CURRENT_TIMESTAMP || '|' || CURRENT_DATE || '|' || CURRENT_TIME", v, sizeof v);
  CHECK(!strcmp(v, "1970-01-02 03:04:05|1970-01-02|03:04:05|1970-01-02 03:04:05|1970-01-02|03:04:05"), "zero-arg forms %s", v);
  one(w, "SELECT julianday('now') = julianday('1970-01-02 03:04:05.678')", v, sizeof v); CHECK(!strcmp(v, "1"), "julianday %s", v);
  one(w, "SELECT datetime('now','+1 day','start of day')", v, sizeof v); CHECK(!strcmp(v, "1970-01-03 00:00:00"), "modifiers %s", v);
  one(w, "SELECT timediff('now','1970-01-01 00:00:00')", v, sizeof v); CHECK(strstr(v, "0000-00-01 03:04:05.678") != 0, "timediff %s", v);
  one(w, "SELECT datetime('2020-01-01 10:00:00','+1 hour')", v, sizeof v); CHECK(!strcmp(v, "2020-01-01 11:00:00"), "non-now unchanged %s", v);
  /* A1: while the writer is pinned, the reader connection sees the live clock. */
  one(r, "SELECT strftime('%Y','now') > '2025'", v, sizeof v); CHECK(!strcmp(v, "1"), "reader saw writer's pin: %s", v);
  ex(w, "INSERT INTO t(id) VALUES (1), (2)");
  one(w, "SELECT at || '|' || ms FROM t WHERE id = 1", v, sizeof v); CHECK(!strcmp(v, "1970-01-02 03:04:05|97445678"), "defaults %s", v);
  one(w, "SELECT count(DISTINCT r) FROM t", v, sizeof v); CHECK(!strcmp(v, "2"), "per-row randomblob %s", v);
  one(w, "SELECT rq_pin(1, " KEY ")", v, sizeof v); CHECK(strstr(v, "already set") != 0, "second pin refused: %s", v);
  ex(w, "COMMIT");

  /* 2. A pinned SELECT-only transaction must not leave the pin behind (Hermes A1). */
  ex(w, "BEGIN");
  one(w, "SELECT rq_pin(0, " KEY ")", v, sizeof v); CHECK(!strcmp(v, "1"), "pin %s", v);
  one(w, "SELECT 1", v, sizeof v);
  ex(w, "COMMIT");
  ex(w, "BEGIN");
  one(w, "SELECT strftime('%Y','now')", v, sizeof v); CHECK(strcmp(v, "1970") != 0, "pin revived in next transaction: %s", v);
  int rc = one(w, "INSERT INTO t(id) VALUES (3)", v, sizeof v); CHECK(rc != SQLITE_DONE && strstr(v, "without rq_pin"), "unpinned DEFAULT 'now' in a write must fail: rc=%d %s", rc, v);
  rc = one(w, "INSERT INTO t(id, at, ms, r) VALUES (3, unixepoch('subsec'), 1, x'00')", v, sizeof v); CHECK(rc != SQLITE_DONE && strstr(v, "without rq_pin"), "unpinned subsec in a write must fail: rc=%d %s", rc, v);
  ex(w, "ROLLBACK");
  one(w, "SELECT unixepoch('subsec') > 1.7e9", v, sizeof v); CHECK(!strcmp(v, "1"), "unpinned subsec read is live %s", v);
  rc = one(w, "INSERT INTO t(id, at, ms, r) VALUES (4, 'x', 1, randomblob(4))", v, sizeof v); CHECK(rc != SQLITE_DONE && strstr(v, "randomblob() in a write"), "unpinned random write: %s", v);
  rc = one(w, "INSERT INTO t(id, at, ms, r) VALUES (5, 'x', 1, x'00')", v, sizeof v); CHECK(rc == SQLITE_DONE, "unpinned write without clock/random works: %s", v);
  one(w, "SELECT max(at) FROM t", v, sizeof v); CHECK(1, "%s", v);

  /* 3. Unpinned reads on the writer: live clock, stock random. Rollback also unpins. */
  one(w, "SELECT strftime('%Y','now') > '2025' AND random() IS NOT NULL", v, sizeof v); CHECK(!strcmp(v, "1"), "unpinned read %s", v);
  ex(w, "BEGIN"); one(w, "SELECT rq_pin(0, " KEY ")", v, sizeof v); ex(w, "ROLLBACK");
  one(w, "SELECT strftime('%Y','now')", v, sizeof v); CHECK(strcmp(v, "1970") != 0, "after rollback %s", v);
  one(w, "SELECT rq_pin(0, " KEY ")", v, sizeof v); CHECK(!strcmp(v, "0"), "pin outside a transaction is ignored: %s", v);
  one(r, "SELECT rq_pin(0, " KEY ")", v, sizeof v); CHECK(!strcmp(v, "0"), "pin outside a transaction on the reader is ignored: %s", v);

  /* 3b. v4: reads are pinned too. rqlite runs a linearizable read request in a transaction on the writer or the
   * read-only reader; on the reader the pin works the same way, leaves the writer alone and ends with its transaction. */
  ex(r, "BEGIN");
  one(r, "SELECT rq_pin(97445678, " KEY ")", v, sizeof v); CHECK(!strcmp(v, "1"), "pin on reader in a transaction: %s", v);
  one(r, "SELECT strftime('%Y-%m-%d %H:%M:%f','now') || '|' || unixepoch('subsec') || '|' || CURRENT_TIMESTAMP || '|' || count(*) FROM t", v, sizeof v);
  CHECK(!strcmp(v, "1970-01-02 03:04:05.678|97445.678|1970-01-02 03:04:05|3"), "pinned read on reader %s", v);
  one(w, "SELECT strftime('%Y','now') > '2025'", v, sizeof v); CHECK(!strcmp(v, "1"), "writer saw reader's pin: %s", v);
  ex(r, "COMMIT");
  one(r, "SELECT strftime('%Y','now') > '2025'", v, sizeof v); CHECK(!strcmp(v, "1"), "reader pin ends at commit: %s", v);
  ex(r, "BEGIN"); one(r, "SELECT rq_pin(0, " KEY ")", v, sizeof v); ex(r, "ROLLBACK");
  one(r, "SELECT strftime('%Y','now') > '2025'", v, sizeof v); CHECK(!strcmp(v, "1"), "reader pin ends at rollback: %s", v);
  ex(r, "BEGIN"); one(r, "SELECT strftime('%Y','now') > '2025'", v, sizeof v); CHECK(!strcmp(v, "1"), "unpinned reader transaction is live: %s", v); ex(r, "COMMIT");
  /* The reader cannot write even TEMP (query_only), so its pin is scoped by the trace hook: a pin must not outlive its
   * transaction even when nothing reads the clock between COMMIT and the next BEGIN. */
  rc = one(r, "CREATE TEMP TABLE x(a)", v, sizeof v); CHECK(rc != SQLITE_DONE, "reader is query_only (TEMP write refused): %s", v);
  ex(r, "BEGIN"); one(r, "SELECT rq_pin(0, " KEY ")", v, sizeof v); ex(r, "COMMIT");
  ex(r, "BEGIN"); one(r, "SELECT (strftime('%Y','now') > '2025') || (random() != random())", v, sizeof v); CHECK(!strcmp(v, "11"), "next reader transaction is unpinned: %s", v);
  one(r, "SELECT rq_pin(0, " KEY ")", v, sizeof v); rc = one(r, "SELECT rq_pin(0, " KEY ")", v2, sizeof v2);
  CHECK(!strcmp(v, "1") && rc != SQLITE_ROW && strstr(v2, "already set"), "second reader pin in one transaction refused: %s / %s", v, v2);
  ex(r, "ROLLBACK");
  /* rqlite would replace the trace hook only in its ConnectHook (query logging), right after the extension loads:
   * then reader pins are refused, never left unscoped. */
  sqlite3 *r2 = open_db("file:/tmp/rqpin-test.db?mode=ro", SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, "PRAGMA query_only=1", so);
  sqlite3_trace_v2(r2, 0, 0, 0);
  ex(r2, "BEGIN"); rc = one(r2, "SELECT rq_pin(0, " KEY ")", v, sizeof v); ex(r2, "ROLLBACK"); sqlite3_close(r2);
  CHECK(rc != SQLITE_ROW && strstr(v, "trace hook is not in force"), "reader pin refused without the trace hook: %s", v);

  /* 3c. D1's compound-SELECT limit (5 terms) on both connections, as Miniflare/workerd enforce it. */
  const char *five = "SELECT count(*) FROM (SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5)";
  const char *six = "SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6";
  one(w, five, v, sizeof v); CHECK(!strcmp(v, "5"), "5-term compound on writer %s", v);
  rc = one(w, six, v, sizeof v); CHECK(rc != SQLITE_OK && strstr(v, "too many terms in compound SELECT"), "6-term compound refused on writer: %s", v);
  one(r, five, v, sizeof v); CHECK(!strcmp(v, "5"), "5-term compound on reader %s", v);
  rc = one(r, six, v, sizeof v); CHECK(rc != SQLITE_OK && strstr(v, "too many terms in compound SELECT"), "6-term compound refused on reader: %s", v);

  /* 4. Expiry: a lease expiring at T is live for a pin before T and expired for a pin after T, on any node. */
  ex(w, "BEGIN"); one(w, "SELECT rq_pin(1000000, " KEY ")", v, sizeof v);
  ex(w, "INSERT INTO lease VALUES (1, strftime('%Y-%m-%d %H:%M:%f','now','+1 seconds'))"); ex(w, "COMMIT");
  ex(w, "BEGIN"); one(w, "SELECT rq_pin(1000999, " KEY ")", v, sizeof v);
  rc = one(w, "UPDATE lease SET expires_at = expires_at WHERE id = 1", v, sizeof v); CHECK(rc != SQLITE_DONE && strstr(v, "lease live"), "lease still live 1 ms before expiry: %s", v);
  ex(w, "ROLLBACK");
  ex(w, "BEGIN"); one(w, "SELECT rq_pin(1001001, " KEY ")", v, sizeof v);
  rc = one(w, "UPDATE lease SET expires_at = expires_at WHERE id = 1", v, sizeof v); CHECK(rc == SQLITE_DONE, "lease expired 1 ms after: %s", v);
  ex(w, "COMMIT");

  /* 5. Determinism: a second process-like connection with the same pin and key computes the same values. */
  sqlite3 *w2 = open_db(":memory:", SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, 0, so);
  ex(w2, "CREATE TABLE x(a)");
  const char *seq = "SELECT hex(randomblob(16)) || random() || hex(randomblob(3))";
  ex(w, "BEGIN"); one(w, "SELECT rq_pin(5, " KEY ")", v, sizeof v); one(w, seq, v, sizeof v); ex(w, "ROLLBACK");
  ex(w2, "BEGIN"); one(w2, "SELECT rq_pin(5, " KEY ")", v2, sizeof v2); one(w2, seq, v2, sizeof v2); ex(w2, "ROLLBACK");
  CHECK(!strcmp(v, v2), "same pin, same values: %s vs %s", v, v2);
  /* ChaCha20 RFC 8439 2.3.2 test vector would need a nonce; check instead the key changes the output. */
  ex(w2, "BEGIN"); one(w2, "SELECT rq_pin(5, '1001020304050607080910111213141516171819202122232425262728293031')", v2, sizeof v2); one(w2, seq, v2, sizeof v2); ex(w2, "ROLLBACK");
  CHECK(strcmp(v, v2) != 0, "different key, different values");

  one(w, "PRAGMA integrity_check", v, sizeof v); CHECK(!strcmp(v, "ok"), "integrity %s", v);
  sqlite3_close(w2); sqlite3_close(r); sqlite3_close(w);
  printf(fails ? "%d FAILED\n" : "all passed\n", fails);
  return fails ? 1 : 0;
}
