#!/usr/bin/env node
// Generates the workerd config for the three Ops Workers from their *built* Wrangler
// output, so the capnp never drifts from wrangler.jsonc. Runs inside the image build.
//
//   node k3s/runtime/gen-config.mjs --src <repo root with built apps> --out <dir>
//
// Output layout (becomes /srv/ltds in the image):
//   workerd.capnp            production config (public egress)
//   workerd-smoke.capnp      local smoke config (egress blocked, synthetic Access JWKS, RPC probe on :8089)
//   workerd-staging.capnp    isolated staging (egress blocked, synthetic Access JWKS, no probe socket)
//   <worker>/worker/*        bundled modules
//   <worker>/assets/*        static assets (ops, clients)
//   shims/*.js               assets router, rate-limit and platform-stub binding modules
//   env/<worker>.vars.env    wrangler `vars` (ConfigMap source)
//   env/<worker>.secrets     names of every other env.X the bundle reads (Secret keys)
//   bindings.json            the binding map, for review
import fs from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };

export const WORKERS = [
  { name: "ledgetop-ops", prefix: "OPS", profile: "operations", app: "apps/operations", built: "dist/ledgetop_ops", assets: "dist/client", port: 8080 },
  { name: "ledgetop-clients", prefix: "CLIENTS", profile: "client", app: "apps/client", built: "dist/ledgetop_clients", assets: "dist/client", port: 8081 },
  { name: "ledgetop-ops-sync", prefix: "SYNC", profile: "ops-sync", app: "apps/ops-sync", built: "dist", config: "wrangler.jsonc", port: 8082 },
];
// rqlite members per database: the StatefulSets' replicas (k3s/d1-rqlite/manifests, 3 each).
const RQ_MEMBERS = [0, 1, 2];
// D1 database_name -> stand-in database (header value). Stream A's rqlite adapter keeps these names.
export const D1_NAMES = { "ltds-ops": "ops", "client-data": "delivery" };
// Stream C bindings composed into the image (PR #900): binding name -> wrapped binding.
const COMPOSED = {
  THUMBNAIL_RENDERER: `(name = "THUMBNAIL_RENDERER", wrapped = (moduleName = "ltds-internal:thumbnail-renderer", innerBindings = [(name = "renderer", service = "ltds-thumbnail-renderer")]))`,
};
// Platform bindings owned by stream C. Each becomes a wrapped binding on shims/platform-stub.js until replaced.
const STUBBED = { r2_buckets: "r2", send_email: "send_email", workflows: "workflow", durable_objects: "durable_object" };
// Binding kinds this generator does not handle. Fail the build rather than silently drop one.
const UNSUPPORTED = ["kv_namespaces", "hyperdrive", "vectorize", "ai", "analytics_engine_datasets", "browser", "images",
  "mtls_certificates", "secrets_store_secrets", "dispatch_namespaces", "pipelines", "version_metadata", "unsafe", "tail_consumers"];

const str = (v) => JSON.stringify(String(v));

export function readConfig(src, w) {
  const file = path.join(src, w.app, w.config ? w.config : path.join(w.built, "wrangler.json"));
  return JSON.parse(fs.readFileSync(file, "utf8")); // ops-sync's wrangler.jsonc carries no comments; JSON.parse throws if that changes
}

// The production deploy profile installs service bindings the source wrangler config may not list
// (v5: Clients -> Ops CLIENT_ONBOARDING_RECIPIENT_BRIDGE). Install the union; a disagreement fails the build.
export const PROFILE = "scripts/production-deploy-profile-v5.json";
export function profileServices(src, w) {
  const profile = JSON.parse(fs.readFileSync(path.join(src, PROFILE), "utf8"));
  const worker = profile.workers?.[w.profile];
  if (!worker) throw new Error(`${PROFILE} has no worker ${w.profile}`);
  return worker.bindings.filter((b) => b.type === "service").map((b) => ({ binding: b.name, service: b.service, entrypoint: b.entrypoint }));
}
export function mergeServices(w, source = [], profile = []) {
  for (const p of profile) {
    const s = source.find((x) => x.binding === p.binding);
    if (s && (s.service !== p.service || (s.entrypoint ?? null) !== (p.entrypoint ?? null)))
      throw new Error(`${w.name}: service ${p.binding} differs between wrangler config and ${PROFILE}`);
  }
  return [...source, ...profile.filter((p) => !source.some((x) => x.binding === p.binding))];
}

