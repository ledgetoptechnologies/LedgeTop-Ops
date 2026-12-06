// Leader-loss drill on a local 3-node cluster (production gate 2): writers and a reader run through the adapter while
// the Raft leader's container is killed (crash: its port refuses) or paused (hang: packets go unanswered, like a dead
// host). Reports the stall (longest time any call took, and the gap with no successful write) and checks every write's
// reported outcome against the table afterwards. Test use only; never point it at a shared cluster.
//   node k3s/d1-rqlite/scripts/failover.mjs <compose-project> <base-port> <kill|pause> [adapter.ts] [single]
// "single" gives the adapter only the leader's URL (one member, as before multi-member support).
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const [project, port, mode = "kill", adapterPath = resolve(import.meta.dirname, "../src/d1-rqlite.ts"), single] = process.argv.slice(2);
if (!project || !port || !/^(kill|pause)$/.test(mode)) { console.error("usage: failover.mjs <project> <base-port> <kill|pause> [adapter] [single]"); process.exit(2); }
// MAX_STALL_MS (the verdict's limit) is checked before drilling: a non-number would disable every limit.
const stallLimit = Number(process.env.MAX_STALL_MS ?? 10000);
if (!(Number.isFinite(stallLimit) && stallLimit > 0)) { console.error(`MAX_STALL_MS must be a positive number of ms, got ${process.env.MAX_STALL_MS}`); process.exit(2); }
const { RqliteD1Database } = await import(pathToFileURL(adapterPath).href);
const urls = [0, 10, 20].map((d) => `http://127.0.0.1:${Number(port) + d}`);
const container = (i) => `${project}-rq${i + 1}-1`;
const docker = (...a) => execFileSync("docker", a, { encoding: "utf8" }).trim();

async function leader() {
  for (let i = 0; i < 3; i++) {
    try { const s = await (await fetch(`${urls[i]}/status`, { signal: AbortSignal.timeout(1000) })).json(); if (s.store?.raft?.state === "Leader") return i; } catch {}
  }
  return -1;
}

const t0 = Date.now();
const L = await leader();
if (L < 0) { console.error("no leader"); process.exit(2); }
// FAILOVER_TRACE=1 logs every HTTP attempt that failed or took over a second.
const traced = async (u, i) => {
  const s0 = Date.now(), kind = /OR IGNORE INTO _cf_KV/.test(String(i?.body)) ? "fence" : /INTO _cf_KV/.test(String(i?.body)) ? "write" : "read";
  try { const r = await fetch(u, i); const t = await r.clone().text(); if (Date.now() - s0 > 1000 || r.status !== 200 || /"error"/.test(t)) console.log(`+${s0 - t0} ${kind} ${String(u).slice(17, 21)} ${Date.now() - s0}ms HTTP ${r.status} ${t.slice(0, 160)}`); return r; }
  catch (e) { console.log(`+${s0 - t0} ${kind} ${String(u).slice(17, 21)} ${Date.now() - s0}ms ${e.name} ${e.cause?.code ?? e.message}`); throw e; }
};
const db = new RqliteD1Database({ url: single ? urls[L] : urls, pinClock: true, ...(process.env.FAILOVER_TRACE ? { fetch: traced } : {}) });
await db.exec("DROP TABLE IF EXISTS drill;\nCREATE TABLE drill(id TEXT PRIMARY KEY, at INTEGER NOT NULL);");

