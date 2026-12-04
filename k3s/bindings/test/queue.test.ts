import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Lease } from "../src/lease.ts";
import { SqlQueue, deliverBatch, consumerConfigFromWrangler } from "../src/queue.ts";
import { CloudflarePullSource } from "../src/cf-queue-pull.ts";
import { memoryState, manualClock } from "./sqlite-state.ts";

const opsWrangler = JSON.parse(readFileSync(new URL("../../../apps/operations/wrangler.jsonc", import.meta.url), "utf8"));

test("lease: one holder, epoch rises on takeover, stale guard stops matching", async () => {
  const db = await memoryState(); const clock = manualClock();
  const a = new Lease(db, "x", "pod-a", 10_000, clock), b = new Lease(db, "x", "pod-b", 10_000, clock);
  const holdA = await a.acquire();
  assert.equal(holdA?.epoch, 1);
  assert.equal(await b.acquire(), null);
  assert.equal((await a.acquire())?.epoch, 1, "renewal keeps the epoch");
  clock.advance(11_000);
  const holdB = await b.acquire();
  assert.equal(holdB?.epoch, 2);
  const stale = Lease.guard(holdA!, clock());
  assert.equal((await db.prepare(`SELECT ${stale.sql} AS ok`).bind(...stale.values).first<{ ok: number }>())?.ok, 0);
  const live = Lease.guard(holdB!, clock());
  assert.equal((await db.prepare(`SELECT ${live.sql} AS ok`).bind(...live.values).first<{ ok: number }>())?.ok, 1);
});

test("wrangler consumer settings map with Cloudflare defaults", () => {
  const configs = opsWrangler.queues.consumers.map(consumerConfigFromWrangler);
  assert.deepEqual(configs.map((c: any) => [c.queue, c.maxBatchSize, c.maxRetries, c.deadLetterQueue, c.maxConcurrency]), [
    ["ltds-file-events", 25, 5, undefined, 1],
    ["ltds-thumbnail-jobs", 1, 5, "ltds-thumbnail-jobs-dlq", 4],
    ["ltds-thumbnail-jobs-dlq", 10, 3, undefined, 1],
  ]);
});

async function setup(maxRetries = 2) {
  const db = await memoryState(); const clock = manualClock();
  const config = { queue: "jobs", maxBatchSize: 10, maxRetries, deadLetterQueue: "jobs-dlq", visibilityMs: 60_000 };
  const queue = new SqlQueue(db, "jobs", clock, config);
  const dlq = new SqlQueue(db, "jobs-dlq", clock);
  return { db, clock, queue, dlq, config };
}

test("success acks, throw retries, attempts count deliveries, then dead-letter", async () => {
  const { queue, dlq, config, clock } = await setup(2);
  await queue.send({ n: 1 });
  const seen: number[] = [];
  const failing = async (batch: any) => { seen.push(batch.messages[0].attempts); throw new Error("boom"); };
  for (let i = 0; i < 3; i++) { assert.equal(await deliverBatch(queue, config, failing), 1); clock.advance(1); }
  assert.deepEqual(seen, [1, 2, 3], "max_retries 2 means three deliveries");
  assert.equal(await deliverBatch(queue, config, failing), 0, "nothing left on the main queue");
  const dead: any[] = [];
  await deliverBatch(dlq, { ...config, queue: "jobs-dlq", deadLetterQueue: undefined }, async (b: any) => { dead.push(b.messages[0].body); });
  assert.deepEqual(dead, [{ n: 1 }]);
});

test("explicit ack survives a failing batch; explicit retry honours its delay", async () => {
  const { queue, config, clock } = await setup(5);
  await queue.sendBatch([{ body: "a" }, { body: "b" }, { body: "c" }]);
  await deliverBatch(queue, config, async (batch: any) => {
    batch.messages.find((m: any) => m.body === "a").ack();
    batch.messages.find((m: any) => m.body === "b").retry({ delaySeconds: 30 });
    throw new Error("c is retried implicitly");
  });
  clock.advance(1);
  const next: string[] = [];
  await deliverBatch(queue, config, async (b: any) => { next.push(...b.messages.map((m: any) => m.body)); });
  assert.deepEqual(next, ["c"]);
  clock.advance(30_000);
  const later: string[] = [];
  await deliverBatch(queue, config, async (b: any) => { later.push(...b.messages.map((m: any) => m.body)); });
  assert.deepEqual(later, ["b"]);
});

