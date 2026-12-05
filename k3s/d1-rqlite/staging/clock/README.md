# Clock bound for the K3s staging nodes (prod1-3: 192.168.70.20, .21, .22)

**Hub decision dbf5847a** (Beau): chrony, an alert, a pre-deploy check, and auto-cordon. Why: rq_pin v4 pins each request to its worker's clock, so different worker pods run on different clocks (go/no-go v3, "cross-caller skew"). What matters is how far the **nodes' clocks are from each other**.

**Bound: node-to-node skew ≤ 10 ms**, measured per pair as `|offset| + error`.

## What is proven, and what is not
- **Proven, per measured pair:** chrony on node A samples node B over the LAN. It reports the offset of B's clock from A's, and an error estimate (half the round-trip delay plus dispersion). `|offset| + error` is an upper bound on the A–B clock difference at that sample, under NTP's error model (one-way path asymmetry no larger than the round trip). On this LAN the error is expected to be well under 1 ms. Pods use their node's kernel clock, so this is the skew between worker pods on different nodes.
- **Between samples** (every 16–64 s) the bound is not re-measured. Both clocks are disciplined by chrony, so they drift by microseconds over that interval, not milliseconds.
- **Not proven: closeness to UTC.** The nodes follow Ubuntu's NTS servers over the internet: the tracking offset is about 0.3 ms, but root delay is about 80 ms and the source error estimate 42–51 ms. "±5 ms of an external reference" cannot be shown. Nothing here depends on UTC accuracy, only on the nodes agreeing with each other.
- **Not covered: two nodes drifting together.** If all three nodes lose their source and drift the same way, the bound still holds between them. `NodeClockUnsynchronised` reports the lost source.

## Files
| File | What |
|---|---|
| `ltops-peers.conf` | chrony drop-in: each node also measures the other two (`noselect`, never used to set the clock) and answers them (`allow`). The existing chrony, its config and its Ubuntu NTS sources stay unchanged. |
| `clock-textfile.sh`, `.service`, `.timer` | every 30 s, writes chrony's tracking and per-peer measurements as `ltops_clock_*` metrics for node-exporter's textfile collector |
| `check-clock.sh` | pre-deploy check of one node's metrics file; any non-zero exit blocks the deploy |
| `ltops-clock.rules.yml`, `ltops-clock.rules.test.yml` | plain Prometheus rule file for the NAS Prometheus (job `k3s-nodes`), and its promtool unit test on injected series |
| `clock-cordon.mjs`, `clock-cordon.yaml` | auto-cordon CronJob (every minute): reads the NAS Prometheus, cordons or uncordons through the API |
| `clock.test.mjs` | offline self-check on injected observations: fake `chronyc`, sample metric files, sample Prometheus results |

## Alerts (`ltops-clock.rules.yml`)
| Alert | When |
|---|---|
| `NodeClockUnsynchronised` | chrony is not tracking `Normal`, or chronyd is down |
| `NodeClockMetricsStale` | a node's metrics file was not written for over 2 min |
| `NodePairSkewOverBound` | a fresh pair measurement has `\|offset\| + error` > 10 ms |
| `NodePairSkewUnmeasured` | a node has no fresh measurement of a peer, so skew is not being watched |
| `NodeClockMetricsAbsent` | fewer than 3 nodes report |

## Auto-cordon: what it does, and does not do
**A cordon only stops new pods being scheduled on the node.** It does **not** drain or evict anything. Pods already on the node, including worker pods and rqlite members, **keep running on the skewed clock** until someone moves them or the clock recovers. The alert is what tells a person to act. Nothing here drains or evicts, and adding that needs the lead's OK.

The job **cordons** a node, marking it `ltops.io/clock-cordon=true`, when the node:
- is unsynchronised;
- has stale observations;
- or is the **outlier**: over the bound against *both* other nodes, with each pair freshly measured from at least one side.

It does not cordon in these cases:
- **One bad pair alone:** that does not say which clock is wrong, so it does not cordon (the alert still fires).
- **Uncordon:** it uncordons only nodes it marked itself, once they are fine again. A node cordoned by a person is never touched.
- **No floor:** if every node is unsynchronised or stale, every node is cordoned and nothing new can schedule. That is deliberate: the alternative is scheduling onto a clock known to be bad.

**Egress:** only the API server (192.168.70.20–22:6443) and a read-only query to the NAS Prometheus (192.168.50.80:30104). It needs the observations from somewhere, and that is the one existing store.

**RBAC:** nodes get/list/patch, nothing else.

## Install note (Hermes)
Do not install or replace chrony, and do not step any clock.
1. **Each node:**
   - Check that `/etc/chrony/chrony.conf` has `confdir /etc/chrony/conf.d` (Ubuntu's default does).
   - Install `ltops-peers.conf` there **without this node's own `server` line**, for example `grep -v "^server $SELF_IP " ltops-peers.conf > /etc/chrony/conf.d/ltops-peers.conf`.
   - Run `systemctl restart chrony`. A confdir file and `allow` are read only at start. The restart does not step the clock: Ubuntu's `makestep 1 3` steps only an offset over 1 s.
   - UDP 123 must be open between the three nodes.
   - Within about a minute, `chronyc -n sources` should list the other two nodes, with reach above 0.
2. **Each node:**
   - Install `clock-textfile.sh` to `/usr/local/lib/ltops-clock/`, and both units to `/etc/systemd/system/`.
   - Create `/var/lib/node_exporter/textfile_collector`, then `systemctl enable --now clock-textfile.timer`.
   - node-exporter must run with `--collector.textfile.directory=/var/lib/node_exporter/textfile_collector`; add the flag if it is missing.
3. **NAS Prometheus:**
   - Add `ltops-clock.rules.yml` to `rule_files`.
   - Run `promtool check rules ltops-clock.rules.yml` and `promtool test rules ltops-clock.rules.test.yml`, then reload.
   - Check that `ltops_clock_peer_offset_seconds{job="k3s-nodes"}` shows 6 series.
4. **Cluster:**
   - `kubectl apply -f clock-cordon.yaml`, then `kubectl -n ltops-clock create configmap clock-cordon --from-file=clock-cordon.mjs`.
   - The first job log should show every node `ok … action=none`.
5. **Before each deploy:** `ssh <node> cat /var/lib/node_exporter/textfile_collector/ltops_clock.prom | sh check-clock.sh <node>` for all three nodes. Any non-zero exit blocks the deploy.

## Tests (no clock is stepped, chrony is not touched)
- `node --test k3s/d1-rqlite/staging/clock/clock.test.mjs`: the textfile writer on fake `chronyc` output, the pre-deploy check on sample metric files, and the cordon decision on sample Prometheus results.
- `promtool test rules ltops-clock.rules.test.yml`: every alert fires on injected series. promtool was not available where this was written; run it on the NAS.

## Evidence to keep for independent review
- this directory at the installed commit;
- per node: the installed drop-in, plus `chronyc -n -c tracking` and `chronyc -n -c sources` before and after;
- each node's `ltops_clock.prom` and the `check-clock.sh` outputs;
- the promtool outputs;
- the first CronJob logs.
