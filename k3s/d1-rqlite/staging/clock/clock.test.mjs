// Offline self-check on injected observations (fake chronyc/date/ssh, sample metric files, a fake Prometheus and
// Kubernetes API via an injected fetch); no host clock is stepped, chrony is not touched, nothing leaves this process:
//   node --test k3s/d1-rqlite/staging/clock/clock.test.mjs
// Includes, in their safe form, every repro from Hermes's clock9e9 and clock3c5 reviews (the latter's probes.mjs:
// positive controls, stale outcomes, identity/duplicates, null values, missing resourceVersion, unreachable selected
// source, writer read failure end to end). The alert rules have their own promtool test: ltops-clock.rules.test.yml.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observations, classify, run, parseNodes, DEFAULT_NODES, ANNOTATION } from "./clock-cordon.mjs";

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const NOW = 1796440030;
const NODES = parseNodes(DEFAULT_NODES), [A, B, C] = NODES;
const IPS = Object.fromEntries(NODES.map((n) => [n.name, n.ip]));

// ---------------------------------------------------------------- textfile writer (fake chronyc, hostname, date)
// chronyc -c tracking: f2 reference address, f4 ref time, f5 offset, f11 root delay, f12 root dispersion, f14 leap
const tracking = ({ addr = "185.125.190.56", offset = "0.000231", leap = "Normal", refAge = 30, delay = "0.081", disp = "0.0025" } = {}) =>
  `B9C6E0F3,${addr},3,${NOW - refAge}.1,${offset},0.000020,0.000300,-1.200,0.000,0.012,${delay},${disp},64.2,${leap}`;
// chronyc -c sources: mode,state,address,stratum,poll,reach,lastRx,adjusted offset,measured offset,error
const source = (ip, offset, error, { reach = "377", age = "21", state = "-" } = {}) => `^,${state},${ip},4,6,${reach},${age},${offset},${offset},${error}`;
const selected = (o = {}) => source("185.125.190.56", "0.000100", "0.045", { age: "40", state: "*", ...o });
const say = (lines, code = 0) => `printf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")}; exit ${code}`;
const peerRows = [source("192.168.70.21", "-0.000412", "0.000310"), source("192.168.70.22", "0.0", "0.0", { reach: "0" })];
const goodSources = say([selected(), ...peerRows]);

