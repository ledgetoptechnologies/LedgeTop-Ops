// Adapter behaviour that needs no cluster: mock HTTP responses (independent review A2/A3).
//   node --test k3s/d1-rqlite/test/adapter.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { RqliteD1Database } from "../src/d1-rqlite.ts";

const ok = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 });

test("a bookmark passed in never moves backwards", async () => {
  const db = new RqliteD1Database({ url: "http://x", pinClock: false, fetch: ok({ results: [{ last_insert_id: 1, rows_affected: 1 }], raft_index: 8 }) });
  const s = db.withSession("rqlite-00000000000000ff");
  await s.prepare("INSERT INTO t VALUES (1)").run();
  assert.equal(s.getBookmark(), "rqlite-00000000000000ff");
  const s2 = db.withSession("rqlite-0000000000000004");
  await s2.prepare("INSERT INTO t VALUES (1)").run();
  assert.equal(s2.getBookmark(), "rqlite-0000000000000008");
});

test("a write whose response is lost is not reported as retryable; a read is", async () => {
  const fail = async () => { throw new TypeError("fetch failed"); };
  const db = new RqliteD1Database({ url: "http://x", pinClock: false, fetch: fail });
  await assert.rejects(db.prepare("INSERT INTO t VALUES (1)").run(), (e: Error) => /^D1_ERROR: rqlite write outcome unknown \(fetch failed\); the write may have been applied/.test(e.message) && !/Network connection lost/.test(e.message));
  await assert.rejects(db.batch([db.prepare("SELECT 1"), db.prepare("UPDATE t SET a = 1")]), /write outcome unknown/);
  await assert.rejects(db.exec("CREATE TABLE z(a);"), /write outcome unknown/);
  await assert.rejects(db.prepare("SELECT 1").all(), /^Error: D1_ERROR: Network connection lost\. \(fetch failed\)/);
  const slow = new RqliteD1Database({ url: "http://x", pinClock: false, timeoutMs: 10, fetch: (_u, i) => new Promise((_r, rej) => i!.signal!.addEventListener("abort", () => rej(i!.signal!.reason))) });
  const keepalive = setInterval(() => {}, 1000); // AbortSignal.timeout() is unref'd: without this, node:test cancels the test
  try { await assert.rejects(slow.prepare("DELETE FROM t").run(), /write outcome unknown \(timed out after 10 ms\)/); } finally { clearInterval(keepalive); }
});

test("after dispatch, a cut-off body, a 5xx or invalid JSON leaves a write's outcome unknown; a 4xx does not", async () => {
  const unknown = /^D1_ERROR: rqlite write outcome unknown/;
  const cut = async () => new Response(new ReadableStream({ pull(c) { c.error(new TypeError("terminated")); } }), { status: 200 });
  const status = (s: number, body = "boom") => async () => new Response(body, { status: s });
  const cases: [string, any, RegExp, RegExp][] = [
    ["body stream error", cut, /write outcome unknown \(terminated\)/, /^D1_ERROR: Network connection lost\. \(terminated\)/],
    ["HTTP 502", status(502), /write outcome unknown \(HTTP 502: boom\)/, /^D1_ERROR: rqlite unavailable \(HTTP 502\)/],
    ["HTTP 503", status(503), /write outcome unknown \(HTTP 503/, /rqlite unavailable \(HTTP 503\)/],
    ["invalid JSON", status(200, "{not json"), /write outcome unknown \(invalid JSON/, /^D1_ERROR: rqlite returned invalid JSON/],
  ];
  for (const [what, fetch, write, read] of cases) {
    const db = new RqliteD1Database({ url: "http://x", pinClock: false, fetch });
    await assert.rejects(db.prepare("INSERT INTO t VALUES (1)").run(), (e: Error) => unknown.test(e.message) && write.test(e.message), what);
    await assert.rejects(db.exec("CREATE TABLE z(a);"), (e: Error) => /rqlite write outcome unknown/.test(e.message), `${what} (exec)`);
    await assert.rejects(db.prepare("SELECT 1").all(), (e: Error) => read.test(e.message) && !/outcome unknown/.test(e.message), `${what} (read)`);
  }
  for (const s of [400, 401, 403]) {
    const db = new RqliteD1Database({ url: "http://x", pinClock: false, fetch: status(s) });
    await assert.rejects(db.prepare("INSERT INTO t VALUES (1)").run(), (e: Error) => /rqlite unavailable \(HTTP \d+\)/.test(e.message) && !/outcome unknown/.test(e.message), `HTTP ${s}`);
  }
});

test("exec skips blank lines like D1 (rqlite returns no result for an empty statement)", async () => {
  let sent: unknown[] = [];
  const fetch = async (_u: string | URL | Request, i?: RequestInit) => { sent = JSON.parse(String(i?.body)); return new Response(JSON.stringify({ results: sent.map(() => ({})) })); };
  const db = new RqliteD1Database({ url: "http://x", pinClock: false, fetch });
  assert.equal((await db.exec("\n  CREATE TABLE a(x);\n\n  CREATE TABLE b(x);\n    ")).count, 2);
  assert.equal(sent.length, 2);
  await assert.rejects(db.exec("\n  \n"), /^Error: D1_EXEC_ERROR: Error in line 1: : No SQL statements detected\./);
});

test("pinClock is on by default and pins every request, reads too (rq_pin v4)", async () => {
  const bodies: string[] = [];
  const fetch = async (u: string | URL | Request, i?: RequestInit) => {
    bodies.push(`${u} ${i?.body}`);
    const n = JSON.parse(String(i?.body)).length;
    return new Response(JSON.stringify({ results: Array.from({ length: n }, (_, k) => (k === 0 && String(i?.body).includes("rq_pin") ? { columns: ["p"], values: [[1]] } : { columns: ["a"], values: [[1]] })) }));
  };
  const db = new RqliteD1Database({ url: "http://x", fetch });
  await db.prepare("SELECT 1 a").all();
  await db.prepare("INSERT INTO t VALUES (1)").run();
  for (const body of bodies) assert.match(body, /norwtime&norwrandom.*\["SELECT rq_pin\(\?, \?\)",\d+,"[0-9a-f]{64}"\]/);
  // A node whose rq_pin ignores the pin (older than v4) fails the read instead of answering on another clock.
  const old = new RqliteD1Database({ url: "http://x", fetch: async () => new Response(JSON.stringify({ results: [{ columns: ["p"], values: [[0]] }, { columns: ["a"], values: [[1]] }] })) });
  await assert.rejects(old.prepare("SELECT 1 a").all(), /rq_pin was not applied to a read/);
  assert.throws(() => new RqliteD1Database({ url: "http://x", readConsistency: "weak" as any }));
  assert.throws(() => new RqliteD1Database({ url: "http://x", readConsistency: "linearisable" as any }));
});
