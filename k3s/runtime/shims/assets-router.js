// Front of every Worker socket.
// 1. The scheme becomes https: TLS ends at Cloudflare and the tunnel delivers plain HTTP, but on a
//    custom domain a Worker always sees https:// (host admission and origin checks depend on it).
// 2. For a Worker with static assets it reproduces Cloudflare's asset routing.
// `run_worker_first` paths go to the Worker; everything else is served as an asset when the
// file exists, else navigations get the SPA shell and other requests fall through to the Worker.
const escape = (text) => text.replace(/[.+?^$(){}|[\]\\]/g, "\\$&");
const glob = (pattern) => new RegExp("^" + pattern.split("*").map(escape).join(".*") + "$");

export function workerFirst(rule, pathname) {
  if (rule === true) return true;
  if (!Array.isArray(rule)) return false;
  const hit = (p) => glob(p).test(pathname);
  return rule.some((p) => !p.startsWith("!") && hit(p)) && !rule.some((p) => p.startsWith("!") && hit(p.slice(1)));
}

export default {
  async fetch(incoming, env) {
    const url = new URL(incoming.url);
    url.protocol = "https:";
    const request = new Request(url, incoming);
    if (!env.ASSETS || workerFirst(env.RUN_WORKER_FIRST, url.pathname)) return env.WORKER.fetch(request);
    if (request.method === "GET" || request.method === "HEAD") {
      const probe = new Request(request);
      probe.headers.set("x-ltds-assets-probe", "1");
      const asset = await env.ASSETS.fetch(probe);
      if (asset.status !== 404) return asset;
    }
    return env.WORKER.fetch(request);
  },
};
