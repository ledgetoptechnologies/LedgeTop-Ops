// Auto-cordon for the clock bound (Hub decision dbf5847a). Run every minute by clock-cordon.yaml (CronJob).
// Reads the staging nodes' ltops_clock_* observations from the existing NAS Prometheus (one query) and:
//   - cordons a schedulable node that is unsynchronised, has stale observations, or is the outlier: over the
//     node-to-node bound (|offset| + error > 10 ms) against EVERY other node, with each pair freshly measured;
//   - uncordons a node it cordoned itself (ANNOTATION) once none of that holds.
// With 3 nodes, one bad pair alone does not say which clock is wrong: no cordon (the alert still fires).
// It never touches a node cordoned by someone else, and does nothing for a node with no observations at all
// (NodeClockMetricsAbsent covers that). A cordon only stops NEW pods being scheduled on the node: it does not
// drain or evict, so pods already there keep running on the skewed clock.
// No dependencies: Node >= 22 built-in fetch; in-cluster service-account token.
import { readFileSync } from "node:fs";

export const ANNOTATION = "ltops.io/clock-cordon";
const BOUND = 0.010, STALE_SECONDS = 120, PEER_MAX_AGE = 300;

/** Prometheus /api/v1/query vector → { "<node ip>": { synced, updated, peers: { "<ip>": { up, offset, error, age } } } }. */
export function observations(result) {
  const obs = {};
  for (const { metric, value } of result) {
    const ip = String(metric.instance ?? "").replace(/:\d+$/, ""), v = Number(value[1]);
    const o = (obs[ip] ??= { peers: {} });
    const name = metric.__name__.replace(/^ltops_clock_/, "");
    if (name === "synced") o.synced = v;
    else if (name === "updated_timestamp_seconds") o.updated = v;
    else if (name.startsWith("peer_") && metric.peer) {
      const p = (o.peers[metric.peer] ??= {});
      p[{ peer_up: "up", peer_offset_seconds: "offset", peer_error_seconds: "error", peer_age_seconds: "age" }[name] ?? name] = v;
    }
  }
  return obs;
}

/** { "<node ip>": reason } for every node that should be out of scheduling now. */
export function badNodes(obs, nowSeconds, bound = BOUND) {
  const bad = {}, ips = Object.keys(obs);
  const fresh = (m) => m && m.up === 1 && Number.isFinite(m.offset) && Number.isFinite(m.error) && m.age <= PEER_MAX_AGE;
  const pair = (a, b) => { // either side's fresh measurement of the a-b pair
    const sides = [obs[a]?.peers[b], obs[b]?.peers[a]].filter(fresh);
    return { known: sides.length > 0, over: sides.some((m) => Math.abs(m.offset) + m.error > bound) };
  };
  for (const ip of ips) {
    const o = obs[ip];
    if (o.synced !== 1) bad[ip] = "unsynchronised";
    else if (!(nowSeconds - o.updated <= STALE_SECONDS)) bad[ip] = "stale";
    else {
      const others = ips.filter((x) => x !== ip);
      if (others.length >= 2 && others.every((x) => { const p = pair(ip, x); return p.known && p.over; })) bad[ip] = "skew outlier";
    }
  }
  return bad;
}

/** "cordon" | "uncordon" | null for one node. */
export function decide({ unschedulable, ours, known, reason }) {
  if (!known) return null;
  if (reason && !unschedulable) return "cordon";
  if (!reason && unschedulable && ours) return "uncordon";
  return null;
}

async function main() {
  const sa = "/var/run/secrets/kubernetes.io/serviceaccount";
  const api = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
  const headers = { authorization: `Bearer ${readFileSync(`${sa}/token`, "utf8").trim()}` };
  const q = encodeURIComponent('{__name__=~"ltops_clock_.+",job="k3s-nodes"}');
  const pr = await fetch(`${process.env.PROMETHEUS_URL}/api/v1/query?query=${q}`, { signal: AbortSignal.timeout(10000) });
  const body = await pr.json();
  if (!pr.ok || body.status !== "success") throw new Error(`prometheus: HTTP ${pr.status} ${body.error ?? ""}`);
  const obs = observations(body.data.result), bad = badNodes(obs, Date.now() / 1000);
  const res = await fetch(`${api}/api/v1/nodes`, { headers }); // CA: NODE_EXTRA_CA_CERTS in the pod spec
  if (!res.ok) throw new Error(`list nodes: HTTP ${res.status}`);
  let failed = false;
  for (const n of (await res.json()).items) {
    const name = n.metadata.name, ip = n.status.addresses.find((a) => a.type === "InternalIP")?.address;
    const ours = n.metadata.annotations?.[ANNOTATION] === "true", unschedulable = !!n.spec.unschedulable;
    const action = decide({ unschedulable, ours, known: ip in obs, reason: bad[ip] });
    console.log(`clock ${name} ${ip}: ${ip in obs ? bad[ip] ?? "ok" : "no observations"} unschedulable=${unschedulable} ours=${ours} action=${action ?? "none"}`);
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
