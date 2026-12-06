# First staging deploy: run sheet and acceptance checklist (stream B)

Staging only (`ltops-staging`). Nothing here touches production. Every credential and identity is synthetic.
Run each step only after the lead's go. Stop at the first failed check, and recover by hand (step 7) if
anything is already applied.

## 0. Preconditions (all must hold; each is someone else's PASS)
- [ ] Hermes PASS on the clock check (Hub decision dbf5847a). Chrony is running on every node and writes
      `ltops_clock.prom`.
- [ ] Stream A/E's rqlite pair is up from E's `k3s/d1-rqlite/manifests/staging` at `8cb75e73f`, image
      `rqlite:10.6.6-rqpin4-571d3df9df9e` (the rqlite image the `1f4eb1ebeebd-ceff22bff6` release is matched to;
      digest as Hermes records it at import). The verify Job PASSes for both clusters (`rq_pin_version()=4`, 3 voters, FK on).
      Query logging is OFF and CDC is OFF.
- [ ] **A's member pods carry `app.kubernetes.io/name: rqlite-ops` or `rqlite-delivery`.** B's egress policy
      admits port 4001 only to those labels.
- [ ] Stream C's renderer is applied from C's `k3s/bindings/manifests/staging` at `306d43f0a` (RollingUpdate maxSurge 0). The image is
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
- [ ] Images are imported on every node from tarballs whose hashes match `staging/kustomization.yaml` (B) and `staging-images.md`:
      `ltds-ops-workers` / `ltds-ops-standin` `1f4eb1ebeebd-ceff22bff6`; for the add-on only, `docker.io/cloudflare/cloudflared:2026.10.3`
      (`imagePullPolicy: Never`), whose download and digest Hermes records with Beau's OK. **The add-on is not accepted
      until `cloudflared/cloudflared.yaml` names that approved image by digest** (it names the mutable tag today).
- [ ] For tier 3 (files-sync): files-sync is applied by the Files session from main `7d963248b08f` (manifest sha256
      `ad25d55a…`, image `files-sync:7d963248b08f`, manifest `sha256:9e1639cd…`, loaded from its pinned tarball).

## 1. Secrets (synthetic only, never in git, never printed)
For each Worker `w` in `ledgetop-ops`, `ledgetop-clients` and `ledgetop-ops-sync`:
```sh
python3 -I k3s/deploy/check-env-allowlist.py --secrets k3s/deploy/base/generated/$w.secrets <env-file>   # must say "secrets: ok"
kubectl -n ltops-staging create secret generic $w-secrets --from-env-file=<env-file>
```
Then create `ltds-synthetic-issuer` (key `jwks`: the public JWKS). The Workers' rqlite header is key `app-header`
(`Basic base64(app:<app password>)`) in E's `rqlite-ops-auth` / `rqlite-delivery-auth`, which Hermes creates
with `auth.json` and `probe-password` from the same synthetic passwords; rqlite mounts only `auth.json`. B adds no
Secret of its own for it, so the full tier-3 plan has 8 distinct Secrets: the 3 Worker Secrets,
`ltds-synthetic-issuer`, `rqlite-ops-auth`, `rqlite-delivery-auth`, `files-sync-rqlite` and `cloudflared-tunnel`.

## 2. Dry run (local, then against the cluster)
```sh
RQLITE_OVERLAY=<E's k3s/d1-rqlite/manifests/staging> PYTHON=python3 k3s/deploy/dry-run-staging.sh
                                                        # render, denylist, env allowlist, structure, both ends of every flow, quota
PYTHON=python3 k3s/deploy/dry-run-staging.sh --server   # adds kubectl apply --dry-run=server of the composition only
```
Both must end `dry run: ok`. `apply-staging.sh` runs these checks again anyway. Without `RQLITE_OVERLAY` the
result is PARTIAL (A/E from constants), not a composed verdict. The server dry run sends the verified render
(the bytes `composition.sha256` pins) of exactly what the apply would apply: the composition, plus the add-on only
with `--cloudflared` (which needs the NodePort exception and the Secret `cloudflared-tunnel` first). It shows that
the API server accepts B's objects; it does not admit the pods and PVCs controllers create later, the namespace's
aggregate quota or other owners' objects.
The cloudflared add-on is rendered and checked on every run, its keep-alive ordering included, in the config its
Deployment mounts; `CLOUDFLARED_CONFIG=<file>` checks another config in addition, never instead.
If files-sync is deployed too, add `FILES_SYNC_MANIFEST=<apps/files-sync/deploy/staging.yaml @ 7d963248b08f>
FILES_SYNC_TAG=7d963248b08f` to both. B checks it but does not apply it. It and E's backup Job are checked against E's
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
**Target and state (for this step and every command in step 7).** Use the staging target Hermes and Beau already
approved, and nothing else. The values below are recorded in this run sheet before the go; this binds that target and
grants no new one.
- Recorded before the go: approved context `________`, API server `________`, state directory `________`.
  Empty means no go.
- One dedicated kubeconfig, owner-only (`chmod 600`), holding only that target's context:
  `export KUBECONFIG=<the approved staging kubeconfig>`. Never the default `~/.kube/config` or another context.
- Before the apply, and again before every recovery read or write, verify and stop on any mismatch:
  `kubectl config current-context` = the approved context, and
  `kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}'` = the approved API server.
