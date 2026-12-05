# rqlite members for ltops-staging

Two 3-member rqlite clusters for D1 on rqlite (stream A's proof): `rqlite-ops` (ltds-ops) and
`rqlite-delivery` (client-data). **Nothing here has been applied to a cluster.** Applying it needs the lead's
go, after Hermes's clock gate.

| File | What |
|---|---|
| `base/rqlite.yaml` | Per cluster: StatefulSet (3 members, PVC per member), headless Service, PDB, NetworkPolicy. |
| `staging/` | Namespace `ltops-staging`. Apply this **before** B's Workers overlay; B's rollback never touches it. |
| `local-pods.sh` | Docker stand-in for one cluster with the same image, args and names (test only). |

- **Image:** A's `ltops-staging/rqlite:10.6.6-rqpin4-c261a611ea54`, pinned by digest `sha256:b448befa…`.
  Import it on every node with `k3s ctr images import`; there is no registry.
- **Names:** pods carry `app.kubernetes.io/name: rqlite-ops` or `rqlite-delivery` (B's egress policy
  selects them on 4001). Each member is `rqlite-ops-N.rqlite-ops:4001` (A's per-member URL list).
  - The headless Service publishes members before they are ready, because they need each other's names to
    form the cluster.
  - So the bare name `rqlite-ops:4001` resolves to all three members, ready or not.
- **Bootstrap:** the same as A's proof (`compose.yaml`): `-bootstrap-expect 3 -join` all three raft
  addresses.
  - The image advertises the member's own DNS name and uses the pod name as node id.
  - Pods start in parallel.
  - A member with existing state rejoins under its own id.
- **Probes:**
  - startup: TCP 4001, up to 5 min
  - readiness: A's `rq-ready.sh` (leader known AND `rq_pin_version()` = 4)
  - liveness: TCP 4001
- **Quota:** each member has limits 400m / 448Mi and requests 100m / 256Mi, plus a 1 GiB Longhorn PVC.
  - The PVC must not be mounted `noexec`: rqlite copies rq_pin into the data dir.
  - With B's overlay, C's renderer and one Job: pods 11/12, Services 5/8, PVCs 6/6, CPU 5.85/6,
    memory 5,632/6,144 MiB.
- **Availability:**
  - required anti-affinity (one member per node, so 3 nodes are needed)
  - PDB `maxUnavailable: 1`
  - rolling updates one member at a time
  - PVCs kept when a StatefulSet is deleted or scaled down
- **Access:** there is no rqlite auth, as in A's proof. The NetworkPolicy admits the Workers on 4001 and the
  members among themselves on 4001/4002. Egress goes to DNS and the other members only.

Verify after apply, for each cluster, from a Job or a port-forward to each member:
`node k3s/d1-rqlite/scripts/verify-members.mjs <m0,m1,m2>` (stream A, PR #902).
