import test from "node:test";
import assert from "node:assert/strict";
import { startBindingsHost } from "../src/host.ts";
import { SqlQueue } from "../src/queue.ts";
import { WorkflowBinding, WorkflowRunner } from "../src/workflow.ts";
import { CronScheduler } from "../src/cron.ts";
import { memoryState } from "./sqlite-state.ts";

test("host runs the Worker's queue handler, a workflow and a cron, then stops cleanly", async () => {
  const db = await memoryState();
  const clock = () => Date.now();
  const consumer = { queue: "ltds-thumbnail-jobs", maxBatchSize: 1, maxRetries: 5, maxConcurrency: 2 };
  const queue = new SqlQueue(db, "ltds-thumbnail-jobs", clock, consumer);
  const workflow = new WorkflowBinding(db, "ltds-r2-crud", clock);
  const seen: string[] = [];
  // Stand-in for a Worker module: env carries the K3s bindings, as wrangler bindings did.
  const env = { THUMBNAIL_QUEUE: queue, R2_CRUD_WORKFLOW: workflow };
  const worker = {
    async queue(batch: any, e: typeof env) {
      for (const m of batch.messages) { seen.push(`queue:${m.body.sourceKey}`); await e.R2_CRUD_WORKFLOW.create({ id: m.body.sourceKey, params: { jobId: m.body.sourceKey } }); }
    },
    async scheduled(controller: any) { seen.push(`cron:${controller.cron}`); },
  };
  class R2CrudWorkflow { constructor(_: any, __: any) {} async run(event: any, step: any) { return step.do("op", async () => { seen.push(`workflow:${event.payload.jobId}`); return "done"; }); } }
  const host = startBindingsHost({
    queue: worker.queue, env, idleMs: 10, cronTickMs: 10,
    consumers: [{ config: consumer, source: queue }],
    workflows: [new WorkflowRunner(workflow, R2CrudWorkflow, env)],
    cron: new CronScheduler({ db, worker: "ledgetop-ops", crons: ["* * * * *"], handler: worker.scheduled, env, holder: "pod-a", clock, notBefore: 0 }),
  });
  await env.THUMBNAIL_QUEUE.send({ sourceKey: "a.jpg" });
  for (let i = 0; i < 100 && (await (await workflow.get("a.jpg").catch(() => null))?.status())?.status !== "complete"; i++) await new Promise((r) => setTimeout(r, 10));
  await host.stop();
  assert.deepEqual(seen.filter((s) => !s.startsWith("cron:")), ["queue:a.jpg", "workflow:a.jpg"]);
  assert.deepEqual(seen.filter((s) => s.startsWith("cron:")), ["cron:* * * * *"]);
  assert.equal((await db.prepare("SELECT expires_at FROM k3s_leases").first<{ expires_at: number }>())?.expires_at, 0, "lease released on stop");
});
