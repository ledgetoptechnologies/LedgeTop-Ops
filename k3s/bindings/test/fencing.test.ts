// Regressions for Hermes' PR #900 review (agent-bus reviews/k3s-system/bc-source-assist-20261204.md):
// lease expiry, durable attempts, abandoned cron slots, scanner fencing and waitUntil.
import test from "node:test";
import assert from "node:assert/strict";
import { SqlQueue, deliverBatch } from "../src/queue.ts";
import { WorkflowBinding, WorkflowRunner } from "../src/workflow.ts";
import { CronScheduler } from "../src/cron.ts";
import { ObjectEventLog, BucketScanner } from "../src/object-events.ts";
import { startBindingsHost } from "../src/host.ts";
import { memoryState, manualClock } from "./sqlite-state.ts";

const count = async (db: any, table: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first())?.n;

test("queue: a settle after the lease expired changes nothing, even before anyone re-pulls", async () => {
  const db = await memoryState(); const clock = manualClock();
  const queue = new SqlQueue(db, "jobs", clock, { queue: "jobs", maxBatchSize: 10, maxRetries: 3 });
  await queue.send({ n: 1 });
  const leased = await queue.pull(10, 30_000);
  clock.advance(30_000); // expired, not yet reclaimed
  await queue.settle(leased, []);
  assert.equal(await count(db, "k3s_queue_messages"), 1, "late ack deleted nothing");
  await queue.settle([], [{ message: leased[0], delaySeconds: 600 }]);
  assert.equal((await queue.pull(10, 30_000)).length, 1, "late retry did not push the message out");
});

