// Per-file pass/fail for one suite run, from vitest's JSON report (written by run-suite.sh). A process exit code is
// not a pass: this prints one PASS/FAIL line per test file and a SUITE verdict, and fails closed. A missing or
// unreadable report, zero test files, zero tests, any failed file or vitest's own success=false is FAIL.
// Usage: node suite-summary.mjs <name> <report.json> [compare.jsonl]   Exit 0 only on SUITE PASS.
import { readFileSync, existsSync } from "node:fs";
import { relative } from "node:path";

const [name, report, compare] = process.argv.slice(2);
const fail = (why) => { console.log(`SUITE ${name} FAIL: ${why}`); process.exit(1); };
if (!name || !report) fail("usage: suite-summary.mjs <name> <report.json> [compare.jsonl]");
let j;
try { j = JSON.parse(readFileSync(report, "utf8")); } catch (e) { fail(`no readable report ${report} (${e.message})`); }
const files = j.testResults ?? [];
// Per-file node divergence logged by test/vitest-setup.ts (rqlite runs only).
const diverged = new Set();
if (compare && existsSync(compare))
  for (const line of readFileSync(compare, "utf8").split("\n")) if (line.trim()) { const c = JSON.parse(line); if (c.diverged?.length) diverged.add(c.file); }
const root = process.cwd();
let passedFiles = 0;
for (const f of files) {
  const ok = f.status === "passed";
  if (ok) passedFiles++;
  const tests = f.assertionResults ?? [];
  const n = (s) => tests.filter((t) => t.status === s).length;
  const why = ok ? "" : ` | ${(f.message || tests.find((t) => t.status === "failed")?.failureMessages?.[0] || f.status).split("\n")[0].slice(0, 160)}`;
  console.log(`${ok ? "PASS" : "FAIL"} ${relative(root, f.name)}  tests ${n("passed")}/${tests.length} passed, ${n("failed")} failed, ${n("pending") + n("skipped") + n("todo")} skipped${diverged.has(f.name) ? ", NODES DIVERGED" : ""}${why}`);
}
const totals = `files ${passedFiles}/${files.length} passed, tests ${j.numPassedTests ?? 0}/${j.numTotalTests ?? 0} passed, ${j.numFailedTests ?? 0} failed, ${(j.numPendingTests ?? 0) + (j.numTodoTests ?? 0)} skipped, ${diverged.size} files with node divergence`;
if (!files.length || !j.numTotalTests) fail(`no tests ran (${totals})`);
if (passedFiles !== files.length || j.success !== true) fail(totals);
console.log(`SUITE ${name} PASS: ${totals}`);
