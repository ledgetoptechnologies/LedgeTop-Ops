# rqlite backups and the restore drill

Backups of the two clusters in `../manifests`. **Nothing here has been applied.** Applying it needs the lead's
go, and the NAS export below (the overlay's `server` and `path` are placeholders until Beau creates it).

| File | What |
|---|---|
| `base/backup.yaml` | CronJobs `rqlite-ops-backup` (:17 every 6 h) and `rqlite-delivery-backup` (:47), NetworkPolicies. |
| `base/backup.sh` | One run: `/db/backup` → gzip → sha256 → NAS → retention → metrics. |
| `staging/` | Namespace `ltops-staging` and the two NAS parameters, NFS `server` and `path`. |
| `restore-drill.py` | Restores one backup into a fresh 3-member cluster and checks every member. |
| `local-drill.sh` | Backup + restore drill on this PC, Docker only, synthetic data. |

## Backups

- **What:** `GET /db/backup` as user `backup` (perm `backup` only): a consistent SQLite copy served by the
  leader; any member works. Streamed through gzip straight to the NAS; no emptyDir, no PVC.
- **Checks before it counts:** `gzip -t`, the SQLite header, then sha256. The file is renamed into place only
  after that, so a failed run leaves only `.partial-*` (removed on exit) and every older backup.
- **Layout:** `<export>/<db>/<YYYY-MM-DDTHHMMZ>.<GGGG-Www>.sqlite.gz` plus `.sha256` (`sha256sum -c`
  format), and `<export>/metrics/*.prom`.
- **Retention:** the newest backup of each of the 7 newest days and of each of the 4 newest ISO weeks
  (at most 11 files per db). Anything else that matches the name pattern is deleted; other files are left alone.
- **Metrics for C's alert** (agreed with C), in `<export>/metrics/`, each file replaced atomically:
  - `ops-rqlite.prom`, `delivery-rqlite.prom`: `ltops_backup_last_success_timestamp_seconds{backup="ops-rqlite"}`
    (or `delivery-rqlite`) and `ltops_backup_last_size_bytes{backup=...}`. Written only after a verified copy
    and the retention, so an old value means no recent success.
  - `<backup>-attempt.prom`: `ltops_backup_last_attempt_timestamp_seconds{backup=...}`, written when a run starts.
  - Scraped by a node-exporter textfile collector on the NAS (`--collector.textfile.directory=<export>/metrics`):
    no Pushgateway, no new Service. Until that exists the series is absent and C's `absent()` rule fires.
  - Also, if kube-state-metrics is scraped: `kube_cronjob_status_last_successful_time{cronjob="rqlite-<db>-backup"}`.
- **Auth:** each cluster's Secret needs two more keys and users, which Hermes adds with synthetic values:
  - `backup-password`, user `backup` with perms `backup`, `ready`.
  - `restore-password`, user `restore` with perms `load`, `backup`, `query`, `nodes`, `status`, `ready`. Used
    only by the drill and a real restore.
- **Quota:** a backup pod is one Job pod: limits 200m / 128Mi, requests 50m / 64Mi, in **its own slot** (lead:
  a refused backup is worse than one more pod). The quota counts limits. Asked of Hermes: **pods 13, CPU 6.5**
  (memory stays 6 GiB).

  | | pods | CPU limits | memory limits |
  |---|---|---|---|
  | members, B, C, test Job | 11 | 5,850 m | 5,632 MiB |
  | + a backup running | 12 / 13 | 6,050 / 6,500 m | 5,760 / 6,144 MiB |
  | headroom | 1 pod | 450 m | 384 MiB |

  - Rollouts need no extra quota today: B's Workers roll with `maxSurge: 0, maxUnavailable: 1`, B's D1 stand-in
    is `Recreate`, the rqlite StatefulSets replace one member at a time, and a restarted pod reuses its slot.
  - C's renderer is not in B's render. If it keeps the Deployment default (`maxSurge: 25%`, so 1 pod of 1 CPU /
    1 GiB), a rollout needs 1 more pod, 1 more CPU and 1 GiB more than this. It needs `maxSurge: 0` or `Recreate`.
  - The two CronJobs run 30 min apart with `concurrencyPolicy: Forbid`, so they never need two slots.
- **Network:** the backup pods reach DNS and the members' 4001; `rqlite-from-backup` lets the members accept
  it (policies add up, so `../manifests` is unchanged). NFS is mounted by the node, not the pod.

## NAS export (Beau creates it; a host change)

| What | Value |
|---|---|
| Protocol | NFS v4.1 (v3 also works); the K3s nodes mount it, so each node needs the NFS client (`nfs-common`) |
| Export | One directory, e.g. `<pool>/k3s-backups/ltops-staging`; this becomes the overlay's `path` |
| Owner | uid 1000, gid 1000, mode 0750 (the pods run as 1000:1000 with no root) |
| Options | `rw,sync,root_squash,no_subtree_check,sec=sys` |
| Clients | The K3s nodes' own addresses only, one entry per node. Not 192.168.68.x, .88 or .89 |
| Space | Under 1 GiB for staging: at most 11 backups per database, each gzip of under 20 MB raw |
| Metrics | node-exporter on the NAS with `--collector.textfile.directory=<export>/metrics` (read only) |

Then set `server` and `path` in `staging/kustomization.yaml`.

## Restore drill

```
RQLITE_USER=restore RQLITE_PASSWORD=... python -I restore-drill.py <backup>.sqlite.gz m0,m1,m2 [--source X.sqlite]
```

1. The `.gz` matches its `.sha256`; the SQLite inside passes `integrity_check` and `foreign_key_check`.
2. The target is fresh: 3 reachable voters and an empty schema. Otherwise it stops before writing anything.
3. `POST /db/load`, then `GET /db/backup?noleader` from **each** member: each member's own copy must have the
   backup's schema and, per table, the same row count and sha256 over every row (rowid and typed values).
4. One JSON line; exit 1 on any mismatch. `--self-test` checks the hashing (value, type, rowid, missing row,
   schema).

Local run (2026-12-05, L12 synthetic copies; `bash local-drill.sh <db> <file.sqlite>`):

| Step | ops | delivery |
|---|---|---|
| Source cluster up | 17.8 s | 20.8 s |
| Source loaded | 2.1 s | 1.9 s |
| Backup (CronJob stand-in, uid 1000, read-only root, 0.2 CPU) | 4.1 s | 3.9 s |
| Fresh cluster up | 20.2 s | 22.6 s |
| Restore + verify 3 members | 19.5 s (load 2.8 s) | 20.5 s (load 2.2 s) |
| Tables / rows / raw size | 549 / 487 / 10.2 MB | 328 / 185 / 5.6 MB |
| Result | ok, matches source | ok, matches source |

Rerun at a 150m limit (delivery): backup 8.9 s, restore + verify 20.8 s, metrics files as above.
Rerun on A's 571d3df9d image (current pin): ops and delivery both pass, restore + verify 18.5 s / 17.9 s.
Rerun on A's 275b3b938 image (current pin): ops and delivery both pass, restore + verify 18.4 s / 18.0 s. The empty restore cluster now also passes
`rq-ready.sh` (the startup and readiness probe) before the load, with zero writes.
The synthetic data is small; with real data, load and verify grow with size, cluster start does not.

## Real restore (not drilled against the cluster)

Restore goes into an **empty** cluster: scale the StatefulSet to 0, delete its three PVCs, scale to 3, wait for
ready, then run `restore-drill.py` against the three member URLs with the chosen backup. The Workers stay
stopped until it exits 0. On the 275b3b938 image an empty cluster passes `rq-ready.sh`, so the members
become ready before the load.
