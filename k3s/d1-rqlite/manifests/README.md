# rqlite members for ltops-staging

Two 3-member rqlite clusters for D1 on rqlite (stream A's proof): `rqlite-ops` (ltds-ops) and
`rqlite-delivery` (client-data). **Nothing here has been applied to a cluster.** Applying it needs the lead's
go, after Hermes's clock gate.

| File | What |
|---|---|
| `base/rqlite.yaml` | Per cluster: StatefulSet (3 members, PVC per member), headless Service, PDB, NetworkPolicy. |
| `staging/` | Namespace `ltops-staging`. Apply this **before** B's Workers overlay; B's rollback never touches it. |
| `local-pods.sh` | Docker stand-in for one cluster with the same image, args and names (test only). |

- **Image:** A's `ltops-staging/rqlite:10.6.6-rqpin4-571d3df9df9e`, pinned by digest `sha256:62325bae…`
  (A's 571d3df9d with the rq-ready fix; three byte-identical builds).
  Import it on every node with `k3s ctr images import`; there is no registry.
  - **Blocker (A):** this image's `rq-ready.sh` never passes on a fresh cluster. `db_applied_index` stays 0
    until the first write while `commit_index` is 2, so the startup probe would restart every member after
    5 min. `rqlite-load` needs an empty cluster, so a warm-up write is not a way round it. Do not apply until A fixes it.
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
  before the apply. It has four keys:
  - `auth.json` is rqlite's auth file: `app` (query, execute), `peer` (join, status, nodes, ready),
    `probe` (query, status, ready; the 571d3df9d `rq-ready.sh` reads `/status`), `operator` (query, execute,
    nodes, status, ready, remove), `backup` (backup, ready), `restore` (load, backup, query, nodes, status,
    ready), and `*` (ready only).
  - `probe-password` is the probe user's password.
  - `backup-password` is the backup user's, read by the backup CronJobs (`../backup`).
  - `restore-password` is the restore user's, for a restore or its drill only; no workload mounts it.
  - B's Workers read user `app` from their own Secret `ltds-rqlite-auth` (keys `ops`, `delivery`: the Basic
    header), made from the same synthetic passwords.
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
- **Network:** ingress on 4001 from the Workers and the verify Job (pods `app.kubernetes.io/name:
  rqlite-verify`); 4002 between members. Egress goes to kube-dns and the other members' 4002 only.

Verify after apply, for each cluster, from a Job or a port-forward to each member:
`RQLITE_USER=operator node k3s/d1-rqlite/scripts/verify-members.mjs <m0,m1,m2>` (stream A, PR #902), with
`RQLITE_PASSWORD` from the auth Secret.
