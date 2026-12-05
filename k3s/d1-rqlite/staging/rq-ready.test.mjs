// rq-ready.sh against a fake wget (no rqlite needed):  node --test k3s/d1-rqlite/staging/rq-ready.test.mjs
// Live checks on a local cluster: scripts/ready-replay.mjs (FRESH=1: zero-write cluster ready; WRITES=200: restart waits for replay).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "rq-ready.sh");
// Shape of rqlite 10.6.6 /status (store.raft.transport only carries indexes on followers; the leader reports 0).
const caught = { db: 120, cmd: 120, ap: 120, commit: 120, pend: 0 };
const status = (o) => JSON.stringify({ store: { db_applied_index: o.db, fsm_index: o.db, raft: { applied_index: o.ap, commit_index: o.commit, fsm_pending: o.pend,
  last_log_index: o.commit, transport: { command_commit_index: o.cmd, leader_commit_index: o.commit } } } });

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
  assert.equal(probe({ statusBody: JSON.stringify(JSON.parse(status(caught)), null, 2) }).code, 0);
});

test("a fresh cluster with zero writes is ready: only config/no-op entries, which never reach SQLite (E's blocker)", () => {
  // Measured on a fresh 3-node 10.6.6 cluster: commit 2, db_applied 0; followers command_commit 0, leader 0.
  const r = probe({ statusBody: status({ db: 0, cmd: 0, ap: 2, commit: 2, pend: 0 }) });
  assert.equal(r.code, 0, r.out);
});

test("the leader (command_commit_index 0) waits until Raft has handed every committed entry to the FSM", () => {
  assert.equal(probe({ statusBody: status({ db: 203, cmd: 0, ap: 203, commit: 203, pend: 0 }) }).code, 0);
  assert.equal(probe({ statusBody: status({ db: 150, cmd: 0, ap: 180, commit: 203, pend: 0 }) }).code, 1);
  assert.equal(probe({ statusBody: status({ db: 150, cmd: 0, ap: 203, commit: 203, pend: 3 }) }).code, 1);
});

test("a restarted member still replaying its log is not ready (E's finding: applied below commit)", () => {
  // A follower restarted after 200 writes: it has received the commands (command_commit 203) but applied 40.
  const r = probe({ statusBody: status({ db: 40, cmd: 203, ap: 203, commit: 203, pend: 0 }) });
  assert.equal(r.code, 1);
  assert.equal(r.out, "replaying log (sql applied 40 of command 203; raft applied 203 of commit 203, pending 0)");
  assert.ok(!r.urls.some((u) => u.includes("/db/query")), "no further checks once replay is pending");
});

test("unknown replay state is not ready: commit 0, missing fields, status unreadable", () => {
  assert.equal(probe({ statusBody: status({ db: 0, cmd: 0, ap: 0, commit: 0, pend: 0 }) }).code, 1);
  assert.equal(probe({ statusBody: '{"store":{"raft":{"state":"Follower"}}}' }).out, "replaying log (sql applied ? of command ?; raft applied ? of commit ?, pending ?)");
  assert.equal(probe({ statusRc: 1 }).out, "status failed");
});

test("not ready without a leader or before the sync wait passes; not ready without rq_pin v4", () => {
  assert.equal(probe({ readyz: 1 }).out, "not ready (no leader, or still catching up)");
  assert.equal(probe({ pin: '{"results":[{"values":[[3]]}]}' }).out, "rq_pin v4 not loaded");
});
