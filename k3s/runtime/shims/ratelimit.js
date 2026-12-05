// Wrapped binding behind every Workers rate-limit binding: same `limit({key})` API as
// Cloudflare, but the counter lives in a shared service, so all replicas share one budget.
// A failing limiter denies with {success:false} (Client 429), never allows: stream C's agreed contract.
export default function makeRateLimit(env) {
  return {
    async limit(options) {
      if (typeof options !== "object" || options === null || typeof (options.key ?? "") !== "string") throw new Error("invalid rate limit options");
      const { key = "", limit = env.limit, period = env.period } = options;
      try {
        const res = await env.fetcher.fetch("http://ratelimit/ratelimit", { method: "POST",
          body: JSON.stringify({ namespace: env.namespace, key, limit, period }) });
        if (!res.ok) return { success: false };
        return { success: (await res.json()).success === true };
      } catch {
        return { success: false };
      }
    },
  };
}