/** Runs clock-textfile.sh as node .20 with the given chronyc answers; returns the written file. */
function writeTextfile(trackingOut, sourcesOut) {
  const dir = mkdtempSync(join(tmpdir(), "clock-")), bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "hostname"), "#!/bin/sh\necho 192.168.70.20 10.42.0.1\n", { mode: 0o755 });
  writeFileSync(join(bin, "date"), `#!/bin/sh\necho ${NOW}\n`, { mode: 0o755 });
  writeFileSync(join(bin, "chronyc"), `#!/bin/sh\ncase "$*" in\n*tracking*) ${trackingOut} ;;\n*sources*) ${sourcesOut} ;;\nesac\n`, { mode: 0o755 });
  execFileSync("sh", [here("./clock-textfile.sh"), dir], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`,
    LTOPS_CLOCK_NODES: "192.168.70.20 192.168.70.21 192.168.70.22" } });
  assert.deepEqual(readdirSync(dir).sort(), ["bin", "ltops_clock.prom"], "no temp file left behind");
  return readFileSync(join(dir, "ltops_clock.prom"), "utf8");
}
const metric = (f, name) => f.match(new RegExp(`^ltops_clock_${name} (\\S+)$`, "m"))?.[1];

test("writer: healthy read publishes read_ok 1, synced 1, the selected source's offset and age, and peer diagnostics", () => {
  const f = writeTextfile(say([tracking()]), goodSources);
  assert.equal(f, ["ltops_clock_read_ok 1", "ltops_clock_synced 1", "ltops_clock_source_offset_seconds 0.000100", "ltops_clock_source_age_seconds 40",
    "ltops_clock_offset_seconds 0.000231", "ltops_clock_reference_age_seconds 30", "ltops_clock_upstream_error_seconds 0.043000",
    'ltops_clock_peer_up{peer="192.168.70.21"} 1', 'ltops_clock_peer_offset_seconds{peer="192.168.70.21"} -0.000412',
    'ltops_clock_peer_error_seconds{peer="192.168.70.21"} 0.000310', 'ltops_clock_peer_age_seconds{peer="192.168.70.21"} 21',
    'ltops_clock_peer_up{peer="192.168.70.22"} 0', `ltops_clock_updated_timestamp_seconds ${NOW}`].join("\n") + "\n");
});

test("writer: chrony read but reporting a bad state publishes an observed synced 0 (read_ok 1)", () => {
  for (const [label, trk, src] of [
    ["reference older than 1200 s", tracking({ refAge: 1300 }), goodSources],
    ["reference time in the future", tracking({ refAge: -600 }), goodSources],
    ["upstream error 0.24 s over 0.1 s", tracking({ disp: "0.2" }), goodSources],
    ["leap not Normal", tracking({ leap: "Not synchronised" }), goodSources],
    ["no selected source", tracking(), say([source("185.125.190.56", "0.0001", "0.045"), ...peerRows])],
    ["two selected sources", tracking(), say([selected(), source("185.125.190.57", "0.0001", "0.045", { state: "*" })])],
    ["selected LastRx 5000 and reach 0 (Hermes clock3c5 probe 6)", tracking(), say([selected({ age: "5000", reach: "0" })])],
    ["selected LastRx 5000", tracking(), say([selected({ age: "5000" })])],
    ["selected unreachable (reach 0)", tracking(), say([selected({ reach: "0" })])],
    ["selected LastRx not a number", tracking(), say([selected({ age: "-" })])],
    ["selected source is not the one tracking names", tracking({ addr: "185.125.190.57" }), goodSources],
  ]) {
    const f = writeTextfile(say([trk]), src);
    assert.equal(metric(f, "read_ok"), "1", label);
    assert.equal(metric(f, "synced"), "0", label);
  }
  // an unusable selected source publishes no source offset at all
  const f = writeTextfile(say([tracking()]), say([selected({ age: "5000", reach: "0" })]));
  assert.equal(metric(f, "source_offset_seconds"), undefined);
});

test("writer: a failed chrony read is UNKNOWN: read_ok 0 and no synced, offsets or peers (never synced 0)", () => {
  for (const [label, trk, src] of [
    ["both commands fail (Hermes clock3c5 probe 7)", say([tracking()], 1), say([selected()], 1)],
    ["tracking fails with well-formed CSV", say([tracking()], 1), goodSources],
    ["sources fails", say([tracking()]), say([selected()], 1)],
    ["chronyd down", "echo '506 Cannot talk to daemon'; exit 1", "echo '506 Cannot talk to daemon'; exit 1"],
    ["tracking output unparsable", say(["garbage"]), goodSources],
    ["tracking offset not a number", say([tracking({ offset: "nan" })]), goodSources],
  ]) {
    const f = writeTextfile(trk, src);
    assert.equal(f, `ltops_clock_read_ok 0\nltops_clock_updated_timestamp_seconds ${NOW}\n`, label);
  }
});

// ---------------------------------------------------------------- pre-deploy check
function check(prom, ...args) {
  const r = spawnSync("sh", [here("./check-clock.sh"), "prod1", ...args], { input: prom, env: { ...process.env, CHECK_NOW: String(NOW) }, encoding: "utf8" });
  return { code: r.status, out: r.stdout };
}
const okPeers = { "192.168.70.21": ["-0.000412", "0.000310"], "192.168.70.22": ["0.0021", "0.0004"] };
const prom = ({ readOk = 1, synced = 1, source = "0.0012", updated = NOW - 30, peers = okPeers, extra = [] } = {}) => [
  ...(readOk === null ? [] : [`ltops_clock_read_ok ${readOk}`]),
  ...(synced === null ? [] : [`ltops_clock_synced ${synced}`]),
  ...(source === null ? [] : [`ltops_clock_source_offset_seconds ${source}`]),
  ...Object.entries(peers).flatMap(([p, m]) => m ? [`ltops_clock_peer_up{peer="${p}"} 1`, `ltops_clock_peer_offset_seconds{peer="${p}"} ${m[0]}`,
    `ltops_clock_peer_error_seconds{peer="${p}"} ${m[1]}`, `ltops_clock_peer_age_seconds{peer="${p}"} ${m[2] ?? 20}`] : [`ltops_clock_peer_up{peer="${p}"} 0`]),
  ...extra, ...(updated === null ? [] : [`ltops_clock_updated_timestamp_seconds ${updated}`])].join("\n") + "\n";

test("pre-deploy check: passes only on a readable, synchronised, fresh node within 5 ms of its source", () => {
  assert.equal(check(prom()).code, 0);
  assert.equal(check(prom({ source: "-0.005" })).code, 0, "exactly 5 ms passes");
  for (const [label, p, why] of [
    ["over", prom({ source: "-0.00501" }), /FAIL source-offset:-0.00501$/m],
    ["unsynchronised", prom({ synced: 0 }), /FAIL unsynchronised/],
    ["read failed", prom({ readOk: 0, synced: null, source: null }), /FAIL unknown:chrony-read-failed/],
    ["no read status", prom({ readOk: null }), /FAIL unknown:chrony-read-failed/],
    ["synced missing", prom({ synced: null }), /FAIL unsynchronised/],
    ["source missing", prom({ source: null }), /FAIL source-offset:unknown/],
    ["source NaN", prom({ source: "NaN" }), /FAIL source-offset:unknown/],
    ["stale", prom({ updated: NOW - 121 }), /FAIL stale/],
    ["future, one hour", prom({ updated: NOW + 3600 }), /FAIL future/],
    ["no timestamp", prom({ updated: null }), /FAIL stale/],
    ["duplicate source line", prom({ extra: ["ltops_clock_source_offset_seconds 0.0001"] }), /FAIL duplicate:src/],
    ["duplicate synced line", prom({ extra: ["ltops_clock_synced 1"] }), /FAIL duplicate:synced/],
    ["empty", "", /FAIL/],
  ]) {
    const r = check(p);
    assert.equal(r.code, 1, label); assert.match(r.out, why, label);
  }
  assert.equal(check(prom({ source: "0.0021" }), "0.002").code, 1, "bound is a parameter");
});

test("pre-deploy check: the writer's unreachable/aged selected source fails end to end (Hermes clock3c5 probe 6)", () => {
  const f = writeTextfile(say([tracking()]), say([selected({ age: "5000", reach: "0" })]));
  const r = check(f);
  assert.equal(r.code, 1); assert.match(r.out, /FAIL unsynchronised source-offset:unknown/);
  const read = check(writeTextfile(say([tracking()], 1), say([selected()], 1)));
  assert.equal(read.code, 1); assert.match(read.out, /FAIL unknown:chrony-read-failed/);
});

test("pre-deploy check: the node-to-node pair bound is diagnostic only", () => {
  const pair = check(prom({ peers: { "192.168.70.21": ["-0.0098", "0.0004"], "192.168.70.22": null } }));
  assert.equal(pair.code, 0, pair.out);
  assert.match(pair.out, /diagnostic peer 192.168.70.21 .*OVER pair bound/);
  assert.match(pair.out, /diagnostic peer 192.168.70.22 no fresh measurement/);
  assert.match(pair.out, /diagnostic peers measured: 1/);
});

test("deploy gate: runs the deploy only if every node's file is readable and passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-")), d = dir.replace(/\\/g, "/");
  const fresh = () => prom({ updated: Math.floor(Date.now() / 1000) });
  const gate = (over = {}) => {
    for (const [n, body] of Object.entries({ prod1: fresh(), prod2: fresh(), prod3: fresh(), ...over })) if (n !== "nodes") writeFileSync(join(dir, n), body);
    // fake reader in place of ssh: "<reader> <node> cat <file>"; a node named "down" fails like an unreachable host
    writeFileSync(join(dir, "read.sh"), `#!/bin/sh\n[ "$1" != down ] || exit 255\ncat "${d}/$1"\n`, { mode: 0o755 });
    return spawnSync("sh", [here("./deploy-gate.sh"), "--", "sh", "-c", `echo DEPLOYED > "${d}/deployed"`],
      { env: { ...process.env, CLOCK_GATE_READ: `sh ${d}/read.sh`, CLOCK_GATE_NODES: over.nodes ?? "prod1 prod2 prod3" }, encoding: "utf8" });
  };
  const deployed = () => { try { return readFileSync(join(dir, "deployed"), "utf8").trim(); } catch { return null; } };
  let r = gate({ prod2: prom({ synced: 0, updated: Math.floor(Date.now() / 1000) }) });
  assert.equal(r.status, 1); assert.equal(deployed(), null, "one bad node blocks the deploy");
  r = gate({ prod2: prom({ readOk: 0, synced: null, source: null, updated: Math.floor(Date.now() / 1000) }) });
  assert.equal(r.status, 1); assert.equal(deployed(), null, "one unknown node blocks the deploy");
  r = gate({ nodes: "prod1 down prod3" });
  assert.equal(r.status, 1); assert.match(r.stdout, /clock down FAIL unreadable/); assert.equal(deployed(), null);
  r = gate({ prod3: "" });
  assert.equal(r.status, 1); assert.match(r.stdout, /clock prod3 FAIL empty/); assert.equal(deployed(), null);
  r = gate();
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(deployed(), "DEPLOYED");
  assert.equal(spawnSync("sh", [here("./deploy-gate.sh")]).status, 2, "no deploy command: refuses");
});

