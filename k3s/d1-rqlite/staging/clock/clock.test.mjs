// Offline self-check on injected observations (fake chronyc/ssh, sample metric files, a fake Prometheus and Kubernetes
// API via an injected fetch); no host clock is stepped, chrony is not touched, nothing leaves this process:
//   node --test k3s/d1-rqlite/staging/clock/clock.test.mjs
// Covers Hermes's clock9e9 probe scenarios in their safe form (stale, future, missing, offline, badHttp,
// unknownOffset, unsyncExtra, takeover, race, listDenied, patchDenied, patchReject, oldReference, nonzero producer).
// The alert rules have their own promtool test: ltops-clock.rules.test.yml.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observations, classify, run, parseNodes, DEFAULT_NODES, ANNOTATION } from "./clock-cordon.mjs";

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const nowS = () => Math.floor(Date.now() / 1000);
// chronyc -c tracking: f4 ref time, f5 offset, f11 root delay, f12 root dispersion, f14 leap
const tracking = ({ offset = "0.000231", leap = "Normal", refAge = 30, delay = "0.081", disp = "0.0025" } = {}) =>
  `B9C6E0F3,185.125.190.56,3,${nowS() - refAge}.1,${offset},0.000020,0.000300,-1.200,0.000,0.012,${delay},${disp},64.2,${leap}`;
const source = (ip, offset, error, reach = "377", age = "21", state = "-") => `^,${state},${ip},4,6,${reach},${age},${offset},${offset},${error}`;
const say = (lines, code = 0) => `printf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")}; exit ${code}`;

