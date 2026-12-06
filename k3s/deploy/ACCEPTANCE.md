# First staging deploy: run sheet and acceptance checklist (stream B)

Staging only (`ltops-staging`). Nothing here touches production. Every credential and identity is synthetic.
Run each step only after the lead's go. Stop at the first failed check, and roll back (step 7) if anything
is already applied.

## 0. Preconditions (all must hold; each is someone else's PASS)
- [ ] Hermes PASS on the clock check (Hub decision dbf5847a). Chrony is running on every node and writes
      `ltops_clock.prom`.
- [ ] Stream A's rqlite pair is up: `ltops-staging/rqlite:10.6.6-rqpin4-c261a611ea54` (manifest
      `sha256:b448befa…`). The verify Job PASSes for both clusters (`rq_pin_version()=4`, 3 voters, FK on).
      Query logging is OFF and CDC is OFF.
- [ ] **A's member pods carry `app.kubernetes.io/name: rqlite-ops` or `rqlite-delivery`.** B's egress policy
      admits port 4001 only to those labels.
- [ ] Stream C's renderer is applied from C's `k3s/bindings/manifests/staging` at `5adf3e57e`. The image is
      `docker.io/ltops-staging/thumbnail-renderer@sha256:448d240ba4019b3af52dde528fefe924380e486fff4d9c98ad714688d8fbbe5c`
      (config `791f98f0…`; tarball `bacd41bd…`, 281,600,000 bytes; source `7a51a77a1`; Hermes PASS).
