# Clock bound for the K3s staging nodes (prod1-3: 192.168.70.20, .21, .22)

**Hub decision dbf5847a** (Beau): chrony, an alert, a pre-deploy check, and auto-cordon, with each node **within 5 ms of the time source**. Why: rq_pin v4 pins each request to its worker's clock, so different worker pods run on different clocks (go/no-go v3, "cross-caller skew").

**Primary gate (check, alert and cordon): chrony's measured offset to its selected source, `|offset| <= 5 ms`**, plus synchronised and fresh. The metric is `ltops_clock_source_offset_seconds`: the "last sample" offset (adjusted) of the source chrony has selected (`*` in `chronyc sources`). It is published only if exactly one source is selected, it is reachable (reach not 0), its last sample is at most 1200 s old, and it is the source `chronyc tracking` names; otherwise chrony is reported unsynchronised.

**Reading chrony is kept apart from what chrony says.** `ltops_clock_read_ok 1` means both `chronyc tracking` and `chronyc sources` succeeded and parsed; only then are `synced` and the offsets published, and `synced 0` is an observed fault (a real cordon). `read_ok 0` (or no read status) is **UNKNOWN**: it fails the deploy check and alerts, but is never treated as unsynchronised and never cordons.

**Additional diagnostic: node-to-node skew `|offset| + error <= 10 ms`** per measured pair. It has its own alert and is printed by the check, but it never blocks a deploy and never cordons.

## What is proven, and what is not
- **What the 5 ms gate shows:** that chrony's last measured offset between this node's clock and its selected NTS server is within 5 ms. **It does not prove the node is within 5 ms of true time (UTC).** That measurement assumes the network path to the server is symmetric; over the internet the source's error estimate (root delay/2 + root dispersion) is about **42–51 ms** (root delay about 80 ms). A node can pass the 5 ms gate and still be tens of milliseconds from UTC. The gate catches a node whose clock has moved away from what its source reports; it is not an accuracy proof.
- **Per measured pair (diagnostic):** chrony on node A samples node B over the LAN. It reports the offset of B's clock from A's, and an error estimate (half the round-trip delay plus dispersion). `|offset| + error` is an upper bound on the A–B clock difference at that sample, under NTP's error model (one-way path asymmetry no larger than the round trip). On this LAN the error is expected to be well under 1 ms. Pods use their node's kernel clock, so this is the skew between worker pods on different nodes, and it is the better measure of what rq_pin cares about.
- **Between samples** (every 16–64 s for peers, up to 1024 s for the NTS source) nothing is re-measured. The clocks are disciplined by chrony, so they drift by microseconds over that interval, not milliseconds.
- **Not covered: all nodes drifting together.** If all three nodes lose their source and drift the same way, the pair bound still holds between them. `NodeClockUnsynchronised` (old reference) reports the lost source.

## Files
| File | What |
|---|---|
| `ltops-peers.conf` | chrony drop-in: each node also measures the other two (`noselect`, never used to set the clock) and answers them (`allow`). The existing chrony, its config and its Ubuntu NTS sources stay unchanged. |
| `clock-textfile.sh`, `.service`, `.timer` | every 30 s, writes chrony's tracking and per-peer measurements as `ltops_clock_*` metrics for node-exporter's textfile collector |
| `check-clock.sh` | pre-deploy check of one node's metrics file; any non-zero exit blocks the deploy |
| `deploy-gate.sh` | the deploy entrypoint: reads every node's file over ssh, runs `check-clock.sh` on each, and only then `exec`s the deploy command it wraps |
| `ltops-clock.rules.yml`, `ltops-clock.rules.test.yml` | plain Prometheus rule file for the NAS Prometheus (job `k3s-nodes`), and its promtool unit test on injected series |
| `clock-cordon.mjs`, `clock-cordon.yaml` | auto-cordon CronJob (every minute): reads the NAS Prometheus, cordons prod1-3 only, never uncordons |
| `clock-cordon-policy.yaml` | admission policy: the job's account may only cordon (no other field, no uncordon) |
| `clock.test.mjs` | offline self-check on injected observations: fake `chronyc` and ssh, sample metric files, a fake Prometheus and Kubernetes API |

## Alerts (`ltops-clock.rules.yml`)
| Alert | When |
|---|---|
Fresh means a writer timestamp at most 120 s old and at most 5 s in the future, the same limits as the check and the cordon job. Clock-state alerts fire only on fresh data; non-fresh, unreadable and missing data have their own alerts.

