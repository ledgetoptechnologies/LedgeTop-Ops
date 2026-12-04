// Vitest setup for running an app suite on rqlite: every Miniflare D1 binding a test asks for
// (getD1Database) is served by the rqlite adapter instead. Wired by suites/vitest.rqlite.config.mts.
import { afterAll, vi } from "vitest";

// Mock the app's own copy by path: a bare "miniflare" would resolve from this folder, not the app's node_modules.
vi.mock(import.meta.env.D1_RQLITE_MINIFLARE ?? `${process.cwd()}/node_modules/miniflare/dist/src/index.js`, async (importOriginal) => {
  const mod = await importOriginal<typeof import("miniflare")>();
  const { allocate, release, isEvicted } = await import("./rqlite-pool.ts");

  // Database id the test configured for a binding: d1Databases may be an array of names or a name->id map,
  // at the top level or per worker.
  function databaseId(opts: any, binding: string, workerName?: string): string {
    const workers = [opts, ...(opts?.workers ?? [])];
    for (const w of workerName ? workers.filter((x) => x?.name === workerName) : workers) {
      const d = w?.d1Databases;
      if (Array.isArray(d) && d.includes(binding)) return binding;
      if (d && !Array.isArray(d) && binding in d) { const v = d[binding]; return typeof v === "string" ? v : v?.id ?? binding; }
    }
    return binding;
  }

  class Miniflare extends mod.Miniflare {
    readonly #opts: any;
    readonly #dbs = new Map<string, Promise<unknown>>();
    constructor(opts: any) { super(opts); this.#opts = opts; }
    // Same signature as Miniflare's; the adapter is structurally a D1Database.
    async getD1Database(binding: string, workerName?: string): Promise<any> {
      const cached = await this.#dbs.get(binding);
      if (cached && !isEvicted(cached as any)) return cached;
      const persist = this.#opts?.d1Persist;
      const db = allocate(this, persist ? `${persist}|${databaseId(this.#opts, binding, workerName)}` : undefined);
      this.#dbs.set(binding, db);
      return db;
    }
    async dispose(): Promise<void> { release(this); return super.dispose(); }
  }
  return { ...mod, Miniflare };
});

// D1_RQLITE_COMPARE=<file>: after each test file, compare all 3 nodes of every cluster it used and append one JSON
// line per file to <file>. Logged rather than thrown, so suite results and node divergence are reported separately.
afterAll(async ({}, suite) => {
  const log = process.env.D1_RQLITE_COMPARE;
  if (!log) return;
  const { allocatedDatabases, nodeUrls, takeFileStats } = await import("./rqlite-pool.ts");
  const { compareNodes } = await import("./compare-nodes.ts");
  const { appendFileSync } = await import("node:fs");
  const { diverged: diff, allocations } = takeFileStats();
  for (const db of allocatedDatabases()) diff.push(...await compareNodes(nodeUrls(db), 5));
  // allocations 0: the file never used the adapter (its D1 stayed on Miniflare, e.g. only inside a Worker).
  appendFileSync(log, JSON.stringify({ file: (suite as any)?.file?.filepath ?? (suite as any)?.filepath ?? "?", allocations, diverged: diff.map((d) => d.slice(0, 600)) }) + "\n");
}, 600_000);