/** Every binding of one Worker, as { name, kind, capnp }. */
export function bindingsFor(w, cfg, bundleText) {
  for (const key of UNSUPPORTED) if (cfg[key] && (!Array.isArray(cfg[key]) || cfg[key].length)) throw new Error(`${w.name}: unsupported binding kind ${key}`);
  const out = [];
  const add = (name, kind, capnp) => { if (out.some((b) => b.name === name)) throw new Error(`${w.name}: duplicate binding ${name}`); out.push({ name, kind, capnp }); };
  const stub = (name, kind) => add(name, `stub:${kind}`, `(name = ${str(name)}, wrapped = (moduleName = "ltds-internal:platform-stub", innerBindings = [(name = "binding", text = ${str(name)}), (name = "kind", text = ${str(kind)})]))`);

  for (const db of cfg.d1_databases ?? []) {
    const target = D1_NAMES[db.database_name];
    if (!target) throw new Error(`${w.name}: no D1 mapping for ${db.database_name}`);
    // Backend chosen at start-up by LTDS_D1_BACKEND (shims/d1.js); the rqlite Authorization header is optional.
    add(db.binding, "d1", `(name = ${str(db.binding)}, wrapped = (moduleName = "ltds-internal:d1", innerBindings = [(name = "standin", service = "d1-${target}"), ${RQ_MEMBERS.map((i) => `(name = "rqlite${i}", service = "rqlite-${target}-${i}"), `).join("")}(name = "backend", fromEnvironment = "LTDS_D1_BACKEND"), (name = "pinClock", fromEnvironment = "LTDS_RQLITE_PIN_CLOCK"), (name = "authorization", fromEnvironment = ${str(`LTDS_RQLITE_${target.toUpperCase()}_AUTH`)})]))`);
  }
  for (const s of cfg.services ?? [])
    add(s.binding, "service", `(name = ${str(s.binding)}, service = (name = ${str(s.service)}${s.entrypoint ? `, entrypoint = ${str(s.entrypoint)}` : ""}))`);
  if (cfg.assets?.binding) add(cfg.assets.binding, "assets", `(name = ${str(cfg.assets.binding)}, service = "${w.name}-assets")`);
  for (const r of cfg.ratelimits ?? [])
    add(r.name, "ratelimit", `(name = ${str(r.name)}, wrapped = (moduleName = "ltds-internal:ratelimit", innerBindings = [(name = "fetcher", service = "ltds-ratelimit"), (name = "namespace", text = ${str(`${w.name}:${r.namespace_id}`)}), (name = "limit", json = ${str(r.simple.limit)}), (name = "period", json = ${str(r.simple.period)})]))`);
  for (const q of cfg.queues?.producers ?? []) stub(q.binding, "queue");
  for (const [key, kind] of Object.entries(STUBBED)) {
    const list = key === "durable_objects" ? cfg.durable_objects?.bindings ?? [] : cfg[key] ?? [];
    for (const b of list) { const name = b.binding ?? b.name; if (COMPOSED[name]) add(name, "composed", COMPOSED[name]); else stub(name, kind); }
  }
  if (cfg.stream?.binding) stub(cfg.stream.binding, "stream");

  const taken = new Set(out.map((b) => b.name));
  const vars = Object.keys(cfg.vars ?? {});
  for (const v of vars) {
    if (typeof cfg.vars[v] !== "string") throw new Error(`${w.name}: var ${v} is not a string`);
    if (taken.has(v)) throw new Error(`${w.name}: var ${v} collides with a binding`);
  }
  // Secrets: every other upper-case env property the bundle reads. Unset ones are simply absent at runtime.
  const secrets = [...new Set([...bundleText.matchAll(/(?<!process\.)\benv\??\.([A-Z][A-Z0-9_]{2,})\b/g)].map((m) => m[1]))]
    .filter((n) => !taken.has(n) && !vars.includes(n)).sort();
  for (const n of [...vars, ...secrets]) add(n, vars.includes(n) ? "var" : "secret", `(name = ${str(n)}, fromEnvironment = ${str(`${w.prefix}__${n}`)})`);
  return { bindings: out, vars, secrets };
}