| Alert | When |
|---|---|
| `NodeClockSourceOffsetOverBound` | **primary:** fresh data, measured offset to chrony's selected source over 5 ms |
| `NodeClockUnsynchronised` | fresh data, chrony read OK and reporting `synced 0`: leap not `Normal`, reference older than 1200 s, upstream error (root delay/2 + root dispersion) over 0.1 s, or no single reachable, fresh selected source that tracking agrees on |
| `NodeClockReadFailed` | fresh data, `read_ok` not 1: chronyc could not be read; state UNKNOWN |
| `NodeClockStatusIncomplete` | fresh data with no read status, read OK but no `synced`, or synced but no source offset |
| `NodeClockDuplicateSeries` | a primary series (`read_ok`, `synced`, `source_offset_seconds`, `updated_timestamp_seconds`) has more than one series for a node |
| `NodeClockMetricsStale` | writer timestamp over 120 s old |
| `NodeClockTimestampFuture` | writer timestamp over 5 s in the future |
| `NodeClockWriterAbsent` | one rule per node (prod1, prod2, prod3): no writer timestamp for that node's `<ip>:9100`, even if other series remain |
| `NodeExporterDown` | one rule per node: `up` is 0 or absent for that node's exporter |
| `NodePairSkewOverBound` | diagnostic (warning), fresh data: a fresh pair measurement has `\|offset\| + error` > 10 ms |
| `NodePairSkewUnmeasured` | diagnostic (warning), fresh data: no fresh measurement of a peer |

## Auto-cordon: what it does, and does not do
**A cordon only stops new pods being scheduled on the node.** It does **not** drain or evict anything. Pods already on the node, including worker pods and rqlite members, **keep running on the skewed clock** until someone moves them or the clock recovers. The alert is what tells a person to act. Nothing here drains or evicts, and adding that needs the lead's OK.

**Cordon only.** The job never uncordons, not even its own cordon. A person decides when a node is back (below).

It looks only at the nodes in `CLOCK_NODES` (prod1=.20, prod2=.21, prod3=.22), and only at series with `job="k3s-nodes"` and `instance="<node ip>:9100"` exactly. Each primary series must appear once per node with a finite number; a duplicate (in any order, even with an equal value), a null, empty, `NaN` or `Inf` value makes that node UNKNOWN.

A node is **known** when its writer timestamp is fresh, `read_ok` is 1, `synced` is 0 or 1, and (if synced) its source offset is present. The job **cordons** a node, marking it `ltops.io/clock-cordon=true`, when:
- **source offset:** a known node's offset to its selected source is over 5 ms;
- **unsynchronised:** a known node says `synced 0` (chrony was read and reports the fault);
- **stale:** the node's timestamp is over 120 s old **and at least one other listed node is known** in the same Prometheus answer. A fresh timestamp alone is not a witness: a node that is fresh but unreadable, incomplete or malformed does not count.

**Policy: all stale or unknown means cordon nothing.** If no listed node is known (all stale, all unreadable, all missing, Prometheus down, or any mix), the job cordons nothing, logs every node `UNKNOWN`, and exits 1; the alerts above carry it. Three bad clocks at once are far less likely than a broken observation pipeline, and cordoning every node would stop all scheduling on a guess. This is a proposed operational policy for Hermes to review as such (test: `POLICY all stale/unknown`).

It does nothing, and says so, in these cases:
- **Unknown:** Prometheus unreachable, timing out, a non-2xx or non-`success` answer; a node missing from the answer (including data only on another port or job); a future (> 5 s) timestamp; a failed chrony read; a missing, duplicate or malformed value; a stale node with no known witness. The node is logged `UNKNOWN`, nothing is patched, and the Job **exits 1** (a failed Job). Unknown is never treated as healthy, and never as a reason to cordon.
- **Pair bound over 10 ms:** diagnostic only; logged on the node's line and alerted, never a cordon.
- **Already unschedulable:** a node cordoned by anyone, for any reason, is never patched; its annotations are not touched.

**How a cordon is written:** a GET of that node by name, a check that its `InternalIP` is the expected address, then a merge patch carrying the GET's `resourceVersion`. If the GET has no usable `resourceVersion`, nothing is sent. If the node changed in between (a person cordoned it, started maintenance, edited it), the API server answers 409 and nothing is written; the next run reads again. Every API and Prometheus call has an 8 s deadline. A failure on one node is logged and the job goes on to the next, then exits 1. `concurrencyPolicy: Forbid` with a 50 s `activeDeadlineSeconds` keeps it to one run at a time.

**Uncordon (a person):** check the node's clock (`chronyc -n tracking`, `chronyc -n sources`, `check-clock.sh`), then
`kubectl uncordon <node> && kubectl annotate node <node> ltops.io/clock-cordon-`.

**Egress:** only the API server (192.168.70.20–22:6443) and a read-only query to the NAS Prometheus (192.168.50.80:30104).

