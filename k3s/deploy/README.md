# K3s manifests: Ops Workers (stream B)

The image and runtime design are described in [`../runtime/README.md`](../runtime/README.md).
**Nothing here has been applied to a cluster.** Applying it needs the staging target that
Hermes and Beau set.

| File | What |
|---|---|
| `base/workers.yaml` | `ltds-ops-workers` Deployment, PDB and Services. Details below the table. |
| `base/d1-standin.yaml` | **Staging stand-in** for D1 and rate limits: 1 replica, `Recreate`, Longhorn RWO 2 GiB. Not HA; replaced by streams A and C. |
| `base/network-policy.yaml` | Only the Workers pods reach the stand-in. The Workers accept traffic only from inside the namespace. |
| `staging/` | Namespace (`restricted` pod security), image tags, staging hostnames, Access audiences, probe `Host` headers. **Hostnames and audiences are placeholders.** |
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
   `kubectl -n ltds-ops-staging create secret generic ledgetop-ops-secrets --from-env-file=<file>`.
   Do the same for `ledgetop-clients-secrets` and `ledgetop-ops-sync-secrets`.
4. **Review.** Render with `kubectl kustomize k3s/deploy/staging` and check the output.
5. **Apply** with `kubectl apply -k k3s/deploy/staging`.

Not included: cloudflared connectors and their tunnel (Hermes), crons and queue consumers
(stream C), and the rqlite cluster (stream A).