test("queue: an explicit ack() is durable at once, before the batch finishes", async () => {
  const db = await memoryState(); const clock = manualClock();
  const config = { queue: "jobs", maxBatchSize: 10, maxRetries: 3, visibilityMs: 30_000 };
  const queue = new SqlQueue(db, "jobs", clock, config);
  await queue.sendBatch([{ body: "a" }, { body: "b" }]);
  let acked!: () => void;
  const ackedOne = new Promise<void>((r) => { acked = r; });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const run = deliverBatch(queue, config, async (batch: any) => { batch.messages[0].ack(); acked(); await gate; });
  await ackedOne;
  for (let i = 0; i < 100 && await count(db, "k3s_queue_messages") !== 1; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(await count(db, "k3s_queue_messages"), 1, "acked message gone while the batch still runs");
  release(); await run;
  assert.equal(await count(db, "k3s_queue_messages"), 0);
});

test("queue: a long handler keeps its lease (no second delivery while it runs)", async () => {
  const db = await memoryState(); const clock = manualClock();
  const config = { queue: "jobs", maxBatchSize: 1, maxRetries: 3, visibilityMs: 3000 };
  const queue = new SqlQueue(db, "jobs", clock, config);
  await queue.send("slow");
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const run = deliverBatch(queue, config, async () => { await gate; });
  clock.advance(2000); // most of the visibility window passes; the renewal (every 1 s, real time) extends it
  await new Promise((r) => setTimeout(r, 1100));
  clock.advance(2000);
  assert.equal(await deliverBatch(queue, config, async () => { throw new Error("second delivery"); }), 0);
  release(); await run;
  assert.equal(await count(db, "k3s_queue_messages"), 0);
});

test("workflow: a runner whose lease expired starts no step callback; lost attempts count toward the limit", async () => {
  const db = await memoryState(); const clock = manualClock();
  const binding = new WorkflowBinding(db, "ltds-r2-crud", clock);
  await binding.create({ id: "w" });
  let calls = 0;
  let pause!: () => void;
  const paused = new Promise<void>((r) => { pause = r; });
  let resume!: () => void;
  const resumed = new Promise<void>((r) => { resume = r; });
  class Flow { constructor(_: any, __: any) {}
    async run(_: any, step: any) {
      await step.do("prep", async () => { pause(); await resumed; return 1; }); // the pod stalls here
      return step.do("send", { retries: { limit: 1, delay: 0 } }, async () => { calls++; return "sent"; });
    } }
  const stale = new WorkflowRunner(binding, Flow, {}, { leaseMs: 30_000 }).runOnce();
  await paused;
  clock.advance(31_000); // lease expired, nobody reclaimed it yet
  resume(); await stale;
  assert.equal(calls, 0, "no effect from an expired runner");
  const attempt = await db.prepare("SELECT state, attempts FROM k3s_workflow_steps WHERE step_key = 'send#1'").first();
  assert.equal(attempt, null, "nothing journaled either");

  // A pod dies inside "send" twice: both attempts were recorded before the callback ran, so the limit holds.
  await db.prepare("INSERT INTO k3s_workflow_steps (workflow, instance_id, step_key, state, result, attempts, wake_at) VALUES ('ltds-r2-crud', 'w', 'send#1', 'running', NULL, 2, NULL)").run();
  await db.prepare("UPDATE k3s_workflow_steps SET state = 'done', result = '{\"v\":1}' WHERE step_key = 'prep#1'").run();
  await new WorkflowRunner(binding, Flow, {}, { leaseMs: 30_000 }).runOnce();
  assert.equal(calls, 0, "no third attempt past retries.limit + 1");
  assert.equal((await (await binding.get("w")).status()).status, "errored");
});

test("cron: a slot abandoned by a dead leader is reclaimed once by the next leader", async () => {
  const db = await memoryState(); const clock = manualClock(Date.UTC(2026, 11, 4, 12, 0, 0));
  const runs: string[] = [];
  const start = clock();
  const make = (holder: string, handler: () => Promise<void>) => new CronScheduler({
    db, worker: "ledgetop-ops", crons: ["0 12 * * *"], env: {}, holder, clock, leaseMs: 30_000, notBefore: start, handler,
  });
  const a = make("a", () => new Promise<void>(() => { runs.push("a"); })); // dies mid-run: never finishes
  await a.tick();
  clock.advance(31_000);
  const b = make("b", async () => { runs.push("b"); });
  await b.tick(); await b.drain();
  const c = make("c", async () => { runs.push("c"); });
  clock.advance(31_000); // b released on drain; c leads now, but b recorded an outcome
  await c.tick(); await c.drain();
  assert.deepEqual(runs, ["a", "b"]);
  assert.deepEqual({ ...await db.prepare("SELECT holder, state, attempts FROM k3s_cron_runs").first() }, { holder: "b", state: "done", attempts: 2 });
});

test("scanner: a scanner that lost its lease mid-page announces and indexes nothing", async () => {
  const db = await memoryState(); const clock = manualClock();
  const queue = new SqlQueue(db, "ltds-file-events", clock, { queue: "ltds-file-events", maxBatchSize: 25, maxRetries: 5 });
  const log = new ObjectEventLog(db, queue, clock);
  const objects = [{ key: "new.jpg", etag: "e1", size: 1, uploaded: new Date(clock()) }];
  let stall: (() => Promise<void>) | null = null;
  const source = { async list() { if (stall) await stall(); return { objects, truncated: false }; } };
  const old = new BucketScanner({ db, bucket: "b", source, events: log, holder: "old", clock, leaseMs: 30_000 });
  await old.init({ since: clock() - 1000 });
  let resume!: () => void;
  stall = () => { stall = null; return new Promise<void>((r) => { resume = r; }); };
  const stale = old.tick(); // lists, then stalls (GC pause, partition)
  await new Promise((r) => setTimeout(r, 10));
  clock.advance(31_000);
  const fresh = new BucketScanner({ db, bucket: "b", source: { async list() { return { objects: [], truncated: false }; } }, events: log, holder: "new", clock, leaseMs: 30_000 });
  await fresh.tick(); // takes the lease
  resume(); await stale;
  assert.equal(await count(db, "k3s_queue_messages"), 0, "no event from the deposed scanner");
  assert.equal(await count(db, "k3s_object_index"), 0, "no index row either");
});

test("host: queue waitUntil work finishes before the batch settles", async () => {
  const db = await memoryState();
  const consumer = { queue: "jobs", maxBatchSize: 1, maxRetries: 3 };
  const queue = new SqlQueue(db, "jobs", () => Date.now(), consumer);
  const order: string[] = [];
  let settledWhileWaiting = -1;
  const host = startBindingsHost({
    env: {}, idleMs: 5, consumers: [{ config: consumer, source: queue }],
    async queue(_batch: any, _env: any, ctx: any) {
      ctx.waitUntil((async () => {
        await new Promise((r) => setTimeout(r, 30));
        settledWhileWaiting = await count(db, "k3s_queue_messages");
        order.push("waitUntil");
      })());
      order.push("handler");
    },
  });
  await queue.send("x");
  for (let i = 0; i < 100 && order.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  await host.stop();
  assert.deepEqual(order, ["handler", "waitUntil"]);
  assert.equal(settledWhileWaiting, 1, "message still leased while waitUntil ran");
  assert.equal(await count(db, "k3s_queue_messages"), 0);
});

// Hermes recheck (agent-bus reviews/k3s-system/bc-recheck-detail-20261204.md).
test("workflow: a callback that succeeds after its timeout is kept, not run again (Hermes probe)", async () => {
  const db = await memoryState(); const clock = manualClock();
  const binding = new WorkflowBinding(db, "synthetic-late-success", clock);
  await binding.create({ id: "fixture", params: null });
  let effects = 0;
  class Flow { async run(_: any, step: any) {
    return step.do("local-effect", { timeout: 5, retries: { limit: 1, delay: 1, backoff: "constant" } }, async () => {
      effects++;
      if (effects === 1) await new Promise((r) => setTimeout(r, 30));
      return "ok";
    });
  } }
  const runner = new WorkflowRunner(binding, Flow, {}, { leaseMs: 1000 });
  await runner.runOnce();
  clock.advance(2);
  await runner.runOnce();
  assert.deepEqual(await (await binding.get("fixture")).status(), { status: "complete", output: "ok" });
  assert.equal(effects, 1);
});

test("host: waitUntil work registered by waitUntil work is drained too", async () => {
  const db = await memoryState();
  const consumer = { queue: "jobs", maxBatchSize: 1, maxRetries: 3 };
  const queue = new SqlQueue(db, "jobs", () => Date.now(), consumer);
  let nestedSawLeased = -1;
  const host = startBindingsHost({
    env: {}, idleMs: 5, consumers: [{ config: consumer, source: queue }],
    async queue(_batch: any, _env: any, ctx: any) {
      ctx.waitUntil((async () => {
        ctx.waitUntil((async () => { await new Promise((r) => setTimeout(r, 30)); nestedSawLeased = await count(db, "k3s_queue_messages"); })());
      })());
    },
  });
  await queue.send("x");
  for (let i = 0; i < 100 && nestedSawLeased < 0; i++) await new Promise((r) => setTimeout(r, 10));
  await host.stop();
  assert.equal(nestedSawLeased, 1, "message still leased while nested work ran");
  assert.equal(await count(db, "k3s_queue_messages"), 0);
});

test("queue: a message the handler marked retry() keeps its lease while the handler still runs", async () => {
  const db = await memoryState(); const clock = manualClock();
  const config = { queue: "jobs", maxBatchSize: 1, maxRetries: 3, visibilityMs: 3000 };
  const queue = new SqlQueue(db, "jobs", clock, config);
  await queue.send("slow");
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const run = deliverBatch(queue, config, async (batch: any) => { batch.messages[0].retry(); await gate; });
  clock.advance(2000);
  await new Promise((r) => setTimeout(r, 1100));
  clock.advance(2000);
  assert.equal(await deliverBatch(queue, config, async () => { throw new Error("second delivery"); }), 0);
  release(); await run;
});

test("cron: an expired holder records no outcome; slots past reclaim are closed as abandoned", async () => {
  const db = await memoryState(); const clock = manualClock(Date.UTC(2026, 11, 4, 12, 0, 0));
  const start = clock();
  let finish!: () => void;
  const a = new CronScheduler({ db, worker: "ledgetop-ops", crons: ["0 12 * * *"], env: {}, holder: "a", clock, leaseMs: 30_000, notBefore: start,
    handler: () => new Promise<void>((r) => { finish = r; }) });
  await a.tick();
  clock.advance(31_000); // a's lease expires mid-run
  finish(); await a.drain();
  assert.equal((await db.prepare("SELECT state FROM k3s_cron_runs").first<{ state: string }>())?.state, "running", "late outcome fenced");
  const hang = () => new Promise<void>(() => {});
  const b = new CronScheduler({ db, worker: "ledgetop-ops", crons: ["0 12 * * *"], env: {}, holder: "b", clock, leaseMs: 30_000, notBefore: start, handler: hang });
  await b.tick(); // reclaims (attempt 2), then dies
  clock.advance(31_000);
  const c = new CronScheduler({ db, worker: "ledgetop-ops", crons: ["0 12 * * *"], env: {}, holder: "c", clock, leaseMs: 30_000, notBefore: start, handler: hang });
  assert.deepEqual(await c.tick(), [], "no third run");
  assert.deepEqual({ ...await db.prepare("SELECT state, attempts FROM k3s_cron_runs").first() }, { state: "abandoned", attempts: 2 });
});

test("scanner: an upload indexed between the pass and its delete sweep is not announced as deleted", async () => {
  const db = await memoryState(); const clock = manualClock();
  const queue = new SqlQueue(db, "ltds-file-events", clock, { queue: "ltds-file-events", maxBatchSize: 25, maxRetries: 5 });
  const log = new ObjectEventLog(db, queue, clock);
  const objects: any[] = [{ key: "a.jpg", etag: "e1", size: 1, uploaded: new Date(clock()) }];
  const source = { async list() { return { objects: [...objects], truncated: false }; } };
  const scanner = new BucketScanner({ db, bucket: "b", source, events: log, holder: "s", clock });
  await scanner.init();
  await scanner.tick(); // baseline
  objects.length = 0; // a.jpg deleted in S3...
  const realAll = db.prepare.bind(db);
  (db as any).prepare = (sql: string) => {
    const stmt = realAll(sql);
    if (!sql.startsWith("SELECT key, version FROM k3s_object_index")) return stmt;
    return { bind: (...v: unknown[]) => ({ all: async () => {
      const found = await stmt.bind(...v).all();
      await log.put("b", "a.jpg", "e2", 2, new Date(clock() + 5000)); // ...and re-uploaded through the adapter before the sweep
      return found;
    } }) };
  };
  assert.equal(await scanner.tick(), 0, "the fenced-out delete is not counted");
  (db as any).prepare = realAll;
  const bodies = (await queue.pull(10, 60_000)).map((m: any) => `${m.body.action} ${m.body.object.key}`);
  assert.deepEqual(bodies, ["PutObject a.jpg"]);
  assert.equal(await count(db, "k3s_object_index"), 1, "the new version stays indexed");
});