**Least privilege:** RBAC grants `get` and `patch` on `prod1`, `prod2` and `prod3` by name only: no `list`, no other node, no pods, no eviction. RBAC cannot restrict fields, so `clock-cordon-policy.yaml` (ValidatingAdmissionPolicy, Kubernetes 1.30+) denies any request from the job's account unless it is an update of the node object that changes `spec.unschedulable` from false to true, sets `ltops.io/clock-cordon` to exactly `"true"`, and leaves every other v1 Node field unchanged (all other annotations, labels, finalizers, owner references, deletion fields, the other spec fields, and status). That policy has **not** been exercised on a real API server; the file lists nine server-side dry runs (one allowed, eight denied, including a cordon bundled with a finalizer, label, taint or other annotation) to run, and keep, **before** the CronJob is applied.

## Install note (Hermes)
Passive only: do not install, replace, restart or stop chrony; do not step the clock; no `makestep`, no `chronyc makestep`, no `burst` on the NTS sources. The existing Ubuntu NTS sources stay as they are.
1. **Each node: peers, at runtime, no restart.**
   - Check that `/etc/chrony/chrony.conf` has `confdir /etc/chrony/conf.d` (Ubuntu's default does).
   - For each of the *other two* nodes: `chronyc add server <ip> iburst noselect minpoll 4 maxpoll 6` and `chronyc allow <ip>`. `noselect` means chrony measures these sources but never uses them to set the clock.
   - For persistence across a future chronyd start, install `ltops-peers.conf` **without this node's own `server` line**, for example `grep -v "^server $SELF_IP " ltops-peers.conf > /etc/chrony/conf.d/ltops-peers.conf`. Do not restart chrony to load it: the runtime commands above already applied it.
   - UDP 123 must be open between the three nodes.
   - **Verify passively** within about a minute: `chronyc -n sources` lists the other two nodes with reach above 0. If a node's peers stay at reach 0 because chronyd did not open its NTP server port at runtime (`ss -ulpn | grep ':123 '`), **stop and report**: loading it would need a chrony restart, which is a host change for Beau to decide.
2. **Each node:**
   - Install `clock-textfile.sh` to `/usr/local/lib/ltops-clock/`, and both units to `/etc/systemd/system/`.
   - Create `/var/lib/node_exporter/textfile_collector`, then `systemctl enable --now clock-textfile.timer`.
   - node-exporter must run with `--collector.textfile.directory=/var/lib/node_exporter/textfile_collector`; add the flag if it is missing.
3. **NAS Prometheus:**
   - Add `ltops-clock.rules.yml` to `rule_files` (a plain rule file; no PrometheusRule CRD, no second stack).
   - Run `promtool check rules ltops-clock.rules.yml` and `promtool test rules ltops-clock.rules.test.yml`, then reload.
   - Check that `ltops_clock_peer_offset_seconds{job="k3s-nodes"}` shows 6 series, and that no `NodeClockMetricsAbsent`/`NodeExporterDown` alert is pending.
4. **Cluster:**
   - `kubectl apply -f clock-cordon-policy.yaml`, run its dry-run checks, then `kubectl apply -f clock-cordon.yaml` and `kubectl -n ltops-clock create configmap clock-cordon --from-file=clock-cordon.mjs`.
   - The first job log should show every node `ok … action=none`, and the Job should succeed.
5. **Deploys:** the deploy runs through the gate, for example `sh k3s/d1-rqlite/staging/clock/deploy-gate.sh -- kubectl apply -k k3s/deploy/staging`. The gate reads each node's file with `ssh <node> cat …` (`CLOCK_GATE_READ` overrides the reader) and does not run the deploy if any node is unreadable or fails. **The staging deploy procedure (`k3s/deploy/README.md` step 5, on the workerd-runtime branch) has to call this instead of a bare `kubectl apply`**; that file is not on this branch.

## Tests (no clock is stepped, chrony is not touched)
- `node --test k3s/d1-rqlite/staging/clock/clock.test.mjs` (20 tests): the textfile writer on fake `chronyc` output (healthy; observed faults such as an old reference, high upstream error, an unreachable or aged selected source, a source tracking does not name; read failures); the pre-deploy check and the deploy gate on sample files; and the cordon job against a fake Prometheus and Kubernetes API. It includes the safe form of every repro in Hermes's clock9e9 and clock3c5 reviews (positive controls, stale outcomes and the all-unknown policy, exporter port and duplicates, null and non-finite values, missing resourceVersion, writer read failure end to end), plus offline, HTTP 503, a person's cordon, a lost race, get/patch denied, a patch transport error and a hung call.
- `promtool test rules ltops-clock.rules.test.yml`: every alert fires on injected series. promtool was not available where this was written; run it on the NAS.

## Evidence to keep for independent review
- this directory at the installed commit;
- per node: the installed drop-in, plus `chronyc -n -c tracking` and `chronyc -n -c sources` before and after;
- each node's `ltops_clock.prom` and the `check-clock.sh` outputs;
- the promtool outputs;
- the admission-policy dry-run outputs;
- the first CronJob logs.