// ---------------------------------------------------------------- cordon controller (fake Prometheus + Kubernetes API)
/** One Prometheus sample. val null stays null (malformed), port and extra labels can be overridden. */
const row = (n, key, val, { port = 9100, labels = {} } = {}) => ({ metric: { __name__: `ltops_clock_${key}`, job: "k3s-nodes", instance: `${n.ip}:${port}`, ...labels },
  value: [NOW, val === null ? null : String(val)] });
/** A node's primary series; "omit" leaves a series out. */
const metrics = (n, { updated = NOW - 30, readOk = 1, syn = 1, off = 0.001 } = {}) =>
  [["updated_timestamp_seconds", updated], ["read_ok", readOk], ["synced", syn], ["source_offset_seconds", off]]
    .filter(([, v]) => v !== "omit").map(([k, v]) => row(n, k, v));
const healthy = () => NODES.flatMap((n) => metrics(n));
const peerRowsFor = (n, skew) => NODES.filter((p) => p !== n).flatMap((p) => [
  row(n, "peer_up", 1, { labels: { peer: p.ip } }), row(n, "peer_offset_seconds", skew?.[p.name] ?? 0.0004, { labels: { peer: p.ip } }),
  row(n, "peer_error_seconds", 0.0003, { labels: { peer: p.ip } }), row(n, "peer_age_seconds", 20, { labels: { peer: p.ip } })]);
