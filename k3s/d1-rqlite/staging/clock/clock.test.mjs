// Offline self-check of the pre-deploy check, the textfile writer and the cordon decision:  node --test k3s/d1-rqlite/staging/clock/clock.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClock, decide } from "./clock-cordon.mjs";

const script = fileURLToPath(new URL("./check-clock.sh", import.meta.url));
const tracking = (offset, leap = "Normal") =>
  `C0A80001,ntp.example,2,1796440000.0,${offset},0.000001,0.000010,-1.2,0.0,0.01,0.001,0.002,64.0,${leap}\n`;
function check(input, bound) {
  try { return { code: 0, out: execFileSync("sh", [script, "prod1", ...(bound ? [bound] : [])], { input }).toString() }; }
  catch (e) { return { code: e.status, out: e.stdout.toString() }; }
}

test("pre-deploy check: within ±5 ms passes; over, unsynchronised or unreadable fails", () => {
  assert.equal(check(tracking("0.000412")).code, 0);
  assert.equal(check(tracking("-0.004999")).code, 0);
  assert.equal(check(tracking("0.005001")).code, 1);
  assert.equal(check(tracking("-0.0062")).code, 1);
  assert.equal(check(tracking("0.000100", "Not synchronised")).code, 1);
  assert.equal(check("").code, 1);
  assert.equal(check("506 Cannot talk to daemon\n").code, 1);
  assert.equal(check(tracking("2.5e-3")).code, 0);
  assert.equal(check(tracking("0.0062"), "0.01").code, 0);
  assert.match(check(tracking("0.0062")).out, /^clock prod1 FAIL offset=0.0062 leap=Normal bound=0.005$/m);
});

test("node-exporter clock parsing (textfile metrics)", () => {
  const text = "# HELP x\nltops_clock_offset_seconds -0.00731\nltops_clock_synced 1\nltops_clock_syncedx 0\nltops_clock_updated_timestamp_seconds 1796440000\n";
  assert.deepEqual(parseClock(text), { synced: 1, offset: -0.00731, updated: 1796440000 });
  assert.equal(parseClock("ltops_clock_synced 1\n"), null);
  assert.ok(Number.isNaN(parseClock("ltops_clock_synced 0\nltops_clock_updated_timestamp_seconds 1\n").offset));
});

test("cordon decision: cordon a bad or stale schedulable node; uncordon only nodes it cordoned; never act blind", () => {
  const now = 1796440000, at = (o) => ({ synced: 1, offset: o, updated: now - 30 });
  const good = at(0.001), over = at(-0.006), unsynced = { synced: 0, offset: NaN, updated: now - 30 };
  const stale = { synced: 1, offset: 0.001, updated: now - 121 };
  const d = (x) => decide(x, now);
  assert.equal(d({ unschedulable: false, ours: false, clock: over }), "cordon");
  assert.equal(d({ unschedulable: false, ours: false, clock: unsynced }), "cordon");
  assert.equal(d({ unschedulable: false, ours: false, clock: stale }), "cordon");
  assert.equal(d({ unschedulable: true, ours: true, clock: over }), null);
  assert.equal(d({ unschedulable: true, ours: true, clock: good }), "uncordon");
  assert.equal(d({ unschedulable: true, ours: false, clock: good }), null, "a human's cordon is left alone");
  assert.equal(d({ unschedulable: false, ours: false, clock: good }), null);
  assert.equal(d({ unschedulable: false, ours: false, clock: null }), null, "unreadable metrics: no action");
});

test("textfile writer: chrony's view, atomically; unsynchronised or chronyd down gives synced 0 and no offset", () => {
  const dir = mkdtempSync(join(tmpdir(), "clock-")), bin = join(dir, "bin");
  mkdirSync(bin);
  const run = (out) => {
    writeFileSync(join(bin, "chronyc"), `#!/bin/sh\n${out}\n`, { mode: 0o755 });
    execFileSync("sh", [fileURLToPath(new URL("./clock-textfile.sh", import.meta.url)), dir], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    return readFileSync(join(dir, "ltops_clock.prom"), "utf8");
  };
  let f = run(`printf '%s' '${tracking("-0.000731").trim()}'`);
  assert.match(f, /^ltops_clock_synced 1\nltops_clock_offset_seconds -0.000731\nltops_clock_updated_timestamp_seconds \d+\n$/);
  f = run(`printf '%s' '${tracking("0.0001", "Not synchronised").trim()}'`);
  assert.match(f, /^ltops_clock_synced 0\nltops_clock_updated_timestamp_seconds \d+\n$/);
  f = run("echo '506 Cannot talk to daemon'; exit 1");
  assert.match(f, /^ltops_clock_synced 0\nltops_clock_updated_timestamp_seconds \d+\n$/);
  assert.deepEqual(readdirSync(dir).sort(), ["bin", "ltops_clock.prom"], "no temp file left behind");
});
