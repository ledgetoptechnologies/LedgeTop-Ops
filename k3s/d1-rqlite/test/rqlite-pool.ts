// Pool of local 3-node rqlite clusters for the app suites (scripts/clusters.sh). Each D1 database a test declares gets
// a whole cluster, emptied first, because rqlite serves one database per cluster. A cluster is claimed lazily, on the
// database's first request, so a file may declare more databases than there are clusters if it uses few at once.
import { RqliteD1Database } from "../src/d1-rqlite.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareNodes } from "./compare-nodes.ts";
import { request as httpRequest } from "node:http";

export const CLUSTER_URLS = (process.env.D1_RQLITE_URLS || "http://127.0.0.1:5001,http://127.0.0.1:5101,http://127.0.0.1:5201,http://127.0.0.1:5301").split(",");
const NODE_PORT_STEP = 10; // node n of a cluster listens on base + n*10
// Tests stub global fetch (vi.stubGlobal) and fake timers (vi.useFakeTimers); the pool must keep talking to rqlite.
// Node's fetch (undici) reads the global timers and stalls under fake ones (lifecycle-readiness: a request to a second
// cluster never returned), so the pool uses node:http, whose timers are internal.
function httpFetch(url: string, init: { method: string; headers: Record<string, string>; body?: ArrayBuffer | Uint8Array; signal?: AbortSignal | null }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: init.method, headers: init.headers, signal: init.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 502, statusText: res.statusMessage, headers: { "content-type": String(res.headers["content-type"] ?? "application/json") } })));
    });
    req.on("error", reject);
    req.end(init.body ? Buffer.from(init.body instanceof Uint8Array ? init.body : new Uint8Array(init.body)) : undefined);
  });
}
// test/pool.test.ts injects a captured fetch here (no rqlite).
const realFetch: typeof httpFetch = (globalThis as { __d1rqPoolFetch?: typeof httpFetch }).__d1rqPoolFetch ?? httpFetch;

// busy: requests forwarding (or waiting for the reset) on this slot; resetting: its compare + /db/load is running.
// A slot is wiped only when idle, so a reset never lands under a request still in flight.
interface Slot { url: string; owner: object | null; persistKey?: string; key?: string; seq?: number; ready?: Promise<void>; busy: number; resetting?: boolean }
interface Entry { owner: object; persistKey?: string; slot?: Slot; evicted?: boolean }
const entries = new Map<string, Entry>();
let seq = 0, nextKey = 0;
const slots: Slot[] = CLUSTER_URLS.map((url) => ({ url, owner: null, busy: 0 }));
const idle = (s: Slot) => s.busy === 0 && !s.resetting;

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

/** Declares a D1 database without claiming a cluster. Its requests (from Node, and from workerd through the shim's
 * POOL service binding) go to poolFetch with the URL http://d1rq-pool/<key>/..., which claims a cluster on first use.
 * A persisted database (d1Persist) keeps its cluster and data within one test file. */
// Suite runs only: the 2 s production attempt timeout (kept for failover, see scripts/failover.mjs) misreads a member
// on a saturated test PC as not ready (its 1 s /readyz probe times out too), fencing healthy writes.
export const SUITE_ATTEMPT_MS = 10_000;

export function allocate(owner: object, persistKey?: string): { db: RqliteD1Database; key: string } {
  const key = `k${nextKey++}`;
  entries.set(key, { owner, persistKey });
  const db = new RqliteD1Database({ url: `http://d1rq-pool/${key}`, pinClock: process.env.D1_RQLITE_PIN !== "0", attemptTimeoutMs: SUITE_ATTEMPT_MS, // D1_RQLITE_PIN=0: stock cluster
    fetch: (u, i) => poolFetch(new Request(u, i)) });
  return { db, key };
}

/** The database's cluster, claimed and emptied on first use (synchronously, so concurrent first requests share it). */
async function claim(key: string): Promise<Slot> {
  const e = entries.get(key);
  if (!e) throw new Error(`d1-rqlite pool: unknown database ${key}`);
  if (!e.slot) {
    let slot = e.persistKey ? slots.find((s) => s.persistKey === e.persistKey && !s.owner) : undefined;
    const kept = !!slot;
    slot ??= slots.find((s) => !s.owner && !s.persistKey && idle(s)) ?? slots.find((s) => !s.owner && idle(s));
    // A file that opens a new database per test on one long-lived Miniflare: recycle that owner's least recently
    // claimed cluster. The evicted database then fails every call instead of reading another test's data.
    // Never a slot that is forwarding or resetting: that request would finish on a wiped cluster.
    slot ??= slots.filter((s) => s.owner === e.owner && !s.persistKey && idle(s)).sort((a, b) => a.seq! - b.seq!)[0];
    if (!slot) throw new Error(`d1-rqlite pool exhausted: ${slots.length} clusters all owned, forwarding or resetting (raise D1_RQLITE_URLS)`);
    const previous = slot.key, before = slot.ready ?? Promise.resolve(), url = slot.url;
    if (previous && previous !== key) entries.get(previous)!.evicted = true;
    Object.assign(slot, { owner: e.owner, persistKey: e.persistKey, key, seq: seq++ });
    e.slot = slot;
    if (!kept) {
      allocations++;
      // Compare the slot's nodes before wiping it, so a file that reuses a cluster is checked for every use.
      slot.resetting = true;
      slot.ready = before.catch(() => {}).then(async () => {
        if (previous) diverged.push(...await compareNodes(nodesOf(url), 5));
        await resetCluster(url);
      }).finally(() => { slot!.resetting = false; });
    }
  }
  if (e.evicted) throw new Error("d1-rqlite pool: this binding was evicted (pool full)");
  const slot = e.slot;
  slot.busy++; // before any await: the caller releases it once the response is fully read
  try { await slot.ready; } catch (err) { slot.busy--; throw err; }
  return slot;
}

/** Forwards a request for http://d1rq-pool/<key>/<path> to that database's cluster. */
export async function poolFetch(req: Request): Promise<Response> {
  const u = new URL(req.url), [, key, ...path] = u.pathname.split("/");
  const slot = await claim(key);
  try {
    const res = await realFetch(`${slot.url}/${path.join("/")}${u.search}`, { method: req.method, headers: { "content-type": req.headers.get("content-type") ?? "application/json" }, // body re-buffered: undici sets the length
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(), signal: req.signal });
    // Read the body while the slot is still held, so a reset cannot start under it.
    return new Response(await res.arrayBuffer(), { status: res.status, statusText: res.statusText, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
  } finally { slot.busy--; }
}

/** Divergence found at reuse, and the number of allocations, since the last call (one test file). */
let diverged: string[] = [], allocations = 0;
export function takeFileStats(): { diverged: string[]; allocations: number } {
  const r = { diverged, allocations }; diverged = []; allocations = 0; return r;
}

export function release(owner: object): void {
  for (const s of slots) if (s.owner === owner) s.owner = null;
}

function nodesOf(url: string): string[] {
  const u = new URL(url), base = Number(u.port);
  return [0, 1, 2].map((n) => `${u.protocol}//${u.hostname}:${base + n * NODE_PORT_STEP}`);
}

/** Node URLs of every cluster a database has used (for per-node comparison). */
export function usedClusterNodes(): string[][] { return slots.filter((s) => s.key).map((s) => nodesOf(s.url)); }
