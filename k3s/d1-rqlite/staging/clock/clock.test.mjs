// Offline self-check on injected observations (fake chronyc, sample metric files and Prometheus results); no host
// clock is stepped and chrony is not touched:  node --test k3s/d1-rqlite/staging/clock/clock.test.mjs
// The alert rules have their own promtool test: ltops-clock.rules.test.yml.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observations, badNodes, decide } from "./clock-cordon.mjs";

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const tracking = (offset, leap = "Normal") =>
  `B9C6E0F3,185.125.190.56,3,1796440000.1,${offset},0.000020,0.000300,-1.200,0.000,0.012,0.081,0.0025,64.2,${leap}`;
const source = (ip, offset, error, reach = "377", age = "21") => `^,-,${ip},4,6,${reach},${age},${offset},${offset},${error}`;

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
const say = (lines) => `printf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")}`;

test("textfile writer: chrony tracking and per-peer measurements, own address skipped, unreachable peer = up 0", () => {
  const f = writeTextfile(say([tracking("0.000231")]),
    say([source("185.125.190.56", "0.000100", "0.045"), source("192.168.70.21", "-0.000412", "0.000310"), source("192.168.70.22", "0.0", "0.0", "0")]));
  assert.match(f, /^ltops_clock_synced 1\nltops_clock_offset_seconds 0.000231\n/);
  assert.match(f, /\nltops_clock_peer_up\{peer="192.168.70.21"\} 1\nltops_clock_peer_offset_seconds\{peer="192.168.70.21"\} -0.000412\nltops_clock_peer_error_seconds\{peer="192.168.70.21"\} 0.000310\nltops_clock_peer_age_seconds\{peer="192.168.70.21"\} 21\n/);
  assert.match(f, /\nltops_clock_peer_up\{peer="192.168.70.22"\} 0\nltops_clock_updated_timestamp_seconds \d+\n$/);
  assert.doesNotMatch(f, /192\.168\.70\.20"|185\.125/);
});

test("textfile writer: chronyd down gives synced 0 and every peer up 0", () => {
  const f = writeTextfile("echo '506 Cannot talk to daemon'; exit 1", "echo '506 Cannot talk to daemon'; exit 1");
  assert.match(f, /^ltops_clock_synced 0\nltops_clock_peer_up\{peer="192.168.70.21"\} 0\nltops_clock_peer_up\{peer="192.168.70.22"\} 0\nltops_clock_updated_timestamp_seconds \d+\n$/);
});

/** Runs check-clock.sh on a metrics file at a fixed "now". */
function check(prom, ...args) {
  try { return { code: 0, out: execFileSync("sh", [here("./check-clock.sh"), "prod1", ...args], { input: prom, env: { ...process.env, CHECK_NOW: "1796440030" } }).toString() }; }
  catch (e) { return { code: e.status, out: e.stdout.toString() }; }
}
const prom = ({ synced = 1, updated = 1796440000, peers }) => [`ltops_clock_synced ${synced}`,
  ...Object.entries(peers).flatMap(([p, m]) => m ? [`ltops_clock_peer_up{peer="${p}"} 1`, `ltops_clock_peer_offset_seconds{peer="${p}"} ${m[0]}`,
    `ltops_clock_peer_error_seconds{peer="${p}"} ${m[1]}`, `ltops_clock_peer_age_seconds{peer="${p}"} ${m[2] ?? 20}`] : [`ltops_clock_peer_up{peer="${p}"} 0`]),
  `ltops_clock_updated_timestamp_seconds ${updated}`].join("\n") + "\n";

test("pre-deploy check: passes within 10 ms node-to-node; fails over, unsynchronised, stale or unmeasured", () => {
  const ok = { "192.168.70.21": ["-0.000412", "0.000310"], "192.168.70.22": ["0.0021", "0.0004"] };
  assert.equal(check(prom({ peers: ok })).code, 0);
  assert.equal(check(prom({ peers: { ...ok, "192.168.70.22": ["0.0097", "0.0002"] } })).code, 0); // 9.9 ms
  const over = check(prom({ peers: { ...ok, "192.168.70.22": ["-0.0098", "0.0004"] } })); // 10.2 ms
  assert.equal(over.code, 1);
  assert.match(over.out, /^clock prod1 FAIL skew:192.168.70.22$/m);
  assert.equal(check(prom({ synced: 0, peers: ok })).code, 1);
  assert.match(check(prom({ updated: 1796439900, peers: ok })).out, /FAIL stale/);
  assert.match(check(prom({ peers: { ...ok, "192.168.70.22": null } })).out, /FAIL peers:1\/2/);
  assert.match(check(prom({ peers: { ...ok, "192.168.70.22": ["0.001", "0.0003", "301"] } })).out, /FAIL peers:1\/2/);
  assert.equal(check("").code, 1);
  assert.equal(check(prom({ peers: { ...ok, "192.168.70.22": ["0.0062", "0.0003"] } }), "2", "0.005").code, 1, "bound is a parameter");
});

// Prometheus vector for three nodes; skew[a][b] = a's measured offset to b.
function vector({ synced = {}, updated = {}, skew }) {
  const ips = ["192.168.70.20", "192.168.70.21", "192.168.70.22"], out = [];
  const s = (name, ip, v, peer) => out.push({ metric: { __name__: `ltops_clock_${name}`, job: "k3s-nodes", instance: `${ip}:9100`, ...(peer && { peer }) }, value: [0, String(v)] });
  for (const ip of ips) {
    s("synced", ip, synced[ip] ?? 1); s("updated_timestamp_seconds", ip, updated[ip] ?? 1796440000);
    for (const p of ips) if (p !== ip) {
      const o = skew[ip]?.[p];
      if (o === undefined) { s("peer_up", ip, 0, p); continue; }
      s("peer_up", ip, 1, p); s("peer_offset_seconds", ip, o, p); s("peer_error_seconds", ip, 0.0003, p); s("peer_age_seconds", ip, 20, p);
    }
  }
  return out;
}
const now = 1796440030;

test("cordon: only the node over the bound against both others; none when one pair alone is bad", () => {
  const outlier = { "192.168.70.20": { "192.168.70.21": 0.012, "192.168.70.22": 0.0125 },
    "192.168.70.21": { "192.168.70.20": -0.012, "192.168.70.22": 0.0005 }, "192.168.70.22": { "192.168.70.20": -0.0125, "192.168.70.21": -0.0005 } };
  assert.deepEqual(badNodes(observations(vector({ skew: outlier })), now), { "192.168.70.20": "skew outlier" });
  const onePair = { "192.168.70.20": { "192.168.70.21": 0.011, "192.168.70.22": 0.002 },
    "192.168.70.21": { "192.168.70.20": -0.011, "192.168.70.22": -0.009 }, "192.168.70.22": { "192.168.70.20": -0.002, "192.168.70.21": 0.009 } };
  assert.deepEqual(badNodes(observations(vector({ skew: onePair })), now), {}, "20-21 over (11.3 ms) alone does not say which clock is wrong");
  const ambiguous = { "192.168.70.20": { "192.168.70.21": 0.011 }, "192.168.70.21": { "192.168.70.20": -0.011 } }; // 22 unmeasured
  assert.deepEqual(badNodes(observations(vector({ skew: ambiguous })), now), {}, "an unmeasured pair never convicts a node");
  // Measured from one side only still counts.
  const oneSided = { "192.168.70.21": { "192.168.70.20": -0.012 }, "192.168.70.22": { "192.168.70.20": -0.0125 } };
  assert.deepEqual(badNodes(observations(vector({ skew: oneSided })), now), { "192.168.70.20": "skew outlier" });
});

test("cordon: unsynchronised or stale nodes are bad; decide() never touches a person's cordon or an unobserved node", () => {
  const obs = observations(vector({ synced: { "192.168.70.21": 0 }, updated: { "192.168.70.22": now - 121 }, skew: {} }));
  assert.deepEqual(badNodes(obs, now), { "192.168.70.21": "unsynchronised", "192.168.70.22": "stale" });
  assert.equal(decide({ unschedulable: false, ours: false, known: true, reason: "stale" }), "cordon");
  assert.equal(decide({ unschedulable: true, ours: true, known: true, reason: "stale" }), null);
  assert.equal(decide({ unschedulable: true, ours: true, known: true, reason: undefined }), "uncordon");
  assert.equal(decide({ unschedulable: true, ours: false, known: true, reason: undefined }), null, "a person's cordon is left alone");
  assert.equal(decide({ unschedulable: false, ours: false, known: false, reason: undefined }), null, "no observations: no action");
});
