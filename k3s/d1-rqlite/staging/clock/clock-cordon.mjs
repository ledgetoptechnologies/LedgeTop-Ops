// Auto-cordon for the clock bound (Hub decision dbf5847a). Run every minute by clock-cordon.yaml (CronJob).
// CORDON ONLY. It never uncordons: a person does that (README, "Uncordon"). It only ever looks at the nodes named in
// CLOCK_NODES (prod1-3), reads their ltops_clock_* observations from the existing NAS Prometheus, and cordons a node
// on evidence that its clock is bad (Hub dbf5847a: within 5 ms of the time source):
//   - "source offset": a fresh file's measured offset to chrony's selected source is over 5 ms;
//   - "unsynchronised": a fresh file says ltops_clock_synced 0;
//   - "stale": the node's file is over 120 s old while at least one other listed node's file is fresh in the same
//     answer (so the observation pipeline works and this node's writer or chrony is what stopped).
// The node-to-node pair bound (|offset| + error <= 10 ms) is a diagnostic here (logged; it has its own alert); it
// never cordons. Anything it cannot read is UNKNOWN, never healthy and never a reason to cordon: a Prometheus error,
// timeout or non-success answer, a missing node, a future timestamp, a non-finite value, or every listed node stale
// at once (a pipeline failure, not three bad clocks). Unknown is logged and the job exits 1 (a failed Job is visible;
// the alerts in ltops-clock.rules.yml cover the same cases per node).
// Each cordon is a GET by name, then a merge patch carrying that GET's resourceVersion: if the node changed in between
// (a person cordoned it, started maintenance, edited it), the API server answers 409 and nothing is written. A node
// that is already unschedulable is never patched. Every call has a deadline; one node's failure does not stop the others.
// A cordon only stops NEW pods being scheduled on the node: it does not drain or evict, so pods already there keep
// running on the skewed clock. No dependencies: Node >= 22 built-in fetch; in-cluster service-account token.
import { readFileSync } from "node:fs";

export const ANNOTATION = "ltops.io/clock-cordon";
const SOURCE_BOUND = 0.005, PAIR_BOUND = 0.010, STALE_SECONDS = 120, FUTURE_SECONDS = 5, PEER_MAX_AGE = 300, DEADLINE_MS = 8000;
export const DEFAULT_NODES = "prod1=192.168.70.20,prod2=192.168.70.21,prod3=192.168.70.22";

/** "name=ip,name=ip" → [{ name, ip }] */
export const parseNodes = (s) => s.split(",").map((e) => e.trim()).filter(Boolean).map((e) => {
  const [name, ip] = e.split("=");
  if (!/^[a-z0-9.-]+$/.test(name ?? "") || !/^\d+\.\d+\.\d+\.\d+$/.test(ip ?? "")) throw new Error(`CLOCK_NODES: bad entry ${e}`);
  return { name, ip };
});

/** Prometheus vector → { "<ip>": { synced, updated, peers: { "<ip>": { up, offset, error, age } } } } (job k3s-nodes only). */
export function observations(result) {
  const obs = {};
  for (const { metric, value } of result) {
    if (metric.job !== "k3s-nodes") continue;
    const ip = String(metric.instance ?? "").replace(/:\d+$/, ""), v = Number(value?.[1]);
    const o = (obs[ip] ??= { peers: {} });
    const name = String(metric.__name__).replace(/^ltops_clock_/, "");
    if (name === "synced") o.synced = v;
    else if (name === "source_offset_seconds") o.source = v;
    else if (name === "updated_timestamp_seconds") o.updated = v;
    else if (name.startsWith("peer_") && metric.peer) {
      const p = (o.peers[metric.peer] ??= {});
      const k = { peer_up: "up", peer_offset_seconds: "offset", peer_error_seconds: "error", peer_age_seconds: "age" }[name];
      if (k) p[k] = v;
    }
  }
  return obs;
}

