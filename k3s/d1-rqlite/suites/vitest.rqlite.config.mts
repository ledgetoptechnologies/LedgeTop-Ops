// Runs an app's own vitest suite with every Miniflare D1 binding served by rqlite.
// From an app folder:  npx vitest run --config ../../k3s/d1-rqlite/suites/vitest.rqlite.config.mts
// Env: D1_RQLITE_URLS (cluster base URLs), D1_RQLITE_PIN=0 for a stock cluster (pinned by default), D1_RQLITE_COMPARE=<file> (per-file node comparison log).
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const app = process.cwd();
const base = (await import(pathToFileURL(resolve(app, "vitest.config.ts")).href)).default;

export default {
  ...base,
  root: app,
  test: {
    ...base.test,
    setupFiles: [resolve(import.meta.dirname, "../test/vitest-setup.ts")],
    fileParallelism: false, // the cluster pool is shared
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
};
