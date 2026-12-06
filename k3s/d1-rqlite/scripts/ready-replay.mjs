// Readiness vs log replay drill on a local pinned 3-node cluster (compose.yaml + compose.pin.yaml). Test use only.
// Fills the log, restarts one follower (WRITE=1: while writes continue) and samples every ~200 ms: the old readiness script
// (a given file), staging/rq-ready.sh, and the truth: the member's db_applied_index has reached the leader's commit
// index at the restart, i.e. the backlog is replayed. PASS: rq-ready.sh is never ready before that.
// WRITE=1 keeps writing during the restart (then the target moves; readiness must still arrive).
// WRITES=n fills with n single-row writes instead (n log entries). FRESH=1, on a cluster that has never been written:
// every member must be ready with zero writes (its log holds only config/no-op entries), then the drill runs.
//   [FRESH=1] [WRITES=200] [WRITE=1] node k3s/d1-rqlite/scripts/ready-replay.mjs <compose-project> <base-port> [old-rq-ready.sh]
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const [project, port, oldPath] = process.argv.slice(2);
if (!project || !port) { console.error("usage: ready-replay.mjs <project> <base-port> [old-rq-ready.sh]"); process.exit(2); }
const urls = [0, 10, 20].map((d) => `http://127.0.0.1:${Number(port) + d}`);
const container = (i) => `${project}-rq${i + 1}-1`;
const newScript = readFileSync(resolve(import.meta.dirname, "../staging/rq-ready.sh"), "utf8");
const oldScript = oldPath ? readFileSync(oldPath, "utf8") : null;
const status = async (u) => (await fetch(`${u}/status`, { signal: AbortSignal.timeout(2000) })).json();
const req = (u, stmts) => fetch(`${u}/db/request?transaction`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(stmts) });
const ready = (script, c) => spawnSync("docker", ["exec", "-i", c, "sh", "-s"], { input: script, encoding: "utf8", timeout: 15000 }).status === 0;

let leader = -1;
for (let i = 0; i < 3; i++) try { if ((await status(urls[i])).store?.raft?.state === "Leader") leader = i; } catch {}
if (leader < 0) { console.error("no leader"); process.exit(2); }
const L = urls[leader], f = (leader + 1) % 3;
if (process.env.FRESH === "1") {
  const fresh = await Promise.all(urls.map(async (u, i) => ({ member: container(i), dbApplied: (await status(u)).store.db_applied_index, ready: ready(newScript, container(i)) })));
  console.log(JSON.stringify({ freshCluster: fresh }));
  if (fresh.some((m) => m.dbApplied !== 0)) { console.error("not a fresh cluster"); process.exit(2); }
  if (!fresh.every((m) => m.ready)) process.exit(1);
}
await req(L, [["DROP TABLE IF EXISTS replay"], ["CREATE TABLE replay(id INTEGER PRIMARY KEY, b BLOB)"]]);
// ~60k rows of 512 random bytes as 600 log entries: a log that takes the restarted member a while to apply.
const fill = async (n) => { for (let k = 0; k < n; k++) await req(L, Array.from({ length: 100 }, () => ["INSERT INTO replay(b) VALUES (randomblob(512))"])); };
if (process.env.WRITES) for (let k = 0; k < Number(process.env.WRITES); k++) await req(L, [["INSERT INTO replay(b) VALUES (randomblob(512))"]]);
else await fill(600);
let writing = process.env.WRITE === "1";
const writer = (async () => { while (writing) { await fill(1); await new Promise((r) => setTimeout(r, 50)); } })();

const target = (await status(L)).store.raft.commit_index; // the backlog the member must replay
execFileSync("docker", ["restart", "-t", "0", container(f)]);
const t0 = Date.now(), samples = [];
while (Date.now() - t0 < 60000) {
  let truth = false, applied = null;
  try { applied = (await status(urls[f])).store.db_applied_index; truth = applied >= target; } catch {}
  const s = { t: Date.now() - t0, truth, applied, target, now: ready(newScript, container(f)), old: oldScript ? ready(oldScript, container(f)) : null };
  samples.push(s);
  if (samples.filter((x) => x.truth && x.now).length >= 5) break;
  await new Promise((r) => setTimeout(r, 200));
}
writing = false; await writer;
const first = (k) => samples.find((s) => s[k])?.t ?? null;
const premature = samples.filter((s) => s.now && !s.truth);
const oldPremature = samples.filter((s) => s.old && !s.truth);
console.log(JSON.stringify({ restarted: container(f), samples: samples.length, firstCaughtUpMs: first("truth"), firstReadyNewMs: first("now"), firstReadyOldMs: oldScript ? first("old") : "n/a",
  newReadyWhileBehind: premature.length, oldReadyWhileBehind: oldScript ? oldPremature.length : "n/a", oldSample: oldPremature.slice(0, 2), newSample: premature.slice(0, 2) }, null, 1));
process.exit(premature.length || first("now") === null ? 1 : 0);