/** Runs clock-textfile.sh as node .20 with the given chronyc answers; returns the written file. */
function writeTextfile(trackingOut, sourcesOut) {
  const dir = mkdtempSync(join(tmpdir(), "clock-")), bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "hostname"), "#!/bin/sh\necho 192.168.70.20 10.42.0.1\n", { mode: 0o755 });
  writeFileSync(join(bin, "chronyc"), `#!/bin/sh\ncase "$*" in\n*tracking*) ${trackingOut} ;;\n*sources*) ${sourcesOut} ;;\nesac\n`, { mode: 0o755 });
  execFileSync("sh", [here("./clock-textfile.sh"), dir], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`,
    LTOPS_CLOCK_NODES: "192.168.70.20 192.168.70.21 192.168.70.22" } });
  assert.deepEqual(readdirSync(dir).sort(), ["bin", "ltops_clock.prom"], "no temp file left behind");
  return readFileSync(join(dir, "ltops_clock.prom"), "utf8");
}
const peers = say([source("185.125.190.56", "0.000100", "0.045", "377", "40", "*"), source("192.168.70.21", "-0.000412", "0.000310"), source("192.168.70.22", "0.0", "0.0", "0")]);

test("textfile writer: chrony tracking and per-peer measurements, own address skipped, unreachable peer = up 0", () => {
  const f = writeTextfile(say([tracking()]), peers);
  assert.match(f, /^ltops_clock_synced 1\nltops_clock_source_offset_seconds 0.000100\nltops_clock_offset_seconds 0.000231\nltops_clock_reference_age_seconds 3[01]\nltops_clock_upstream_error_seconds 0.043000\n/);
  assert.match(f, /\nltops_clock_peer_up\{peer="192.168.70.21"\} 1\nltops_clock_peer_offset_seconds\{peer="192.168.70.21"\} -0.000412\nltops_clock_peer_error_seconds\{peer="192.168.70.21"\} 0.000310\nltops_clock_peer_age_seconds\{peer="192.168.70.21"\} 21\n/);
  assert.match(f, /\nltops_clock_peer_up\{peer="192.168.70.22"\} 0\nltops_clock_updated_timestamp_seconds \d+\n$/);
  assert.doesNotMatch(f, /192\.168\.70\.20"|185\.125/);
});

test("textfile writer: unhealthy unless chronyc succeeded with a fresh reference, low upstream error and Normal leap", () => {
  const synced = (t) => writeTextfile(t, peers).match(/^ltops_clock_synced (\d)$/m)[1];
  assert.equal(synced("echo '506 Cannot talk to daemon'; exit 1"), "0", "chronyd down");
  assert.equal(synced(say([tracking()], 1)), "0", "nonzero chronyc exit with well-formed CSV (Hermes oldReferenceNonzeroProducer)");
  assert.equal(synced(say([tracking({ refAge: 1300 })])), "0", "reference older than 1200 s");
  assert.equal(synced(say([tracking({ refAge: -600 })])), "0", "reference time in the future");
  assert.equal(synced(say([tracking({ disp: "0.2" })])), "0", "upstream error 0.24 s over 0.1 s");
  assert.equal(synced(say([tracking({ leap: "Not synchronised" })])), "0");
  assert.equal(synced(say([tracking({ offset: "nan" })])), "0", "unparsable offset");
  assert.equal(synced(say(["garbage"])), "0");
  assert.equal(writeTextfile(say([tracking()]), say([source("185.125.190.56", "0.000100", "0.045")])).match(/^ltops_clock_synced (\d)$/m)[1], "0",
    "no selected (*) source: no measured source offset, so not healthy");
  assert.equal(writeTextfile(say([tracking()]), say([source("185.125.190.56", "0.000100", "0.045", "377", "40", "*")], 1)).match(/^ltops_clock_synced (\d)$/m)[1], "0",
    "chronyc sources failed");
  const down = writeTextfile("exit 1", "exit 1");
  assert.match(down, /^ltops_clock_synced 0\nltops_clock_peer_up\{peer="192.168.70.21"\} 0\nltops_clock_peer_up\{peer="192.168.70.22"\} 0\nltops_clock_updated_timestamp_seconds \d+\n$/);
  assert.match(writeTextfile(say([tracking({ refAge: 1300 })]), peers), /\nltops_clock_reference_age_seconds 130[01]\n/, "the reason stays visible");
});

/** Runs check-clock.sh on a metrics file at a fixed "now". */
function check(prom, ...args) {
  try { return { code: 0, out: execFileSync("sh", [here("./check-clock.sh"), "prod1", ...args], { input: prom, env: { ...process.env, CHECK_NOW: "1796440030" } }).toString() }; }
  catch (e) { return { code: e.status, out: e.stdout.toString() }; }
}
const prom = ({ synced = 1, source = "0.0012", updated = 1796440000, peers }) => [...(synced === null ? [] : [`ltops_clock_synced ${synced}`]),
  ...(source === null ? [] : [`ltops_clock_source_offset_seconds ${source}`]),
  ...Object.entries(peers).flatMap(([p, m]) => m ? [`ltops_clock_peer_up{peer="${p}"} 1`, `ltops_clock_peer_offset_seconds{peer="${p}"} ${m[0]}`,
    `ltops_clock_peer_error_seconds{peer="${p}"} ${m[1]}`, `ltops_clock_peer_age_seconds{peer="${p}"} ${m[2] ?? 20}`] : [`ltops_clock_peer_up{peer="${p}"} 0`]),
  `ltops_clock_updated_timestamp_seconds ${updated}`].join("\n") + "\n";
const okPeers = { "192.168.70.21": ["-0.000412", "0.000310"], "192.168.70.22": ["0.0021", "0.0004"] };

test("pre-deploy check: primary gate is offset to the time source <= 5 ms, synced and fresh; pair bound is diagnostic", () => {
  assert.equal(check(prom({ peers: okPeers })).code, 0);
  assert.equal(check(prom({ source: "-0.0049", peers: okPeers })).code, 0);
  const over = check(prom({ source: "-0.0051", peers: okPeers }));
  assert.equal(over.code, 1); assert.match(over.out, /^clock prod1 FAIL source-offset:-0.0051$/m);
  assert.match(check(prom({ source: null, peers: okPeers })).out, /FAIL source-offset:unknown/, "missing source offset is unknown, not healthy");
  assert.match(check(prom({ source: "NaN", peers: okPeers })).out, /FAIL source-offset:unknown/);
  assert.equal(check(prom({ synced: 0, peers: okPeers })).code, 1);
  assert.match(check(prom({ synced: null, peers: okPeers })).out, /FAIL unsynchronised/, "missing synced is unknown, not healthy");
  assert.match(check(prom({ updated: 1796439900, peers: okPeers })).out, /FAIL stale/);
  assert.match(check(prom({ updated: 1796443630, peers: okPeers })).out, /FAIL future/, "one hour in the future");
  assert.equal(check("").code, 1);
  assert.equal(check(prom({ source: "0.0021", peers: okPeers }), "0.002").code, 1, "bound is a parameter");
  // diagnostic only: a 10.2 ms pair, an unmeasured peer, an unknown peer offset are printed, never fail the check
  const pair = check(prom({ peers: { "192.168.70.21": ["-0.0098", "0.0004"], "192.168.70.22": null } }));
  assert.equal(pair.code, 0, pair.out);
  assert.match(pair.out, /diagnostic peer 192.168.70.21 .*OVER pair bound/); assert.match(pair.out, /diagnostic peer 192.168.70.22 no fresh measurement/);
  assert.match(pair.out, /diagnostic peers measured: 1/);
  assert.equal(check(prom({ peers: { ...okPeers, "192.168.70.22": ["NaN", "0.0003"] } })).code, 0);
});

test("deploy gate: runs the deploy only if every node's file is readable and passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  const files = { prod1: prom({ updated: nowS(), peers: okPeers }), prod2: prom({ updated: nowS(), peers: okPeers }), prod3: prom({ updated: nowS(), peers: okPeers }) };
  const gate = (over) => {
    for (const [n, body] of Object.entries({ ...files, ...over })) writeFileSync(join(dir, n), body ?? "");
    // fake reader in place of ssh: "<reader> <node> cat <file>"; a node named "down" fails like an unreachable host
    writeFileSync(join(dir, "read.sh"), `#!/bin/sh\n[ -s "${dir.replace(/\\/g, "/")}/$1" ] || [ "$1" != down ] || exit 255\ncat "${dir.replace(/\\/g, "/")}/$1"\n`, { mode: 0o755 });
    return spawnSync("sh", [here("./deploy-gate.sh"), "--", "sh", "-c", `echo DEPLOYED > "${dir.replace(/\\/g, "/")}/deployed"`],
      { env: { ...process.env, CLOCK_GATE_READ: `sh ${dir.replace(/\\/g, "/")}/read.sh`, CLOCK_GATE_NODES: over?.nodes ?? "prod1 prod2 prod3" }, encoding: "utf8" });
  };
  const deployed = () => { try { return readFileSync(join(dir, "deployed"), "utf8").trim(); } catch { return null; } };
  let r = gate({ prod2: prom({ synced: 0, updated: nowS(), peers: okPeers }) });
  assert.equal(r.status, 1); assert.equal(deployed(), null, "one bad node blocks the deploy");
  r = gate({ nodes: "prod1 down prod3" });
  assert.equal(r.status, 1); assert.match(r.stdout, /clock down FAIL unreadable/); assert.equal(deployed(), null);
  r = gate({ prod3: "" });
  assert.equal(r.status, 1); assert.match(r.stdout, /clock prod3 FAIL empty/); assert.equal(deployed(), null);
  r = gate({});
  assert.equal(r.status, 0, r.stderr); assert.equal(deployed(), "DEPLOYED");
  assert.equal(spawnSync("sh", [here("./deploy-gate.sh")]).status, 2, "no deploy command: refuses");
});