test("delayed send stays invisible until due", async () => {
  const { queue, config, clock } = await setup();
  await queue.send("later", { delaySeconds: 60 });
  assert.equal(await deliverBatch(queue, config, async () => {}), 0);
  clock.advance(60_000);
  assert.equal(await deliverBatch(queue, config, async () => {}), 1);
});

test("pod kill mid-batch: message reappears after visibility, stale ack is fenced", async () => {
  const { db, queue, config, clock } = await setup(5);
  await queue.send({ job: 7 });
  const podA = await queue.pull(10, config.visibilityMs); // pod A leases, then dies without settling
  assert.equal(podA.length, 1);
  assert.equal(await deliverBatch(queue, config, async () => { throw new Error("not yet visible"); }), 0, "invisible during A's lease");
  clock.advance(config.visibilityMs);
  const handled: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const podB = deliverBatch(queue, config, async (b: any) => { handled.push(b.messages[0].attempts); await gate; });
  await new Promise((r) => setTimeout(r, 0));
  await queue.settle(podA, []); // A comes back and tries to ack its old lease
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM k3s_queue_messages").first<{ n: number }>())?.n, 1, "stale ack deleted nothing");
  release(); await podB;
  assert.deepEqual(handled, [2]);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM k3s_queue_messages").first<{ n: number }>())?.n, 0);
});

test("two replicas pulling at once never share a message", async () => {
  const { queue, config } = await setup();
  await queue.sendBatch(Array.from({ length: 20 }, (_, i) => ({ body: i })));
  const [a, b] = await Promise.all([queue.pull(15, config.visibilityMs), queue.pull(15, config.visibilityMs)]);
  const c = await queue.pull(20, config.visibilityMs); // whatever the race left behind
  const ids = [...a, ...b, ...c].map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 20);
});

test("Cloudflare pull source acks only after the handler and retries on throw", async () => {
  const calls: Array<{ path: string; body: any }> = [];
  const fetcher = (async (url: string, init: any) => {
    const path = String(url).split("/").pop()!;
    const body = JSON.parse(init.body);
    calls.push({ path, body });
    assert.match(init.headers.Authorization, /^Bearer /);
    const result = path === "pull"
      ? { messages: [
        { id: "m1", body: JSON.stringify({ object: { key: "a" } }), attempts: 1, timestamp_ms: 1, lease_id: "L1", metadata: { "CF-Content-Type": "json" } },
        { id: "m2", body: "plain", attempts: 2, timestamp_ms: 2, lease_id: "L2", metadata: { "CF-Content-Type": "text" } }] }
      : {};
    return new Response(JSON.stringify({ success: true, result }), { status: 200 });
  }) as unknown as typeof fetch;
  const source = new CloudflarePullSource({ accountId: "acct", queueId: "q", apiToken: "t", fetch: fetcher });
  const config = { queue: "ltds-file-events", maxBatchSize: 25, maxRetries: 5 };
  await deliverBatch(source, config, async (batch: any) => {
    assert.deepEqual(batch.messages.map((m: any) => m.body), [{ object: { key: "a" } }, "plain"]);
    assert.equal(calls.length, 1, "no ack before the handler returns");
    batch.messages[0].ack();
    throw new Error("m2 fails");
  });
  assert.deepEqual(calls[0].body, { batch_size: 25, visibility_timeout_ms: 900_000 });
  assert.deepEqual(calls[1], { path: "ack", body: { acks: [{ lease_id: "L1" }], retries: [{ lease_id: "L2", delay_seconds: 0 }] } });
});

test("a message whose every delivery kills the pod is dead-lettered, not redelivered forever", async () => {
  const { queue, dlq, config, clock } = await setup(2);
  await queue.send({ poison: true });
  for (let i = 0; i < 3; i++) { assert.equal((await queue.pull(10, config.visibilityMs)).length, 1, `delivery ${i + 1}`); clock.advance(config.visibilityMs); }
  assert.equal((await queue.pull(10, config.visibilityMs)).length, 0, "fourth claim dead-letters instead");
  assert.deepEqual((await dlq.pull(10, 1000)).map((m) => m.body), [{ poison: true }]);
});

test("the producer refuses a consumer config for a different queue", async () => {
  const db = await memoryState();
  assert.throws(() => new SqlQueue(db, "a", () => 0, { queue: "b", maxBatchSize: 1, maxRetries: 1 }), /not a/);
});
