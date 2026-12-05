// rq-ready.sh against a fake wget (no rqlite needed):  node --test k3s/d1-rqlite/staging/rq-ready.test.mjs
// Live check of the replay case on a local cluster: scripts/ready-replay.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "rq-ready.sh");
const caught = { db_applied_index: 120, commit_index: 120 };
const status = (o) => JSON.stringify({ store: { raft: { applied_index: o.commit_index, commit_index: o.commit_index }, db_applied_index: o.db_applied_index } });

function probe({ readyz = 0, statusBody = status(caught), statusRc = 0, pin = '{"results":[{"values":[[4]]}]}' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rq-ready-")).replace(/\\/g, "/");
  writeFileSync(`${dir}/status.json`, statusBody);
  writeFileSync(`${dir}/pin.json`, pin);
  // The URL is the last argument; -O - prints the body.
  writeFileSync(`${dir}/wget`, `#!/bin/sh
for u; do :; done
echo "$u" >> "${dir}/urls"
case "$u" in
  */readyz*) exit ${readyz} ;;
  */status) cat "${dir}/status.json"; exit ${statusRc} ;;
  */db/query*) cat "${dir}/pin.json" ;;
esac
`, { mode: 0o755 });
  const r = spawnSync("sh", [script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
  assert.ifError(r.error);
  return { code: r.status, out: r.stdout.trim(), urls: readFileSync(`${dir}/urls`, "utf8").trim().split("\n") };
}

test("ready: leader known, caught up (readyz sync), log replayed, rq_pin v4", () => {
  const r = probe();
  assert.equal(r.code, 0, r.out);
  assert.match(r.urls[0], /\/readyz\?sync&timeout=3s$/);
  // pretty-printed status works too
  assert.equal(probe({ statusBody: JSON.stringify({ store: { raft: { commit_index: 7 } }, db_applied_index: 7 }, null, 2) }).code, 0);
});

test("a restarted member still replaying its log is not ready (E's finding: applied below commit)", () => {
  const r = probe({ statusBody: status({ db_applied_index: 40, commit_index: 120 }) });
  assert.equal(r.code, 1);
  assert.equal(r.out, "replaying log (applied 40 of commit 120)");
  assert.ok(!r.urls.some((u) => u.includes("/db/query")), "no further checks once replay is pending");
});

test("unknown replay state is not ready: commit 0, missing fields, status unreadable", () => {
  assert.equal(probe({ statusBody: status({ db_applied_index: 0, commit_index: 0 }) }).code, 1);
  assert.equal(probe({ statusBody: '{"store":{"raft":{"state":"Follower"}}}' }).out, "replaying log (applied ? of commit ?)");
  assert.equal(probe({ statusRc: 1 }).out, "status failed");
});

test("not ready without a leader or before the sync wait passes; not ready without rq_pin v4", () => {
  assert.equal(probe({ readyz: 1 }).out, "not ready (no leader, or still catching up)");
  assert.equal(probe({ pin: '{"results":[{"values":[[3]]}]}' }).out, "rq_pin v4 not loaded");
});