const ok = (v) => Response.json({ status: "success", data: { resultType: "vector", result: v } });

/** Fake cluster: nodes by name { unschedulable, rv, ip, annotations }. Records every call; checks every patch's shape. */
function cluster({ prom, nodes = {}, onGet, onPatch } = {}) {
  const state = Object.fromEntries(Object.entries(IPS).map(([n, ip]) => [n, { unschedulable: false, rv: "10", ip, annotations: {}, ...nodes[n] }]));
  const calls = [], patches = [];
  const fetch = async (url, init = {}) => {
    assert.ok(init.signal instanceof AbortSignal, `deadline on ${url}`);
    const u = new URL(url), method = init.method ?? "GET";
    calls.push(`${method} ${u.host}${u.pathname}`);
    if (u.host === "prom.invalid") return typeof prom === "function" ? prom(init) : ok(prom);
    assert.equal(u.host, "kube.invalid");
    const name = u.pathname.match(/^\/api\/v1\/nodes\/([^/]+)$/)?.[1];
    assert.ok(name, `only node-by-name calls: ${url}`);
    const n = state[name];
    if (method === "GET") {
      if (onGet) { const r = await onGet(name, n); if (r) return r; }
      if (!n) return new Response("{}", { status: 404 });
      return Response.json({ metadata: { name, ...(n.rv === null ? {} : { resourceVersion: n.rv }), annotations: n.annotations },
        spec: n.unschedulable ? { unschedulable: true } : {}, status: { addresses: [{ type: "InternalIP", address: n.ip }] } });
    }
    assert.equal(method, "PATCH");
    assert.equal(init.headers["content-type"], "application/merge-patch+json");
    const body = JSON.parse(init.body);
    patches.push({ name, body });
    assert.deepEqual(Object.keys(body).sort(), ["metadata", "spec"]);
    assert.deepEqual(body.spec, { unschedulable: true }, "cordon only");
    assert.deepEqual(Object.keys(body.metadata).sort(), ["annotations", "resourceVersion"]);
    assert.deepEqual(body.metadata.annotations, { [ANNOTATION]: "true" });
    assert.ok(typeof body.metadata.resourceVersion === "string" && body.metadata.resourceVersion, "every patch is guarded");
    if (onPatch) { const r = await onPatch(name, n, body); if (r) return r; }
    if (body.metadata.resourceVersion !== n.rv) return new Response('{"reason":"Conflict"}', { status: 409 });
    Object.assign(n, { unschedulable: true, rv: String(Number(n.rv) + 1), annotations: { ...n.annotations, ...body.metadata.annotations } });
    return Response.json({});
  };
  return { state, calls, patches, fetch };
}
async function go(c, nodes = NODES) {
  const lines = [];
  const code = await run({ fetch: c.fetch, prometheus: "http://prom.invalid", api: "https://kube.invalid", headers: {}, nodes, now: () => NOW, log: (l) => lines.push(l) });
  return { code, log: lines.join("\n"), names: c.patches.map((p) => p.name) };
}
const replay = (vector, opts) => go(cluster({ prom: vector, ...opts }));

