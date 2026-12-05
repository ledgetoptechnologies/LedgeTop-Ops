# Monitoring and alerts for Ops on K3s (NAS Prometheus)

Hub task C2 `3fbcf7d5`, for the monitoring item of task D `fb399770`. **Nothing here is installed.** It goes in
with the staging deploy (Hermes, hosts and NAS), like A's clock rules. It uses the existing NAS Prometheus
(192.168.50.80:30104, Prometheus 3.16, 1 min scrape and evaluation) with plain rule files: no
PrometheusRule CRD and no second Prometheus.

## How each thing is watched
| What | Source | Why this way |
|---|---|---|
| rqlite members, both clusters | `k3s-textfile.sh` → node-exporter textfile → job `k3s-nodes` | rqlite 10.6.6 has no Prometheus endpoint (`/metrics` is 404; `/status` and `/debug/vars` are JSON). `/readyz` is open to anonymous `ready` in A's auth file, so no credential is needed. Each metric claims only what its endpoint answers (checked against rqlite 10.6.6 source by Hermes): `ltops_rqlite_readyz_noleader_ok` = the HTTP service answers ready with the leader check skipped (not proof of Raft voter membership); `ltops_rqlite_readyz_ok` = composite readiness, leader contact and store; `ltops_rqlite_readyz_sync_ok` = also waits until the local Raft commit index reaches the leader's last-seen one within 2 s (not SQLite apply). A 0 says which endpoint was not 200, not why. |
| Worker health, per Worker | same writer: Ops `/health` (:8080) and Clients `/health` (:8081) in each Workers pod, with the Host header from the pod's own probes | Sync's `/health` needs Access, so it is not probed. One workerd process serves all three Workers, so Ops/Clients health also covers Sync's process. |
| Renderer | same writer: `/healthz` on pods labelled `app.kubernetes.io/name=ltds-thumbnail-renderer` (PR #900's label; the Deployment is `thumbnail-renderer`) | |
| PVC usage | same writer: this node's kubelet `kubelet_volume_stats_*`, complete numeric used/capacity pairs only | No kubelet credential on the NAS. |
| Longhorn volumes | same writer: `volumes.longhorn.io` size and actual size, attached volumes only, complete rows only | |
| K3s certificates | same writer: `openssl` on every `*.crt` under `/var/lib/rancher/k3s/server/tls`, subdirectories included (`etcd`, `temporary-certs` …), and directly in `/var/lib/rancher/k3s/agent` (top level only: `agent/containerd` holds image snapshots whose CA bundles are not K3s certificates; the staging canary found 156, two unparseable) | Both roots are required, and a root that is a symlink to a directory is followed (`find -H`; links inside a root are not): a missing root, a failed `find` or a failed `openssl` (even one that printed a date) makes the read partial. Paths are read NUL-separated and escaped in the label (backslash, double quote and newline become `\\`, `\"` and `\n`). An agent-only node has no `server/tls`: set `LTOPS_CERT_DIRS` (recursive roots) and `LTOPS_CERT_TOP_DIRS` (top-level roots) in its unit. |
| Pods, restarts, crash loops, Deployments, nodes | `kube-state-metrics.yaml` → job `kube-state-metrics` | Not present before (no such target on 2026-12-05). |
| Node disks (Beau's 80% budget) | node-exporter, job `k3s-nodes` (already scraped) | |
| Tunnel and Worker 5xx | cloudflared `--metrics`, job `cloudflared` (Hermes's connectors) | |
| Backups | E's metric `ltops_backup_last_success_timestamp_seconds{backup="ops-rqlite"\|"delivery-rqlite"}` (agreed, E's PR #905), job `nas-backups` | Each run writes `<NAS export>/metrics/<name>.prom` only after a verified success. A node-exporter textfile collector on the NAS reads it (a NAS host change, on Beau's list). |
| Backups, second view | kube-state-metrics `kube_cronjob_status_last_successful_time` for `rqlite-ops-backup` / `rqlite-delivery-backup` | Works before the NAS collector exists. |

The writer runs on each node every 30 s and reports only what runs on that node, so each series appears
once. It probes pods the same way kubelet's own probes reach them, from the node.
- Probe values: `1` = a complete HTTP 200; `0` = another HTTP status, or the pod is not Running; `-1` =
  **UNKNOWN**: curl failed (refused, timeout, incomplete transfer such as exit 18 with a 200) or the probe's Host
  header is missing. A curl failure is never read as healthy.
- `ltops_k3s_read_ok{source}` is 1 only when that source was read completely with every row valid. A partial
  PVC pair, a Longhorn row with a blank column, a non-numeric value or a failed `openssl` makes it 0; the valid
  rows are still written, the bad ones are dropped, never written as 0 or with shifted columns.
- Rules use a node's data only while its writer is fresh (at most 3 min old and at most 30 s in the future),
  on both sides of any comparison between members or pods. Whole-service alerts count only fresh, known results,
  count each member or pod once even if two writers report it (a member seen on two nodes during a move), and
  state how many distinct ones they saw. A member is called failing only if no fresh observation of it passes,
  so it is never its own "passing peer".
- **Check at install** that a node can reach its local pods' ports under the namespace's default-deny policy,
  as kubelet does. If it can't, the probes read `-1` and `K3sProbeUnknown` fires.

## Files
| File | What |
|---|---|
| `prometheus-scrape.yml` | Additions to `/config/prometheus.yml`: `rule_files`, plus jobs `kube-state-metrics` and `cloudflared`. Job `k3s-nodes` is unchanged. |
| `ltops-k3s.rules.yml`, `ltops-k3s.rules.test.yml` | The rules and their promtool unit tests (injected series). |
| `k3s-textfile.sh`, `.service`, `.timer` | The per-node writer, run as root every 30 s. |
| `k3s-textfile.test.sh` | Offline test of the writer, with fake kubectl, curl and openssl, including Hermes's 908c repros. |
| `kube-state-metrics.yaml` | Namespace `ltops-monitoring`. Reads pods, nodes, deployments, statefulsets and cronjobs only. NodePort 30880. |
| `validate-rules.py` | Read-only check of every expression against the NAS Prometheus query API. Use it until promtool is there. |
| `rule-repros.py` | Hermes's rule counterexamples: the exact rule expressions with synthetic input vectors, evaluated as read-only instant queries. |

## Install (Hermes, with the staging deploy)
Load the rules only after the writer, kube-state-metrics, cloudflared and the rqlite clusters are running.
Before that, the "missing/unobserved" alerts fire, correctly.
1. **Each node:**
   - Install `k3s-textfile.sh` to `/usr/local/lib/ltops-monitoring/`.
   - Install the two units to `/etc/systemd/system/`, then run `systemctl enable --now k3s-textfile.timer`.
   - The node's hostname must be its Kubernetes node name (prod1–3); otherwise set `LTOPS_NODE` in the unit.
   - Within a minute, `/var/lib/node_exporter/textfile_collector/ltops_k3s.prom` should show `ltops_k3s_read_ok{…} 1` for pods, kubelet, longhorn and certs.
2. **Cluster:**
   - Pin the kube-state-metrics image by digest and import it.
   - Run `kubectl apply -f kube-state-metrics.yaml`.
   - From the NAS, `curl 192.168.70.20:30880/metrics` should answer.
   - Allow 30880 from the NAS only, once the host firewall allowlist exists.
3. **cloudflared (task D):**
   - Run every connector with `--metrics 0.0.0.0:2000`.
   - Publish it on NodePort 30820 with `externalTrafficPolicy: Local`.
   - Give it a NetworkPolicy ingress from the node addresses on 2000.
4. **NAS Prometheus:**
   - Merge `prometheus-scrape.yml` into the config and copy `ltops-k3s.rules.yml` next to it.
   - Run `promtool check rules ltops-k3s.rules.yml && promtool test rules ltops-k3s.rules.test.yml`, then restart Prometheus. `--web.enable-lifecycle` is off, so there is no hot reload.
   - Check `/targets`: kube-state-metrics shows 3 up; cloudflared is up on the nodes that run a connector.
   - Check `/alerts`: only real problems fire.

## Routing to Beau
The NAS Prometheus has **no Alertmanager** and loaded **no rules** (`/api/v1/alertmanagers` and
`/api/v1/rules` were both empty on 2026-12-05).

**Decided (lead, 2026-12-05):** the Hub reads this Prometheus's `/api/v1/alerts` endpoint, read-only and
bounded like its Machine health reads (timeout, byte cap, alert-count cap). That endpoint gives each alert's
labels, state and `summary` annotation. The `ALERTS` series has no annotations, so it is not the source. The Hub
raises one Needs Me item per firing alert, de-duplicated by alert name and labels, with the summary (escaped)
and a link to this runbook entry. Beau already gets Needs Me as opt-in browser alerts. No new service, and no
e-mailer inside the cluster it watches.
- An item closes only after a **successful, complete** read that no longer contains the alert.
- A failed, timed-out, truncated, capped or unparseable read is **unknown**. It closes nothing. It raises one
  "alerts unknown" item instead, so a Prometheus that can't be read never looks like "all clear".
- That Hub feature is the Hub owner's task (engineering-hub d846d028). It waits for Beau's Hub decision
  c92a731f. Until it ships, alerts show only on Prometheus's
  `/alerts` page.
- Runbook link: `k3s/monitoring/README.md#alerts-what-each-means-and-the-first-fix`. Each alert is listed there
  by its exact name.

## Known gaps
- **Worker 5xx is whole-tunnel.** cloudflared counts responses by status code only, with no hostname or
  Worker label. `WorkerUnhealthy` and the Workers logs say which Worker.
- **Sync's `/health` is not probed**, because it needs Access. Sync runs in the same workerd process as Ops and
  Clients, so their health covers its process, not its Access-gated route.
- **promtool was run only on 0f338600, by the lead session** (3.16.0: `check rules` exit 0; `test rules` 30 runs, 0 failures). Rerun both on the installed head before loading the rules.
- **Backups through the NAS collector** need node-exporter's textfile collector on the NAS (a NAS host change).
  Until then `BackupMetricAbsent` fires, and `BackupCronJobNotSucceeding` is the working view.
- **Detached Longhorn volumes** are not reported: a volume with no owner node does not grow.
- **Storage ratios are not a physical-disk inventory.** `NodeDiskUsageHigh` is the root filesystem only;
  `PvcUsageHigh` and `LonghornVolumeUsageHigh` are per volume. None of them measures each physical SSD or where
  Longhorn places replicas, so Beau's 80% budget is covered only where replicas live on `/`.
- **kube-state-metrics is one pod.** Its three NodePort targets are three paths to the same pod, not three
  independent sources.
- **rqlite Raft voter membership is not measured.** The readiness endpoints cannot show it; `/status` (JSON)
  could, with a credential, and is not read.

## Alerts: what each means and the first fix
Severity `critical`: act now. `warning`: act today.

**The writer itself.** If it is missing or stale, every rqlite, Worker, renderer, PVC and cert alert on that node is silent.
- `K3sMonitorWriterAbsent` (one per node): no writer output for that node.
  - **First fix:** `systemctl status k3s-textfile.timer`, then `node_exporter`'s textfile flag. Also check A's `NodeExporterDown`.
- `K3sMonitorStale`: output over 3 min old.
  - **First fix:** `journalctl -u k3s-textfile.service`. A run stuck on curl timeouts is capped at 60 s.
- `K3sMonitorClockAhead`: the writer's timestamp is over 30 s in the future, so its data is not used and the node's state is **unknown**.
  - **First fix:** check that node's clock (A's clock alerts, `chronyc tracking`).
- `K3sMonitorReadFailed`: `source` = pods, kubelet, longhorn or certs could not be read completely (the API server is down, a permission or path changed, a row was incomplete, or `openssl` failed). That part of the node's state is **unknown**; valid rows are still reported.
  - **First fix:** run the script by hand as root and read its stderr: `bash -x /usr/local/lib/ltops-monitoring/k3s-textfile.sh`.
- `K3sProbeUnknown` (warning): one probe (`probe` label) got no complete HTTP response. That member or pod is **unknown**, not healthy and not counted by the whole-service alerts.
  - **First fix:** from the node, `curl -v` the pod IP and port; check the namespace NetworkPolicy and the pod's probe Host header.

**rqlite** (`cluster` = rqlite-ops or rqlite-delivery). The alerts name the endpoint that failed, not a cause:
- `RqliteClusterNotReady`: every distinct member with a fresh result fails `/readyz` (leader contact or store) and no fresh result passes. `$value` is how many distinct members were seen; members without a fresh result have their own alerts. Raft voter quorum and write availability are not measured: these are HTTP readiness results, so check the count and the other members' alerts before assuming writes fail.
  - **First fix:** `kubectl -n ltops-staging get pods -l app.kubernetes.io/name=<cluster> -o wide`. Bring stopped or failing members back.
  - Then look at `rqlite-<cluster>-N` logs for election or store errors.
  - Do not delete PVCs.
- `RqliteMemberUnresponsive`: the pod is not Running, or `/readyz?noleader` is not 200, so the member does not serve.
  - **First fix:** `kubectl describe pod` and the logs. Liveness restarts it. If it is stuck on its volume, check Longhorn.
- `RqliteMemberNotReady` (warning): every fresh observation of the member fails `/readyz` while a different member of the cluster passes.
  - **First fix:** check that node's network to the other members, and A's clock alerts.
- `RqliteSyncNotReady` (warning): the member passes `/readyz` but not `/readyz?sync&timeout=2s`: its Raft commit index did not reach the leader's within 2 s, or another sync check failed. It is not a measure of SQLite apply.
  - **First fix:** check node load, disk latency and Longhorn volume health, then the member's log.
- `RqliteMemberMissing` (one per member): no fresh observation of the member: its pod is pending or deleted, or it runs on a node whose writer is stale or gone.
  - **First fix:** `kubectl get pod <member> -o wide`; for a pending pod, `kubectl describe` (quota, PVC attach, anti-affinity). If the pod runs, see the writer alerts for its node.

**Workers, renderer and Kubernetes:**
- `WorkerUnhealthy` (`worker` = ops or clients): `/health` fails on every distinct pod with a fresh, known result and none passes, so the Worker is probably down. `$value` is how many pods were seen.
  - **First fix:** `kubectl -n ltops-staging logs deploy/ltds-ops-workers`. The usual causes are config/secret changes and D1/rqlite reachability. Roll back with B's `rollback-staging.sh`.
- `WorkerPodUnhealthy` (warning): `/health` fails on that pod.
  - **First fix:** delete that pod and watch its replacement.
- `WorkerHealthUnobserved`: no fresh, known `/health` result from any node: no Workers pod runs on a node with a fresh writer, or every probe is unknown. Check `DeploymentDown`, `NodeNotReady` and `K3sProbeUnknown`.
- `RendererUnhealthy` / `RendererHealthUnobserved` (warning): `/healthz` fails on every distinct pod with a fresh result (`$value` pods; unknown ones not counted), or there is no fresh, known result at all. The thumbnail queue is not measured here; if renderers are really down, new thumbnails wait and the queue retries.
  - **First fix:** `kubectl logs deploy/thumbnail-renderer`. Check that the image digest is imported on the node.
- `KubeStateMetricsDown`: the pod, Deployment and node alerts are blind.
  - **First fix:** `kubectl -n ltops-monitoring get pods`, and NodePort 30880 from the NAS.
- `DeploymentDown`: a Deployment in ltops-staging has 0 available replicas.
- `DeploymentReplicasMissing` (warning): replicas have been short for 15 min.
  - **First fix:** `kubectl describe deploy/<name>` and its newest ReplicaSet. Usual causes are image not imported, quota (pods 11/12), or a node down.
- `PodCrashLooping` (warning), `PodRestartingOften` (warning, ≥3 restarts in 30 min), any namespace.
  - **First fix:** `kubectl logs <pod> -c <container> --previous`.
- `NodeNotReady` (`node`): its pods are being moved or are down.
  - **First fix:** check node power and network, then `journalctl -u k3s` on it. Hermes owns the hosts.
- `NodeMissing` (one per node): the node is not in the cluster at all.

**Storage:**
- `PvcUsageHigh` (warning, >80%).
  - **First fix:** find what grew. rqlite PVCs are 1 GiB; expand the PVC (Longhorn supports online expansion) within Beau's 80% disk budget.
- `LonghornVolumeUsageHigh` (warning, >80%): the replica's actual size includes snapshots.
  - **First fix:** review snapshots and recurring jobs in Longhorn before expanding.
- `NodeDiskUsageHigh` (warning, `/` over 80%): Beau's budget is 80% of each node's disk, and Longhorn replicas and images live on `/`.
  - **First fix:** `crictl rmi --prune`, old Longhorn snapshots. Any LVM growth is a host change for Beau.

**Edge and certificates:**
- `TunnelDown`: no cloudflared connector has an edge connection, so the Ops hostnames are unreachable.
  - **First fix:** the cloudflared pods' logs, the tunnel token Secret, and outbound 7844.
- `TunnelConnectorsBelowTwo` (warning): only one connector is connected, so there is no HA.
- `WorkerErrorRateHigh` (warning): over 5% of requests through the tunnel end in 5xx or an origin error, over 10 min.
  - It is whole-tunnel: cloudflared has no per-hostname response metric.
  - **First fix:** check `WorkerUnhealthy` and the Workers logs for which Worker answers 5xx.
- `CertExpiringSoon` (warning, <30 days) and `CertExpiryImminent` (critical, <7 days): a K3s certificate on that node.
  - K3s renews certificates at start when they are within 120 days of expiry.
  - **First fix:** restart k3s on that node, one node at a time (`systemctl restart k3s`), then confirm the new date.
  - Cloudflare's edge certificates are Cloudflare-managed and not watched here.

**Backups** (`ops-rqlite`, `delivery-rqlite`; every 6 h, so 26 h is three missed runs):
- `BackupMissing`: no verified success in 26 h for that `backup`.
  - **First fix:** `kubectl -n ltops-staging get jobs` for the backup CronJob's last runs and their logs, then the NAS export (free space, mount).
- `BackupMetricAbsent` (one per backup): no success metric at all. Either the backup never succeeded, or the NAS textfile collector is not scraped (job `nas-backups`, `up`).
- `BackupCronJobNotSucceeding`: the CronJob's last successful Job is over 26 h old. This is the cluster's view, independent of the NAS collector. **First fix:** as for `BackupMissing`.

## Checks run
- `bash k3s/monitoring/k3s-textfile.test.sh`: 110 checks pass (the 7c31 writer fails 8, each a cert repro; the 0f338 writer fails 1, the symlinked root).
  - Baseline: a ready and synced member, a member failing `/readyz`, a pending member, Ops healthy and Clients 503, renderer, a complete PVC pair, Longhorn ownership, nested certs.
  - Hermes's 908c repros: the renderer label; a partial PVC pair, blank Longhorn columns and a failing `openssl`; `/readyz?sync` 503; curl exit 18 with a 200 (UNKNOWN `-1`); a first-probe timeout; every read failing.
  - Hermes's 7c31 repros: a missing cert root and a `find` that fails part-way (found certs kept, `certs` 0); cert paths with `"`, `\` and a newline (one path each, escaped label, valid exposition).
  - Hermes's 0f338 repro: a configured cert root that is a symlink to a directory (its certs are read; `certs` 1). The test refuses to pass if it cannot make a real symlink.
  - Staging canary on 282c (prod1, `certs` 0): an `agent/containerd/…/snapshots` subtree with image CA bundles, two of them unparseable, is ignored; the 4 real certs in `server/tls` (with `etcd`) and `agent/` are read and `certs` is 1. The 282c writer, run on the same layout, reads `certs` 0.
  - Every run's output is well-formed exposition text.
- `python -I k3s/monitoring/rule-repros.py`: 7 checks pass (the 7c31 rules fail 5). It covers one member failing on two nodes (counted once), one member failing and passing (not its own peer), a different passing member (control), renderer 0 plus UNKNOWN, a duplicate renderer pod, and the renderer summary making no queue claim. These are read-only instant queries on the NAS Prometheus.
- `python -I k3s/monitoring/validate-rules.py k3s/monitoring/ltops-k3s.rules.yml`: all 45 expressions parse on the NAS Prometheus (GET only).
  - It also checks locally that every rule reading a recorded series (`ltops_k3s:fresh`) comes after the recording rule in the same group. Groups run in no fixed order, so a reader in another group flaps: the lead's promtool run on 7c31 failed `WorkerUnhealthy` about 1 run in 5, and 20 rules were affected. They now all sit in `ltops-k3s-writer`.
- `ltops-k3s.rules.test.yml`: 4 scenarios, 27 assertions, 17 expected firing alerts, each with its labels and rendered summary. They cover mixed freshness (a stale "passing" peer), a future-dated writer, UNKNOWN probes, one identity seen by two writers, the real scrape labels and 1 min evaluation.
- **promtool 3.16.0**, run by the lead session on 0f338600 (archived from origin): `check rules` exit 0; `test rules` 30 runs, 0 failures. Earlier, on 7c31, `test rules` flaked (`WorkerUnhealthy`, about 1 in 5) until the rule-group fix. Not yet run on this head.
- **Not run:** anything on the cluster or the NAS config.
