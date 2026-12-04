// Pool of local 3-node rqlite clusters for the app suites (scripts/clusters.sh). Each D1 binding a test asks
// for gets a whole cluster, emptied first, because rqlite serves one database per cluster.
import { RqliteD1Database } from "../src/d1-rqlite.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareNodes } from "./compare-nodes.ts";

export const CLUSTER_URLS = (process.env.D1_RQLITE_URLS || "http://127.0.0.1:5001,http://127.0.0.1:5101,http://127.0.0.1:5201,http://127.0.0.1:5301").split(",");
const NODE_PORT_STEP = 10; // node n of a cluster listens on base + n*10
// Tests stub global fetch (vi.stubGlobal) for their own outbound calls; the pool must keep talking to rqlite.
const realFetch = globalThis.fetch.bind(globalThis);

interface Slot { url: string; owner: object | null; persistKey?: string; db?: RqliteD1Database; seq?: number; ready?: Promise<void> }
const evicted = new WeakSet<RqliteD1Database>();
let seq = 0;
const slots: Slot[] = CLUSTER_URLS.map((url) => ({ url, owner: null }));

let emptyDb: Uint8Array | undefined;
/** A valid SQLite file with no schema objects (rollback journal, as /db/load requires). */
function emptyDatabase(): Uint8Array {
  if (!emptyDb) {
    const path = join(mkdtempSync(join(tmpdir(), "d1rq-")), "empty.sqlite");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode=DELETE; CREATE TABLE x(a); DROP TABLE x;");
    db.close();
    emptyDb = readFileSync(path);
  }
  return emptyDb;
}

/** Replaces the cluster's database with an empty one through Raft (/db/load), so every node starts fresh:
 * no sqlite_sequence, no connection state left over from the previous test. */
export async function resetCluster(url: string): Promise<void> {
  const res = await realFetch(`${url}/db/load`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: emptyDatabase() });
  if (!res.ok) throw new Error(`rqlite ${url}/db/load: HTTP ${res.status} ${await res.text()}`);
}

/** A D1 database on a free cluster, claimed synchronously (a Miniflare constructor needs its URL). `ready` settles once
 * the cluster is empty; nothing may use the database before. A persisted database (d1Persist) keeps its cluster and
 * data within one test file. */
export function allocate(owner: object, persistKey?: string): { db: RqliteD1Database; url: string; ready: Promise<void> } {
  let slot = persistKey ? slots.find((s) => s.persistKey === persistKey && !s.owner) : undefined;
  if (slot) { slot.owner = owner; return { db: slot.db!, url: slot.url, ready: slot.ready! }; }
  slot = slots.find((s) => !s.owner && !s.persistKey) ?? slots.find((s) => !s.owner);
  // A test file that opens a new binding per test on one long-lived Miniflare: recycle that owner's oldest binding.
  // The evicted binding then fails every call (see fetch below) instead of reading another test's data.
  if (!slot) slot = slots.filter((s) => s.owner === owner && !s.persistKey).sort((a, b) => a.seq! - b.seq!)[0];
  if (!slot) throw new Error(`d1-rqlite pool exhausted: ${slots.length} clusters all in use (raise D1_RQLITE_URLS)`);
  const previous = slot.db, before = slot.ready ?? Promise.resolve();
  if (previous) evicted.add(previous);
  slot.owner = owner;
  slot.persistKey = persistKey;
  slot.seq = seq++;
  allocations++;
  const db: RqliteD1Database = new RqliteD1Database({
    url: slot.url, pinClock: process.env.D1_RQLITE_PIN !== "0", // pinned by default; D1_RQLITE_PIN=0 for a stock cluster
    fetch: (u, i) => (evicted.has(db) ? Promise.reject(new Error("d1-rqlite pool: this binding was evicted (pool full)")) : realFetch(u, i)),
  });
  slot.db = db;
  const url = slot.url;
  // Compare the slot's nodes before wiping it, so a file that reuses a cluster is checked for every use.
  slot.ready = before.catch(() => {}).then(async () => {
    if (previous) diverged.push(...await compareNodes(nodesOf(url), 5));
    await resetCluster(url);
  });
  return { db, url, ready: slot.ready };
}

/** Divergence found at reuse, and the number of allocations, since the last call (one test file). */
let diverged: string[] = [], allocations = 0;
export function takeFileStats(): { diverged: string[]; allocations: number } {
  const r = { diverged, allocations }; diverged = []; allocations = 0; return r;
}

export function isEvicted(db: RqliteD1Database): boolean { return evicted.has(db); }

export function release(owner: object): void {
  for (const s of slots) if (s.owner === owner) s.owner = null;
}

/** URLs of the three nodes of the cluster a database was allocated on (for per-node comparison). */
export function nodeUrls(db: RqliteD1Database): string[] {
  const s = slots.find((x) => x.db === db);
  return s ? nodesOf(s.url) : [];
}
function nodesOf(url: string): string[] {
  const u = new URL(url), base = Number(u.port);
  return [0, 1, 2].map((n) => `${u.protocol}//${u.hostname}:${base + n * NODE_PORT_STEP}`);
}

export function allocatedDatabases(): RqliteD1Database[] { return slots.flatMap((s) => (s.db ? [s.db] : [])); }
