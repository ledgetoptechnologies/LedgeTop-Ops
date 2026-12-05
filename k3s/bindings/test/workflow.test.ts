import test from "node:test";
import assert from "node:assert/strict";
import { WorkflowBinding, WorkflowRunner, durationMs, pruneWorkflows } from "../src/workflow.ts";
import { memoryState, manualClock } from "./sqlite-state.ts";

async function setup() {
  const db = await memoryState(); const clock = manualClock();
  const binding = new WorkflowBinding(db, "ltds-r2-crud", clock);
  return { db, clock, binding };
}

test("durations parse like Workflows config strings", () => {
  assert.equal(durationMs("10 seconds"), 10_000);
  assert.equal(durationMs("1 minute"), 60_000);
  assert.equal(durationMs("2 hours"), 7_200_000);
  assert.equal(durationMs(250), 250);
  assert.throws(() => durationMs("soon"));
});

test("create rejects a duplicate id; get of an unknown id throws; status follows the run", async () => {
  const { binding } = await setup();
  const instance = await binding.create({ id: "job-1", params: { jobId: "job-1" } });
  await assert.rejects(binding.create({ id: "job-1", params: {} }), /already exists/);
  await assert.rejects(binding.get("nope"), /not found/);
  assert.equal((await instance.status()).status, "queued");
  class Flow { env: any; constructor(_: any, env: any) { this.env = env; }
    async run(event: any, step: any) { return step.do("echo", async () => ({ got: event.payload.jobId, id: event.instanceId })); } }
  await new WorkflowRunner(binding, Flow, {}).runOnce();
  assert.deepEqual(await (await binding.get("job-1")).status(), { status: "complete", output: { got: "job-1", id: "job-1" } });
});

test("pod kill mid-step: replay skips finished steps and the old runner's writes are fenced", async () => {
  const { binding, clock } = await setup();
  await binding.create({ id: "w", params: null });
  const effects = { first: 0, second: 0 };
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let hang = true;
  class Flow { constructor(_: any, __: any) {}
    async run(_: any, step: any) {
      await step.do("first", async () => { effects.first++; return "one"; });
      return step.do("second", async () => { effects.second++; if (hang) { hang = false; await gate; return "from-dead-pod"; } return "from-new-pod"; });
    } }
  const podA = new WorkflowRunner(binding, Flow, {}, { leaseMs: 30_000 });
  const runA = podA.runOnce();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await (await binding.get("w")).status()).status, "running");
  clock.advance(31_000); // A stops heartbeating (killed); its lease expires
  const podB = new WorkflowRunner(binding, Flow, {}, { leaseMs: 30_000 });
  assert.equal(await podB.runOnce(), true);
  release(); await runA; // A wakes and tries to journal its result
  assert.deepEqual(await (await binding.get("w")).status(), { status: "complete", output: "from-new-pod" });
  assert.deepEqual(effects, { first: 1, second: 2 }, "only the unjournaled step ran twice");
});

test("retries back off durably, then succeed; exhausted retries fail the instance", async () => {
  const { binding, clock } = await setup();
  await binding.create({ id: "flaky" });
  let calls = 0;
  class Flaky { constructor(_: any, __: any) {}
    async run(_: any, step: any) {
      return step.do("call", { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } }, async () => {
        calls++; if (calls < 3) throw new Error("transient"); return "ok"; });
    } }
  const runner = new WorkflowRunner(binding, Flaky, {});
  await runner.runOnce();
  assert.equal((await (await binding.get("flaky")).status()).status, "waiting");
  assert.equal(await runner.runOnce(), false, "not runnable before the backoff");
  clock.advance(10_000); await runner.runOnce();
  clock.advance(19_999); assert.equal(await runner.runOnce(), false, "second backoff doubles");
  clock.advance(1); await runner.runOnce();
  assert.deepEqual(await (await binding.get("flaky")).status(), { status: "complete", output: "ok" });

  await binding.create({ id: "doomed" });
  class Doomed { constructor(_: any, __: any) {}
    async run(_: any, step: any) { return step.do("call", { retries: { limit: 1, delay: 1000, backoff: "constant" } }, async () => { throw new TypeError("bad"); }); } }
  const doomed = new WorkflowRunner(binding, Doomed, {});
  await doomed.runOnce(); clock.advance(1000); await doomed.runOnce();
  assert.deepEqual(await (await binding.get("doomed")).status(), { status: "errored", error: { name: "TypeError", message: "bad" } });
});

