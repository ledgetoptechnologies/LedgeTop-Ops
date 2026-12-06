// Adapter behaviour that needs no cluster: mock HTTP responses (independent review A2/A3).
//   node --test k3s/d1-rqlite/test/adapter.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { RqliteD1Database } from "../src/d1-rqlite.ts";

// A complete rqlite answer: one result per statement sent (the outcome marker's insert reports one row).
const acked = (extra: object = {}) => async (_u: string | URL | Request, i?: RequestInit) =>
  new Response(JSON.stringify({ results: (JSON.parse(String(i?.body)) as unknown[]).map(() => ({ last_insert_id: 1, rows_affected: 1 })), ...extra }), { status: 200 });

test("a bookmark passed in never moves backwards", async () => {
  const db = new RqliteD1Database({ url: "http://x", pinClock: false, fetch: acked({ raft_index: 8 }) });
  const s = db.withSession("rqlite-00000000000000ff");
  await s.prepare("INSERT INTO t VALUES (1)").run();
  assert.equal(s.getBookmark(), "rqlite-00000000000000ff");
  const s2 = db.withSession("rqlite-0000000000000004");
  await s2.prepare("INSERT INTO t VALUES (1)").run();
  assert.equal(s2.getBookmark(), "rqlite-0000000000000008");
});

test("a write whose response is lost is not reported as retryable; a read is", async () => {
  const fail = async () => { throw new TypeError("fetch failed"); };
  const db = new RqliteD1Database({ url: "http://x", pinClock: false, timeoutMs: 300, fetch: fail });
  await assert.rejects(db.prepare("INSERT INTO t VALUES (1)").run(), (e: any) => /^D1_ERROR: rqlite write outcome unknown \(fetch failed\); the write may have been applied/.test(e.message) && !/Network connection lost/.test(e.message) && e.code === "RQLITE_WRITE_OUTCOME_UNKNOWN");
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
    const db = new RqliteD1Database({ url: "http://x", pinClock: false, timeoutMs: 300, fetch });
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
  const fetch = async (_u: string | URL | Request, i?: RequestInit) => { sent = JSON.parse(String(i?.body)); return new Response(JSON.stringify({ results: sent.map(() => ({ rows_affected: 1 })) })); };
  const db = new RqliteD1Database({ url: "http://x", pinClock: false, fetch });
  assert.equal((await db.exec("\n  CREATE TABLE a(x);\n\n  CREATE TABLE b(x);\n    ")).count, 2);
  assert.equal(sent.filter((st: any) => !String(st[0]).includes("_cf_KV")).length, 2);
  await assert.rejects(db.exec("\n  \n"), /^Error: D1_EXEC_ERROR: Error in line 1: : No SQL statements detected\./);
});

