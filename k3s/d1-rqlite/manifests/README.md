# rqlite members for ltops-staging

Two 3-member rqlite clusters for D1 on rqlite (stream A's proof): `rqlite-ops` (ltds-ops) and
`rqlite-delivery` (client-data). **Nothing here has been applied to a cluster.** Applying it needs the lead's
go, after Hermes's clock gate.

| File | What |
|---|---|
| `base/rqlite.yaml` | Per cluster: StatefulSet (3 members, PVC per member), headless Service, PDB, NetworkPolicy. |
| `staging/` | Namespace `ltops-staging`. Apply this **before** B's Workers overlay; B's rollback never touches it. |
| `local-pods.sh` | Docker stand-in for one cluster with the same image, args and names (test only). |

- **Image:** A's `ltops-staging/rqlite:10.6.6-rqpin4-275b3b938dcb`, pinned by digest `sha256:5b461119…`
  (A's 275b3b938: rq-ready waits for log replay and passes on a fresh cluster; three byte-identical builds).
  Import it on every node with `k3s ctr images import`; there is no registry.
- **Names:** pods carry `app.kubernetes.io/name: rqlite-ops` or `rqlite-delivery` (B's egress policy
  selects them on 4001). Each member is `rqlite-ops-N.rqlite-ops:4001` (A's per-member URL list).
  - The headless Service publishes members before they are ready, because they need each other's names to
    form the cluster.
  - So the bare name `rqlite-ops:4001` resolves to all three members, ready or not.
- **Spec:** the rqlite section of agent-bus `plans/k3s-system/staging-images.md` (v21), except the
  Services: one headless Service per cluster instead of a ClusterIP plus `-peers` (agreed with B).
- **Bootstrap:** the same as A's proof (`compose.yaml`): `-bootstrap-expect 3 -join` all three raft
  addresses, joining as user `peer`.
  - The image advertises the member's own DNS name and uses the pod name as node id.
  - Pods start in parallel.
  - A member with existing state rejoins under its own id.
- **Probes:**
  - startup and readiness: A's `rq-ready.sh` (leader known, log replayed up to the commit index, AND
    `rq_pin_version()` = 4), as user `probe`;
    startup allows 5 min
  - liveness: `/readyz?noleader`
- **Auth:** Secret `rqlite-ops-auth` / `rqlite-delivery-auth`, created by Hermes with synthetic values
  before the apply. It has these keys:
  - `auth.json` is rqlite's auth file: `app` (query, execute), `peer` (join, status, nodes, ready),
    `probe` (query, status, ready; `rq-ready.sh` reads `/status`), `operator` (query, execute,
    nodes, status, ready, remove), `backup` (backup, ready), `restore` (load, backup, query, nodes, status,
    ready), `files-sync` (query; rqlite-ops only), and `*` (ready only).
  - `probe-password` is the probe user's password.
  - `backup-password` is the backup user's, read by the backup CronJobs (`../backup`).
  - `restore-password` is the restore user's, for a restore or its drill only; no workload mounts it.
  - `app-header` is `Basic base64(app:<app password>)`, the Workers' rqlite header (B's #901 reads it by key;
    no separate `ltds-rqlite-auth`). Derive it from the same app password as `auth.json`. rqlite never mounts
    it: the pods take only `auth.json` (volume item) and `probe-password` (env).
  - `files-sync-password`: rqlite-ops only. User `files-sync` has perm `query` and nothing else, for
    files-sync (#907)'s staff directory reads. Hermes also puts the same value in files-sync's own Secret
    `files-sync-rqlite` (key `auth`).
    - rqlite perms are per endpoint, not per table: `query` can read **every** table in ltds-ops, not just
      `staff_users`. Narrowing to tables needs files-sync itself or a read-only proxy. `/db/query` refuses
      writes, so `query` alone cannot write; never add `execute` (it opens `/db/request` to writes).
- **Quota:** each member has limits 400m / 448Mi, requests 100m / 192Mi and `GOMEMLIMIT=320MiB`, plus a
  1 GiB Longhorn PVC.
  - The PVC must not be mounted `noexec`: rqlite copies rq_pin into the data dir.
  - With B's overlay, C's renderer and one Job: pods 11/12, Services 5/8, PVCs 6/6, CPU 5.85/6,
    memory 5,632/6,144 MiB.
- **Availability:**
  - preferred anti-affinity (one member per node where possible)
  - PDB `minAvailable: 2`
  - rolling updates one member at a time
  - PVCs kept when a StatefulSet is deleted or scaled down
- **Network:** ingress on 4001 from the Workers, files-sync (rqlite-ops only) and the verify Job (pods `app.kubernetes.io/name:
  rqlite-verify`); 4002 between members. Egress goes to kube-dns and the other members' 4002 only.

Verify after apply, for each cluster, from a Job or a port-forward to each member:
`RQLITE_USER=operator node k3s/d1-rqlite/scripts/verify-members.mjs <m0,m1,m2>` (stream A, PR #902), with
`RQLITE_PASSWORD` from the auth Secret.
