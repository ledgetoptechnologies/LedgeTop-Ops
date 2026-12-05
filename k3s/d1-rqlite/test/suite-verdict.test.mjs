// run-suite.sh + suite-summary.mjs verdicts against a fake vitest (cases after Hermes's a693 suite stub).
//   node --test k3s/d1-rqlite/test/suite-verdict.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const a = resolve(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "suite-verdict-"));
for (const f of ["scripts/run-suite.sh", "scripts/suite-summary.mjs", "suites/known-skips.txt"]) {
  mkdirSync(join(root, "k3s/d1-rqlite", f, ".."), { recursive: true });
  copyFileSync(join(a, f), join(root, "k3s/d1-rqlite", f));
}
const app = join(root, "apps/fake");
mkdirSync(join(app, "node_modules/vitest"), { recursive: true });
// Fake vitest: writes the report named by SUITE_FIXTURE and exits with its code.
writeFileSync(join(app, "node_modules/vitest/vitest.mjs"), `
import { writeFileSync } from "node:fs";
const out = process.argv.find((x) => x.startsWith("--outputFile=")).slice(13);
const c = JSON.parse(process.env.SUITE_FIXTURE);
if (c.report !== undefined) writeFileSync(out, typeof c.report === "string" ? c.report : JSON.stringify(c.report));
process.exitCode = c.exit ?? 0;`);

const name = join(app, "test/x.test.ts");
const t = (status, fullName = "x") => ({ status, fullName, failureMessages: status === "failed" ? ["boom"] : [] });
const file = (status, tests, fname = name) => ({ name: fname, status, assertionResults: tests });
const rep = (files, success = true) => ({ success, numTotalTests: files.flatMap((f) => f.assertionResults).length, testResults: files });
const pass = rep([file("passed", [t("passed")])]);
const listed = "team own-users: mounted Team API with real Access JWT and full local D1 R3 (backend gap): a roles.manage holder cannot grant a permission they do not hold themselves";
const cases = {
  clean: [{ report: pass }, true],
  file_fail: [{ report: rep([file("failed", [t("failed")])], false) }, false],
  reporter_unsuccessful: [{ report: { ...pass, success: false } }, false],
  cancelled_file: [{ report: rep([file("cancelled", [t("pending")])], false) }, false],
  empty_inventory: [{ report: rep([]) }, false],
  all_pending: [{ report: rep([file("passed", [t("pending")])]) }, false],
  unlisted_skip: [{ report: rep([file("passed", [t("passed"), t("skipped", "y")])]) }, false],
  listed_skip: [{ report: rep([file("passed", [t("passed"), t("skipped", listed)], join(app, "test/team-own-users-mounted-access.test.ts"))]) }, true],
  only_listed_skip: [{ report: rep([file("passed", [t("skipped", listed)], join(app, "test/team-own-users-mounted-access.test.ts"))]) }, false],
  fail_with_green_json: [{ report: pass, exit: 5 }, false],
  cancelled_missing: [{ exit: 130 }, false],
  missing: [{}, false],
  malformed: [{ report: "{" }, false],
};
for (const [what, [fixture, ok]] of Object.entries(cases)) test(what, () => {
  const out = join(root, "out", what);
  const r = spawnSync("sh", [join(root, "k3s/d1-rqlite/scripts/run-suite.sh"), "fake", "baseline", out], { env: { ...process.env, SUITE_FIXTURE: JSON.stringify(fixture) }, encoding: "utf8" });
  const verdict = readFileSync(join(out, "fake-baseline.summary.txt"), "utf8").trim().split("\n").at(-1);
  assert.equal(r.status === 0, ok, `${what}: exit ${r.status}\n${r.stdout}${r.stderr}`);
  assert.match(verdict, ok ? /^SUITE fake-baseline PASS: runner exit 0,/ : /^SUITE fake-baseline FAIL: /, verdict);
  assert.equal(r.stdout.includes("PASS:"), ok, r.stdout); // printed verdict agrees with the exit status
});
