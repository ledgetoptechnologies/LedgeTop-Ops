# rqlite backups and the restore drill

Backups of the two clusters in `../manifests`. **Nothing here has been applied.** Applying it needs the lead's
go, and the NAS export below: `staging/nas-pv.yaml`'s `server` and `path` are placeholders until Beau creates it.

| File | What |
|---|---|
| `base/backup.yaml` | CronJobs `rqlite-ops-backup` (:17 every 6 h) and `rqlite-delivery-backup` (:47), NetworkPolicies. |
| `base/backup.sh` | One run: `/db/backup` → gzip → sha256 → NAS → retention → metrics. |
| `base/test-backup.sh` | Publication and retention regression checks for `backup.sh`, in A's image, no network. |
| `staging/` | Namespace `ltops-staging`, PVC `rqlite-backup-nas`; `nas-pv.yaml` (host step, not in the overlay). |
| `restore-drill.py` | Restores one backup into a fresh 3-member cluster and checks every member. |
| `local-drill.sh` | Backup + restore drill on this PC, Docker only, synthetic data. |

## Backups

- **What:** `GET /db/backup` as user `backup` (perm `backup` only): a consistent SQLite copy served by the
  leader; any member works. Streamed through gzip straight to the NAS, through PVC `rqlite-backup-nas`.
- **Publication:** the data and its checksum are written into this run's own `.partial-<name>.XXXXXX`
  directory, checked (`gzip -t`, the SQLite header, `sha256sum -c`), then published by **one rename** of that
  directory. A published backup is therefore always a complete, verified pair.
  - An existing name is never replaced: a second run in the same minute fails and changes nothing.
  - A failed run removes only its own `.partial-*` directory and leaves every older backup.
- **Layout:** `<export>/<db>/<YYYY-MM-DDTHHMMZ>.<GGGG-Www>/` holding `<same>.sqlite.gz` and
  `<same>.sqlite.gz.sha256` (`sha256sum -c` format), and `<export>/metrics/*.prom`.
- **Retention:** ranks **valid generations** only: a final-name real directory (not a link) holding exactly its
  `.sqlite.gz` and a `.sha256`, both plain files (no links, FIFOs), the `.sha256` exactly one record: that file's
  digest and its literal name, nothing more (a second record, even a valid one, makes it invalid). A gzip whose
  hash cannot be read is invalid too. It keeps the newest of each of the 7 newest days and of each of
  the 4 newest ISO weeks (at most 11 per db), and deletes older valid ones. An empty or damaged generation,
  another run's `.partial-*`, files in the old flat layout and unrelated files are never ranked or deleted (an
  invalid one is logged as `skipped_invalid`). `base/test-backup.sh` checks this: same-minute retry, failed
  publish, a newer foreign partial, unrelated files, a newer empty generation, a newer bad-checksum pair, and newer linked generations (a gzip symlink into the
  valid pair, a directory symlink to it), which must not evict the pair they point at, a doubled record and an
  unreadable hash.
  The atomic rename gives visibility and no collisions; it is not proof of NFS crash durability.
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
  a refused backup is worse than one more pod). The quota counts limits. The namespace-wide ask to Hermes
  (msg 956c6ef9, every pod counted) is **pods 15, CPU 7000m, memory 6656Mi**, unchanged and not applied.
  - **PVCs: the NAS PVC is one more**, 7 with the six rqlite member PVCs. That needs the PVC quota at 7.
  - The schedule keeps the two Jobs apart: ops at :17, delivery at :47, each with `startingDeadlineSeconds`
    600 and `activeDeadlineSeconds` 900, so an ops Job should have ended by :42. That is a nominal margin, not a
    guarantee: controller and pod-termination lag can still make the two overlap. `concurrencyPolicy: Forbid`
    applies per CronJob only.
  - A run the quota refuses for longer than those deadlines is missed, not delayed. The success metric then goes
    stale and C's alert fires. Admission across the namespace stays with the quota's owner.
- **Network:** the backup pods reach DNS and the members' 4001; `rqlite-from-backup` lets the members accept
  it (policies add up, so `../manifests` is unchanged). The node mounts the NFS export, not the pod.
