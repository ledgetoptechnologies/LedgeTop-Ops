// The ASSETS binding: serves the built client files from a read-only disk service.
// html_handling "auto-trailing-slash" lookups, and `single-page-application` fallback for navigations.
const TYPES = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", json: "application/json", map: "application/json", svg: "image/svg+xml", png: "image/png",
  jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", txt: "text/plain; charset=utf-8", wasm: "application/wasm",
  webmanifest: "application/manifest+json", xml: "application/xml", pdf: "application/pdf" };

async function file(env, pathname) {
  if (pathname.split("/").some((part) => part.startsWith("."))) return null; // no dotfiles, no traversal
  const res = await env.DISK.fetch(`http://assets${pathname}`);
  if (!res.ok) return null;
  const type = TYPES[pathname.split(".").pop().toLowerCase()] ?? "application/octet-stream";
  return new Response(res.body, { headers: { "content-type": type, "cache-control": "public, max-age=0, must-revalidate" } });
}

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url).pathname); } catch { return new Response("Bad Request", { status: 400 }); }
    const candidates = pathname.endsWith("/") ? [`${pathname}index.html`] : [pathname, `${pathname}.html`, `${pathname}/index.html`];
    for (const c of candidates) { const hit = await file(env, c); if (hit) return hit; }
    const probe = request.headers.get("x-ltds-assets-probe") === "1";
    const navigation = request.headers.get("sec-fetch-mode") === "navigate" || (request.headers.get("accept") ?? "").includes("text/html");
    // Called by the router: a miss on a non-navigation falls through to the Worker. Called by the Worker: SPA shell.
    if (env.NOT_FOUND_HANDLING === "single-page-application" && (navigation || !probe)) {
      const shell = await file(env, "/index.html");
      if (shell) return shell;
    }
    return new Response("Not Found", { status: 404 });
  },
};
