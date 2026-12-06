// The failover drill's verdict, run on synthetic calls (Hermes A902-b9cfed37 probe):
//   node --test k3s/d1-rqlite/test/failover-verdict.test.mjs
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

const src = readFileSync(new URL("../scripts/failover.mjs", import.meta.url), "utf8");
const end = "process.exit(failures.length ? 1 : 0);";
const code = src.slice(src.indexOf("const writes = ops.filter"), src.indexOf(end) + end.length);
function verdict(ops, threshold = "10000", killedAt = 1000, stoppedAt = 14000) {
  let status, report;
  vm.runInNewContext(code, { ops, present: new Set(ops.filter((o) => o.outcome === "ok").map((o) => o.id)), killedAt, stoppedAt, mode: "pause", single: false,
    process: { env: { MAX_STALL_MS: threshold }, exit: (c) => { status = c; } }, console: { log: (s) => { report = JSON.parse(s); } } });
  return { status, report };
}
const w = (id, start, end, outcome = "ok") => ({ kind: "write", id, start, end, outcome });
const steady = [w("a", 900, 950), ...Array.from({ length: 13 }, (_, i) => w(`b${i}`, 1000 + i * 1000, 1500 + i * 1000))];

test("a steady run passes", () => assert.equal(verdict(steady).status, 0));
test("an overlong call fails", () => assert.equal(verdict([...steady, w("long", 0, 13000)]).status, 1));
test("no success before the fault: the gap is measured from the fault", () => {
  const v = verdict([w("n", 1000, 1100, "RQLITE_WRITE_NOT_APPLIED"), w("late", 12900, 13000)]);
  assert.equal(v.status, 1); assert.equal(v.report.writeGapMs, 12000);
});
test("a success after the end does not close the gap", () => assert.equal(verdict([w("a", 900, 950), w("after", 13900, 20000)]).status, 1));
test("a threshold that is not a positive number fails", () => {
  for (const t of ["abc", "0", "-5", "", "Infinity"]) assert.equal(verdict(steady, t).status, 1, t);
});
test("fault, end and call times out of order fail", () => {
  assert.equal(verdict(steady, "10000", 14000, 1000).status, 1);
  assert.equal(verdict([...steady, w("x", 5000, 4000)]).status, 1);
});