test("NonRetryableError fails at once; run() may catch a failed step and it replays identically", async () => {
  const { binding } = await setup();
  await binding.create({ id: "n" });
  let attempts = 0;
  class NonRetryableError extends Error { constructor(m: string) { super(m); this.name = "NonRetryableError"; } }
  class Flow { constructor(_: any, __: any) {}
    async run(_: any, step: any) {
      try { await step.do("x", async () => { attempts++; throw new NonRetryableError("stop"); }); }
      catch (e: any) { return `caught ${e.name}`; }
    } }
  await new WorkflowRunner(binding, Flow, {}).runOnce();
  assert.equal(attempts, 1);
  assert.deepEqual(await (await binding.get("n")).status(), { status: "complete", output: "caught NonRetryableError" });
});

test("sleep and sleepUntil suspend durably and resume once due", async () => {
  const { binding, clock } = await setup();
  await binding.create({ id: "s" });
  const wakeAt = clock() + 120_000;
  let ran = 0;
  class Flow { constructor(_: any, __: any) {}
    async run(_: any, step: any) {
      await step.sleep("pause", "1 minute");
      await step.sleepUntil("until", new Date(wakeAt));
      return step.do("after", async () => ++ran);
    } }
  const runner = new WorkflowRunner(binding, Flow, {});
  await runner.runOnce();
  assert.equal((await (await binding.get("s")).status()).status, "waiting");
  clock.advance(59_999); assert.equal(await runner.runOnce(), false);
  clock.advance(1); await runner.runOnce();
  assert.equal((await (await binding.get("s")).status()).status, "waiting");
  clock.advance(60_000); await runner.runOnce();
  assert.deepEqual(await (await binding.get("s")).status(), { status: "complete", output: 1 });
});

test("terminate stops a waiting instance; prune removes old finished ones", async () => {
  const { db, binding, clock } = await setup();
  const instance = await binding.create({ id: "t" });
  class Flow { constructor(_: any, __: any) {} async run(_: any, step: any) { await step.sleep("long", "1 day"); } }
  const runner = new WorkflowRunner(binding, Flow, {});
  await runner.runOnce();
  await instance.terminate();
  clock.advance(86_400_000);
  assert.equal(await runner.runOnce(), false);
  assert.equal((await instance.status()).status, "terminated");
  await pruneWorkflows(db, clock() + 31 * 86_400_000);
  assert.equal((await instance.status()).status, "unknown");
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM k3s_workflow_steps").first<{ n: number }>())?.n, 0);
});

test("sleeps and retries inside run()'s own try/catch never reach the catch (bulk download, Dropbox, cloud transfer pattern)", async () => {
  const { binding, clock } = await setup();
  await binding.create({ id: "bulk" });
  const events: string[] = [];
  let flaky = 0;
  class BulkLike { constructor(_: any, __: any) {}
    async run(_: any, step: any) {
      try {
        await step.do("prepare", { retries: { limit: 2, delay: 1000, backoff: "constant" } }, async () => { if (++flaky === 1) throw new Error("transient"); events.push("prepared"); });
        await step.sleep("retention", "1 day");
        await step.do("expire", async () => { events.push("expired"); });
      } catch {
        await step.do("mark-failed", async () => { events.push("CATCH RAN"); });
      }
    } }
  const runner = new WorkflowRunner(binding, BulkLike, {});
  await runner.runOnce();                       // prepare fails once -> waiting
  clock.advance(1000); await runner.runOnce();  // prepare succeeds, sleep -> waiting
  assert.equal((await (await binding.get("bulk")).status()).status, "waiting");
  clock.advance(86_400_000); await runner.runOnce();
  assert.deepEqual(events, ["prepared", "expired"]);
  assert.equal((await (await binding.get("bulk")).status()).status, "complete");
});

test("a runner that loses its lease stops without running the Worker's catch", async () => {
  const { binding, clock } = await setup();
  await binding.create({ id: "lost" });
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let first = true;
  class Flow { constructor(_: any, __: any) {}
    async run(_: any, step: any) {
      try { return await step.do("work", async () => { if (first) { first = false; await gate; } return "ok"; }); }
      catch { events.push("CATCH RAN"); await step.do("mark-failed", async () => "failed"); }
    } }
  const runA = new WorkflowRunner(binding, Flow, {}, { leaseMs: 30_000 }).runOnce();
  await new Promise((r) => setTimeout(r, 10));
  clock.advance(31_000);
  await new WorkflowRunner(binding, Flow, {}, { leaseMs: 30_000 }).runOnce();
  release(); await runA;
  assert.deepEqual(events, []);
  assert.deepEqual(await (await binding.get("lost")).status(), { status: "complete", output: "ok" });
});