- **Pod Security:** the namespace enforces Restricted, which forbids inline `nfs` volumes. The Jobs mount PVC
  `rqlite-backup-nas` instead (Lead's decision), bound to one static NFS PersistentVolume. Nothing weakens the
  namespace policy.

## NAS export and PersistentVolume (host step, under Beau's staging decision 9250027b)

**The export does not exist yet, and its server and path are not known.** `staging/nas-pv.yaml` keeps
placeholders until Beau creates it; do not guess them. Until the PV exists, PVC `rqlite-backup-nas` stays
Pending, the Jobs cannot start, and nothing is written.

1. Beau creates the export as below.
2. Fill in `server` and `path` in `staging/nas-pv.yaml` from that export, and apply it once (cluster-scoped,
   `Retain`, `claimRef` to `ltops-staging/rqlite-backup-nas` only, `nfsvers=4.1`).
3. Then apply `staging/` (the CronJobs and the PVC) with the lead's go.

| What | Value |
|---|---|
| Protocol | NFS v4.1 (v3 also works); the K3s nodes mount it, so each node needs the NFS client (`nfs-common`) |
| Export | One directory, e.g. `<pool>/k3s-backups/ltops-staging`; this becomes the overlay's `path` |
| Owner | uid 1000, gid 1000, mode 0750 (the pods run as 1000:1000 with no root) |
| Options | `rw,sync,root_squash,no_subtree_check,sec=sys` |
| Clients | The K3s nodes' own addresses only, one entry per node. Not 192.168.68.x, .88 or .89 |
| Space | Under 1 GiB for staging: at most 11 backups per database, each gzip of under 20 MB raw |
| Metrics | node-exporter on the NAS with `--collector.textfile.directory=<export>/metrics` (read only) |

Deleting the PVC or the PV never deletes the backups (`Retain`).

## Restore drill

```
RQLITE_USER=restore RQLITE_PASSWORD=... python -I restore-drill.py <backup>.sqlite.gz m0,m1,m2 [--source X.sqlite]
```

1. The `.gz` matches its `.sha256`; the SQLite inside passes `integrity_check` and `foreign_key_check`.
2. The target is an isolated, fresh cluster, given as its 3 members' **direct** URLs. Before any write:
   each member is ready; the three report 3 different node ids; each sees exactly those 3 reachable voters;
   each member's own copy has no schema. A repeated URL, a mixed roster or a non-empty member stops the drill.
3. `POST /db/load`, then `GET /db/backup?noleader` from **each** member: each member's own copy must have the
   backup's schema and, per table, the same row count and sha256 over every row (rowid and typed values).
   Redirects are refused, so an answer always comes from the member asked.
4. One deadline for the whole run (`DEADLINE_S`, default 900 s), and one absolute cutoff per call (its limit,
   never past the deadline). Every socket wait (connect, send, status line, headers, body) is capped by what is
   left of the call; nothing is sent after a slow connect passed it; an answer or EOF at or after it is refused,
   as is a body shorter than its `Content-Length` or a chunked body that ends early (stdlib `http.client`: it
   does not validate every chunk delimiter or trailer). Members are numeric `http://` addresses (port-forwards;
   `localhost` means 127.0.0.1), so no name lookup runs inside a call; https, host names and scoped IPv6
   (`%zone`) are refused. The local phases (checksum, gunzip, SQLite reads, the final report) are checked
   against the deadline at its existing checkpoints, not at every local step; a local file read in progress is
   not interrupted. Never a late load or a late success; no load starts after it, and a result finished after it is
   not reported as a success. Calls go direct to the member (no proxy). If the load call fails or times out,
   its outcome is unknown: discard that target cluster, never reload it.
5. One JSON line; exit 1 on any mismatch. `--self-test` checks the hashing (value, type, rowid, missing row,
   schema) and that a repeated, mixed or non-empty target is refused with no `/db/load` sent.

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
Rerun 2026-12-06 after Hermes's 127f HOLD fixes (directory publication, distinct-member and per-member empty
checks, no redirects, one deadline): ops and delivery both pass, restore + verify 34.9 s / 34.2 s, backup
3.9 s / 3.6 s.
The drill uses Docker names under its own random prefix (`PFX` in `../manifests/local-pods.sh`, validated),
refuses to start if any exists, and labels everything it creates `ltops.run=<PFX>`; a volume that exists
without that label is refused, never used. It creates one network and uses it only by ID (both clusters and the
backup runner). Each member container is recorded before it starts (helper containers run with `--rm`); a
resource that cannot be recorded is removed at once only if this run positively created it (a volume: a
successful exact-name lookup showed it absent, then its create succeeded); anything else, including a reused
same-label volume (recorded as `kept-volume`, which cleanup skips), is left as it is and reported; cleanup, installed before the first write, removes
exactly what was recorded (containers and the network by ID, volumes by name only while they still carry this
run's label), nothing found by search. It never pulls (`--pull never`), calls the members proxy-free, and keeps
each readiness attempt, its kill grace and its sleep inside the 180 s budget, on bash's whole-second clock
(±1 s), so a late success does not count. `../manifests/test-local-pods.sh` and `test-drill-ready.sh` check
this without Docker.
Rerun 2026-12-06 after Hermes's d2e4 HOLD fixes: ops and delivery pass (restore + verify 35.0 s / 34.3 s),
no Docker leftovers; an unlabelled pre-existing volume was refused and kept.
Rerun after Hermes's 032b fixes: ops and delivery pass, restore + verify 2.1 s / 2.6 s (members now numeric
127.0.0.1: `localhost` had cost a failed IPv6 attempt per call), no Docker leftovers.
The synthetic data is small; with real data, load and verify grow with size, cluster start does not.

## Real restore (not drilled against the cluster)

A restore never touches the live cluster's PVCs.
1. Restore into an **isolated, fresh target**: a separate, empty 3-member cluster under its own name (its own
   StatefulSet, Service and PVCs), created under its own approval and quota. No Worker points at it.
2. Run `restore-drill.py` against that target's three direct member URLs (port-forward each) with the chosen
   backup, and `--source` if the source file is at hand. It must exit 0: every member's own copy matches.
3. The original cluster, its PVCs and the chosen recovery point stay as they are.
4. Switching the Workers to the restored cluster, or deleting anything of the original, is a separate
   cutover. It needs the owner's approval and the writers fenced, as in `k3s/cutover/RUNBOOK.md`.
