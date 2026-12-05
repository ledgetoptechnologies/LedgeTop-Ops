// Auto-cordon for the clock bound (Hub decision dbf5847a). Run every minute by clock-cordon.yaml (CronJob).
// For every node it reads chrony's tracking as node-exporter exposes it (http://<node InternalIP>:9100/metrics, the
// ltops_clock_* textfile metrics written by clock-textfile.sh) and:
//   - cordons a schedulable node that is unsynchronised, over the bound, or whose tracking is stale (> STALE_SECONDS),
//     marking it with ANNOTATION;
//   - uncordons a node it cordoned itself (ANNOTATION present) once that node is back within the bound.
// It never touches a node cordoned by someone else, and does nothing for a node whose metrics it cannot read
// (the NodeClockMetricsAbsent alert covers that). A cordon only stops NEW pods being scheduled on the node: it does not
// drain or evict, so pods already there keep running on the skewed clock.
// No dependencies: Node >= 22 built-in fetch; in-cluster service-account token.
import { readFileSync } from "node:fs";

export const ANNOTATION = "ltops.io/clock-cordon";
const BOUND = Number(process.env.CLOCK_BOUND_SECONDS ?? "0.005"), STALE_SECONDS = 120;

/** The ltops_clock_* metrics from a Prometheus text exposition; null if never written. offset is NaN when unsynchronised. */
export function parseClock(text) {
  const get = (name) => {
    const line = text.split("\n").find((l) => l.startsWith(`${name} `) || l.startsWith(`${name}{`));
    return line ? Number(line.trim().split(/\s+/).pop()) : NaN;
  };
  const synced = get("ltops_clock_synced"), offset = get("ltops_clock_offset_seconds"), updated = get("ltops_clock_updated_timestamp_seconds");
  return Number.isFinite(synced) && Number.isFinite(updated) ? { synced, offset, updated } : null;
}

/** "cordon" | "uncordon" | null for one node. nowSeconds is this job's clock (staleness is minutes, not ms). */
export function decide({ unschedulable, ours, clock }, nowSeconds = Date.now() / 1000, bound = BOUND) {
  if (!clock) return null;
  const bad = clock.synced !== 1 || !(Math.abs(clock.offset) <= bound) || nowSeconds - clock.updated > STALE_SECONDS;
  if (bad && !unschedulable) return "cordon";
  if (!bad && unschedulable && ours) return "uncordon";
  return null;
}

async function main() {
  const sa = "/var/run/secrets/kubernetes.io/serviceaccount";
  const api = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
  const headers = { authorization: `Bearer ${readFileSync(`${sa}/token`, "utf8").trim()}` };
  // The cluster CA: NODE_EXTRA_CA_CERTS=/var/run/secrets/kubernetes.io/serviceaccount/ca.crt in the pod spec.
  const res = await fetch(`${api}/api/v1/nodes`, { headers });
  if (!res.ok) throw new Error(`list nodes: HTTP ${res.status}`);
  let failed = false;
  for (const n of (await res.json()).items) {
    const name = n.metadata.name, ip = n.status.addresses.find((a) => a.type === "InternalIP")?.address;
    let clock = null;
    try { clock = parseClock(await (await fetch(`http://${ip}:9100/metrics`, { signal: AbortSignal.timeout(5000) })).text()); }
    catch (e) { console.log(`clock ${name}: metrics unreadable (${e.message}); no action`); }
    const ours = n.metadata.annotations?.[ANNOTATION] === "true", unschedulable = !!n.spec.unschedulable;
    const action = decide({ unschedulable, ours, clock });
    console.log(`clock ${name}: synced=${clock?.synced} offset=${clock?.offset} updated=${clock?.updated} unschedulable=${unschedulable} ours=${ours} action=${action ?? "none"}`);
    if (!action) continue;
    const patch = action === "cordon"
      ? { spec: { unschedulable: true }, metadata: { annotations: { [ANNOTATION]: "true" } } }
      : { spec: { unschedulable: null }, metadata: { annotations: { [ANNOTATION]: null } } };
    const r = await fetch(`${api}/api/v1/nodes/${name}`, { method: "PATCH", body: JSON.stringify(patch),
      headers: { ...headers, "content-type": "application/merge-patch+json" } });
    if (!r.ok) { failed = true; console.log(`clock ${name}: ${action} failed: HTTP ${r.status} ${await r.text()}`); }
  }
  if (failed) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