const ops = []; // { kind, id, start, end, outcome }
let stop = false;
async function writer(w) {
  for (let n = 0; !stop; n++) {
    const id = `w${w}-${n}`, start = Date.now();
    let outcome;
    try { await db.prepare("INSERT INTO drill(id, at) VALUES (?, ?)").bind(id, start).run(); outcome = "ok"; }
    catch (e) { outcome = e.code ?? (/Network connection lost/.test(e.message) ? "RETRYABLE" : `ERROR ${e.message.slice(0, 120)}`); }
    ops.push({ kind: "write", id, start, end: Date.now(), outcome });
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function reader() {
  while (!stop) {
    const start = Date.now();
    let outcome;
    try { await db.prepare("SELECT count(*) n FROM drill").first("n"); outcome = "ok"; } catch (e) { outcome = `ERROR ${e.message.slice(0, 120)}`; }
    ops.push({ kind: "read", start, end: Date.now(), outcome });
    await new Promise((r) => setTimeout(r, 20));
  }
}
const running = [writer(0), writer(1), writer(2), reader()];
await new Promise((r) => setTimeout(r, 3000));
const killedAt = Date.now();
docker(mode, container(L));
let restored = false;
const restore = () => { if (!restored) { restored = true; docker(mode === "pause" ? "unpause" : "start", container(L)); } };
process.on("exit", () => { try { restore(); } catch {} }); // also on a crash
console.log(`${mode} ${container(L)} (leader) at +${killedAt - t0} ms; adapter urls: ${single ? 1 : 3}`);
await new Promise((r) => setTimeout(r, 15000));
stop = true;
const stoppedAt = Date.now();
await Promise.all(running);
restore();

// Every write reported ok or applied must be in the table; every one reported not applied must not be.
const { RqliteD1Database: Current } = await import(pathToFileURL(resolve(import.meta.dirname, "../src/d1-rqlite.ts")).href);
const verify = new Current({ url: urls, pinClock: true, timeoutMs: 60000 });
const present = new Set((await verify.prepare("SELECT id FROM drill").all()).results.map((r) => r.id));
const writes = ops.filter((o) => o.kind === "write");
const wrong = writes.filter((o) => (o.outcome === "ok" || o.outcome === "RQLITE_WRITE_APPLIED_RESULT_LOST") !== present.has(o.id) && o.outcome !== "RQLITE_WRITE_OUTCOME_UNKNOWN");
const after = ops.filter((o) => o.end >= killedAt);
const longest = (k) => Math.max(0, ...after.filter((o) => o.kind === k).map((o) => o.end - o.start));
// Longest time with no write completing successfully, from the last success before the loss (or the loss itself, if
// none succeeded before it) to the end of the run. A success that ends after the run ended does not close a gap.
const okBefore = writes.filter((o) => o.outcome === "ok" && o.end <= killedAt).map((o) => o.end);
const okEnds = [okBefore.length ? Math.max(...okBefore) : killedAt,
  ...writes.filter((o) => o.outcome === "ok" && o.end > killedAt && o.end <= stoppedAt).map((o) => o.end).sort((a, b) => a - b), stoppedAt];
const writeGapMs = Math.max(...okEnds.slice(1).map((e, i) => e - okEnds[i]));
const counts = {};
for (const o of ops) counts[`${o.kind} ${o.outcome}`] = (counts[`${o.kind} ${o.outcome}`] ?? 0) + 1;
// Verdict (the exit status): no mismatch, every call settled with a known outcome (no outcome-unknown write, no
// error), and no call or write gap longer than MAX_STALL_MS (default 10 s, the README worst case with margin).
const maxStallMs = Number(process.env.MAX_STALL_MS ?? 10000);
const badClock = ops.filter((o) => !(Number.isFinite(o.start) && Number.isFinite(o.end) && o.start <= o.end));
const known = new Set(["ok", "RQLITE_WRITE_APPLIED_RESULT_LOST", "RQLITE_WRITE_NOT_APPLIED"]);
const unsettled = ops.filter((o) => !known.has(o.outcome));
const failures = [
  ...(Number.isFinite(maxStallMs) && maxStallMs > 0 ? [] : [`MAX_STALL_MS ${process.env.MAX_STALL_MS} is not a positive number`]),
  ...(Number.isFinite(killedAt) && Number.isFinite(stoppedAt) && killedAt < stoppedAt ? [] : ["fault and end times out of order"]),
  ...(badClock.length ? [`${badClock.length} calls with bad timestamps`] : []),
  ...(wrong.length ? [`${wrong.length} mismatches`] : []),
  ...(unsettled.length ? [`${unsettled.length} calls without a known outcome`] : []),
  ...[["writeGapMs", writeGapMs], ["longestWriteMs", longest("write")], ["longestReadMs", longest("read")]].filter(([, v]) => v > maxStallMs).map(([k, v]) => `${k} ${v} > ${maxStallMs}`),
];
console.log(JSON.stringify({
  verdict: failures.length ? "FAIL" : "PASS", failures, maxStallMs,
  mode, members: single ? 1 : 3,
  writeGapMs,
  longestWriteMs: longest("write"), longestReadMs: longest("read"),
  outcomes: counts, mismatches: wrong.length, mismatchSample: wrong.slice(0, 3), unsettledSample: unsettled.slice(0, 3),
}, null, 1));
process.exit(failures.length ? 1 : 0);
