# The pinned synthetic staging composition (`ltops-staging`)

This is what the private fixture proof runs. It needs no tunnel and no real credential. Every value is synthetic.

**B's manifests are pinned by render.** `composition.sha256` holds the sha256 of `kubectl kustomize` for each
of B's overlays, rendered with kubectl v1.36.1 and kustomize v5.8.1 and with `base/generated` from image
`bd072e2f2074-ceff22bff6` (`extract-env.sh`). `dry-run-staging.sh`, and therefore `apply-staging.sh`, refuses
any other render. To verify, render both overlays and compare the hashes.

| Part | Manifests (exact) | Applied by |
|---|---|---|
| B composition | `k3s/deploy/staging` (`composition.sha256`: `staging`) | `apply-staging.sh` |
| B cloudflared add-on (**optional**) | `k3s/deploy/cloudflared` (`composition.sha256`: `cloudflared`) | `apply-staging.sh --cloudflared`, only once Beau's tunnel and Secret `cloudflared-tunnel` exist (Hub 2aa39601) |
| A/E rqlite pair | E's `k3s/d1-rqlite/manifests/staging` @ `9eefd1d3b` (#904) | E / Hermes |
| C renderer | C's `k3s/bindings/manifests/staging` @ `5adf3e57e` (#900) | C / Hermes |
| One test Job at a time | the Job's own manifest (limits 200m / 128Mi, requests 50m / 64Mi) | its owner |

## Pods and resources (from the renders; `check-render.py` prints the `workload:` lines)
| Workload | Pods | Requests (each) | Limits (each) | Update |
|---|---|---|---|---|
| `ltds-ops-workers` (B) | 2 | 100m / 256Mi | 1 CPU / 768Mi | RollingUpdate maxSurge 0, maxUnavailable 1 |
| `ltds-d1-standin` (B) | 1 | 50m / 128Mi | 250m / 256Mi | Recreate |
| `rqlite-ops`, `rqlite-delivery` (E) | 3 + 3 | 100m / 192Mi | 400m / 448Mi | RollingUpdate, one member at a time |
| `thumbnail-renderer` (C) | 1 | 250m / 256Mi | 1 CPU / 1Gi | C's (the default RollingUpdate may surge 1 pod) |
| Test Job | 1 | 50m / 64Mi | 200m / 128Mi | one at a time |
| *add-on:* `cloudflared` (B) | 1 | 50m / 64Mi | 150m / 128Mi | Recreate |
| *not B's:* `files-sync` (#907) | 1 | 50m / 64Mi | 250m / 256Mi | Recreate |

## Totals against the quota (limits; quota today 12 pods, 8 Services, 6 PVCs, 0 NodePorts, 6 CPU, 6 GiB)
| Composition | Pods | Limits CPU / memory | Requests CPU / memory | Services | PVCs | NodePorts |
|---|---|---|---|---|---|---|
| **Fixture proof:** B + E + C + 1 Job | **11** | **5850m / 5632Mi** | 1150m / 2112Mi | 5 | 6 | 0 |
| + cloudflared add-on | 12 | 6000m / 5760Mi | 1200m / 2176Mi | 6 | 6 | 0 |
| + files-sync | 13 | 6250m / 6016Mi | 1250m / 2240Mi | 7 | 7 | 0 |
| + a second concurrent Job (Hermes's count) | 14 | 6450m / 6144Mi | 1300m / 2304Mi | 7 | 7 | 0 |

The fixture proof and the cloudflared add-on fit today's quota. files-sync needs Hermes's raise (proposed 15 pods,
7000m, 6656Mi) and a PVC. A second Job at the same time also needs the raise.

## Concurrency
- **Jobs:** one at a time, never two. `seed-staff.mjs` runs off-cluster through a port-forward and adds no pod.
- **Rollouts never add a pod to B's or E's parts.** The Workers use maxSurge 0 with one pod down at a time, the
  stand-in and cloudflared use Recreate, and rqlite updates one member at a time. So the peak is the steady state
  plus the one Job. C's renderer is the exception: with Kubernetes' default strategy it can surge one pod during
  its own rollout.
- **Order:** E's rqlite pair, then C's renderer, then B (`apply-staging.sh`, under A's clock gate), then the add-on
  if the tunnel exists.