function copyDir(from, to, skip = () => false) {
  fs.mkdirSync(to, { recursive: true });
  const files = [];
  for (const e of fs.readdirSync(from, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (skip(e.name)) continue;
    const s = path.join(from, e.name), d = path.join(to, e.name);
    if (e.isDirectory()) files.push(...copyDir(s, d, skip).map((f) => `${e.name}/${f}`));
    else { fs.copyFileSync(s, d); files.push(e.name); }
  }
  return files;
}

/** Names exported by a bundle's final `export { a as B, C };` statement (esbuild and rollup both end with one). */
export function exportNames(source) {
  const match = [...source.matchAll(/export\s*\{([^}]*)\}\s*;?\s*(?:\/\/[^\n]*\s*)*$/g)].pop();
  if (!match) throw new Error("bundle does not end with an export list");
  return match[1].split(",").map((s) => s.trim()).filter(Boolean).map((s) => s.split(/\s+as\s+/).pop().trim());
}

function moduleEntry(file, worker) {
  const embed = `embed ${str(`${worker}/worker/${file}`)}`;
  if (/\.(m?js)$/.test(file)) return `(name = ${str(file)}, esModule = ${embed})`;
  if (file.endsWith(".wasm")) return `(name = ${str(file)}, wasm = ${embed})`;
  if (file.endsWith(".json")) return `(name = ${str(file)}, json = ${embed})`;
  return `(name = ${str(file)}, data = ${embed})`;
}

// Default backend address; override per deployment with workerd `-e<service>=<host:port>` (no image change).
const STANDIN = "ltds-d1-standin:8787";

// workerd loads JavaScript: strip TypeScript, and make the result ASCII (workerd rejects the non-ASCII spaces the
// stripper leaves where types held "…"; anything else non-ASCII is escaped).
function tsModule(file, mode = "strip") {
  return stripTypeScriptTypes(fs.readFileSync(file, "utf8"), { mode })
    .replace(/[^\x00-\x7f]/gu, (c) => (/\p{Zs}/u.test(c) ? " " : `\\u{${c.codePointAt(0).toString(16)}}`));
}

