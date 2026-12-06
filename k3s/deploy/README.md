# K3s manifests: Ops Workers (stream B)

The image and runtime design are described in [`../runtime/README.md`](../runtime/README.md).
**Nothing here has been applied to a cluster.** Applying it needs the staging target that
Hermes and Beau set.

| File | What |
|---|---|
| `base/workers.yaml` | `ltds-ops-workers` Deployment, PDB and its one Service. Details below the table. |
| `base/d1-standin.yaml` | **Staging stand-in** for D1 and rate limits: 1 replica, `Recreate`, Longhorn RWO 2 GiB. Not HA; replaced by streams A and C. |
| `base/network-policy.yaml` | Exactly the flow table in `staging-images.md`. Ingress to the Workers comes only from pods labelled `app.kubernetes.io/name: cloudflared` (a label, not an authenticated identity: before the add-on is activated, restrict who may create or relabel pods, port-forward or proxy in `ltops-staging`, or `CF-Connecting-IP` can be forged in-cluster). Workers egress goes only to kube-system/kube-dns :53, the stand-in :8787, pods labelled `rqlite-ops`/`rqlite-delivery` :4001 (A's members must carry that `app.kubernetes.io/name`) and the renderer :8080. The stand-in has no egress. |
| `components/d1-rqlite` | Kustomize component that sets `LTDS_D1_BACKEND=rqlite`. Needs ClusterIP Services `rqlite-ops` and `rqlite-delivery` on :4001 (stream A/E), and the Workers' header as key `app-header` (optional) in E's `rqlite-ops-auth` / `rqlite-delivery-auth`. The stand-in stays for rate limits. Proof only. |
| Staging issuer | `staging/` runs `workerd-staging.capnp` with a **synthetic** Access issuer and audiences. Create Secret `ltds-synthetic-issuer` (key `jwks`: the public JWKS); the tester keeps the private key. No public egress. |
| Test Jobs | B ships no Jobs and no LimitRange: the namespace LimitRange is Hermes's, and with two LimitRanges Kubernetes picks defaults nondeterministically. Every test or verify Job sets `resources` itself (limits 200m / 128Mi, requests 50m / 64Mi), so it fits the quota beside the 10 steady pods. Run them one at a time. |
| `check-staging.sh` | Reads the rendered files it is given (the dry run passes its pinned snapshots; with none it renders both overlays) and fails on production hostnames, the production account id, SMTP notifications on, or `REPLACE_` placeholders (`--allow-placeholders` to skip the last). This is a denylist. |
| `staging/env-allowlist.txt`, `check-env-allowlist.py` | Gate 1: every env var of every rendered container must equal its allowlisted line exactly, and every allowlisted line must be rendered. `--secrets` checks a Secret env file (exact names, synthetic 32-byte hex values, never printed). |
| `check-render.py`, `dry-run-staging.sh` | The dry run: render, denylist, allowlist, then structure (namespace, pinned images, limits, selectors, ports, no any-pod policy peers) and the namespace quota (PARTIAL model, three tiers by input, Secrets counted) with A's and C's objects added. `--server` adds `kubectl apply --dry-run=server` of the verified render of the composition (with `--cloudflared`, the add-on's too): exactly what the apply would apply. |
| `check-origin-keepalive.py` | cloudflared's `keepAliveTimeout` for `ltds-ops-workers` must be at most 4 s, under workerd's fixed 5 s idle close (every dry run, in the config the add-on's Deployment mounts, with exactly the approved ingress in order, since cloudflared takes the first matching rule; `--detached` checks a loose file in addition only). The smoke checks the 5 s side (`runtime/smoke/idle-witness.mjs`: a complete 200, then a monotonic idle clock; its controls are `idle-witness.test.mjs`). |
| `cloudflared/` | **Optional add-on**, applied only with `apply-staging.sh --cloudflared` once Beau has created the tunnel and the Secret `cloudflared-tunnel`. The composition runs without it. One replica, the `*-k3s-staging` ingress, `keepAliveTimeout: 4s`, its own env allowlist. Metrics :2000 on NodePort 30820 with `externalTrafficPolicy: Local` (C's scrape), admitted only from the NAS 192.168.50.80/32. The recorded NodePort quota is 0: Hermes's 1-NodePort exception (8a0837f7) covers it, applied only at apply time; with it the add-on fits the recorded quota. Egress only to the Workers, files-sync, DNS and Cloudflare's tunnel ranges 198.41.192.0/24 and 198.41.200.0/24 on TCP/UDP 7844. Config is the generated `cloudflared-config-<hash>` (from `cloudflared/config.yaml`), so re-applying the last good overlay restores it. Not accepted until its image is pinned by the digest Hermes records with Beau's OK. |
| `COMPOSITION.md`, `composition.sha256` | The pinned synthetic composition: every pod's requests, limits and update strategy, totals against the quota, Job and rollout concurrency. The dry run refuses any render whose sha256 is not pinned. |
| `seed-staff.mjs` | Gate 3: seeds the synthetic staff tester with its Access `sub` already bound, through A's pinned adapter. |
| `apply-staging.sh`, `apply-receipt.py` | Step 5 (`--cloudflared` adds the add-on). Every attempt leaves a receipt: each overlay's effects only from its own acknowledged apply response, UNKNOWN where none usable came back; the report lists acknowledged objects and UIDs, never an owner or a deletion. No automatic rollback: a failure exits non-zero (keeping the first failure's code) with a reconciliation report; recovery is manual (ACCEPTANCE.md section 7). `apply-staging.test.sh` is a dry run of every outcome. |
| `ACCEPTANCE.md` | First staging deploy: run sheet, acceptance checks, manual recovery. |
| `staging/` | Namespace `ltops-staging` (Hermes creates it: restricted, default-deny, quota), image tags, staging hostnames, Access audiences, probe `Host` headers. **Hostnames and audiences are placeholders.** |
| `extract-env.sh` | Copies the production `vars` out of the built image into `base/generated/` (git-ignored), so the ConfigMaps match the image. |

`base/workers.yaml` in detail:
- **Replicas:** 3, required anti-affinity, at most one per node; `maxSurge 0` so a rollout never
  needs a fourth node.
- **Availability:** PDB `minAvailable: 2`.
- **Probes:** startup, readiness and liveness, on the Workers' own DB-free `/health`.
- **Resources:** request 100m CPU and 256 MiB, limit 768 MiB.
- **Security:** non-root, read-only root, all capabilities dropped.
- **Service:** one ClusterIP Service `ltds-ops-workers` with ports 8080 (ops), 8081 (clients) and 8082
  (sync). All three Workers are in one pod, so three Services added nothing, and they took ltops-staging to 9
  Services against its quota of 8.

## Steps (once a staging target exists)

1. **Build.** Run `k3s/runtime/build.sh <commit>`, then get the images onto the nodes. Use the
   registry Hermes chooses, or `k3s ctr images import` on each node.
2. **Configure.**
   - Run `k3s/deploy/extract-env.sh ltds-ops-workers:<tag>`.
   - Set the tags, hostnames and Access audiences in `staging/kustomization.yaml`.
3. **Secrets.** These are never in git. Create one Secret per Worker from an env file that holds exactly
   the names listed in the image's `env/<worker>.secrets`, each a synthetic 32-byte hex value. Check the file
   first with `check-env-allowlist.py --secrets`, then run
   `kubectl -n ltops-staging create secret generic ledgetop-ops-secrets --from-env-file=<file>`.
   Do the same for `ledgetop-clients-secrets` and `ledgetop-ops-sync-secrets`. The Secrets are required:
   pods do not start without them.
4. **Dry run.** Run `k3s/deploy/dry-run-staging.sh`, then add `--server` against the cluster (and `--cloudflared` only if the add-on will be applied). Seed the staff
   tester with `seed-staff.mjs`. The image tag must come from a commit that contains `k3s/runtime` (or a
   `--dev` build).
5. **Apply** with `k3s/deploy/apply-staging.sh`, never with a bare `kubectl apply`. **First**, do the target and
   state checks in [`ACCEPTANCE.md`](ACCEPTANCE.md) section 4: the approved kubeconfig, context and API server, and a
   new `APPLY_RECEIPT` in the private 0700 state directory. Run the command only after they pass. It runs the
   dry-run checks.
   Then, only through stream A's clock gate (`clock/deploy-gate.sh`, vendored from PR #902 @3a177a2c3; Hub
   decision dbf5847a), it runs `kubectl apply --dry-run=server` and then the apply. The gate refuses if any node:
   - is unsynchronised;
   - has stale, unreadable, duplicated or UNKNOWN (chrony read failed) clock metrics;
   - is more than 5 ms from its chrony source.

   On a refusal before the first apply, nothing is applied and the script exits non-zero; an apply that fails part
   way leaves what was already applied, rolls nothing back and prints a reconciliation report. What is applied is the
   verified render `composition.sha256` pins, never a second render. `apply-staging.test.sh` is a dry run of
   every outcome and of the receipt.
6. **Accept, or recover by hand,** with [`ACCEPTANCE.md`](ACCEPTANCE.md): its health, route, DB and renderer checks,
   and manual recovery (section 7).

Not included: the tunnel and its credentials (Beau), crons and queue consumers
(stream C), and the rqlite cluster (stream A).