test("cordon positive controls: exactly 5 ms passes; fresh +/-5.01 ms, observed unsynchronised and isolated stale cordon (Hermes probe 1)", async () => {
  let r = await replay([...metrics(A, { off: 0.005 }), ...metrics(B, { off: 0.00501 }), ...metrics(C, { off: -0.00501 })]);
  assert.equal(r.code, 0, r.log); assert.deepEqual(r.names, ["prod2", "prod3"]);
  assert.match(r.log, /prod1 192.168.70.20: ok source offset 0.005 action=none/);
  r = await replay([...metrics(A), ...metrics(B, { syn: 0, off: "omit" }), ...metrics(C)]);
  assert.equal(r.code, 0); assert.deepEqual(r.names, ["prod2"], "observed unsynchronised (read_ok 1, synced 0) is a real cordon");
  r = await replay([...metrics(A, { updated: NOW - 121, off: "omit" }), ...metrics(B), ...metrics(C)]);
  assert.equal(r.code, 0); assert.deepEqual(r.names, ["prod1"]); assert.match(r.log, /prod1 192.168.70.20: stale action=cordon/);
  const c = cluster({ prom: healthy() });
  assert.equal((await go(c)).code, 0); assert.deepEqual(c.calls, ["GET prom.invalid/api/v1/query"], "healthy: nothing touched");
});

test("POLICY all stale/unknown -> cordon nothing, exit 1 (alerts carry it); a stale node needs a fully known witness (Hermes probe 2)", async () => {
  const stale = { updated: NOW - 121, off: "omit" };
  for (const [label, v] of [
    ["all stale", NODES.flatMap((n) => metrics(n, stale))],
    ["stale + missing + future", [...metrics(A, stale), ...metrics(C, { updated: NOW + 6 })]],
    ["two stale + a fresh node with no source offset (unknown witness)", [...metrics(A, stale), ...metrics(B, stale), ...metrics(C, { off: "omit" })]],
    ["two stale + a fresh node whose chrony read failed", [...metrics(A, stale), ...metrics(B, stale), ...metrics(C, { readOk: 0, syn: "omit", off: "omit" })]],
    ["two stale + a fresh node with a malformed value", [...metrics(A, stale), ...metrics(B, stale), ...metrics(C, { off: null })]],
    ["every node's chrony read failed", NODES.flatMap((n) => metrics(n, { readOk: 0, syn: "omit", off: "omit" }))],
    ["empty answer", []],
  ]) {
    const r = await replay(v);
    assert.equal(r.code, 1, label); assert.deepEqual(r.names, [], label);
  }
  const r = await replay([...metrics(A, stale), ...metrics(B, stale), ...metrics(C, { off: "omit" })]);
  assert.match(r.log, /prod1 192.168.70.20: UNKNOWN stale \(no other node fully known: no cordon\)/);
  assert.match(r.log, /prod3 192.168.70.22: UNKNOWN source offset missing/);
});