// ---- cordon controller: fake Prometheus + Kubernetes API through an injected fetch ----
const NODES = parseNodes(DEFAULT_NODES), NOW = 1796440030;
const IPS = { prod1: "192.168.70.20", prod2: "192.168.70.21", prod3: "192.168.70.22" };
/** Prometheus vector; skew[a][b] = a's measured offset to b (seconds). Extra nodes allowed. */
function vector({ synced = {}, source = {}, updated = {}, skew = {}, ips = Object.values(IPS), drop = [] }) {
  const out = [];
  const s = (name, ip, v, peer) => out.push({ metric: { __name__: `ltops_clock_${name}`, job: "k3s-nodes", instance: `${ip}:9100`, ...(peer && { peer }) }, value: [NOW, String(v)] });
  for (const ip of ips) {
    if (drop.includes(ip)) continue;
    s("synced", ip, synced[ip] ?? 1); s("updated_timestamp_seconds", ip, updated[ip] ?? NOW - 30);
    if (source[ip] !== null) s("source_offset_seconds", ip, source[ip] ?? 0.0011);
    for (const p of ips) if (p !== ip) {
      const o = skew[ip]?.[p];
      if (o === undefined) { s("peer_up", ip, 1, p); s("peer_offset_seconds", ip, 0.0004, p); s("peer_error_seconds", ip, 0.0003, p); s("peer_age_seconds", ip, 20, p); continue; }
      if (o === null) { s("peer_up", ip, 0, p); continue; }
      s("peer_up", ip, 1, p); s("peer_offset_seconds", ip, o, p); s("peer_error_seconds", ip, 0.0003, p); s("peer_age_seconds", ip, 20, p);
    }
  }
  return out;
}
const ok = (v) => new Response(JSON.stringify({ status: "success", data: { resultType: "vector", result: v } }), { status: 200 });

