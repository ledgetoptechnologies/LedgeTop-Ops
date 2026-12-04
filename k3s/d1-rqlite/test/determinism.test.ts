// Determinism across nodes for the constructs the audit flagged, through the adapter.
// Needs a pinned cluster (PIN=1 clusters.sh up 1 10 → :6001) and a stock one (clusters.sh up 1 9 → :5901).
//   node --test --test-concurrency=1 k3s/d1-rqlite/test/determinism.test.ts   (shares the pinned cluster with differential)
import { test } from "node:test";
import assert from "node:assert/strict";
import { RqliteD1Database } from "../src/d1-rqlite.ts";
import { compareNodes } from "./compare-nodes.ts";
import { resetCluster } from "./rqlite-pool.ts";

const PINNED = process.env.D1_RQLITE_PINNED_URL ?? "http://127.0.0.1:6001";
const PLAIN = process.env.D1_RQLITE_PLAIN_URL ?? "http://127.0.0.1:5901";
const nodes = (url: string) => { const u = new URL(url), p = Number(u.port); return [p, p + 10, p + 20].map((x) => `http://${u.hostname}:${x}`); };

const SCHEMA = [
  "CREATE TABLE src(x INTEGER)",
  "CREATE TABLE t(id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), d TEXT DEFAULT CURRENT_TIMESTAMP, ms INTEGER DEFAULT (unixepoch()*1000), r TEXT DEFAULT (hex(randomblob(8))))",
  "CREATE TABLE audit(id TEXT PRIMARY KEY, t_id INTEGER, at TEXT)",
  // time and random inside a trigger body, and time in a WHEN guard that RAISEs
  "CREATE TRIGGER t_audit AFTER INSERT ON t BEGIN INSERT INTO audit(id, t_id, at) VALUES (lower(hex(randomblob(16))), NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ','now')); END",
  "CREATE TABLE lease(id INTEGER PRIMARY KEY, expires_at TEXT NOT NULL)",
  "CREATE TRIGGER lease_guard BEFORE UPDATE ON lease WHEN OLD.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') BEGIN SELECT RAISE(ABORT, 'lease live'); END",
  "CREATE VIEW live_leases AS SELECT id FROM lease WHERE expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')",
  "CREATE TABLE picks(id TEXT PRIMARY KEY, x INTEGER, ord INTEGER)",
];

/** Returns the error of the multi-row randomblob INSERT, if any (stock rqlite gives every row the same value). */
async function workload(db: RqliteD1Database): Promise<Error | undefined> {
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  await db.prepare("INSERT INTO src(x) VALUES (1),(2),(3),(4),(5),(6),(7),(8)").run();
  for (let i = 0; i < 20; i++) await db.prepare("INSERT INTO t(id) VALUES (?)").bind(i + 1).run();
  // parameterized 'now', ORDER BY RANDOM() and per-row randomblob in INSERT … SELECT
  await db.prepare("INSERT INTO t(id, at) VALUES (?, strftime(?, ?))").bind(100, "%Y-%m-%dT%H:%M:%fZ", "now").run();
  let picksError: Error | undefined;
  try {
    await db.prepare("INSERT INTO picks(id, x, ord) SELECT lower(hex(randomblob(16))), x, row_number() OVER () FROM (SELECT x FROM src ORDER BY RANDOM())").run();
  } catch (e) { picksError = e as Error; }
  // a lease that expires 50 ms from now, then an update racing that expiry on every node
  await db.prepare("INSERT INTO lease(id, expires_at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ','now','+0.05 seconds'))").run();
  for (let i = 0; i < 30; i++) {
    try { await db.prepare("UPDATE lease SET expires_at = expires_at WHERE id = 1").run(); } catch { /* live: RAISE on this node */ }
    await new Promise((r) => setTimeout(r, 3));
  }
  await db.prepare("INSERT INTO audit(id, t_id, at) SELECT 'v' || id, id, 'x' FROM live_leases").run();
  return picksError;
}

