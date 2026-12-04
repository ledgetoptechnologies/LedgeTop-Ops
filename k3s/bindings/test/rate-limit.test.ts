import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SharedRateLimiter, pruneRateLimits, rateLimitConfigsFromWrangler } from "../src/rate-limit.ts";
import { memoryState, manualClock } from "./sqlite-state.ts";

const configs = rateLimitConfigsFromWrangler(JSON.parse(readFileSync(new URL("../../../apps/client/wrangler.jsonc", import.meta.url), "utf8")));

test("all eight Client limiters carry over with their exact limits", () => {
  assert.deepEqual(configs.map((c) => [c.name, c.limit, c.periodSeconds]), [
    ["ACCESS_CODE_RATE_LIMITER", 10, 60], ["PUBLIC_SESSION_RATE_LIMITER", 20, 60], ["PUBLIC_MANIFEST_RATE_LIMITER", 120, 60],
    ["PUBLIC_MEDIA_RATE_LIMITER", 180, 60], ["PUBLIC_BULK_RATE_LIMITER", 3, 60], ["PUBLIC_THUMBNAIL_RATE_LIMITER", 300, 60],
    ["PUBLIC_DOWNLOAD_RATE_LIMITER", 30, 60], ["PUBLIC_STREAM_RATE_LIMITER", 10, 60],
  ]);
});

test("three replicas share one count per key: spreading requests cannot exceed the limit", async () => {
  const db = await memoryState(); const clock = manualClock(Date.UTC(2026, 11, 4, 12, 0, 0));
  const config = configs.find((c) => c.name === "ACCESS_CODE_RATE_LIMITER")!;
  const replicas = [0, 1, 2].map(() => new SharedRateLimiter(db, config, clock));
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => replicas[i % 3].limit({ key: "share:abc" })));
  assert.equal(results.filter((r) => r.success).length, 10);
  assert.equal((await replicas[0].limit({ key: "client:other" })).success, true, "keys are independent");
  clock.advance(60_000);
  assert.equal((await replicas[1].limit({ key: "share:abc" })).success, true, "next window resets");
});

test("namespaces are independent; pruning drops only expired windows", async () => {
  const db = await memoryState(); const clock = manualClock();
  const bulk = new SharedRateLimiter(db, configs.find((c) => c.name === "PUBLIC_BULK_RATE_LIMITER")!, clock);
  const media = new SharedRateLimiter(db, configs.find((c) => c.name === "PUBLIC_MEDIA_RATE_LIMITER")!, clock);
  for (let i = 0; i < 3; i++) await bulk.limit({ key: "k" });
  assert.equal((await bulk.limit({ key: "k" })).success, false);
  assert.equal((await media.limit({ key: "k" })).success, true);
  clock.advance(120_000);
  await media.limit({ key: "k" });
  await pruneRateLimits(db, configs, clock());
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM k3s_rate_limits").first<{ n: number }>())?.n, 1);
});

test("a store failure denies, as stream B's shim does (Client 429, not 500)", async () => {
  const broken = { prepare: () => { throw new Error("rqlite unavailable"); }, batch: async () => [] } as any;
  assert.deepEqual(await new SharedRateLimiter(broken, configs[0], () => 0).limit({ key: "k" }), { success: false });
});

test("namespaces match stream B's <worker>:<namespace_id>", () => {
  assert.ok(configs.every((c) => /^ledgetop-clients:\d+$/.test(c.namespaceId)), configs.map((c) => c.namespaceId).join());
});
