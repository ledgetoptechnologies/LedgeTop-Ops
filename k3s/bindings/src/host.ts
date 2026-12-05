import { deliverBatch, type ConsumerConfig, type QueueSource } from "./queue.ts";
import type { WorkflowRunner } from "./workflow.ts";
import type { CronScheduler } from "./cron.ts";

/**
 * Background loops each Worker replica runs next to its fetch handler:
 * queue consumers (calling the Worker's own `queue()`), workflow runners and
 * the cron scheduler. Every replica runs all loops; leases decide who acts.
 * On SIGTERM call stop(): loops finish their current item, crons drain, and
 * anything unfinished is picked up by another replica once its lease expires.
 */
export function startBindingsHost(options: {
  queue?: (batch: any, env: any, ctx: any) => Promise<void>;
  env: unknown;
  consumers?: Array<{ config: ConsumerConfig; source: QueueSource }>;
  workflows?: WorkflowRunner[];
  cron?: CronScheduler;
  idleMs?: number;
  cronTickMs?: number;
}) {
  let stopped = false;
  const idleMs = options.idleMs ?? 1000;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const loop = async (name: string, work: () => Promise<boolean>, waitMs = idleMs) => {
    while (!stopped) {
      let busy = false;
      try { busy = await work(); } catch (error) {
        console.error(JSON.stringify({ event: "k3s.bindings.loop_error", loop: name, error: error instanceof Error ? error.name : "unknown" }));
      }
      if (!busy) await pause(waitMs);
    }
  };
  // Per invocation, as on Workers: waitUntil work finishes before the batch settles, so the messages stay
  // leased (and come back if the pod dies) until it is done. A rejected waitUntil is logged, not retried.
  const invoke = async (name: string, run: (ctx: unknown) => Promise<void>) => {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(Promise.resolve(p).catch((error) =>
      console.error(JSON.stringify({ event: "k3s.bindings.wait_until_failed", loop: name, error: error instanceof Error ? error.name : "unknown" })))); },
      passThroughOnException() {} };
    // Drain until quiet: waitUntil work may itself register more waitUntil work.
    try { await run(ctx); } finally { while (pending.length) await Promise.all(pending.splice(0)); }
  };
  const loops: Promise<void>[] = [];
  for (const { config, source } of options.consumers ?? []) {
    if (!options.queue) throw new Error("queue consumers need the Worker's queue() handler");
    for (let i = 0; i < (config.maxConcurrency ?? 1); i++)
      loops.push(loop(`queue:${config.queue}`, async () => (await deliverBatch(source, config, (batch) => invoke(`queue:${config.queue}`, (ctx) => options.queue!(batch, options.env, ctx)))) > 0));
  }
  for (const runner of options.workflows ?? [])
    for (let i = 0; i < runner.concurrency; i++) loops.push(loop(`workflow:${runner.binding.workflow}`, () => runner.runOnce()));
  if (options.cron) {
    const cron = options.cron;
    loops.push(loop("cron", async () => { await cron.tick(); return false; }, options.cronTickMs ?? 5000));
  }
  return {
    async stop() {
      stopped = true;
      await Promise.all(loops);
      await options.cron?.drain();
    },
  };
}