test("pinned clock: flagged constructs give identical rows on all 3 nodes, and per-row random values stay distinct", async () => {
  await resetCluster(PINNED);
  const db = new RqliteD1Database({ url: PINNED, pinClock: true });
  assert.equal(await workload(db), undefined);
  assert.deepEqual(await compareNodes(nodes(PINNED)), []);
  const picks = (await db.prepare("SELECT count(*) n, count(DISTINCT id) d FROM picks").first()) as { n: number; d: number };
  assert.equal(picks.d, picks.n, "randomblob in INSERT … SELECT must give each row its own value, as on D1");
  const t = (await db.prepare("SELECT count(DISTINCT r) d, count(*) n FROM t").first()) as { n: number; d: number };
  assert.equal(t.d, t.n);
  // Outside a pinned transaction the clock is live: a read returns the real time, not the last pin.
  const now = (await db.prepare("SELECT strftime('%s','now') * 1000 AS ms").first("ms")) as number;
  assert.ok(Math.abs(now - Date.now()) < 5_000);
});

test("without the pin (stock rqlite), the same workload diverges across nodes and multi-row randomblob collides", async () => {
  await resetCluster(PLAIN);
  const db = new RqliteD1Database({ url: PLAIN });
  assert.match(String(await workload(db)), /UNIQUE constraint failed: picks.id/);
  const diff = await compareNodes(nodes(PLAIN), 3);
  assert.ok(diff.length > 0, "expected divergence on stock rqlite");
  console.log(`stock rqlite: ${diff.length} tables differ: ${diff.map((d) => d.split(":")[0]).join(", ")}`);
});

// Opt-in (needs docker): a member that is down while writes happen replays the Raft log later, with a later
// wall clock. With the pin it must still end up identical. D1_RQLITE_REPLAY=<compose project of the pinned cluster>.
test("pinned clock: a member that replays the log later still converges", { skip: !process.env.D1_RQLITE_REPLAY }, async () => {
  const { execFileSync } = await import("node:child_process");
  const node3 = `${process.env.D1_RQLITE_REPLAY}-rq3-1`;
  await resetCluster(PINNED);
  const db = new RqliteD1Database({ url: PINNED, pinClock: true });
  execFileSync("docker", ["stop", node3]);
  try {
    assert.equal(await workload(db), undefined);
    await new Promise((r) => setTimeout(r, 3_000)); // the replaying node's clock is now well past the pinned times
  } finally { execFileSync("docker", ["start", node3]); }
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${nodes(PINNED)[2]}/readyz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 1_000)); }
  assert.deepEqual(await compareNodes(nodes(PINNED), 20), []);
});

// Review findings: the pin must end with its transaction, and an unpinned write must fail alike on every node.
test("pinned cluster: a pin does not leak into the next transaction, and unpinned random() writes are refused", async () => {
  await resetCluster(PINNED);
  const raw = async (stmts: unknown[][], q = "transaction&norwtime&norwrandom") =>
    (await (await fetch(`${PINNED}/db/request?${q}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(stmts) })).json()) as any;
  const key = "00".repeat(32);
  await raw([["CREATE TABLE k(id INTEGER PRIMARY KEY, at TEXT DEFAULT CURRENT_TIMESTAMP, r BLOB)"]]);
  // Pin to 1970, then write without a pin: the DEFAULT must not be 1970.
  const pinned = await raw([["SELECT rq_pin(0, ?)", key], ["INSERT INTO k(id) VALUES (1)"]]);
  assert.equal(pinned.results[0].values[0][0], 1);
  await raw([["INSERT INTO k(id) VALUES (2)"]]);
  const rows = (await (await fetch(`${PINNED}/db/query?level=linearizable&q=${encodeURIComponent("SELECT id, at FROM k ORDER BY id")}`)).json()) as any;
  assert.equal(rows.results[0].values[0][1], "1970-01-01 00:00:00");
  assert.notEqual(rows.results[0].values[1][1].slice(0, 4), "1970");
  // An unpinned random write errors (on every node), rather than writing per-node values.
  const r = await raw([["INSERT INTO k(id, r) VALUES (3, randomblob(8))"]]);
  assert.match(JSON.stringify(r.results), /rq_pin: randomblob\(\) in a write without rq_pin/);
  // A malformed key is refused.
  assert.match(JSON.stringify((await raw([["SELECT rq_pin(0, 'x')"], ["INSERT INTO k(id) VALUES (4)"]])).results), /64 hex digits/);
  await new Promise((res) => setTimeout(res, 500));
  for (const n of nodes(PINNED)) {
    const v = (await (await fetch(`${n}/db/query?level=none&q=${encodeURIComponent("SELECT count(*), rq_pin_version() FROM k")}`)).json()) as any;
    assert.deepEqual(v.results[0].values[0], [2, 2], n);
  }
});
