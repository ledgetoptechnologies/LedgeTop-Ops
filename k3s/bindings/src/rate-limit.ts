import type { Clock, StateDb } from "./state.ts";

/** `namespaceId` is `<worker>:<namespace_id>`, the counter namespace stream B's /ratelimit service uses. */
export interface RateLimitConfig { name: string; namespaceId: string; limit: number; periodSeconds: number }

/** The Client's `ratelimits` entries, read straight from apps/client/wrangler.jsonc. */
export function rateLimitConfigsFromWrangler(wrangler: { name: string; ratelimits?: Array<Record<string, any>> }): RateLimitConfig[] {
  return (wrangler.ratelimits ?? []).map((r) => {
    if (![10, 60].includes(r.simple.period)) throw new Error(`rate limit ${r.name}: period must be 10 or 60 seconds`);
    return { name: r.name, namespaceId: `${wrangler.name}:${r.namespace_id}`, limit: r.simple.limit, periodSeconds: r.simple.period };
  });
}

/**
 * Workers rate-limit binding shape: `limit({ key }) -> { success }`.
 * One fixed window per (namespace, key, period), counted in the shared state
 * DB, so every replica and every node sees the same count: spreading requests
 * across replicas cannot multiply the limit. Same contract as stream B's
 * shims/ratelimit.js: a store failure denies (`{ success: false }`, so the
 * Client answers 429), never allows and never throws.
 * Install this or B's /ratelimit service for a namespace, never both: two
 * counters would each allow the full budget.
 */
export class SharedRateLimiter {
  db: StateDb; config: RateLimitConfig; clock: Clock;
  constructor(db: StateDb, config: RateLimitConfig, clock: Clock) { this.db = db; this.config = config; this.clock = clock; }

  async limit(options: { key: string }): Promise<{ success: boolean }> {
    if (typeof options !== "object" || options === null || typeof (options.key ?? "") !== "string") throw new Error("invalid rate limit options");
    const window = Math.floor(this.clock() / (this.config.periodSeconds * 1000));
    try {
      const row = await this.db.prepare(
        `INSERT INTO k3s_rate_limits (namespace, key, window, count) VALUES (?, ?, ?, 1)
         ON CONFLICT (namespace, key, window) DO UPDATE SET count = count + 1 RETURNING count`,
      ).bind(this.config.namespaceId, options.key ?? "", window).first<{ count: number }>();
      return { success: !!row && row.count <= this.config.limit };
    } catch {
      console.error(JSON.stringify({ event: "k3s.ratelimit.store_failed", namespace: this.config.namespaceId }));
      return { success: false };
    }
  }
}

/** Remove windows that can no longer be counted against (call from a maintenance cron). */
export async function pruneRateLimits(db: StateDb, configs: RateLimitConfig[], now: number): Promise<void> {
  await db.batch(configs.map((c) => db.prepare("DELETE FROM k3s_rate_limits WHERE namespace = ? AND window < ?")
    .bind(c.namespaceId, Math.floor(now / (c.periodSeconds * 1000)) - 1)));
}