export function generate({ src, bindings, out }) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, "env"), { recursive: true });
  copyDir(path.join(HERE, "shims"), path.join(out, "shims"));
  // Stream A's adapter is erasable TypeScript; workerd loads JavaScript.
  fs.writeFileSync(path.join(out, "shims", "d1-rqlite.js"), tsModule(path.join(HERE, "vendor", "d1-rqlite.ts")));
  // Stream C's renderer adapter, and the Ops app's own request/output checks it is given (parameter properties: transform).
  fs.writeFileSync(path.join(out, "shims", "c-thumbnail-renderer.js"), tsModule(path.join(bindings, "src", "thumbnail-renderer.ts")));
  fs.writeFileSync(path.join(out, "shims", "thumbnail-renderer-contract.js"),
    tsModule(path.join(src, "apps/operations/src/worker/thumbnail-renderer-contract.ts"), "transform"));
  const services = [], sockets = [], workers = {}, review = {}, probes = [], exportsOf = {};

  for (const w of WORKERS) {
    const cfg = readConfig(src, w);
    if (cfg.name !== w.name) throw new Error(`expected Worker ${w.name}, built ${cfg.name}`);
    cfg.services = mergeServices(w, cfg.services, profileServices(src, w));
    const builtDir = path.join(src, w.app, w.built);
    const modules = copyDir(builtDir, path.join(out, w.name, "worker"), (n) => n.endsWith(".map") || n === "wrangler.json" || n === "README.md" || n === ".vite");
    const main = cfg.main ? path.basename(cfg.main).replace(/\.ts$/, ".js") : "index.js";
    if (!modules.includes(main)) throw new Error(`${w.name}: entry ${main} not in build output`);
    const bundleText = modules.filter((m) => /\.m?js$/.test(m)).map((m) => fs.readFileSync(path.join(out, w.name, "worker", m), "utf8")).join("\n");
    // Generated entry: re-exports the bundle with null (unset) env bindings removed. See shims/null-env.js.
    const names = exportNames(fs.readFileSync(path.join(out, w.name, "worker", main), "utf8"));
    if (!names.includes("default")) throw new Error(`${w.name}: bundle has no default export`);
    exportsOf[w.name] = names;
    fs.copyFileSync(path.join(HERE, "shims", "null-env.js"), path.join(out, w.name, "worker", "__ltds_null_env.js"));
    fs.writeFileSync(path.join(out, w.name, "worker", "__ltds_entry.js"), [
      `import * as app from ${str(`./${main}`)};`, `import { wrapExport } from "./__ltds_null_env.js";`,
      ...names.map((n) => n === "default" ? "export default wrapExport(app.default);" : `export const ${n} = wrapExport(app.${n});`)].join("\n") + "\n");
    const ordered = ["__ltds_entry.js", "__ltds_null_env.js", ...modules]; // workerd's first module is the entry
    const { bindings, vars, secrets } = bindingsFor(w, cfg, bundleText);
    for (const s of cfg.services ?? []) {
      const name = `${w.prefix}__${s.binding}`;
      probes.push({ name, entrypoint: s.entrypoint, capnp: bindings.find((b) => b.name === s.binding).capnp.replace(str(s.binding), str(name)) });
    }
    fs.writeFileSync(path.join(out, "env", `${w.name}.vars.env`), vars.map((v) => `${v}=${cfg.vars[v]}`).join("\n") + "\n");
    fs.writeFileSync(path.join(out, "env", `${w.name}.secrets`), secrets.join("\n") + "\n");
    review[w.name] = { compatibility_date: cfg.compatibility_date, compatibility_flags: cfg.compatibility_flags,
      bindings: bindings.filter((b) => b.kind !== "var" && b.kind !== "secret").map(({ name, kind }) => ({ name, kind })),
      vars: vars.length, secrets, crons: cfg.triggers?.crons ?? [], queue_consumers: (cfg.queues?.consumers ?? []).map((c) => c.queue) };
    workers[w.name] = (outbound) => `(
    modules = [${ordered.map((m) => moduleEntry(m, w.name)).join(", ")}],
    compatibilityDate = ${str(cfg.compatibility_date)},
    compatibilityFlags = [${(cfg.compatibility_flags ?? []).map(str).join(", ")}],
    bindings = [${bindings.map((b) => b.capnp).join(",\n      ")}],
    globalOutbound = ${str(outbound)},
  )`;

    let frontBindings = `(name = "WORKER", service = "${w.name}")`;
    if (cfg.assets?.directory) {
      copyDir(path.join(src, w.app, w.assets), path.join(out, w.name, "assets"));
      services.push(`(name = "${w.name}-assets-disk", disk = (path = "/srv/ltds/${w.name}/assets", writable = false))`);
      services.push(`(name = "${w.name}-assets", worker = (modules = [(name = "assets.js", esModule = embed "shims/assets.js")], compatibilityDate = "2026-07-16",
      bindings = [(name = "DISK", service = "${w.name}-assets-disk"), (name = "NOT_FOUND_HANDLING", text = ${str(cfg.assets.not_found_handling ?? "none")})]))`);
      frontBindings += `, (name = "ASSETS", service = "${w.name}-assets"), (name = "RUN_WORKER_FIRST", json = ${str(JSON.stringify(cfg.assets.run_worker_first ?? false))})`;
    }
    services.push(`(name = "${w.name}-front", worker = (modules = [(name = "router.js", esModule = embed "shims/assets-router.js")], compatibilityDate = "2026-07-16",
      bindings = [${frontBindings}]))`);
    const front = `${w.name}-front`;
    sockets.push(`(name = "${w.name}", address = "*:${w.port}", http = (), service = "${front}")`);
  }

  // Every service binding must name an entrypoint its target Worker exports (else workerd fails only at call time).
  for (const p of probes) {
    const target = p.capnp.match(/service = \(name = "([^"]+)"/)?.[1];
    if (p.entrypoint && !exportsOf[target]?.includes(p.entrypoint)) throw new Error(`${p.name}: ${target} does not export ${p.entrypoint}`);
  }
  const shared = [
    ...services,
    `(name = "d1-ops", external = (address = ${str(STANDIN)}, http = (injectRequestHeaders = [(name = "x-ltds-d1-database", value = "ops")])))`,
    `(name = "d1-delivery", external = (address = ${str(STANDIN)}, http = (injectRequestHeaders = [(name = "x-ltds-d1-database", value = "delivery")])))`,
    `(name = "ltds-ratelimit", external = (address = ${str(STANDIN)}, http = ()))`,
    // rqlite: one service per member, by its StatefulSet name (A's per-member URL list). Never the bare
    // rqlite-<db> name: its headless Service publishes not-ready members too (stream E).
    ...["ops", "delivery"].flatMap((db) => RQ_MEMBERS.map((i) =>
      `(name = "rqlite-${db}-${i}", external = (address = "rqlite-${db}-${i}.rqlite-${db}:4001", http = ()))`)),
    // Stream C's thumbnail renderer Service (Ops pods reach it on pod port 8080 through Service port 80).
    `(name = "ltds-thumbnail-renderer", external = (address = "thumbnail-renderer:80", http = ()))`,
    // Same reach as Cloudflare Workers: public internet only, never cluster or LAN addresses.
    `(name = "internet", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true)))`,
  ];
  const extensions = `[(modules = [
    (name = "ltds-internal:ratelimit", esModule = embed "shims/ratelimit.js", internal = true),
    (name = "ltds-internal:d1", esModule = embed "shims/d1.js", internal = true),
    (name = "ltds-internal:d1-rqlite", esModule = embed "shims/d1-rqlite.js", internal = true),
    (name = "ltds-internal:thumbnail-renderer", esModule = embed "shims/thumbnail-renderer.js", internal = true),
    (name = "ltds-internal:c-thumbnail-renderer", esModule = embed "shims/c-thumbnail-renderer.js", internal = true),
    (name = "ltds-internal:thumbnail-renderer-contract", esModule = embed "shims/thumbnail-renderer-contract.js", internal = true),
    (name = "ltds-internal:platform-stub", esModule = embed "shims/platform-stub.js", internal = true)])]`;
  const config = (outbound, extra, extraSockets = []) => `(
  services = [
    ${[...WORKERS.map((w) => `(name = "${w.name}", worker = ${workers[w.name](outbound)})`), ...shared, ...extra].join(",\n    ")}
  ],
  sockets = [
    ${[...sockets, ...extraSockets].join(",\n    ")}
  ],
  extensions = ${extensions},
)`;
  const smokeEgress = `(name = "smoke-egress", worker = (modules = [(name = "egress.js", esModule = embed "shims/smoke-egress.js")], compatibilityDate = "2026-07-16",
      bindings = [(name = "SMOKE_ISSUER_HOST", fromEnvironment = "SMOKE_ISSUER_HOST"), (name = "SMOKE_JWKS", fromEnvironment = "SMOKE_JWKS")]))`;
  // Smoke only: calls every configured Worker-to-Worker entrypoint through the same service designators.
  const probeList = str(JSON.stringify(probes.map(({ name, entrypoint }) => ({ name, entrypoint }))));
  const smokeProbe = `(name = "smoke-rpc-probe", worker = (modules = [(name = "probe.js", esModule = embed "shims/smoke-rpc-probe.js")], compatibilityDate = "2026-07-16",
      bindings = [${[...probes.map((p) => p.capnp), COMPOSED.THUMBNAIL_RENDERER, `(name = "PROBES", json = ${probeList})`].join(",\n        ")}]))`;
  const probeSocket = `(name = "smoke-rpc-probe", address = "*:8089", http = (), service = "smoke-rpc-probe")`;
  // One Config per file: workerd 2026-07-30 ignores the <const-name> argument when a file has two.
  const header = `# Generated by k3s/runtime/gen-config.mjs. Do not edit.\nusing Workerd = import "/workerd/workerd.capnp";\n\n`;
  fs.writeFileSync(path.join(out, "workerd.capnp"), `${header}# Production: Workers reach the public internet only.
const config :Workerd.Config = ${config("internet", [])};\n`);
  fs.writeFileSync(path.join(out, "workerd-smoke.capnp"), `${header}# Local smoke test only: all egress blocked and logged, Access JWKS served for a synthetic issuer.
const smoke :Workerd.Config = ${config("smoke-egress", [smokeEgress, smokeProbe], [probeSocket])};\n`);
  // Isolated staging: DNS-only sandbox, synthetic issuer. Same Workers and bindings as production; no probe socket.
  fs.writeFileSync(path.join(out, "workerd-staging.capnp"), `${header}# Isolated staging: all egress blocked and logged, Access JWKS served for a synthetic issuer.
const staging :Workerd.Config = ${config("smoke-egress", [smokeEgress])};\n`);
  fs.writeFileSync(path.join(out, "bindings.json"), JSON.stringify(review, null, 2) + "\n");
  // Guard: the bare rqlite-<db> name also resolves to not-ready members (stream E); only per-member names.
  for (const f of ["workerd.capnp", "workerd-smoke.capnp", "workerd-staging.capnp"]) {
    const bare = fs.readFileSync(path.join(out, f), "utf8").match(/"rqlite-(ops|delivery)(:\d+)?"/);
    if (bare) throw new Error(`${f}: bare rqlite address ${bare[0]}; use the per-member names`);
  }
  return review;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const review = generate({ src: arg("src", process.cwd()), bindings: arg("bindings", "/bindings"), out: arg("out", "/out") });
  for (const [name, r] of Object.entries(review)) console.log(`${name}: ${r.bindings.length} bindings, ${r.vars} vars, ${r.secrets.length} secret names`);
}
