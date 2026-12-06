// Harness pool behaviour with a captured fetch (no rqlite):
//   D1_RQLITE_URLS=http://pool-fixture.invalid:5001 D1_RQLITE_PIN=0 node --test k3s/d1-rqlite/test/pool.test.ts
// One slot; the pool's transport (and compare-nodes' fetch) is replaced before the pool is imported.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.D1_RQLITE_URLS = "http://pool-fixture.invalid:5001";
process.env.D1_RQLITE_PIN = "0";
const events: string[] = [];
let holdA: Promise<void> | null = null, startedA = () => {};
const fake = async (address: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(String(address));
  assert.equal(url.hostname, "pool-fixture.invalid");
  if (url.pathname === "/db/load") { events.push("reset"); return Response.json({}); }
  const body = init.body ? JSON.parse(Buffer.from(init.body as ArrayBuffer).toString()) : [];
  if (String(body[0]).includes("sqlite_schema")) return Response.json({ results: [{ columns: [], values: [] }] }); // compare-before-reset
  if (body[0] === "APP-A" && holdA) { events.push("start-A"); startedA(); await holdA; events.push("finish-A"); }
  else events.push(`app:${body[0]}`);
  return Response.json({ results: [{ columns: [], values: [] }] });
};
globalThis.fetch = fake;
(globalThis as any).__d1rqPoolFetch = fake;
const pool = await import("./rqlite-pool.ts");
const req = (key: string, text: string) => new Request(`http://d1rq-pool/${key}/db/request`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([text]) });

test("a claim never resets a slot whose forward is still pending; it fails as exhausted instead", async () => {
  const owner = {}, a = pool.allocate(owner), b = pool.allocate(owner);
  let release = () => {};
  holdA = new Promise((r) => (release = r));
  const started = new Promise<void>((r) => (startedA = r));
  const first = pool.poolFetch(req(a.key, "APP-A"));
  await started; // A's forwarding fetch is in flight
  await assert.rejects(pool.poolFetch(req(b.key, "APP-B")), /pool exhausted/);
  assert.deepEqual(events, ["reset", "start-A"], "B's claim must not reset the slot under A");
  release();
  assert.equal((await first).status, 200);
  holdA = null;
  // Once A is idle, B may recycle the slot (compare, then reset), and A's later calls fail loudly.
  assert.equal((await pool.poolFetch(req(b.key, "APP-B"))).status, 200);
  await assert.rejects(pool.poolFetch(req(a.key, "LATE-A")), /evicted/);
  assert.deepEqual(events, ["reset", "start-A", "finish-A", "reset", "app:APP-B"]);
  pool.release(owner);
});

test("another owner's slot is never taken", async () => {
  events.length = 0;
  const a = pool.allocate({}), b = pool.allocate({});
  await pool.poolFetch(req(a.key, "APP-0"));
  await assert.rejects(pool.poolFetch(req(b.key, "APP-1")), /pool exhausted/);
  assert.deepEqual(events, ["reset", "app:APP-0"]);
});
