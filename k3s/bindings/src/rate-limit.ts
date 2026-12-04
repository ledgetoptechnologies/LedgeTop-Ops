import type { Clock, StateDb } from "./state.ts";

export interface RateLimitConfig { name: string; namespaceId: string; limit: number; periodSeconds: number }

/** The Client's `ratelimits` entries, read straight from apps/client/wrangler.jsonc. */
export function rateLimitConfigsFromWrangler(wrangler: { ratelimits?: Array<Record<string, any>> }): RateLimitConfig[] {
  return (wrangler.ratelimits ?? []).map((r) => ({
    name: r.name, namespaceId: String(r.namespace_id), limit: r.simple.limit, periodSeconds: r.simple.period,
  }));
}

/**
 * Workers rate-limit binding shape: `limit({ key }) -> { success }`.
 * One fixed window per (namespace, key, period), counted in the shared state
 * DB, so every replica and every node sees the same count: spreading requests
 * across replicas cannot multiply the limit. Store errors propagate, which the
 * routes already turn into a failed request (fail closed).
 */
export class SharedRateLimiter {
  db: StateDb; config: RateLimitConfig; clock: Clock;
  constructor(db: StateDb, config: RateLimitConfig, clock: Clock) { this.db = db; this.config = config; this.clock = clock; }

  async limit(options: { key: string }): Promise<{ success: boolean }> {
    const window = Math.floor(this.clock() / (this.config.periodSeconds * 1000));
    const row = await this.db.prepare(
      `INSERT INTO k3s_rate_limits (namespace, key, window, count) VALUES (?, ?, ?, 1)
       ON CONFLICT (namespace, key, window) DO UPDATE SET count = count + 1 RETURNING count`,
    ).bind(this.config.namespaceId, options.key, window).first<{ count: number }>();
    if (!row) throw new Error("rate limit counter write returned no row");
    return { success: row.count <= this.config.limit };
  }
}

/** Remove windows that can no longer be counted against (call from a maintenance cron). */
export async function pruneRateLimits(db: StateDb, configs: RateLimitConfig[], now: number): Promise<void> {
  await db.batch(configs.map((c) => db.prepare("DELETE FROM k3s_rate_limits WHERE namespace = ? AND window < ?")
    .bind(c.namespaceId, Math.floor(now / (c.periodSeconds * 1000)) - 1)));
}