- [ ] The composition is the pinned one (`COMPOSITION.md`): the dry run's render hashes equal `composition.sha256`.
- [ ] **Only for the cloudflared add-on** (not needed for the fixture proof): **Beau** has created the staging tunnel
      (locally managed) and its DNS routes for the `*-k3s-staging` hostnames in `cloudflared/cloudflared.yaml`, and the
      Secret `cloudflared-tunnel` (keys `credentials.json`: the tunnel's credentials file; `tunnel-id`: its UUID). B ships
      no tunnel, token or credential. Hermes's 1-NodePort exception (8a0837f7; Beau c92a731f r2) is applied for the
      add-on's metrics (30820, Local, from 192.168.50.80/32). With it the add-on fits the recorded quota (`COMPOSITION.md`).
- [ ] cloudflared (B's `cloudflared/` add-on) routes ops and incoming to `ltds-ops-workers:8080`, portal and
      delivery to `:8081`, ops-sync to `:8082`, files to `files-sync:8080`, with `keepAliveTimeout: 4s` (workerd
      closes idle connections at 5 s, unconfigurable). Every dry run checks it with `check-origin-keepalive.py`.
- [ ] Images are imported on every node from tarballs whose hashes match `staging-images.md`:
      `ltds-ops-workers` / `ltds-ops-standin` `bd072e2f2074-ceff22bff6`; for the add-on only, `docker.io/cloudflare/cloudflared:2026.10.3`
      (`imagePullPolicy: Never`), whose download and digest Hermes records with Beau's OK.

## 1. Secrets (synthetic only, never in git, never printed)
For each Worker `w` in `ledgetop-ops`, `ledgetop-clients` and `ledgetop-ops-sync`:
```sh
python3 -I k3s/deploy/check-env-allowlist.py --secrets k3s/deploy/base/generated/$w.secrets <env-file>   # must say "secrets: ok"
kubectl -n ltops-staging create secret generic $w-secrets --from-env-file=<env-file>
```
Then create `ltds-synthetic-issuer` (key `jwks`: the public JWKS) and `ltds-rqlite-auth` (keys `ops` and
`delivery`: the `Basic …` header of user `app` in E's `rqlite-ops-auth` / `rqlite-delivery-auth` auth.json,
which Hermes creates from the same synthetic passwords).

## 2. Dry run (local, then against the cluster)
```sh
RQLITE_OVERLAY=<E's k3s/d1-rqlite/manifests/staging> PYTHON=python3 k3s/deploy/dry-run-staging.sh
                                                        # render, denylist, env allowlist, structure, both ends of every flow, quota
PYTHON=python3 k3s/deploy/dry-run-staging.sh --server   # adds kubectl apply --dry-run=server
```
Both must end `dry run: ok`. `apply-staging.sh` runs these checks again anyway.
The cloudflared add-on is rendered and checked on every run, its keep-alive ordering included;
`CLOUDFLARED_CONFIG=<file>` checks another config instead.
If files-sync (PR #907) is deployed too, add `FILES_SYNC_MANIFEST=<apps/files-sync/deploy/staging.yaml @ fd4afca66043>
FILES_SYNC_TAG=cb2a462d3517` to both. B checks it but does not apply it. It and E's backup Job are checked against E's
PROPOSED, NOT APPLIED raise (14 of 15 pods, 6450m of 7000m): run them only after Hermes applies that raise.

## 3. Seed the staff tester (gate 3)
```sh
kubectl -n ltops-staging wait --for=condition=Ready pod -l app.kubernetes.io/name=rqlite-ops --timeout=300s
kubectl -n ltops-staging port-forward pod/rqlite-ops-0 4001:4001 &   # a Ready member, not the headless Service
RQLITE_AUTH_FILE=<file holding the ops "Basic …" header of user app> node k3s/deploy/seed-staff.mjs \
  --email tester@ltops-staging.test --sub <tester's synthetic sub>
```
Expect `seed-staff: … bound to the synthetic subject`, exit 0.

## 4. Apply
```sh
PYTHON=python3 k3s/deploy/apply-staging.sh                 # the composition; add --cloudflared only once the tunnel exists
kubectl -n ltops-staging rollout status deployment/ltds-ops-workers deployment/ltds-d1-standin --timeout=300s
```
It runs the local checks, then the clock gate, then the server-side dry run, then the apply. A refusal exits
non-zero with nothing applied.

## 5. Acceptance checks
The tester mints tokens with the synthetic issuer's private key: issuer
`https://ltops-staging-synthetic.cloudflareaccess.com`, audiences `ltops-staging-{ops,portal,policy,sync}-aud`.
For each Workers pod `P` (repeat every check on both):
`kubectl -n ltops-staging port-forward pod/P 18080:8080 18081:8081 18082:8082`.
Send every request with `Host` set to that Worker's `EXPECTED_HOST`.

**Health and identity**
- [ ] 2/2 Workers pods are Ready, on different nodes; 1/1 stand-in is Ready; there are no restarts.
- [ ] *With the add-on:* 1/1 cloudflared is Ready; its log shows registered tunnel connections, and `GET https://ops-k3s-staging.ledgetop.app/health`
      through the tunnel returns 200 (Access in front, if Hermes has set it, may answer first).
- [ ] Each pod's `status.containerStatuses[].imageID` is `…ltds-ops-workers@sha256:ac394f9c…`
      (stand-in: `…@sha256:bd356e92…`; renderer: `…@sha256:448d240b…`).
- [ ] `GET :18080/health` (Host `ops-k3s-staging.ledgetop.app`) returns 200, and
      `GET :18081/health` (Host `delivery-k3s-staging.ledgetop.app`) returns 200.

**Each Worker route**
- [ ] **ops:** `GET :18080/api/session` with no token is refused. A token for another audience is refused. A
      token signed by an unknown key is refused. An unknown person is refused.
- [ ] **ops:** `GET :18080/api/session` with the seeded tester's token returns 200, and the body names
      `tester@ltops-staging.test`. Check this on both pods.
- [ ] **ops:** the tester's email with a *different* `sub` is refused (the subject was pre-bound in step 3).
- [ ] **clients:** `GET :18081/api/client/session` (Host `portal-k3s-staging.ledgetop.app`) with a portal token
      for an unknown client is refused.
- [ ] **clients:** an unknown public share returns 404 twenty times, then 429. This is the stand-in rate limit,
      shared across both pods.
- [ ] **ops-sync:** `GET :18082/health` (Host `ops-sync-k3s-staging.ledgetop.app`) with no token is refused,
      and with a synthetic sync service token returns 200.

**DB read and write path (rqlite, clock pin on)**
- [ ] Read: the tester's sign-in above found the seeded row on both pods.
- [ ] Write: after a sign-in, `SELECT last_seen_at FROM staff_users WHERE email='tester@ltops-staging.test'`
      shows the time of that sign-in. Query it as rqlite user `probe` through the step 3 port-forward. This
      `last_seen_at` update is a pinned write made by the Workers.
- [ ] Neither pod's log shows `rq_pin was not applied`, `write outcome unknown` or `rqlite unavailable`.

**Renderer (C's image 448d240b)**
- [ ] 1/1 renderer pod is Ready; its imageID matches above; it runs as uid 10001.
- [ ] `kubectl port-forward deploy/thumbnail-renderer 18090:8080`: `GET /healthz` returns 200
      `{"ok":true}`. `POST /render` with an empty body is refused as invalid input, not a 5xx.
- [ ] Policies `thumbnail-renderer` (ingress only from Workers on 8080, no egress) and
      `ltds-ops-workers-egress` exist.

## 6. Not accepted by this deploy (say so in the report)
- An end-to-end thumbnail render through the Workers. It needs R2 and Queues, which are stubs in staging. Only
  the renderer's health and input refusal are checked.
- Cross-caller clock agreement (pending Beau). HA: on an rqlite leader loss, in-flight requests can stall for
  about 30–50 s. The rate limiter is not HA.
- Kubelet probes passing through kube-router's policy: confirmed only if step 5's Ready checks pass.

## 7. Rollback
```sh
k3s/deploy/rollback-staging.sh --remove   # first deploy: delete exactly the overlay's objects
k3s/deploy/rollback-staging.sh --undo     # a later deploy: previous revision of both Deployments
```
Neither waits for the clock gate, because neither writes data. Neither touches the namespace, Secrets, rqlite
(A) or the renderer (C). If the seeded tester row must go too, ask stream A for a pinned delete as user
`operator`.
