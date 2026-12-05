# K3s manifests: Ops Workers (stream B)

The image and runtime design are described in [`../runtime/README.md`](../runtime/README.md).
**Nothing here has been applied to a cluster.** Applying it needs the staging target that
Hermes and Beau set.

| File | What |
|---|---|
| `base/workers.yaml` | `ltds-ops-workers` Deployment, PDB and Services. Details below the table. |
| `base/d1-standin.yaml` | **Staging stand-in** for D1 and rate limits: 1 replica, `Recreate`, Longhorn RWO 2 GiB. Not HA; replaced by streams A and C. |
| `base/network-policy.yaml` | Only the Workers pods reach the stand-in. The Workers accept traffic only from pods labelled `app.kubernetes.io/name: cloudflared` (so `CF-Connecting-IP` cannot be forged in-cluster). The cloudflared pods must carry that label. |
| `components/d1-rqlite` | Kustomize component that sets `LTDS_D1_BACKEND=rqlite`. Needs ClusterIP Services `rqlite-ops` and `rqlite-delivery` on :4001 (stream A/E), and an optional Secret `ltds-rqlite-auth` (keys `ops`, `delivery`). The stand-in stays for rate limits. Proof only. |
| Staging issuer | `staging/` runs `workerd-staging.capnp` with a **synthetic** Access issuer and audiences. Create Secret `ltds-synthetic-issuer` (key `jwks`: the public JWKS); the tester keeps the private key. No public egress. |
| Test Jobs | B ships no Jobs and no LimitRange: the namespace LimitRange is Hermes's, and with two LimitRanges Kubernetes picks defaults nondeterministically. Every test or verify Job sets `resources` itself (limits 200m / 128Mi, requests 50m / 64Mi), so it fits the quota beside the 10 steady pods. Run them one at a time. |
| `check-staging.sh` | Renders the staging overlay and fails on production hostnames, the production account id, SMTP notifications on, or `REPLACE_` placeholders (`--allow-placeholders` to skip the last). |
| `staging/` | Namespace `ltops-staging` (Hermes creates it: restricted, default-deny, quota), image tags, staging hostnames, Access audiences, probe `Host` headers. **Hostnames and audiences are placeholders.** |
| `extract-env.sh` | Copies the production `vars` out of the built image into `base/generated/` (git-ignored), so the ConfigMaps match the image. |

`base/workers.yaml` in detail:
- **Replicas:** 3, required anti-affinity, at most one per node; `maxSurge 0` so a rollout never
  needs a fourth node.
- **Availability:** PDB `minAvailable: 2`.
- **Probes:** startup, readiness and liveness, on the Workers' own DB-free `/health`.
- **Resources:** request 100m CPU and 256 MiB, limit 768 MiB.
- **Security:** non-root, read-only root, all capabilities dropped.
- **Services:** three ClusterIP Services (`ledgetop-ops`, `ledgetop-clients`,
  `ledgetop-ops-sync`), all selecting the same pods.

## Steps (once a staging target exists)

1. **Build.** Run `k3s/runtime/build.sh <commit>`, then get the images onto the nodes. Use the
   registry Hermes chooses, or `k3s ctr images import` on each node.
2. **Configure.**
   - Run `k3s/deploy/extract-env.sh ltds-ops-workers:<tag>`.
   - Set the tags, hostnames and Access audiences in `staging/kustomization.yaml`.
3. **Secrets.** These are never in git. Create one Secret per Worker from an env file that
   holds only the names listed in the image's `env/<worker>.secrets`:
   `kubectl -n ltops-staging create secret generic ledgetop-ops-secrets --from-env-file=<file>`.
   Do the same for `ledgetop-clients-secrets` and `ledgetop-ops-sync-secrets`. The Secrets are
   required: pods do not start without them.
4. **Review.** Run `k3s/deploy/check-staging.sh`, then read `kubectl kustomize k3s/deploy/staging`.
   The image tag must come from a commit that contains `k3s/runtime` (or a `--dev` build).
5. **Apply** with `k3s/deploy/apply-staging.sh`, never with a bare `kubectl apply`. It runs
   `kubectl apply -k k3s/deploy/staging` only through stream A's clock gate (`clock/deploy-gate.sh`,
   vendored from PR #902 @3a177a2c3; Hub decision dbf5847a). If any node is unsynchronised, has stale,
   unreadable, duplicated or UNKNOWN (chrony read failed) clock metrics, or is more than 5 ms from its chrony source, the gate refuses: nothing
   is applied and the script exits non-zero. `apply-staging.test.sh` is a dry run of both outcomes.

Not included: cloudflared connectors and their tunnel (Hermes), crons and queue consumers
(stream C), and the rqlite cluster (stream A).