test("identity: only instance <ip>:9100 of job k3s-nodes counts; duplicates make a node unknown in any order (Hermes probe 3)", async () => {
  const wrongPort = metrics(A, { off: -0.05 }).map((s) => ({ ...s, metric: { ...s.metric, instance: `${A.ip}:19100` } }));
  let r = await replay([...wrongPort, ...metrics(B), ...metrics(C)]);
  assert.deepEqual(r.names, []); assert.equal(r.code, 1); assert.match(r.log, /prod1 192.168.70.20: UNKNOWN missing/);
  r = await replay([...wrongPort, ...healthy()]);
  assert.deepEqual(r.names, []); assert.equal(r.code, 0, "a stray other-port series is ignored, the real one is used");
  const otherJob = metrics(A, { off: -0.05 }).map((s) => ({ ...s, metric: { ...s.metric, job: "other" } }));
  r = await replay([...otherJob, ...healthy()]);
  assert.deepEqual(r.names, []); assert.equal(r.code, 0);
  const conflict = row(A, "source_offset_seconds", "0.05", { labels: { replica: "another-series" } });
  const last = await replay([...healthy(), conflict]), first = await replay([conflict, ...healthy()]);
  for (const x of [last, first]) {
    assert.deepEqual(x.names, []); assert.equal(x.code, 1);
    assert.match(x.log, /prod1 192.168.70.20: UNKNOWN duplicate or malformed source/);
  }
  assert.equal(last.log, first.log, "order does not change the result");
  r = await replay([...healthy(), row(A, "source_offset_seconds", "0.001", { labels: { replica: "b" } })]);
  assert.equal(r.code, 1, "even an equal duplicate is ambiguous");
  r = await replay([...healthy(), row(B, "synced", 0, { labels: { replica: "b" } })]);
  assert.deepEqual(r.names, [], "a duplicate synced 0 does not cordon"); assert.equal(r.code, 1);
});

test("malformed values: null, empty, NaN, Inf or a bad value pair are unknown, never 0 or healthy (Hermes probe 4)", async () => {
  let r = await replay([...metrics(A, { off: null }), ...metrics(B, { syn: null }), ...metrics(C)]);
  assert.equal(r.code, 1); assert.deepEqual(r.names, []);
  assert.match(r.log, /prod1 192.168.70.20: UNKNOWN duplicate or malformed source/);
  assert.match(r.log, /prod2 192.168.70.21: UNKNOWN duplicate or malformed synced/);
  for (const bad of ["", "NaN", "+Inf", "-Inf", "0x1", " 1"]) {
    r = await replay([...metrics(A, { off: bad }), ...metrics(B, { syn: bad }), ...metrics(C, { updated: bad })]);
    assert.equal(r.code, 1, JSON.stringify(bad)); assert.deepEqual(r.names, [], JSON.stringify(bad));
  }
  const shaped = healthy().map((s, i) => (i === 3 ? { ...s, value: "0.001" } : s));
  r = await replay(shaped);
  assert.equal(r.code, 1); assert.deepEqual(r.names, []);
  assert.deepEqual(classify(observations([row(A, "read_ok", null)], NODES), NODES, NOW).prod1, { state: "unknown", why: "duplicate or malformed readOk" });
});

