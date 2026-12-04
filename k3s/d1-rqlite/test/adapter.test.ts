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
  await assert.rejects(slow.prepare("DELETE FROM t").run(), /write outcome unknown \(timed out after 10 ms\)/);
});

test("pinClock is on by default and only requests that write are pinned", async () => {
  const bodies: string[] = [];
  const fetch = async (u: string | URL | Request, i?: RequestInit) => {
    bodies.push(`${u} ${i?.body}`);
    const n = JSON.parse(String(i?.body)).length;
    return new Response(JSON.stringify({ results: Array.from({ length: n }, (_, k) => (k === 0 && String(i?.body).includes("rq_pin") ? { columns: ["p"], values: [[1]] } : { columns: ["a"], values: [[1]] })) }));
  };
  const db = new RqliteD1Database({ url: "http://x", fetch });
  await db.prepare("SELECT 1 a").all();
  await db.prepare("INSERT INTO t VALUES (1)").run();
  assert.ok(!bodies[0].includes("rq_pin") && !bodies[0].includes("norwtime"), bodies[0]);
  assert.match(bodies[1], /norwtime&norwrandom.*\["SELECT rq_pin\(\?, \?\)",\d+,"[0-9a-f]{64}"\]/);
  assert.throws(() => new RqliteD1Database({ url: "http://x", readConsistency: "weak" as any }));
  assert.throws(() => new RqliteD1Database({ url: "http://x", readConsistency: "linearisable" as any }));
});