/** For each expected node: { state: "ok" | "bad" | "unknown", why }. */
export function classify(obs, nodes, nowSeconds, bound = SOURCE_BOUND, pairBound = PAIR_BOUND) {
  const fileState = (ip) => { // "fresh" or why the file cannot be trusted
    const o = obs[ip];
    if (!o) return "missing";
    if (!Number.isFinite(o.updated) || !Number.isFinite(o.synced) || (o.synced !== 0 && o.synced !== 1)) return "incomplete";
    if (o.updated - nowSeconds > FUTURE_SECONDS) return "future timestamp";
    if (nowSeconds - o.updated > STALE_SECONDS) return "stale";
    return "fresh";
  };
  const states = Object.fromEntries(nodes.map(({ ip }) => [ip, fileState(ip)]));
  const fresh = (m) => m && m.up === 1 && Number.isFinite(m.offset) && Number.isFinite(m.error) && m.error >= 0
    && Number.isFinite(m.age) && m.age >= 0 && m.age <= PEER_MAX_AGE;
  const overPairs = (ip) => nodes.filter((n) => n.ip !== ip && [states[ip] === "fresh" && obs[ip].peers[n.ip],
    states[n.ip] === "fresh" && obs[n.ip].peers[ip]].filter(fresh).some((m) => Math.abs(m.offset) + m.error > pairBound)).map((n) => n.name);
  const out = {};
  for (const { name, ip } of nodes) {
    const st = states[ip];
    if (st === "stale" && nodes.some((n) => n.ip !== ip && states[n.ip] === "fresh")) { out[name] = { state: "bad", why: "stale" }; continue; }
    if (st !== "fresh") { out[name] = { state: "unknown", why: st === "stale" ? "stale (every listed node stale)" : st }; continue; }
    const o = obs[ip], diag = overPairs(ip).length ? `; diagnostic: pair bound over vs ${overPairs(ip).join(",")}` : "";
    if (o.synced === 0) { out[name] = { state: "bad", why: `unsynchronised${diag}` }; continue; }
    if (!Number.isFinite(o.source)) { out[name] = { state: "unknown", why: `source offset missing${diag}` }; continue; }
    if (Math.abs(o.source) > bound) { out[name] = { state: "bad", why: `source offset ${o.source}${diag}` }; continue; }
    out[name] = { state: "ok", why: `ok source offset ${o.source}${diag}` };
  }
  return out;
}

/** One run. Returns the exit code: 0 only if every node was read and every needed cordon is in place. */
export async function run({ fetch = globalThis.fetch, prometheus, api, headers, nodes, now = () => Date.now() / 1000, log = console.log }) {
  const call = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(DEADLINE_MS) });
  let obs;
  try {
    const q = encodeURIComponent('{__name__=~"ltops_clock_.+",job="k3s-nodes"}');
    const r = await call(`${prometheus}/api/v1/query?query=${q}`);
    const body = await r.json().catch(() => null);
    if (!r.ok || body?.status !== "success" || body.data?.resultType !== "vector" || !Array.isArray(body.data.result))
      throw new Error(`HTTP ${r.status} ${body?.status ?? "unparsable"} ${body?.error ?? ""}`);
    obs = observations(body.data.result);
  } catch (e) {
    log(`clock UNKNOWN all nodes: prometheus: ${e.message}; no action`);
    return 1;
  }
  const verdict = classify(obs, nodes, now());
  let code = 0;
  for (const { name, ip } of nodes) { // one node's failure never skips the others
    const v = verdict[name];
    if (v.state === "unknown") { code = 1; log(`clock ${name} ${ip}: UNKNOWN ${v.why}; no action`); continue; }
    if (v.state === "ok") { log(`clock ${name} ${ip}: ${v.why} action=none`); continue; }
    try {
      const g = await call(`${api}/api/v1/nodes/${name}`, { headers });
      if (!g.ok) throw new Error(`get: HTTP ${g.status}`);
      const n = await g.json();
      const nodeIp = n.status?.addresses?.find((a) => a.type === "InternalIP")?.address;
      if (n.metadata?.name !== name || nodeIp !== ip) throw new Error(`identity: node ${n.metadata?.name} has InternalIP ${nodeIp}, expected ${ip}`);
      if (n.spec?.unschedulable) { log(`clock ${name} ${ip}: ${v.why}; already unschedulable, action=none`); continue; }
      const patch = { metadata: { resourceVersion: n.metadata.resourceVersion, annotations: { [ANNOTATION]: "true" } }, spec: { unschedulable: true } };
      const p = await call(`${api}/api/v1/nodes/${name}`, { method: "PATCH", body: JSON.stringify(patch),
        headers: { ...headers, "content-type": "application/merge-patch+json" } });
      if (!p.ok) throw new Error(`patch: HTTP ${p.status}${p.status === 409 ? " (node changed since read; retried next run)" : ""}`);
      log(`clock ${name} ${ip}: ${v.why} action=cordon`);
    } catch (e) {
      code = 1;
      log(`clock ${name} ${ip}: ${v.why}; cordon FAILED: ${e.message}`);
    }
  }
  return code;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sa = "/var/run/secrets/kubernetes.io/serviceaccount";
  process.exitCode = await run({
    prometheus: process.env.PROMETHEUS_URL,
    api: `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`, // CA: NODE_EXTRA_CA_CERTS
    headers: { authorization: `Bearer ${readFileSync(`${sa}/token`, "utf8").trim()}` },
    nodes: parseNodes(process.env.CLOCK_NODES ?? DEFAULT_NODES),
  }).catch((e) => { console.log(`clock: ${e.message}`); return 1; });
}