- One private state directory for this target, created by its owner with mode 0700 (`mkdir -m 700 <dir>`), and
  `export APPLY_RECEIPT=<dir>/apply-<UTC time>.json`. apply-staging.sh creates a missing directory with umask 077 but
  never changes the mode of an existing one: check it (`stat -c %a <dir>` = 700) and stop if it is not yours and 0700.
  Receipts and `last-good` belong to this target only. Credentials never go into the receipt or the state directory.

```sh
PYTHON=python3 k3s/deploy/apply-staging.sh                 # the composition; add --cloudflared only once the tunnel exists
kubectl -n ltops-staging rollout status deployment/ltds-ops-workers deployment/ltds-d1-standin --timeout=300s
```
It runs the local checks, then the clock gate, then the server-side dry run of each selected render, then applies
each in turn. A refusal before the first apply exits non-zero with nothing applied. **An apply that fails part way
(the second overlay, or one object) leaves what was already applied, and nothing is rolled back automatically:** it
exits non-zero and prints a reconciliation report from its receipt; recover by hand with step 7.

## 5. Acceptance checks
The tester mints tokens with the synthetic issuer's private key: issuer
`https://ltops-staging-synthetic.cloudflareaccess.com`, audiences `ltops-staging-{ops,portal,policy,sync}-aud`.
For each Workers pod `P` (repeat every check on both):
`kubectl -n ltops-staging port-forward pod/P 18080:8080 18081:8081 18082:8082`.
Send every request with `Host` set to that Worker's `EXPECTED_HOST`.

**Health and identity**
- [ ] 2/2 Workers pods are Ready, on different nodes; 1/1 stand-in is Ready; there are no restarts.
- [ ] *With the add-on:* 1/1 cloudflared is Ready; its log shows registered tunnel connections, and `GET https://ops-k3s-staging.ledgetop.app/health`
      through the tunnel returns 200 (Access in front, if Hermes has set it, may answer first). This is reachability
      only: it is not evidence of the private synthetic-authentication checks below.
- [ ] Each pod's `status.containerStatuses[].imageID` is the `1f4eb1ebeebd-ceff22bff6` release's:
      `…ltds-ops-workers@sha256:918550352f7fd9a6cb143fd37ea0140f45ea197a728f077b18bbf5b44142fc4d` (stand-in: `…ltds-ops-standin@sha256:27b96f7e6a3f8939701e160506f23ba4948aa8ca54316263e614687d7b218d68`; renderer: `…@sha256:448d240b…`).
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

## 7. Manual recovery (no automatic rollback)
There is no rollback script: a failed apply fails closed and a human reconciles. Every attempt of apply-staging.sh
leaves a receipt (`APPLY_RECEIPT`: a new `*.json` outside `k3s/deploy`, default
`~/.ltops-staging/apply-<UTC time>-<pid>.json`; created exclusively and privately, never overwritten). It holds each
object's identity (UID; generation, else resourceVersion) just before the gate, then the attempt's effects. Each
overlay counts only acknowledgements from its own `kubectl apply -o json` response. An unusable response (unparsable,
naming an object outside that overlay or twice, or without a usable identity) leaves that whole overlay UNKNOWN; an
object a valid response leaves out is UNKNOWN; an overlay whose apply never started is not applied. A failure,
including a failure to write the receipt's effects or `last-good`, exits non-zero, keeping the first failure's code
(else 3), and prints the reconciliation report. It lists each acknowledged object (API group/kind/namespace/name and
UID), each UNKNOWN (writes may be live), each not applied, and the last fully acknowledged overlay (`last-good` beside
the receipts). It names no owner and proposes no deletion.
- An acknowledgement shows which object the server returned, not who created it or who owns it.
- `last-good` is the last apply every object of which was acknowledged: a commit and snapshot sha256s to forward-fix
  to, not proof of a healthy release or of an exact restore.
- No `last-good` in that receipt folder means no recorded baseline there. It does NOT mean a first deploy.

Recover by forward fix:
1. Stop. Re-verify the target (step 4: the same kubeconfig, context and API server as the run; stop on any
   mismatch). Every command below runs against that target only. Read the report and the receipt; check each
   acknowledged and UNKNOWN object in the cluster
   (`kubectl -n ltops-staging get <kind> <name> -o yaml`, `kubectl -n ltops-staging get events`).
2. Have a second person review the plan before any write.
3. Forward-fix to the last good overlay: check out the commit `last-good` names, confirm the dry run reproduces its
   snapshot sha256s (`composition.sha256`) and the same selection, account for any object outside that overlay's
   inventory. Then, in the same verified shell, give this attempt a fresh receipt: a new, unused `*.json` in the SAME
   approved private state directory, e.g. `export APPLY_RECEIPT=<dir>/apply-<UTC time>-forward-fix.json`. Keep the
   failed attempt's receipt where it is; never delete, move or reuse it (apply-staging.sh refuses an existing
   receipt before the gate). Then run `apply-staging.sh`: a new, gated attempt with its own receipt.
4. Ownership and any deletion are a human decision, never the report's. Delete an object only with separate evidence
   that this attempt created it and that B owns it, in the verified target, after the second review. Its current UID
   must equal the UID of the incarnation this attempt independently proved it created: never the UID of an UNKNOWN
   object, and never a UID that existed before the attempt. Delete by name, one at a time, never `delete -k` or by
   label. Otherwise leave it and record it as unresolved.
Never touch the namespace, Secrets, PVCs, rqlite (A) or the renderer (C) here. If the seeded tester row must go too,
ask stream A for a pinned delete as user `operator`.
