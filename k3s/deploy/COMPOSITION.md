# The pinned synthetic staging composition (`ltops-staging`)

This is what the private fixture proof runs. It needs no tunnel and no real credential. Every value is synthetic.

**B's manifests are pinned by render.** `composition.sha256` holds the sha256 of `kubectl kustomize` for each
of B's overlays, rendered with kubectl v1.36.1 and kustomize v5.8.1 and with `base/generated` from image
`1f4eb1ebeebd-ceff22bff6` (`extract-env.sh`). `dry-run-staging.sh`, and therefore `apply-staging.sh`, refuses
any other render. To verify, render both overlays and compare the hashes.

| Part | Manifests (exact) | Applied by |
|---|---|---|
| B composition | `k3s/deploy/staging` (`composition.sha256`: `staging`) | `apply-staging.sh` |
| B cloudflared add-on (**optional**) | `k3s/deploy/cloudflared` (`composition.sha256`: `cloudflared`) | `apply-staging.sh --cloudflared`, only once Beau's tunnel and Secret `cloudflared-tunnel` exist (Hub 2aa39601) |
| A/E rqlite pair | E's `k3s/d1-rqlite/manifests/staging` @ `8cb75e73f` (#904; same resources as `9eefd1d3b`) | E / Hermes |
| C renderer | C's `k3s/bindings/manifests/staging` @ `306d43f0a` (#900; image unchanged, digest `448d240b…`) | C / Hermes |
| One test Job at a time | the Job's own manifest (limits 200m / 128Mi, requests 50m / 64Mi) | its owner |

## Pods and resources (from the renders; `check-render.py` prints the `workload:` lines)
| Workload | Pods | Requests (each) | Limits (each) | Update |
|---|---|---|---|---|
| `ltds-ops-workers` (B) | 2 | 100m / 256Mi | 1 CPU / 768Mi | RollingUpdate maxSurge 0, maxUnavailable 1 |
| `ltds-d1-standin` (B) | 1 | 50m / 128Mi | 250m / 256Mi | Recreate |
| `rqlite-ops`, `rqlite-delivery` (E) | 3 + 3 | 100m / 192Mi | 400m / 448Mi | RollingUpdate, one member at a time |
| `thumbnail-renderer` (C) | 1 | 250m / 256Mi | 1 CPU / 1Gi | RollingUpdate maxSurge 0, maxUnavailable 1 (C @`306d43f0a`) |
| Test Job | 1 | 50m / 64Mi | 200m / 128Mi | one at a time |
| *add-on:* `cloudflared` (B) | 1 | 50m / 64Mi | 150m / 128Mi | Recreate |
| *not B's:* `files-sync` (main `7d963248b08f`) | 1 | 50m / 64Mi | 250m / 256Mi | Recreate |

## Totals against the quota (limits), in three tiers (`check-render.py` checks each)
1. **Recorded** (Hermes, in force): 12 pods, 8 Services, 6 PVCs, 0 NodePorts, 8 Secrets, 6000m CPU, 6144Mi. The fixture proof
   (no add-on, no files-sync) must fit it.
2. **Recorded plus Hermes's 1-NodePort exception** (8a0837f7; covered by Beau's decision c92a731f r2): NodePort
   30820, Local, from 192.168.50.80/32. It is applied only at bounded apply time, after source qualification. The
   cloudflared add-on fits this tier and needs no raise.
3. **E's raise, PROPOSED, NOT APPLIED** (956c6ef9): 15 pods, 7000m, 6656Mi, with the same NodePort exception. Only
   files-sync and E's #905 backup Job, running beside the test Job, need it.

| Composition | Pods | Limits CPU / memory | Requests CPU / memory | Services | PVCs | NodePorts | Secrets | Tier |
|---|---|---|---|---|---|---|---|---|
| **Fixture proof:** B + E + C + 1 Job | **11** | **5850m / 5632Mi** | 1150m / 2112Mi | 5 | 6 | 0 | 6 | 1 recorded |
| + cloudflared add-on | 12 | 6000m / 5760Mi | 1200m / 2176Mi | 6 | 6 | 1 | 7 | 2 recorded + NodePort exception |
| + files-sync (emptyDir, main `7d963248b08f`) + E's #905 backup Job | 14 | 6450m / 6144Mi | 1300m / 2304Mi | 7 | 6 | 1 | 8 | 3 E's raise, not applied |

Every tier is checked at its peak (below), which today equals the steady state.

**Secrets** (distinct names referenced, cap 8 in every tier): the 3 Worker Secrets, `ltds-synthetic-issuer` (shared
with files-sync), E's `rqlite-ops-auth` and `rqlite-delivery-auth` (each also holds key `app-header`, the Workers'
rqlite header, so B adds no Secret of its own for it); the add-on adds `cloudflared-tunnel`; files-sync adds
`files-sync-rqlite`. `check-render.py` counts them from the renders, per tier.

**The model is partial.** It counts pods, Services, PVCs, NodePorts, CPU/memory limits and Secret names. It does not
count `requests.*`, `requests.storage`, ConfigMaps (generated ones are kept for rollback), or objects controllers and
other owners create; C and the Jobs (and A/E, without their render) are constants. Each part's tier is the input it
came from, never a label. A server dry run admits B's objects only, not the namespace's aggregate quota.

## Concurrency
- **Jobs:** in tiers 1 and 2, one at a time. Only under E's raise (tier 3) may E's #905 backup Job run alongside it.
  `seed-staff.mjs` runs off-cluster through a port-forward and adds no pod.
- **Rollouts never add a pod.** The Workers and C's renderer use maxSurge 0 with one pod down at a time; the
  stand-in, cloudflared and files-sync use Recreate; rqlite updates one member at a time. So the peak is the
  steady state plus the one Job. `check-render.py` computes it: steady plus the largest single rollout surge, which
  is 0 for every workload, the renderer included.
- **files-sync** adds no PVC (emptyDir). Its manifest input (main `7d963248b08f`, unchanged since #909: probe port 8081, policy
  unchanged) is pinned by sha256 in `composition.sha256`, with its image `files-sync:7d963248b08f` (#910 merge-commit build, manifest
  `sha256:9e1639cd…`, loaded from the pinned tarball, never rebuilt). The dry run reads the manifest once, hashes
  those bytes and renders from them.
- **Order:** E's rqlite pair, then C's renderer, then B (`apply-staging.sh`, under A's clock gate), then the add-on
  if the tunnel exists.