test("mutation guard: no usable resourceVersion, no patch (Hermes probe 5)", async () => {
  for (const rv of [null, ""]) {
    const r = await replay([...metrics(A, { off: 0.008 }), ...metrics(B, { off: 0.008 }), ...metrics(C)], { nodes: { prod1: { rv } } });
    assert.equal(r.code, 1); assert.deepEqual(r.names, ["prod2"], "prod1 refused, prod2 still handled");
    assert.match(r.log, /prod1 .*cordon FAILED: get: no resourceVersion; refusing an unguarded patch/);
  }
});

test("writer to controller: chrony read failures on all 3 nodes are unknown: no patch, exit 1 (Hermes probe 7)", async () => {
  const files = [writeTextfile(say([tracking()], 1), say([selected()], 1)), writeTextfile(say(["garbage"]), goodSources),
    writeTextfile(say([tracking()]), say([selected()], 1))];
  const vector = NODES.flatMap((n, i) => files[i].trim().split("\n").filter((l) => !l.includes("{")).map((l) => l.split(" "))
    .map(([k, v]) => row(n, k.slice("ltops_clock_".length), v)));
  const r = await replay(vector);
  assert.equal(r.code, 1); assert.deepEqual(r.names, []);
  for (const n of NODES) assert.match(r.log, new RegExp(`${n.name} ${n.ip}: UNKNOWN chrony read failed; no action`));
  // the same pipeline with chrony read fine but reporting an aged, unreachable source: an observed fault, a real cordon
  const bad = writeTextfile(say([tracking()]), say([selected({ age: "5000", reach: "0" })]));
  const good = writeTextfile(say([tracking()]), goodSources);
  const toRows = (n, f) => f.trim().split("\n").filter((l) => !l.includes("{")).map((l) => l.split(" ")).map(([k, v]) => row(n, k.slice("ltops_clock_".length), v));
  const r2 = await replay([...toRows(A, bad), ...toRows(B, good), ...toRows(C, good)]);
  assert.equal(r2.code, 0, r2.log); assert.deepEqual(r2.names, ["prod1"]); assert.match(r2.log, /prod1 192.168.70.20: unsynchronised action=cordon/);
});

test("cordon: the node-to-node pair bound is a diagnostic only, never a cordon", async () => {
  const r = await replay([...healthy(), ...peerRowsFor(A, { prod2: 0.012, prod3: 0.0125 })]);
  assert.equal(r.code, 0); assert.deepEqual(r.names, []);
  assert.match(r.log, /prod1 192.168.70.20: ok source offset 0.001; diagnostic: pair bound over vs prod2,prod3 action=none/);
});

test("cordon: Prometheus offline, 503 or non-success answer: no action at all, exit 1", async () => {
  for (const prom of [
    () => { throw new TypeError("fetch failed"); },
    () => Response.json({ status: "success", data: { resultType: "vector", result: [...metrics(A, { off: 0.05 }), ...metrics(B), ...metrics(C)] } }, { status: 503 }),
    () => Response.json({ status: "error", error: "query timed out" }),
    () => new Response("<html>bad gateway</html>"),
    () => Response.json({ status: "success", data: { resultType: "matrix", result: [] } }),
  ]) {
    const c = cluster({ prom }), r = await go(c);
    assert.equal(r.code, 1); assert.match(r.log, /UNKNOWN all nodes: prometheus/); assert.deepEqual(c.calls, ["GET prom.invalid/api/v1/query"]);
  }
});

test("cordon: deadlines on every call; a hung API call is aborted and the other nodes still run", async () => {
  // keep the event loop alive while the controller's (unref'd) AbortSignal timer runs; without this Node may end the
  // test worker early and cancel the remaining tests (Hermes clock3c5: authored run 8 pass, 5 cancelled)
  const keepalive = setInterval(() => {}, 1000);
  try {
    const hang = (init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason)));
    const c = cluster({ prom: NODES.flatMap((n) => metrics(n, { syn: 0, off: "omit" })) });
    const f = c.fetch;
    c.fetch = (url, init = {}) => url.endsWith("/nodes/prod1") && !init.method ? (f(url, init), hang(init)) : f(url, init);
    const t = Date.now(), r = await go(c);
    assert.ok(Date.now() - t < 9500, "bounded by the 8 s deadline");
    assert.equal(r.code, 1); assert.match(r.log, /prod1 .*cordon FAILED: .*(timeout|abort)/i);
    assert.deepEqual(r.names, ["prod2", "prod3"]);
  } finally { clearInterval(keepalive); }
});

