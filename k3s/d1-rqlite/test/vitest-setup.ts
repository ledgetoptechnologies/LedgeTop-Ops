// Vitest setup for running an app suite on rqlite. Every D1 binding a Miniflare instance declares is served by the
// rqlite adapter, both inside the Workers (a wrapped binding onto a "__d1rq" worker running the adapter in workerd)
// and from the test itself (getD1Database). Pinned (rq_pin) unless D1_RQLITE_PIN=0. Wired by
// suites/vitest.rqlite.config.mts.
import { afterAll, vi } from "vitest";

// Mock the app's own copy by path: a bare "miniflare" would resolve from this folder, not the app's node_modules.
vi.mock(import.meta.env.D1_RQLITE_MINIFLARE ?? `${process.cwd()}/node_modules/miniflare/dist/src/index.js`, async (importOriginal) => {
  const mod = await importOriginal<typeof import("miniflare")>();
  const { allocate, release } = await import("./rqlite-pool.ts");
  const { readFileSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const esbuild = createRequire(`${process.cwd()}/package.json`)("esbuild");
  const PIN = process.env.D1_RQLITE_PIN === "0" ? "0" : "1";
  // The adapter as one ES module for workerd, plus a default export wrappedBindings calls with the inner bindings.
  const shim = esbuild.transformSync(readFileSync(new URL("../src/d1-rqlite.ts", import.meta.url), "utf8"), { loader: "ts", format: "esm" }).code +
    '\nexport default function (env) { return new RqliteD1Database({ url: env.URL, pinClock: env.PIN === "1" }); }\n';

  // Options Miniflare takes only at the top level; everything else belongs to a worker.
  const SHARED = new Set(["rootPath", "host", "port", "https", "httpsKey", "httpsKeyPath", "httpsCert", "httpsCertPath", "inspectorPort",
    "inspectorHost", "verbose", "log", "handleRuntimeStdio", "handleStructuredLogs", "unsafeHandleRuntimeRestart", "handleUncaughtError",
    "upstream", "cf", "liveReload", "unsafeDevRegistryPath", "unsafeHandleDevRegistryUpdate", "unsafeProxySharedSecret",
    "unsafeModuleFallbackService", "unsafeStickyBlobs", "unsafeTriggerHandlers", "unsafeRuntimeEnv", "unsafeLocalExplorer",
    "unsafeObservability", "unsafeInspectDurableObjects", "logRequests", "defaultPersistRoot", "defaultProjectTmpPath",
    "stripDisablePrettyError", "structuredWorkerdLogs", "telemetry", "publicUrl", "cachePersist", "d1Persist", "durableObjectsPersist",
    "kvPersist", "r2Persist", "workflowsPersist", "secretsStorePersist", "analyticsEngineDatasetsPersist", "imagesPersist",
    "streamPersist", "helloWorldPersist"]);

  type Db = ReturnType<typeof allocate>;
  /** Rewrites every worker's d1Databases into wrapped bindings onto one cluster per database id. */
  function rewrite(opts: any, owner: object): { opts: any; byBinding: Map<string, Db>; all: Db[] } {
    let top: any = {}, workers: any[];
    if (Array.isArray(opts?.workers)) { top = { ...opts }; delete top.workers; workers = opts.workers.map((w: any) => ({ ...w })); }
    else {
      const w: any = {};
      for (const [k, v] of Object.entries(opts ?? {})) (SHARED.has(k) ? top : w)[k] = v;
      workers = [w];
    }
    const byId = new Map<string, Db>(), byBinding = new Map<string, Db>();
    for (const w of workers) {
      const d = w.d1Databases;
      if (!d) continue;
      const entries: [string, string][] = Array.isArray(d) ? d.map((b: string) => [b, b])
        : Object.entries(d).map(([b, v]: [string, any]) => [b, typeof v === "string" ? v : v?.id ?? b]);
      w.wrappedBindings = { ...w.wrappedBindings };
      for (const [binding, id] of entries) {
        let db = byId.get(id);
        if (!db) byId.set(id, (db = allocate(owner, top.d1Persist ? `${top.d1Persist}|${id}` : undefined)));
        byBinding.set(`${w.name ?? ""}|${binding}`, db);
        if (!byBinding.has(binding)) byBinding.set(binding, db); // no workerName: the first worker's, as Miniflare does
        w.wrappedBindings[binding] = { scriptName: "__d1rq", bindings: { URL: db.url, PIN } };
      }
      delete w.d1Databases;
    }
    if (byId.size) workers.push({ name: "__d1rq", modules: [{ type: "ESModule", path: "index.mjs", contents: shim }] });
    return { opts: { ...top, workers }, byBinding, all: [...byId.values()] };
  }

  class Miniflare extends mod.Miniflare {
    private _d1: ReturnType<typeof rewrite>;
    private _owner: object;
    constructor(opts: any) {
      const owner = {}, r = rewrite(opts, owner);
      super(r.opts);
      this._d1 = r; this._owner = owner;
    }
    private _ready() { return Promise.all(this._d1.all.map((d) => d.ready)); }
    // Same signature as Miniflare's; the adapter is structurally a D1Database.
    async getD1Database(binding: string, workerName?: string): Promise<any> {
      const d = this._d1.byBinding.get(workerName === undefined ? binding : `${workerName}|${binding}`);
      if (!d) throw new Error(`d1-rqlite: no D1 binding ${binding} declared`);
      await d.ready;
      return d.db;
    }
    async dispatchFetch(...a: any[]): Promise<any> { await this._ready(); return (super.dispatchFetch as any)(...a); }
    async getWorker(...a: any[]): Promise<any> { await this._ready(); return (super.getWorker as any)(...a); }
    async getBindings(...a: any[]): Promise<any> { await this._ready(); return (super.getBindings as any)(...a); }
    async dispose(): Promise<void> { release(this._owner); return super.dispose(); }
  }
  return { ...mod, Miniflare };
});

// After each test file, compare all 3 nodes of every cluster it used. Any divergence fails the file (pinned runs);
// D1_RQLITE_COMPARE=<file> also appends one JSON line per file to <file>.
afterAll(async ({}, suite) => {
  const { allocatedDatabases, nodeUrls, takeFileStats } = await import("./rqlite-pool.ts");
  const { compareNodes } = await import("./compare-nodes.ts");
  const { diverged: diff, allocations } = takeFileStats();
  for (const db of allocatedDatabases()) diff.push(...await compareNodes(nodeUrls(db), 5));
  const log = process.env.D1_RQLITE_COMPARE;
  if (log) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(log, JSON.stringify({ file: (suite as any)?.file?.filepath ?? (suite as any)?.filepath ?? "?", allocations, diverged: diff.map((d) => d.slice(0, 600)) }) + "\n");
  }
  if (diff.length && process.env.D1_RQLITE_PIN !== "0") throw new Error(`d1-rqlite: rqlite nodes diverged:\n${diff.slice(0, 5).join("\n")}`);
}, 600_000);
