# rqlite backups and the restore drill

Backups of the two clusters in `../manifests`. **Nothing here has been applied.** Applying it needs the lead's
go, and the NAS export (the `nfs` volume is a placeholder: `nas.invalid:/REPLACE_WITH_NAS_EXPORT`).

| File | What |
|---|---|
| `base/backup.yaml` | CronJobs `rqlite-ops-backup` (:17 every 6 h) and `rqlite-delivery-backup` (:47), NetworkPolicies. |
| `base/backup.sh` | One run: `/db/backup` → gzip → sha256 → NAS → retention → `last-success.prom`. |
| `staging/` | Namespace `ltops-staging`; sets the NAS path to `<export>/ltops-staging`. |
| `restore-drill.py` | Restores one backup into a fresh 3-member cluster and checks every member. |
| `local-drill.sh` | Backup + restore drill on this PC, Docker only, synthetic data. |

## Backups

- **What:** `GET /db/backup` as user `backup` (perm `backup` only): a consistent SQLite copy served by the
  leader; any member works. Streamed through gzip straight to the NAS; no emptyDir, no PVC.
- **Checks before it counts:** `gzip -t`, the SQLite header, then sha256. The file is renamed into place only
  after that, so a failed run leaves only `.partial-*` (removed on exit) and every older backup.
- **Layout:** `<NAS>/<db>/<YYYY-MM-DDTHHMMZ>.<GGGG-Www>.sqlite.gz` plus `.sha256` (`sha256sum -c` format).
- **Retention:** the newest backup of each of the 7 newest days and of each of the 4 newest ISO weeks
  (at most 11 files per db). Anything else that matches the name pattern is deleted; other files are left alone.
- **Metric for C's alert:**
  - `kube_cronjob_status_last_successful_time{cronjob="rqlite-ops-backup"|"rqlite-delivery-backup"}`
    (kube-state-metrics). The Job only succeeds after copy, checksum and retention. Suggested alert: older
    than 7 h (one missed run plus slack).
  - Also `<NAS>/<db>/last-success.prom`: `ltops_rqlite_backup_last_success_timestamp_seconds{db=...}` and
    `ltops_rqlite_backup_last_size_bytes{db=...}`, for a textfile collector if the NAS has one.
- **Auth:** each cluster's Secret needs two more keys and users, which Hermes adds with synthetic values:
  - `backup-password`, user `backup` with perms `backup`, `ready`.
  - `restore-password`, user `restore` with perms `load`, `backup`, `query`, `nodes`, `status`, `ready`. Used
    only by the drill and a real restore.
- **Quota:** a backup pod is one Job pod: requests 50m / 64Mi, limits 200m / 128Mi. That is the one Job slot
  in B's quota math (pods 11/12 → 12/12). It collides with any other Job running at the same time (the verify
  Job); `startingDeadlineSeconds: 3600` lets a blocked run start later in the hour. The lead decides: share
  the slot, or raise the pod quota to 13.
- **Network:** the backup pods reach DNS and the members' 4001; `rqlite-from-backup` lets the members accept
  it (policies add up, so `../manifests` is unchanged). NFS is mounted by the node, not the pod.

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
| Backup (CronJob stand-in, uid 1000, read-only root) | 4.1 s | 3.9 s |
| Fresh cluster up | 20.2 s | 22.6 s |
| Restore + verify 3 members | 19.5 s (load 2.8 s) | 20.5 s (load 2.2 s) |
| Tables / rows / raw size | 549 / 487 / 10.2 MB | 328 / 185 / 5.6 MB |
| Result | ok, matches source | ok, matches source |

The synthetic data is small; with real data, load and verify grow with size, cluster start does not.

## Real restore (not drilled against the cluster)

Restore goes into an **empty** cluster: scale the StatefulSet to 0, delete its three PVCs, scale to 3, wait for
ready, then run `restore-drill.py` against the three member URLs with the chosen backup. The Workers stay
stopped until it exits 0.