/** Fake cluster: nodes by name, each { unschedulable, rv, ip, annotations }. Records every call. */
function cluster({ prom, nodes = {}, onGet, onPatch } = {}) {
  const state = Object.fromEntries(Object.entries(IPS).map(([n, ip]) => [n, { unschedulable: false, rv: "100", ip, annotations: {}, ...nodes[n] }]));
  const calls = [];
  const fetch = async (url, init = {}) => {
    assert.ok(init.signal instanceof AbortSignal, `deadline on ${url}`);
    const u = new URL(url), method = init.method ?? "GET";
    calls.push(`${method} ${u.host}${u.pathname}`);
    if (u.host === "prom.invalid") return typeof prom === "function" ? prom(init) : ok(prom);
    const name = u.pathname.match(/^\/api\/v1\/nodes\/([^/]+)$/)?.[1];
    assert.ok(name, `only node-by-name calls: ${url}`);
    const n = state[name];
    if (method === "GET") {
      if (onGet) { const r = await onGet(name, n); if (r) return r; }
      if (!n) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ metadata: { name, resourceVersion: n.rv, annotations: n.annotations },
        spec: n.unschedulable ? { unschedulable: true } : {}, status: { addresses: [{ type: "InternalIP", address: n.ip }] } }));
    }
    assert.equal(method, "PATCH");
    assert.equal(init.headers["content-type"], "application/merge-patch+json");
    const body = JSON.parse(init.body);
    assert.deepEqual(Object.keys(body).sort(), ["metadata", "spec"]);
    assert.deepEqual(body.spec, { unschedulable: true }, "cordon only");
    assert.deepEqual(body.metadata.annotations, { [ANNOTATION]: "true" });
    if (onPatch) { const r = await onPatch(name, n, body); if (r) return r; }
    if (body.metadata.resourceVersion !== n.rv) return new Response('{"reason":"Conflict"}', { status: 409 });
    Object.assign(n, { unschedulable: true, rv: String(Number(n.rv) + 1), annotations: { ...n.annotations, ...body.metadata.annotations } });
    return new Response("{}");
  };
  return { state, calls, fetch };
}
async function go(c, nodes = NODES) {
  const lines = [];
  const code = await run({ fetch: c.fetch, prometheus: "http://prom.invalid", api: "https://kube.invalid", headers: {}, nodes, now: () => NOW, log: (l) => lines.push(l) });
  return { code, log: lines.join("\n") };
}
const outlier20 = { "192.168.70.20": { "192.168.70.21": 0.012, "192.168.70.22": 0.0125 },
  "192.168.70.21": { "192.168.70.20": -0.012 }, "192.168.70.22": { "192.168.70.20": -0.0125 } };
const patched = (c) => c.calls.filter((x) => x.startsWith("PATCH")).map((x) => x.split("/").pop());

const bad20 = { "192.168.70.20": 0.0072 }; // prod1 7.2 ms from its selected source

test("cordon: offset to the time source over 5 ms, unsynchronised, or stale; resourceVersion-guarded; healthy run writes nothing", async () => {
  let c = cluster({ prom: vector({}) });
  assert.deepEqual(await go(c).then((r) => r.code), 0);
  assert.deepEqual(c.calls, ["GET prom.invalid/api/v1/query"], "nothing touched when healthy");
  c = cluster({ prom: vector({ source: { ...bad20, "192.168.70.21": -0.0049 } }) });
  const r = await go(c);
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(patched(c), ["prod1"]);
  assert.match(r.log, /prod1 192.168.70.20: source offset 0.0072 action=cordon/);
  assert.equal(c.state.prod1.unschedulable, true);
  assert.equal(c.state.prod1.annotations[ANNOTATION], "true");
  c = cluster({ prom: vector({ source: { "192.168.70.22": -0.0051 } }) });
  assert.equal((await go(c)).code, 0); assert.deepEqual(patched(c), ["prod3"], "negative offsets count too");
  c = cluster({ prom: vector({ synced: { "192.168.70.22": 0 } }) });
  assert.equal((await go(c)).code, 0); assert.deepEqual(patched(c), ["prod3"], "fresh synced 0");
  c = cluster({ prom: vector({ updated: { "192.168.70.21": NOW - 121 } }) });
  assert.equal((await go(c)).code, 0); assert.deepEqual(patched(c), ["prod2"], "stale while the other nodes are fresh");
});

