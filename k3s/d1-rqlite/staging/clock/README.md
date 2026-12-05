# Clock bound for the K3s staging nodes

Hub decision **dbf5847a** (Beau, rev 2): chrony on every K3s staging node within **±5 ms** of the time source, an alert when a node is unsynchronised or over 5 ms, a pre-deploy check that blocks a deploy over the bound, and **automatic cordon** of a node over the bound. Why: rq_pin v4 pins each request to its worker's clock, so different worker pods are different clocks (go/no-go v3, "cross-caller skew").

**Status: prepared in the repo, NOT installed.** No node has been touched. Installing needs root access to prod1-3, set up for this task by Beau or Hermes. Two inputs are still open:
- **Time source:** `TIME_SOURCE` in `chrony.conf`.
- **Node CIDR:** `NODE_CIDR` in `clock-cordon.yaml`.

| File | What |
|---|---|
| `chrony.conf` | chrony config, the same on all three nodes |
| `check-clock.sh` | pre-deploy check for one node; non-zero exit blocks the deploy |
| `clock-textfile.sh`, `.service`, `.timer` | every 30 s, writes chrony's own tracking as `ltops_clock_*` metrics for node-exporter's textfile collector |
| `prometheus-rule.yaml` | alerts (Prometheus Operator) on the `ltops_clock_*` metrics |
| `clock-cordon.mjs`, `clock-cordon.yaml` | auto-cordon CronJob (every minute), RBAC and NetworkPolicy |
| `clock.test.mjs` | offline self-check of the pre-deploy check, the textfile writer and the cordon decision (`node --test …/clock.test.mjs`) |

**Why not node-exporter's `node_timex_*`:** those are the kernel's view. With chrony the kernel offset stays near 0, and after chronyd stops the kernel can keep reporting "synchronised" for hours. The alerts and the cordon therefore read chrony's own tracking (`clock-textfile.sh`). A stale file (not written for over 2 min) counts as unsynchronised.

## What a cordon does, and does not do
**A cordon only stops new pods being scheduled on the node.** It does **not** drain or evict anything. Pods already on the node, including worker pods and rqlite members, **keep running on the skewed clock** until someone moves them or the clock recovers. The alert is what tells a human to act. Nothing here drains or evicts, and adding that needs the lead's OK.

The job:
- **Cordons** a schedulable node that is unsynchronised or over the bound, marking it with `ltops.io/clock-cordon=true`.
- **Uncordons** only nodes carrying that mark, once they are back within the bound. A node cordoned by a person is never touched.
- **Cordons** a node whose clock metrics are stale (tracking not written for over 2 min), as unsynchronised.
- **Takes no action** for a node whose metrics it cannot read at all (node-exporter unreachable); the `NodeClockMetricsAbsent` alert covers that.
- **Has no floor:** if every node drifts (for example, the time source is lost), every node is cordoned and nothing new can schedule. That is deliberate: the alternative is scheduling onto a known-bad clock.

## Install (per node, once access exists)
1. `apt-get install -y chrony` (or the distro's package). Install `chrony.conf` with `TIME_SOURCE` replaced, then `systemctl enable --now chrony` (on some distros the unit is `chronyd`).
2. Disable any other time daemon (`systemd-timesyncd`), so only one disciplines the clock.
3. Record the offset before and after: `chronyc -c tracking`, plus `chronyc sources -v`. Field 5 is the system time offset in seconds.
4. Install `clock-textfile.sh` to `/usr/local/lib/ltops-clock/`, and the two units to `/etc/systemd/system/`. Create `/var/lib/node_exporter/textfile_collector`, then `systemctl enable --now clock-textfile.timer`.
5. Run node-exporter on every node with `--collector.textfile.directory=/var/lib/node_exporter/textfile_collector`. Apply `prometheus-rule.yaml` where the Prometheus Operator picks it up.
6. `kubectl apply -f clock-cordon.yaml` (after setting `NODE_CIDR`), then `kubectl -n ltops-clock create configmap clock-cordon --from-file=clock-cordon.mjs`.

## Pre-deploy check
Before every deploy, for each node:
```sh
<run "chronyc -c tracking" on the node> | sh check-clock.sh <node>
```
Any non-zero exit blocks the deploy. It fails when:
- the leap status is not `Normal` (not synchronised);
- |offset| is over 5 ms;
- the output is unreadable (chronyd down).

## Test procedure (fires the alerts and the cordon, then recovers)
Run this on one node only, during a window, and keep every output.
1. **Before:** `chronyc -c tracking` on all three nodes. Confirm `kubectl get nodes` shows all schedulable and the alerts are quiet.
2. **Offset path (chrony keeps running):** step the clock 50 ms ahead with `date -s "@$(echo "$(date +%s.%N) + 0.050" | bc)"`.
   - chrony reports the offset and slews it out over the next minutes (`makestep` only steps at start-up).
   - `check-clock.sh` fails while the offset is over 5 ms.
   - Within about 1–2 min, `NodeClockOffsetOverBound` fires. The CronJob logs `action=cordon`, and `kubectl get node` shows `SchedulingDisabled` plus the annotation.
   - As chrony slews back inside 5 ms, the alert resolves and the next run logs `action=uncordon`. If it is slow, `chronyc makestep` ends it.
3. **Unsynchronised path:** `systemctl stop chrony`.
   - Within 30 s the metrics show `ltops_clock_synced 0`, and `check-clock.sh` fails (`Cannot talk to daemon`).
   - `NodeClockUnsynchronised` fires, and the node is cordoned.
   - Then `systemctl start chrony`: once it reports `Normal` within 5 ms, the alert resolves and the node is uncordoned.
4. **After:** `chronyc -c tracking` on all three nodes; each must be within 5 ms.

## Evidence to keep for independent review
- this directory at the installed commit;
- the rendered `chrony.conf` per node;
- `chronyc -c tracking` before and after, per node;
- `check-clock.sh` outputs;
- the Alertmanager or Prometheus alert history for the test;
- the CronJob logs for the cordon and uncordon runs;
- `kubectl get node -o yaml` excerpts (`spec.unschedulable`, annotations) at each step.
