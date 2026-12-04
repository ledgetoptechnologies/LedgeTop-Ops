// node --test k3s/runtime/standin/server.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { execute, rateLimit, migrate } from "./server.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const db = () => { const d = new DatabaseSync(":memory:"); d.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT UNIQUE, b BLOB)"); return d; };

test("single query returns D1's object shape with changes and last_row_id", () => {
  const d = db();
  const ins = execute(d, { sql: "INSERT INTO t(v,b) VALUES (?,?)", params: ["a", [1, 2]] }, "ARRAY_OF_OBJECTS");
  assert.equal(ins.success, true);
  assert.equal(ins.meta.changes, 1);
  assert.equal(ins.meta.last_row_id, 1);
  const sel = execute(d, { sql: "SELECT id,v,b FROM t", params: [] }, "ARRAY_OF_OBJECTS");
  assert.deepEqual(sel.results, [{ id: 1, v: "a", b: [1, 2] }]);
  const raw = execute(d, { sql: "SELECT id,v FROM t" }, "ROWS_AND_COLUMNS");
  assert.deepEqual(raw.results, { columns: ["id", "v"], rows: [[1, "a"]] });
});

test("batch is one transaction: a failing statement rolls back the earlier ones", () => {
  const d = db();
  execute(d, { sql: "INSERT INTO t(v) VALUES ('x')" }, "NONE");
  assert.throws(() => execute(d, [{ sql: "INSERT INTO t(v) VALUES ('y')" }, { sql: "INSERT INTO t(v) VALUES ('x')" }], "NONE"), /UNIQUE constraint failed/);
  assert.deepEqual(execute(d, { sql: "SELECT v FROM t ORDER BY v" }, "ARRAY_OF_OBJECTS").results, [{ v: "x" }]);
  const ok = execute(d, [{ sql: "INSERT INTO t(v) VALUES ('y')" }, { sql: "UPDATE t SET v='z' WHERE v='y' RETURNING v" }], "ARRAY_OF_OBJECTS");
  assert.equal(ok.length, 2);
  assert.deepEqual(ok[1].results, [{ v: "z" }]);
  assert.equal(ok[1].meta.changes, 1);
});

test("rate limit counts are shared per namespace+key and reset per window", () => {
  const d = new DatabaseSync(":memory:");
  d.exec("CREATE TABLE rate_limit(namespace TEXT, key TEXT, period INTEGER, window INTEGER, count INTEGER, PRIMARY KEY(namespace,key,period,window))");
  const req = { namespace: "clients:1", key: "ip", limit: 2, period: 60 };
  const t = 1_000_000_020_000;
  assert.deepEqual([1, 2, 3].map(() => rateLimit(d, req, t).success), [true, true, false]);
  assert.equal(rateLimit(d, { ...req, key: "other" }, t).success, true);
  assert.equal(rateLimit(d, req, t + 60_000).success, true);
  assert.throws(() => rateLimit(d, { ...req, period: 5 }, t), /invalid/);
});

test("migrations apply in filename order once, and a failure rolls that file back", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-"));
  fs.writeFileSync(path.join(dir, "0001_a.sql"), "CREATE TABLE a(x);\nINSERT INTO a VALUES (1);");
  fs.writeFileSync(path.join(dir, "0002_b.sql"), "CREATE TABLE b(x);");
  const d = new DatabaseSync(":memory:");
  assert.equal(migrate(d, dir), 2);
  assert.equal(migrate(d, dir), 0);
  fs.writeFileSync(path.join(dir, "0003_bad.sql"), "CREATE TABLE c(x); INSERT INTO nope VALUES (1);");
  assert.throws(() => migrate(d, dir), /0003_bad.sql/);
  assert.equal(d.prepare("SELECT count(*) n FROM sqlite_master WHERE name='c'").get().n, 0);
});

test("D1 parity details: integer binding, SQLITE_ code suffix, one statement per query", async () => {
  const { d1ErrorMessage } = await import("./server.mjs");
  const d = db();
  const r = execute(d, { sql: "SELECT typeof(?) t, json_object('n', ?) j, typeof(?) f", params: [5, 5, 5.5] }, "ARRAY_OF_OBJECTS");
  assert.deepEqual(r.results, [{ t: "integer", j: '{"n":5}', f: "real" }]);
  execute(d, { sql: "INSERT INTO t(v) VALUES ('dup')" }, "NONE");
  try { execute(d, { sql: "INSERT INTO t(v) VALUES ('dup')" }, "NONE"); assert.fail("expected a constraint error"); }
  catch (error) { assert.match(d1ErrorMessage(error), /^UNIQUE constraint failed: t\.v: SQLITE_CONSTRAINT$/); }
  assert.throws(() => execute(d, { sql: "SELECT 1; SELECT 2" }, "NONE"), /only one statement/);
  assert.equal(execute(d, { sql: "  SELECT 1 AS x; -- trailing comment" }, "ARRAY_OF_OBJECTS").results[0].x, 1);
});

test("rate limit cleanup removes old windows of every period", () => {
  const d = new DatabaseSync(":memory:");
  d.exec("CREATE TABLE rate_limit(namespace TEXT, key TEXT, period INTEGER, window INTEGER, count INTEGER, PRIMARY KEY(namespace,key,period,window))");
  const t = 1_000_000_020_000;
  rateLimit(d, { namespace: "n", key: "k", limit: 5, period: 10 }, t);
  rateLimit(d, { namespace: "n", key: "k", limit: 5, period: 10 }, t + 60_000);
  assert.equal(d.prepare("SELECT count(*) c FROM rate_limit").get().c, 1);
});
