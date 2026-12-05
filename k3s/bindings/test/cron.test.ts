import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CRON_MANIFEST, CronScheduler, parseCron } from "../src/cron.ts";
import { memoryState, manualClock } from "./sqlite-state.ts";

const repo = (p: string) => JSON.parse(readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8"));
const crons = (worker: keyof typeof CRON_MANIFEST) => CRON_MANIFEST[worker].map((c) => c.cron);
const minutes = (expr: string) => { const s = parseCron(expr); return Array.from({ length: 60 }, (_, m) => m).filter((m) => s.matches(new Date(Date.UTC(2026, 0, 1, 3, m)))); };

test("manifest equals the installed production Ops schedules (10) and differs from wrangler.jsonc only by 6-51/15", () => {
  for (const profile of ["scripts/production-deploy-profile.json", "scripts/production-deploy-profile-v5.json"]) {
    const text = readFileSync(new URL(`../../../${profile}`, import.meta.url), "utf8");
    for (const c of crons("ledgetop-ops")) assert.ok(text.includes(`"${c}"`), `${profile} installs ${c}`);
  }
  const wranglerOps = repo("apps/operations/wrangler.jsonc").triggers.crons;
  assert.equal(crons("ledgetop-ops").length, 10);
  assert.deepEqual(crons("ledgetop-ops").filter((c) => !wranglerOps.includes(c)), ["6-51/15 * * * *"]);
  assert.deepEqual(wranglerOps.filter((c: string) => !crons("ledgetop-ops").includes(c)), []);
  assert.deepEqual(crons("ledgetop-clients"), repo("apps/client/wrangler.jsonc").triggers.crons);
  assert.deepEqual(crons("ledgetop-ops-sync"), repo("apps/ops-sync/wrangler.jsonc").triggers.crons);
});

test("manifest crons match the Worker's own dispatch constants", () => {
  const source = readFileSync(new URL("../../../apps/operations/src/worker/index.ts", import.meta.url), "utf8")
    + readFileSync(new URL("../../../apps/operations/src/worker/scheduled-crons.ts", import.meta.url), "utf8");
  for (const c of crons("ledgetop-ops")) if (!["11-56/15 * * * *", "13-58/15 * * * *"].includes(c)) assert.ok(source.includes(`"${c}"`), c);
});

test("parser: firing minutes of the installed expressions; no two Ops crons share a firing set", () => {
  assert.deepEqual(minutes("6-51/15 * * * *"), [6, 21, 36, 51]);
  assert.deepEqual(minutes("2-57/5 * * * *"), [2, 7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57]);
  assert.deepEqual(minutes("17 * * * *"), [17]);
  assert.deepEqual(minutes("*/15 * * * *"), [0, 15, 30, 45]);
  assert.deepEqual(minutes("5/20 * * * *"), [5, 25, 45]);
  const sets = crons("ledgetop-ops").map((c) => minutes(c).join(","));
  assert.equal(new Set(sets).size, sets.length);
  assert.ok(parseCron("0 8 * * 1-5").matches(new Date(Date.UTC(2026, 11, 4, 8, 0))), "Friday 08:00");
  assert.throws(() => parseCron("0 0 1 * 1"));
  assert.throws(() => parseCron("61 * * * *"));
});

function scheduler(db: any, holder: string, clock: any, runs: any[], notBefore = Date.UTC(2026, 11, 4, 12, 0, 0)) {
  return new CronScheduler({
    db, worker: "ledgetop-ops", crons: ["*/5 * * * *", "17 * * * *"], env: {}, holder, clock, leaseMs: 30_000, notBefore,
    handler: async (controller: any) => { runs.push({ holder, cron: controller.cron, at: new Date(controller.scheduledTime).toISOString().slice(11, 16) }); },
  });
}

test("three replicas tick together: each slot fires exactly once", async () => {
  const db = await memoryState(); const clock = manualClock(Date.UTC(2026, 11, 4, 12, 0, 0));
  const runs: any[] = [];
  const replicas = ["a", "b", "c"].map((h) => scheduler(db, h, clock, runs));
  for (let i = 0; i <= 20; i++) { await Promise.all(replicas.map((r) => r.tick())); clock.advance(15_000); }
  await Promise.all(replicas.map((r) => r.drain()));
  assert.deepEqual(runs.map((r) => `${r.cron}@${r.at}`), ["*/5 * * * *@12:00", "*/5 * * * *@12:05"]);
  assert.equal(new Set(runs.map((r) => r.holder)).size, 1, "only the lease holder fires");
});

test("leader dies: a survivor takes the lease and runs the missed slot once, late; the old leader is fenced", async () => {
  const db = await memoryState(); const clock = manualClock(Date.UTC(2026, 11, 4, 12, 14, 30));
  const runs: any[] = [];
  const a = scheduler(db, "a", clock, runs), b = scheduler(db, "b", clock, runs);
  await a.tick(); await b.tick();
  clock.advance(60_000); // 12:15:30 -- a is dead, so no ticks; 12:17 passes too
  clock.advance(150_000); // 12:18:00, lease long expired
  await b.tick();
  assert.deepEqual(runs.map((r) => `${r.holder}:${r.at}`), ["a:12:10", "b:12:15", "b:12:17"]);
  await a.tick(); // a comes back: lease is b's, nothing fires
  assert.equal(runs.length, 3);
  await Promise.all([a.drain(), b.drain()]);
});

test("cutover: a slot before notBefore (already run on Cloudflare) never fires", async () => {
  const db = await memoryState(); const clock = manualClock(Date.UTC(2026, 11, 4, 12, 17, 40));
  const runs: any[] = [];
  const s = scheduler(db, "a", clock, runs, clock()); // triggers removed at 12:17:40, after Cloudflare ran :15 and :17
  await s.tick(); clock.set(Date.UTC(2026, 11, 4, 12, 20, 5)); await s.tick(); await s.drain();
  assert.deepEqual(runs.map((r) => r.at), ["12:20"]);
});

test("a failed outcome write is logged, not fatal", async () => {
  const db = await memoryState(); const clock = manualClock(Date.UTC(2026, 11, 4, 12, 0, 0));
  const s = new CronScheduler({ db, worker: "w", crons: ["* * * * *"], env: {}, holder: "a", clock, notBefore: 0,
    handler: async () => { (db as any).prepare = () => { throw new Error("rqlite leader change"); }; } });
  await s.tick();
  await s.drain().catch(() => {}); // release also fails here; the replica must survive
  await new Promise((r) => setTimeout(r, 10)); // an unhandled rejection would fail the test run
});

test("slots older than the catch-up window are skipped, not replayed", async () => {
  const db = await memoryState(); const clock = manualClock(Date.UTC(2026, 11, 4, 12, 0, 0));
  const runs: any[] = [];
  const s = new CronScheduler({ db, worker: "w", crons: ["17 * * * *"], env: {}, holder: "a", clock, catchUpMs: 10 * 60_000, notBefore: 0,
    handler: async (c: any) => { runs.push(c.scheduledTime); } });
  clock.set(Date.UTC(2026, 11, 4, 12, 40)); await s.tick();
  assert.equal(runs.length, 0);
  await s.drain();
});

test("a failing handler is recorded and waitUntil work is awaited", async () => {
  const db = await memoryState(); const clock = manualClock(Date.UTC(2026, 11, 4, 12, 0, 0));
  let background = false;
  const s = new CronScheduler({ db, worker: "w", crons: ["* * * * *"], env: {}, holder: "a", clock,
    handler: async (_c: any, _e: any, ctx: any) => { ctx.waitUntil(new Promise<void>((r) => setTimeout(() => { background = true; r(); }, 5))); throw new Error("x"); } });
  await s.tick(); await s.drain();
  assert.equal(background, true);
  assert.equal((await db.prepare("SELECT state FROM k3s_cron_runs").first<{ state: string }>())?.state, "failed");
});