test("cordon: the node-to-node pair bound is a diagnostic only, never a cordon", async () => {
  const outlier20 = { "192.168.70.20": { "192.168.70.21": 0.012, "192.168.70.22": 0.0125 },
    "192.168.70.21": { "192.168.70.20": -0.012 }, "192.168.70.22": { "192.168.70.20": -0.0125 } };
  const c = cluster({ prom: vector({ skew: outlier20 }) }), r = await go(c);
  assert.equal(r.code, 0); assert.deepEqual(patched(c), []);
  assert.match(r.log, /prod1 192.168.70.20: ok source offset 0.0011; diagnostic: pair bound over vs prod2,prod3 action=none/);
});

test("cordon: unknown is visible (exit 1), never healthy and never a cordon (future, missing, unknown values, all stale)", async () => {
  for (const [label, v, why] of [
    ["future", vector({ updated: { "192.168.70.21": NOW + 3600 }, source: bad20 }), /prod2 192.168.70.21: UNKNOWN future timestamp/],
    ["missing", vector({ drop: ["192.168.70.21"], source: bad20 }), /prod2 192.168.70.21: UNKNOWN missing/],
    ["unknownSynced", vector({ synced: { "192.168.70.21": "NaN" }, source: bad20 }), /prod2 192.168.70.21: UNKNOWN incomplete/],
    ["unknownOffset", vector({ source: { ...bad20, "192.168.70.21": "NaN" } }), /prod2 192.168.70.21: UNKNOWN source offset missing/],
    ["noOffset", vector({ source: { ...bad20, "192.168.70.21": null } }), /prod2 192.168.70.21: UNKNOWN source offset missing/],
  ]) {
    const c = cluster({ prom: v }), r = await go(c);
    assert.equal(r.code, 1, label); assert.match(r.log, why, label);
    assert.deepEqual(patched(c), ["prod1"], `${label}: the known bad node is still cordoned, the unknown node is not`);
  }
  const stale = { "192.168.70.20": NOW - 200, "192.168.70.21": NOW - 200, "192.168.70.22": NOW - 200 };
  const c = cluster({ prom: vector({ updated: stale }) }), r = await go(c);
  assert.equal(r.code, 1); assert.deepEqual(patched(c), [], "every node stale at once is a pipeline failure: no mass cordon");
  assert.match(r.log, /prod1 192.168.70.20: UNKNOWN stale \(every listed node stale\)/);
});

test("cordon: Prometheus offline, 503 or non-success answer: no action at all, exit 1 (offline, badHttp)", async () => {
  for (const prom of [
    () => { throw new TypeError("fetch failed"); },
    () => new Response(JSON.stringify({ status: "success", data: { resultType: "vector", result: vector({ source: bad20 }) } }), { status: 503 }),
    () => new Response(JSON.stringify({ status: "error", error: "query timed out" }), { status: 200 }),
    () => new Response("<html>bad gateway</html>", { status: 200 }),
    () => new Response(JSON.stringify({ status: "success", data: { resultType: "matrix", result: [] } })),
  ]) {
    const c = cluster({ prom }), r = await go(c);
    assert.equal(r.code, 1); assert.match(r.log, /UNKNOWN all nodes: prometheus/); assert.deepEqual(c.calls, ["GET prom.invalid/api/v1/query"]);
  }
});

test("cordon: deadlines on every call; a hung API call is aborted and the other nodes still run", async () => {
  const hang = (init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason)));
  const all = { "192.168.70.20": 0 , "192.168.70.21": 0, "192.168.70.22": 0 };
  const c = cluster({ prom: vector({ synced: all }) });
  const f = c.fetch;
  c.fetch = (url, init = {}) => url.endsWith("/nodes/prod1") && !init.method ? (f(url, init), hang(init)) : f(url, init);
  const t = Date.now(), r = await go(c);
  assert.ok(Date.now() - t < 9500, "bounded by the 8 s deadline");
  assert.equal(r.code, 1); assert.match(r.log, /prod1 .*cordon FAILED: .*(timeout|abort)/i);
  assert.deepEqual(patched(c), ["prod2", "prod3"]);
});

