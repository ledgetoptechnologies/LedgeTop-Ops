// Smoke-test egress (the `smoke` config only): serves Access JWKS for a synthetic issuer and
// blocks every other outbound request, logging its host, so a test can prove nothing leaves.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.SMOKE_ISSUER_HOST && url.hostname === env.SMOKE_ISSUER_HOST && url.pathname === "/cdn-cgi/access/certs")
      return new Response(env.SMOKE_JWKS, { headers: { "content-type": "application/json" } });
    console.log(`smoke-egress: blocked ${request.method} ${url.hostname}`);
    return new Response("egress blocked in smoke config", { status: 502 });
  },
};