test("cordon: never claims a human cordon, never touches unlisted nodes, loses races safely", async () => {
  const bad1 = [...metrics(A, { off: 0.008 }), ...metrics(B), ...metrics(C)];
  let c = cluster({ prom: bad1, nodes: { prod1: { unschedulable: true, annotations: { "ops/maintenance": "beau" } } } });
  let r = await go(c);
  assert.equal(r.code, 0); assert.deepEqual(r.names, []); assert.equal(c.state.prod1.annotations[ANNOTATION], undefined);
  assert.match(r.log, /already unschedulable, action=none/);
  const extra = { name: "prod4", ip: "192.168.70.23" };
  c = cluster({ prom: [...healthy(), ...metrics(extra, { syn: 0, off: "omit" })] });
  r = await go(c);
  assert.equal(r.code, 0); assert.deepEqual(c.calls, ["GET prom.invalid/api/v1/query"], "an unlisted node is ignored");
  c = cluster({ prom: bad1, onPatch: (name, n) => { Object.assign(n, { unschedulable: true, rv: "777", annotations: { "ops/maintenance": "beau" } }); } });
  r = await go(c);
  assert.equal(r.code, 1); assert.match(r.log, /prod1 .*cordon FAILED: patch: HTTP 409 \(node changed since read/);
  assert.deepEqual(c.state.prod1.annotations, { "ops/maintenance": "beau" }, "the person's state stands");
  c = cluster({ prom: bad1, nodes: { prod1: { ip: "192.168.70.99" } } });
  r = await go(c);
  assert.equal(r.code, 1); assert.deepEqual(r.names, []); assert.match(r.log, /identity/);
});

test("cordon: get denied, patch denied or patch transport error on one node do not skip the others", async () => {
  const bad3 = NODES.flatMap((n) => metrics(n, { syn: 0, off: "omit" }));
  for (const [label, opts, failLine] of [
    ["getDenied", { onGet: (name) => name === "prod1" && new Response('{"reason":"Forbidden"}', { status: 403 }) }, /prod1 .*cordon FAILED: get: HTTP 403/],
    ["patchDenied", { onPatch: (name) => name === "prod1" && new Response('{"reason":"Forbidden"}', { status: 403 }) }, /prod1 .*cordon FAILED: patch: HTTP 403/],
    ["patchReject", { onPatch: (name) => { if (name === "prod1") throw new TypeError("fetch failed"); } }, /prod1 .*cordon FAILED: fetch failed/],
  ]) {
    const c = cluster({ prom: bad3, ...opts }), r = await go(c);
    assert.equal(r.code, 1, label); assert.match(r.log, failLine, label);
    assert.equal(c.state.prod2.unschedulable && c.state.prod3.unschedulable, true, `${label}: later nodes still handled`);
  }
});

test("cordon: never uncordons, including its own cordon once the clock recovers", async () => {
  const c = cluster({ prom: healthy(), nodes: { prod1: { unschedulable: true, annotations: { [ANNOTATION]: "true" } } } });
  assert.equal((await go(c)).code, 0); assert.deepEqual(c.calls, ["GET prom.invalid/api/v1/query"]);
  assert.equal(c.state.prod1.unschedulable, true);
});

test("classify and parseNodes: unit checks", () => {
  const obs = observations([...metrics(A), ...metrics(B, { syn: 0, off: "omit" }), ...metrics(C, { updated: NOW - 121 })], NODES);
  assert.deepEqual(classify(obs, NODES, NOW), { prod1: { state: "ok", why: "ok source offset 0.001" },
    prod2: { state: "bad", why: "unsynchronised" }, prod3: { state: "bad", why: "stale" } });
  assert.throws(() => parseNodes("prod1=not-an-ip"), /CLOCK_NODES/);
});