test("cordon: never claims a human cordon, never touches unlisted nodes, loses races safely (takeover, unsyncExtra, race)", async () => {
  // takeover: prod1 already cordoned by a person -> no patch, annotation not added
  let c = cluster({ prom: vector({ source: bad20 }), nodes: { prod1: { unschedulable: true, annotations: { "ops/maintenance": "beau" } } } });
  let r = await go(c);
  assert.equal(r.code, 0); assert.deepEqual(patched(c), []); assert.equal(c.state.prod1.annotations[ANNOTATION], undefined);
  assert.match(r.log, /already unschedulable, action=none/);
  // unsyncExtra: a fourth node reporting to Prometheus is ignored entirely; only prod1-3 are ever requested
  c = cluster({ prom: vector({ ips: [...Object.values(IPS), "192.168.70.23"], synced: { "192.168.70.23": 0 } }) });
  r = await go(c);
  assert.equal(r.code, 0); assert.deepEqual(c.calls, ["GET prom.invalid/api/v1/query"]);
  // race: a person cordons (and the resourceVersion moves) between our GET and PATCH -> 409, nothing written by us
  c = cluster({ prom: vector({ source: bad20 }), onPatch: (name, n) => { Object.assign(n, { unschedulable: true, rv: "777", annotations: { "ops/maintenance": "beau" } }); } });
  r = await go(c);
  assert.equal(r.code, 1); assert.match(r.log, /prod1 .*cordon FAILED: patch: HTTP 409 \(node changed since read/);
  assert.deepEqual(c.state.prod1.annotations, { "ops/maintenance": "beau" }, "the person's state stands");
  // identity: a node named prod1 whose InternalIP is not .20 is not patched
  c = cluster({ prom: vector({ source: bad20 }), nodes: { prod1: { ip: "192.168.70.99" } } });
  r = await go(c);
  assert.equal(r.code, 1); assert.deepEqual(patched(c), []); assert.match(r.log, /identity/);
});

test("cordon: get denied, patch denied or patch transport error on one node do not skip the others (listDenied, patchDenied, patchReject)", async () => {
  const bad3 = { "192.168.70.20": 0, "192.168.70.21": 0, "192.168.70.22": 0 };
  for (const [label, opts, failLine] of [
    ["getDenied", { onGet: (name) => name === "prod1" && new Response('{"reason":"Forbidden"}', { status: 403 }) }, /prod1 .*cordon FAILED: get: HTTP 403/],
    ["patchDenied", { onPatch: (name) => name === "prod1" && new Response('{"reason":"Forbidden"}', { status: 403 }) }, /prod1 .*cordon FAILED: patch: HTTP 403/],
    ["patchReject", { onPatch: (name) => { if (name === "prod1") throw new TypeError("fetch failed"); } }, /prod1 .*cordon FAILED: fetch failed/],
  ]) {
    const c = cluster({ prom: vector({ synced: bad3 }), ...opts }), r = await go(c);
    assert.equal(r.code, 1, label); assert.match(r.log, failLine, label);
    assert.deepEqual(patched(c).filter((n) => n !== "prod1"), ["prod2", "prod3"], `${label}: later nodes still handled`);
    assert.equal(c.state.prod2.unschedulable && c.state.prod3.unschedulable, true, label);
  }
});

test("cordon: never uncordons, including its own cordon once the clock recovers", async () => {
  const c = cluster({ prom: vector({}), nodes: { prod1: { unschedulable: true, annotations: { [ANNOTATION]: "true" } } } });
  const r = await go(c);
  assert.equal(r.code, 0); assert.deepEqual(c.calls, ["GET prom.invalid/api/v1/query"]);
  assert.equal(c.state.prod1.unschedulable, true);
});

test("classify and parseNodes: unit checks", () => {
  const obs = observations(vector({ synced: { "192.168.70.21": 0 }, updated: { "192.168.70.22": NOW - 121 } }));
  assert.deepEqual(classify(obs, NODES, NOW), { prod1: { state: "ok", why: "ok source offset 0.0011" },
    prod2: { state: "bad", why: "unsynchronised" }, prod3: { state: "bad", why: "stale" } });
  assert.throws(() => parseNodes("prod1=not-an-ip"), /CLOCK_NODES/);
  assert.deepEqual(observations([{ metric: { __name__: "ltops_clock_synced", job: "other", instance: "192.168.70.20:9100" }, value: [0, "1"] }]), {}, "other jobs ignored");
});