test("pinClock is on by default and pins every request, reads too (rq_pin v4)", async () => {
  const bodies: string[] = [];
  const fetch = async (u: string | URL | Request, i?: RequestInit) => {
    bodies.push(`${u} ${i?.body}`);
    const n = JSON.parse(String(i?.body)).length;
    return new Response(JSON.stringify({ results: Array.from({ length: n }, (_, k) => (k === 0 && String(i?.body).includes("rq_pin") ? { columns: ["p"], values: [[1]] } : { columns: ["a"], values: [[1]], rows_affected: 1 })) }));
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

// ---- Write outcome fence and member failover (production gates 1 and 2) ----
// A fake 3-member rqlite: a shared table of outcome ids, and per-call scripted failures.
type Script = (call: { url: string; stmts: any[][]; n: number }) => "drop-before" | "drop-after" | "refuse" | "no-leader" | "hang" | "slow" | "stuck" | undefined;
// /readyz answers 200 unless the script hangs or refuses that member (probes do not count as calls).
function fakeCluster(script: Script) {
  const ids = new Map<string, number>(); // id -> fenced
  const applied: string[] = []; const calls: { url: string; kind: string }[] = [];
  let n = 0;
  const fetch = async (u: string | URL | Request, i?: RequestInit): Promise<Response> => {
    const url = String(u);
    if (url.endsWith("/readyz")) {
      const w = script({ url, stmts: [], n: -1 });
      if (w === "refuse") throw new TypeError("fetch failed");
      if (w === "hang") return new Promise((_r, rej) => i!.signal!.addEventListener("abort", () => rej(i!.signal!.reason)));
      return new Response("[+]leader ok", { status: 200 });
    }
    const stmts = JSON.parse(String(i?.body)) as any[][];
    const fence = stmts.find((st) => /^INSERT OR IGNORE INTO _cf_KV/.test(st[0]));
    const mark = stmts.find((st) => /^INSERT INTO _cf_KV/.test(st[0]));
    const kind = url.includes("/db/sql") ? "sql" : fence ? "fence" : mark ? "write" : "read";
    calls.push({ url: url.replace(/\/db.*/, ""), kind });
    const what = script({ url, stmts, n: n++ });
    if (what === "refuse") throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
    if (what === "hang" || what === "stuck") return new Promise((_r, rej) => i!.signal!.addEventListener("abort", () => rej(i!.signal!.reason)));
    if (what === "no-leader") return new Response(JSON.stringify({ error: "not leader" }), { status: 200 });
    if (what === "slow") await new Promise((res) => setTimeout(res, 300));
    if (what === "drop-before") throw new TypeError("fetch failed", { cause: new Error("socket hang up") });
    if (fence) {
      if (!ids.has(fence[1])) ids.set(fence[1], 1);
      return new Response(JSON.stringify({ results: [{}, { rows_affected: 1 }, { columns: ["fenced"], values: [[ids.get(fence[1])]] }] }));
    }
    let results: any[] = stmts.map(() => ({ columns: ["a"], values: [[1]] }));
    if (mark) {
      if (ids.has(mark[1])) results = stmts.map((st) => (st === mark ? { error: "UNIQUE constraint failed", error_v2: { message: "UNIQUE constraint failed", sqlite: { code: 19, extended_code: 1555 } } } : {}));
      else { ids.set(mark[1], 0); applied.push(stmts[0][0]); results = stmts.map(() => ({ rows_affected: 1, last_insert_id: 1 })); }
    }
    if (what === "drop-after") throw new TypeError("fetch failed", { cause: new Error("socket hang up") }); // committed, answer lost
    return new Response(JSON.stringify({ results, raft_index: n }));
  };
  return { fetch, applied, calls };
}
const urls = ["http://rq1", "http://rq2", "http://rq3"];
const keep = async <T>(f: () => Promise<T>) => { const k = setInterval(() => {}, 1000); try { return await f(); } finally { clearInterval(k); } };

test("a write lost before it committed is fenced, then retried once on another member: one commit, success", async () => {
  const c = fakeCluster(({ n }) => (n === 0 ? "drop-before" : undefined));
  const db = new RqliteD1Database({ url: urls, pinClock: false, fetch: c.fetch });
  const r = await db.prepare("INSERT INTO t VALUES (1)").run();
  assert.equal(r.meta.changes, 1);
  assert.deepEqual(c.applied, ["INSERT INTO t VALUES (1)"]);
  assert.deepEqual(c.calls.map((x) => x.kind), ["write", "fence", "write"]);
});

test("a write that committed but lost its answer is never retried: a distinct do-not-retry error", async () => {
  const c = fakeCluster(({ n }) => (n === 0 ? "drop-after" : undefined));
  const db = new RqliteD1Database({ url: urls, pinClock: false, fetch: c.fetch });
  await assert.rejects(db.batch([db.prepare("UPDATE t SET a = 1"), db.prepare("SELECT 1")]), (e: any) =>
    /^D1_ERROR: rqlite write applied but its result was lost \(fetch failed\); do not retry it/.test(e.message) && e.code === "RQLITE_WRITE_APPLIED_RESULT_LOST" && !/Network connection lost/.test(e.message));
  assert.equal(c.applied.length, 1);
  assert.deepEqual(c.calls.map((x) => x.kind), ["write", "fence"]);
});

test("a fenced write that arrives late cannot commit (its marker insert fails, so its transaction rolls back)", async () => {
  // The fence takes the id first; the original request then reaches the leader.
  const c = fakeCluster(({ n }) => (n === 0 ? "drop-before" : n === 2 ? "refuse" : undefined));
  let firstBody = "";
  const fetch = async (u: any, i?: RequestInit) => { if (!firstBody) firstBody = String(i?.body); return c.fetch(u, i); };
  const db = new RqliteD1Database({ url: urls, pinClock: false, fetch });
  await db.prepare("INSERT INTO t VALUES (1)").run(); // write dropped, fence, retry refused, retry ok
  const late = await (await c.fetch("http://rq1/db/request", { method: "POST", body: firstBody })).json() as any;
  assert.ok(late.results.some((x: any) => /UNIQUE/.test(x.error ?? "")));
  assert.equal(c.applied.length, 1);
});

test("when no member can be asked, a lost write stays outcome-unknown; when the fence proves it unapplied but no retry fits, it is retryable", async () => {
  await keep(async () => {
    const down = fakeCluster(({ n }) => (n === 0 ? "drop-after" : "refuse"));
    const db = new RqliteD1Database({ url: urls, pinClock: false, timeoutMs: 400, fetch: down.fetch });
    await assert.rejects(db.prepare("DELETE FROM t").run(), (e: any) => e.code === "RQLITE_WRITE_OUTCOME_UNKNOWN" && /outcome unknown/.test(e.message));
    // Every write attempt is lost before commit, every fence answers: the caller gets the app's retryable error.
    const flaky = fakeCluster(({ stmts }) => (stmts.some((st) => /^INSERT INTO _cf_KV/.test(st[0])) ? "drop-before" : undefined));
    const db2 = new RqliteD1Database({ url: urls, pinClock: false, timeoutMs: 400, attemptTimeoutMs: 50, fetch: flaky.fetch });
    await assert.rejects(db2.prepare("DELETE FROM t").run(), (e: any) => e.code === "RQLITE_WRITE_NOT_APPLIED" && /^D1_ERROR: Network connection lost\. \(rqlite write not applied: fetch failed\)/.test(e.message));
    assert.equal(flaky.applied.length, 0);
  });
});

test("a dead or leaderless member is skipped: reads and writes go to the next member within the deadline", async () => {
  await keep(async () => {
    const c = fakeCluster(({ url }) => (url.startsWith("http://rq1") ? "hang" : url.startsWith("http://rq2") ? "no-leader" : undefined));
    const db = new RqliteD1Database({ url: urls, pinClock: false, attemptTimeoutMs: 100, fetch: c.fetch });
    const t0 = Date.now();
    assert.deepEqual((await db.prepare("SELECT 1 a").all()).results, [{ a: 1 }]);
    assert.ok(Date.now() - t0 < 1000, `read took ${Date.now() - t0} ms`);
    // The client now starts at the member that answered.
    await db.prepare("INSERT INTO t VALUES (2)").run();
    assert.equal(c.calls.at(-1)!.url, "http://rq3");
    assert.equal(c.applied.length, 1);
    // "not leader" may also come after a commit (leadership lost while committing): fenced, then retried.
    const nl = fakeCluster(({ n }) => (n === 0 ? "no-leader" : undefined));
    await new RqliteD1Database({ url: urls, pinClock: false, fetch: nl.fetch }).prepare("INSERT INTO t VALUES (3)").run();
    assert.deepEqual(nl.calls.map((x) => x.kind), ["write", "fence", "write"]);
  });
});

test("a slow write on a member that is still ready is waited for, not abandoned and fenced", async () => {
  const c = fakeCluster(({ n }) => (n === 0 ? "slow" : undefined)); // 300 ms, three times the attempt timeout
  const db = new RqliteD1Database({ url: urls, pinClock: false, attemptTimeoutMs: 100, fetch: c.fetch });
  assert.equal((await db.prepare("INSERT INTO t VALUES (1)").run()).meta.changes, 1);
  assert.deepEqual(c.calls.map((x) => x.kind), ["write"]);
  assert.equal(c.applied.length, 1);
});

test("a request stuck on a member that still reports ready (a follower forwarding to a hung leader) is cut off at 2.5 x the attempt timeout", async () => {
  await keep(async () => {
    const c = fakeCluster(({ n }) => (n === 0 ? "stuck" : undefined)); // /readyz keeps answering 200
    const db = new RqliteD1Database({ url: urls, pinClock: false, attemptTimeoutMs: 40, fetch: c.fetch });
    const t0 = Date.now();
    await db.prepare("INSERT INTO t VALUES (1)").run();
    assert.ok(Date.now() - t0 < 600, `took ${Date.now() - t0} ms`);
    assert.deepEqual(c.calls.map((x) => x.kind), ["write", "fence", "write"]);
    assert.equal(c.applied.length, 1);
  });
});

// ---- Hermes A902-277be62 probe: an answer is write evidence only if it is complete ----
// A fetch that answers writes per `mode` and records every request; the fence (its own request) answers "applied".
function probe(mode: "null" | "no-marker" | "invalid-json" | "valid", pinClock = false) {
  const calls: string[][] = [];
  const fetch = async (_u: string | URL | Request, i?: RequestInit) => {
    const stmts = JSON.parse(String(i?.body)) as string[][]; calls.push(stmts.map((st) => st[0]));
    if (stmts.some((st) => st[0].startsWith("SELECT value < 0"))) return new Response(JSON.stringify({ results: [{}, {}, { values: [[0]] }] }));
    const pinned = (st: string[]) => (st[0].startsWith("SELECT rq_pin") ? { columns: ["rq_pin(?, ?)"], values: [[1]] } : { rows_affected: 1, last_insert_id: 1 });
    if (mode === "null") return new Response("null");
    if (mode === "no-marker") return new Response(JSON.stringify({ results: stmts.filter((st) => !st[0].includes("_cf_KV")).map(pinned) }));
    if (mode === "invalid-json") return new Response("notjson");
    return new Response(JSON.stringify({ results: stmts.map(pinned) }));
  };
  return { db: new RqliteD1Database({ url: "http://x", pinClock, timeoutMs: 300, attemptTimeoutMs: 50, fetch }), calls };
}
const lost = (e: any) => e.code === "RQLITE_WRITE_APPLIED_RESULT_LOST" && /do not retry it/.test(e.message);

test("probe: a complete acknowledgement is a success, pinned or not", async () => {
  for (const pin of [false, true]) assert.equal((await probe("valid", pin).db.prepare("INSERT INTO t VALUES (1)").run()).success, true);
});
test("probe: HTTP 200 JSON null is not write evidence: fenced once, never resent", async () => {
  const p = probe("null");
  await assert.rejects(p.db.prepare("INSERT INTO t VALUES (1)").run(), lost);
  assert.equal(p.calls.length, 2);
  await assert.rejects(probe("null").db.prepare("SELECT 1").all(), /malformed response/); // a read is not fenced
});
test("probe: app results without the outcome marker's result (pinned or not) are not write evidence", async () => {
  for (const pin of [false, true]) {
    const p = probe("no-marker", pin);
    await assert.rejects(p.db.prepare("INSERT INTO t VALUES (1)").run(), lost, `pin=${pin}`);
    assert.equal(p.calls.length, 2);
  }
  // Any other count, or a marker that wrote no row, goes to the fence too.
  for (const results of [[{}, {}, {}, {}], [{ rows_affected: 1 }, {}, { rows_affected: 0 }], [{ rows_affected: 1 }, {}, null], {}]) {
    let n = 0;
    const db = new RqliteD1Database({ url: "http://x", pinClock: false, timeoutMs: 300, fetch: async () => new Response(JSON.stringify(n++ ? { results: [{}, {}, { values: [[0]] }] } : Array.isArray(results) ? { results } : results)) });
    await assert.rejects(db.prepare("INSERT INTO t VALUES (1)").run(), lost, JSON.stringify(results));
  }
});
test("probe: exec keeps the RQLITE_WRITE_* code under D1_EXEC_ERROR", async () => {
  await assert.rejects(probe("invalid-json").db.exec("CREATE TABLE t(x);"), (e: any) => e.message.startsWith("D1_EXEC_ERROR:") && lost(e));
  // A statement error is a known rollback: no fence, no outcome code.
  const db = new RqliteD1Database({ url: "http://x", pinClock: false, fetch: async () => new Response(JSON.stringify({ results: [{ error: "no such table: t" }] })) });
  await assert.rejects(db.exec("INSERT INTO t VALUES (1);"), (e: any) => /^D1_EXEC_ERROR: Error in line 1: .*no such table: t/.test(e.message) && e.code === undefined);
});

// ---- Hermes A902-b9cfed37 probe: every field the adapter reads is checked before use ----
test("probe: a complete-count, marker-acknowledged answer with a malformed field is not write evidence: fenced once, never resent", async () => {
  const bad: [string, (r: any[]) => object][] = [
    ["top-level error object", (r) => ({ error: { detail: "x" }, results: r })],
    ["non-numeric raft_index", (r) => ({ raft_index: "7", results: r })],
    ["values an object", (r) => (r[0] = { columns: ["a"], values: { bad: true } }, { results: r })],
    ["columns null", (r) => (r[0] = { columns: null, values: [[1]] }, { results: r })],
    ["row shorter than columns", (r) => (r[0] = { columns: ["a", "b"], values: [[1]] }, { results: r })],
    ["statement error an object", (r) => (r[0] = { error: { m: 1 } }, { results: r })],
    ["error_v2 without message", (r) => (r[0] = { error_v2: { sqlite: { code: 1 } } }, { results: r })],
    ["non-numeric rows_affected", (r) => (r[0] = { rows_affected: "1" }, { results: r })],
  ];
  for (const [name, shape] of bad) {
    const sent: string[] = [];
    const db = new RqliteD1Database({ url: "http://x", pinClock: false, timeoutMs: 300, attemptTimeoutMs: 50, fetch: async (_u, i) => {
      const stmts = JSON.parse(String(i?.body)) as string[][]; sent.push(stmts[0][0]);
      if (stmts.some((st) => st[0].startsWith("SELECT value < 0"))) return new Response(JSON.stringify({ results: [{}, {}, { values: [[0]] }] }));
      return new Response(JSON.stringify(shape(stmts.map(() => ({ rows_affected: 1 })))));
    } });
    await assert.rejects(db.prepare("INSERT INTO t VALUES (1) RETURNING a").run(), lost, name);
    assert.equal(sent.filter((q) => q.startsWith("INSERT INTO t")).length, 1, name);
  }
  // A read with a malformed field is retried, then reported, never converted.
  const db = new RqliteD1Database({ url: "http://x", pinClock: false, timeoutMs: 200, attemptTimeoutMs: 50, fetch: async () => new Response(JSON.stringify({ results: [{ columns: null, values: [[1]] }] })) });
  await assert.rejects(db.prepare("SELECT 1").all(), /malformed response \(columns not names\)/);
});

// ---- Hermes A902-b9cfed37 fence probe: only a well-formed fence answer is evidence ----
test("probe: a malformed fence answer is asked again, never taken as 'not applied': the write is not resent, outcome unknown", async () => {
  const malformed = [{ results: { 2: { values: [[1]] } } }, { results: [{}, { error: "synthetic refusal" }, { values: [[1]] }] },
    { results: [{}, {}, { values: [[1]] }, {}] }, { results: [{}, {}, { values: [[1], [1]] }] }, { results: [{}, {}, { values: [[1, 1]] }] },
    { results: [{}, {}, { values: [["1"]] }] }, { error: { x: 1 }, results: [{}, {}, { values: [[1]] }] }, null];
  for (const answer of malformed) {
    let writes = 0, fences = 0;
    const db = new RqliteD1Database({ url: "http://x", pinClock: false, timeoutMs: 600, attemptTimeoutMs: 30, fetch: async (_u, i) => {
      const stmts = JSON.parse(String(i?.body)) as string[][];
      if (stmts.some((st) => st[0].startsWith("SELECT value < 0"))) { fences++; return new Response(JSON.stringify(answer)); }
      return ++writes === 1 ? new Response("notjson") : new Response(JSON.stringify({ results: stmts.map(() => ({ rows_affected: 1 })) }));
    } });
    await assert.rejects(db.prepare("INSERT INTO t VALUES (1)").run(), (e: any) => e.code === "RQLITE_WRITE_OUTCOME_UNKNOWN", JSON.stringify(answer));
    assert.equal(writes, 1, JSON.stringify(answer));
    assert.ok(fences > 1, `the fence alone is asked again: ${JSON.stringify(answer)}`);
  }
});

// ---- Hermes A902-692a5416 consumed-evidence probe: pin cell, error prefix, exact numbers ----
// Each write is answered by `shape` (results: one per statement sent, pin cell first when pinned); the fence answers
// `fenceAnswer`. Returns the error (if any), the session's bookmark and how many writes and fences were sent.
async function consumed(shape: (r: any[], body: any) => void, pinClock = false, fenceAnswer: object = { results: [{}, {}, { values: [[0]] }] }) {
  let writes = 0, fences = 0;
  const db = new RqliteD1Database({ url: "http://x", pinClock, timeoutMs: 300, attemptTimeoutMs: 50, fetch: async (_u, i) => {
    const stmts = JSON.parse(String(i?.body)) as string[][];
    if (stmts.some((st) => st[0].startsWith("SELECT value < 0"))) { fences++; return new Response(JSON.stringify(fenceAnswer)); }
    writes++;
    const results: any[] = stmts.map((st) => (st[0].startsWith("SELECT rq_pin") ? { columns: ["rq_pin(?, ?)"], values: [[1]] } : { rows_affected: 1, last_insert_id: 1 }));
    const body: any = { results };
    shape(results, body);
    return new Response(JSON.stringify(body).replaceAll('"OVERFLOW"', "1e309"));
  } });
  const s = db.withSession();
  let error: any, answer: any;
  try { answer = await s.prepare("INSERT INTO t VALUES (1)").run(); } catch (e) { error = e; }
  return { error, answer, bookmark: s.getBookmark(), writes, fences };
}
test("probe: a missing or mistyped pin cell, a contradictory answer or an inexact number is not write evidence: fenced once, bookmark untouched", async () => {
  const counter: [string, (r: any[], b: any) => void, boolean][] = [
    ["pin missing", (r) => { r[0] = {}; }, true],
    ["pin a string", (r) => { r[0] = { columns: ["rq_pin"], values: [["1"]] }; }, true],
    ["pin two cells", (r) => { r[0] = { columns: ["a", "b"], values: [[1, 1]] }; }, true],
    ["pin missing before a SQL error", (_r, b) => { b.results = [{}, { error: "no such table: t" }]; b.raft_index = 9; }, true],
    ["pin a string before a SQL error", (_r, b) => { b.results = [{ columns: ["rq_pin"], values: [["1"]] }, { error: "no such table: t" }]; b.raft_index = 9; }, true],
    ["statement error then a marker", (r) => { r[0] = { error: "no such table: t" }; }, false],
    ["envelope error beside results", (_r, b) => { b.error = "synthetic refusal"; }, false],
    ["raft_index 1e309", (_r, b) => { b.raft_index = "OVERFLOW"; }, false],
    ["raft_index 1.5", (_r, b) => { b.raft_index = 1.5; }, false],
    ["raft_index negative", (_r, b) => { b.raft_index = -1; }, false],
    ["rows_affected 1e309", (r) => { r[0].rows_affected = "OVERFLOW"; }, false],
    ["rows_affected 0.5", (r) => { r[0].rows_affected = 0.5; }, false],
    ["last_insert_id 2^53+2", (r) => { r[0].last_insert_id = 2 ** 53 + 2; }, false],
  ];
  for (const [name, shape, pin] of counter) {
    const c = await consumed(shape, pin);
    assert.ok(c.error && lost(c.error), `${name}: ${c.error?.message}`);
    assert.deepEqual([c.writes, c.fences, c.bookmark], [1, 1, null], name);
  }
});
test("probe controls: signed rowID, genuine rollback prefix, envelope-only refusal and a numeric pin other than 1 keep their meaning; valid indexes advance the bookmark", async () => {
  const signed = await consumed((r, b) => { r[0].last_insert_id = -1; b.raft_index = 9; });
  assert.equal(signed.answer.meta.last_row_id, -1);
  assert.equal(signed.bookmark, "rqlite-0000000000000009");
  // rqlite stops at the first error: a short prefix ending in it is a known rollback (no fence), pinned or not.
  const rollback = await consumed((r, b) => { b.results = [{ error: "no such table: t" }]; });
  assert.match(rollback.error.message, /no such table: t/);
  assert.deepEqual([rollback.error.code, rollback.error.statementIndex, rollback.fences], [undefined, 0, 0]);
  const pinnedRollback = await consumed((r, b) => { b.results = [r[0], { error: "no such table: t" }]; b.raft_index = 9; }, true);
  assert.deepEqual([pinnedRollback.error.code, pinnedRollback.error.statementIndex, pinnedRollback.fences, pinnedRollback.bookmark], [undefined, 0, 0, "rqlite-0000000000000009"]);
  // A failed pin is a rollback with no pin cell to check.
  const pinErr = await consumed((_r, b) => { b.results = [{ error: "synthetic pin SQL error" }]; b.raft_index = 9; }, true);
  assert.deepEqual([pinErr.error.code, pinErr.fences, pinErr.bookmark], [undefined, 0, "rqlite-0000000000000009"]);
  // A failed final statement (the marker or prune) is the last result too: a known rollback.
  const finalErr = await consumed((r) => { r[r.length - 1] = { error: "UNIQUE constraint failed: _cf_KV.key" }; });
  assert.deepEqual([finalErr.error.code, finalErr.fences], [undefined, 0]);
  const refusal = await consumed((_r, b) => { delete b.results; b.error = "synthetic refusal"; });
  assert.match(refusal.error.message, /synthetic refusal/);
  assert.deepEqual([refusal.error.code, refusal.fences], [undefined, 0]);
  const unpinned = await consumed((r, b) => { r[0] = { columns: ["rq_pin(?, ?)"], values: [[0]] }; b.raft_index = 9; }, true);
  assert.match(unpinned.error.message, /rq_pin was not applied to a write/);
  assert.deepEqual([unpinned.fences, unpinned.bookmark], [0, null]); // a diagnostic, not done: no bookmark
  // The fence's own index advances the bookmark only when exact; an inexact one is asked again, then unknown.
  const fenced = await consumed((_r, b) => { b.raft_index = 1.5; }, false, { raft_index: 12, results: [{}, {}, { values: [[0]] }] });
  assert.equal(fenced.bookmark, "rqlite-000000000000000c");
  const badFence = await consumed((_r, b) => { b.raft_index = 1.5; }, false, { raft_index: 1.5, results: [{}, {}, { values: [[0]] }] });
  assert.deepEqual([badFence.error.code, badFence.writes, badFence.bookmark], ["RQLITE_WRITE_OUTCOME_UNKNOWN", 1, null]);
  assert.ok(badFence.fences >= 1); // repeats are covered by the fence probe above (longer deadline)
});

// The marker, fence and prune SQL as sent, run on real SQLite (node:sqlite) behind a minimal transactional /db/request.
test("_cf_KV: marker positive, fence negative, fence of an applied write reads 0, prune drops only expired d1rq.wo. keys", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const sq = new DatabaseSync(":memory:");
  const sent: string[] = [];
  const fetch = async (_u: string | URL | Request, i?: RequestInit) => {
    const stmts = JSON.parse(String(i?.body)) as [string, ...any[]][];
    sq.exec("BEGIN");
    const results = stmts.map(([sql, ...args]) => { sent.push(sql); const st = sq.prepare(sql); return /^\s*SELECT/i.test(sql) ? { values: st.all(...args).map((r: any) => Object.values(r)) } : { rows_affected: Number(st.run(...args).changes) }; });
    sq.exec("COMMIT");
    return new Response(JSON.stringify({ results }));
  };
  sq.exec("CREATE TABLE t(a)");
  const db = new RqliteD1Database({ url: "http://x", pinClock: false, fetch });
  await db.prepare("INSERT INTO t VALUES (1)").run();
  const rows = () => sq.prepare("SELECT key, value FROM _cf_KV ORDER BY key").all() as { key: string; value: number }[];
  const [m] = rows();
  assert.match(m.key, /^d1rq\.wo\.[0-9a-f]{32}$/); assert.ok(m.value > 0);
  // The fence's own SQL against the applied write's key: it inserts nothing and reads "applied" (0).
  sq.exec(`INSERT INTO _cf_KV VALUES ('unrelated', 1), ('d1rq.wo', 1), ('d1rq.wo/x', 1), ('d1rq.wo.old-fence', ${-(Date.now() - 2 * 86_400_000)}), ('d1rq.wo.old-write', ${Date.now() - 2 * 86_400_000})`);
  const random = Math.random; Math.random = () => 0; // force the 1-in-64 prune
  try { await db.prepare("INSERT INTO t VALUES (2)").run(); } finally { Math.random = random; }
  const keys = rows().map((r) => r.key);
  assert.ok(!keys.includes("d1rq.wo.old-fence") && !keys.includes("d1rq.wo.old-write"), "expired markers of both signs pruned");
  for (const k of ["unrelated", "d1rq.wo", "d1rq.wo/x", m.key]) assert.ok(keys.includes(k), `${k} kept`);
  // A lost write's fence: negative value, reads 1 (not applied); the same fence on an applied key reads 0.
  let drop = true;
  const lossy = new RqliteD1Database({ url: "http://x", pinClock: false, timeoutMs: 300, fetch: async (u, i) => { if (drop) { drop = false; throw new TypeError("fetch failed"); } return fetch(u, i); } });
  await lossy.prepare("INSERT INTO t VALUES (3)").run(); // fenced (not applied), then resent once
  const fenced = rows().filter((r) => r.value < 0);
  assert.equal(fenced.length, 1);
  const [ddl, ins, sel] = [sent.find((x) => x.startsWith("CREATE TABLE IF NOT EXISTS _cf_KV"))!, sent.find((x) => x.startsWith("INSERT OR IGNORE INTO _cf_KV"))!, sent.find((x) => x.startsWith("SELECT value < 0"))!];
  assert.ok(ddl && ins && sel);
  sq.prepare(ins).run(m.key, -Date.now());
  assert.equal(Object.values(sq.prepare(sel).get(m.key) as object)[0], 0);
  assert.equal(Object.values(sq.prepare(sel).get(fenced[0].key) as object)[0], 1);
  assert.deepEqual((sq.prepare("SELECT a FROM t ORDER BY a").all() as any[]).map((r) => r.a), [1, 2, 3]);
});
