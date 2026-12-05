// Per-file pass/fail for one suite run, from vitest's JSON report (written by run-suite.sh). Fails closed: the SUITE
// verdict is PASS only if the runner exited 0 (--exit, required) AND the report shows every file passed, at least one
// test ran, and no test was skipped, pending, todo or cancelled unless it is on the known-skip list. A missing or
// unreadable report, zero files or zero executed tests is FAIL.
// Usage: node suite-summary.mjs <name> <report.json> --exit=<runner exit code> [compare.jsonl]   Exit 0 only on SUITE PASS.
// Known skips: ../suites/known-skips.txt, one "<file relative to the app>|<full test name>" per line (# comments).
import { readFileSync, existsSync } from "node:fs";
import { relative, resolve } from "node:path";

const args = process.argv.slice(2);
const exitArg = args.find((a) => a.startsWith("--exit="));
const [name, report, compare] = args.filter((a) => a !== exitArg);
const fail = (why) => { console.log(`SUITE ${name} FAIL: ${why}`); process.exit(1); };
if (!name || !report) fail("usage: suite-summary.mjs <name> <report.json> --exit=<code> [compare.jsonl]");
const runnerExit = exitArg && /^--exit=\d+$/.test(exitArg) ? Number(exitArg.slice(7)) : undefined;
let j;
try { j = JSON.parse(readFileSync(report, "utf8")); } catch (e) { fail(`no readable report ${report} (${e.message})`); }
const known = new Set(readFileSync(resolve(import.meta.dirname, "../suites/known-skips.txt"), "utf8")
  .split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean));
const files = j.testResults ?? [];
// Per-file node divergence logged by test/vitest-setup.ts (rqlite runs only).
const diverged = new Set();
if (compare && existsSync(compare))
  for (const line of readFileSync(compare, "utf8").split("\n")) if (line.trim()) { const c = JSON.parse(line); if (c.diverged?.length) diverged.add(c.file); }
const root = process.cwd();
let passedFiles = 0, passed = 0, failed = 0, knownSkipped = 0;
const unlisted = [];
for (const f of files) {
  const rel = relative(root, f.name).replaceAll("\\", "/");
  const tests = f.assertionResults ?? [];
  const n = (s) => tests.filter((t) => t.status === s).length;
  const skipped = tests.filter((t) => t.status !== "passed" && t.status !== "failed");
  const bad = skipped.filter((t) => !known.has(`${rel}|${t.fullName}`));
  knownSkipped += skipped.length - bad.length;
  unlisted.push(...bad.map((t) => `${rel}|${t.fullName} (${t.status})`));
  passed += n("passed"); failed += n("failed");
  const ok = f.status === "passed" && !bad.length && n("failed") === 0;
  if (ok) passedFiles++;
  const why = ok ? "" : ` | ${(f.message || tests.find((t) => t.status === "failed")?.failureMessages?.[0] || (bad.length ? `${bad.length} unlisted skipped/pending` : f.status)).split("\n")[0].slice(0, 160)}`;
  console.log(`${ok ? "PASS" : "FAIL"} ${rel}  tests ${n("passed")}/${tests.length} passed, ${n("failed")} failed, ${skipped.length} skipped${diverged.has(f.name) ? ", NODES DIVERGED" : ""}${why}`);
}
for (const u of unlisted.slice(0, 20)) console.log(`UNLISTED SKIP ${u}`);
const totals = `runner exit ${runnerExit ?? "unknown"}, files ${passedFiles}/${files.length} passed, tests ${passed}/${passed + failed + knownSkipped + unlisted.length} passed, ${failed} failed, ${knownSkipped} known-skipped, ${unlisted.length} unlisted skipped, ${diverged.size} files with node divergence`;
if (runnerExit !== 0) fail(totals);
if (!files.length || passed + failed === 0) fail(`no tests ran (${totals})`);
if (passedFiles !== files.length || failed || unlisted.length || j.success !== true) fail(totals);
console.log(`SUITE ${name} PASS: ${totals}`);
