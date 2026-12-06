# files-sync live staging setup (Hub decision e791e9fe, staging only)

This runbook moves files-sync on k3s staging (`ltops-staging`) from synthetic inputs to three real ones:

1. the hostname `files-k3s-staging.ledgetop.app` behind its own Cloudflare Access app;
2. read-only access to the Jobs dataset (`Y:\Jobs`), with Beau as the only person who sees anything;
3. a read-only Ops database account for the active-staff check.

Production is a separate go and is not covered here. The live apply waits for the k3s staging deploy (Hub decision
9250027b). Agents create no credentials: Beau or Hermes set every secret below, and no secret value goes into git, a
log or a chat.

| File | What |
|---|---|
| `staging.yaml` | The base, unchanged. B's composition pins its bytes. |
| `staging-live.patch.yaml` | JSON patch for the Deployment: `/data` becomes the Jobs NFS export, read-only; `fsGroup` and the synthetic issuer are dropped. |
| `staging-live.config.json` | Template for ConfigMap `files-sync-config`: the real issuer, audience and `jwksUrl`. |
| `staging-live-egress.yaml` | NetworkPolicy: egress on TCP 443 to Cloudflare's IPv4 ranges, so the server can fetch the Access keys. |
| `check-staging-live.py` | Checks the filled config and patch against the live Deployment: only the intended fields may change. |
| `apply-staging-live.sh` | Step 4: preflight with no changes, then the apply. A failure stops files-sync and restores the saved state. |
| `test-staging-live.sh` | Offline tests of both scripts against a record-only fake kubectl. |

The patch adds no pod, Service or PVC. The Jobs volume is inline NFS, not a PV/PVC, because the namespace's 6 PVCs are
all in use. The patch also stops using the Secret `ltds-synthetic-issuer` (the Workers still use it).

## Before you start
- The k3s staging deploy is done: B's composition, E's rqlite pair, B's cloudflared add-on with the tunnel, and
  files-sync from `staging.yaml` (synthetic). Each is Ready.
- `kubectl get ns ltops-staging -o jsonpath='{.metadata.labels}'`: if `pod-security.kubernetes.io/enforce` is `restricted`,
  stop. Inline NFS needs `baseline` or no label. Raise it with Hermes: the alternative is a PV/PVC, and that needs a PVC
  quota raise.

## 1. Hostname and Access app (Beau, Cloudflare dashboard)
1. Route DNS for `files-k3s-staging.ledgetop.app` to the staging tunnel, like the other `*-k3s-staging` names. B's
   `cloudflared/config.yaml` already sends this host to `http://files-sync:8080`.
2. Zero Trust → Access → Applications → Add → Self-hosted:
   - name `LedgeTop Files (k3s staging)`, domain `files-k3s-staging.ledgetop.app`;
   - one Allow policy, Include Emails = Beau's address only, which is the staging default;
   - no service tokens and no bypass rule.
3. Send Hermes the app's **AUD tag** and the team domain (`<team>.cloudflareaccess.com`). Neither is a secret, and the
   app has no secret of its own.

cloudflared limit (for B/Hermes): files-sync takes at most 64 connections at once. Set
`originRequest.keepAliveConnections` below 64 (for example 32) for this hostname in B's config. The file allows a
per-ingress `originRequest`.

## 2. Jobs dataset, read-only (Beau, TrueNAS)
1. Add an NFS share on the Jobs dataset (the path behind `Y:\Jobs`):
   - **Read Only** on;
   - Hosts = the k3s staging node addresses only;
   - Mapall User = a NAS account that can read Jobs and has no write permission there.
2. Send Hermes the NAS address and the export path.
3. Check that the Jobs root has no `.ledgetop` folder. files-sync reads its grants from `.ledgetop/grants.json`.
   Beau-only access holds only while that file doesn't exist:
   - the read-only mount stops files-sync from writing it;
   - it doesn't stop other NAS writers (SMB users, sync tasks).

   Nobody maintains grants on staging, and the grant page can't save there. Check again in step 5.

## 3. Read-only Ops database account (Hermes)
This is E's design in #904: rqlite user `files-sync` on `rqlite-ops`, with perm `query` only.
- `query` reads every table in ltds-ops but can't write.
- Never add `execute`.
- rqlite-ops' NetworkPolicy already admits `files-sync` on 4001.

1. Add the user to `auth.json` in Secret `rqlite-ops-auth`
   (`{"username": "files-sync", "password": "<new>", "perms": ["query"]}`) and roll the members as #904 says.
2. Create files-sync's Secret from the same password, without echoing it:
   ```sh
   read -rs PW && printf 'Basic %s' "$(printf 'files-sync:%s' "$PW" | base64 -w0)" |
     kubectl -n ltops-staging create secret generic files-sync-rqlite --from-file=auth=/dev/stdin \
       --dry-run=client -o yaml | kubectl apply -f - ; unset PW
   ```
3. Beau's real Access email must be an active row in staging's `staff_users`. Read his staff id there (a SELECT as
   `operator`) for `ownerStaffIds`.

## 4. Apply (Hermes, or a worker Hermes names, after 1–3)
1. Fill copies of the config and the patch outside git. Never commit them.
2. Check the egress ranges in `staging-live-egress.yaml` against https://www.cloudflare.com/ips-v4.
3. Run:
   ```sh
   cd apps/files-sync/deploy
   sed -e 's/REPLACE_WITH_TEAM/<team>/g' -e 's/REPLACE_WITH_ACCESS_AUD/<aud>/' \
       -e 's/REPLACE_WITH_BEAU_STAGING_STAFF_ID/<id>/' staging-live.config.json > ~/files-sync-live.json
   sed -e 's/REPLACE_WITH_NAS_SERVER/<nas>/' -e 's#/REPLACE_WITH_JOBS_EXPORT#<export path>#' \
       staging-live.patch.yaml > ~/files-sync-live.patch.yaml
   K3S_CONTEXT=<staging context> ./apply-staging-live.sh apply ~/files-sync-live.json ~/files-sync-live.patch.yaml ~/files-sync-live-state
   ```

`apply-staging-live.sh` stops at the first failed step (`set -Eeuo pipefail`). It works in two phases.

**Preflight (reads and server-side dry runs only):**
- the namespace doesn't enforce `restricted`;
- the egress policy doesn't exist yet;
- the live ConfigMap is still the synthetic one;
- saves the live Deployment, the ConfigMap's `files-sync.json` and the replica count into the new state dir;
- runs `check-staging-live.py --filled` on the filled inputs against that saved Deployment. Leftover placeholders,
  any change beyond the intended fields, or an unreadable input stop it.
- dry-runs the policy and the patch on the server.

**Apply:** it then applies the egress policy, the config and the patch, and waits for the rollout. If any of these
fails, it restores the saved state:
1. scale files-sync to 0, so nothing serves the live inputs;
2. put back the saved config and the exact saved pod template;
3. delete the policy (preflight proved it was new);
4. read everything back and compare it with what was saved;
5. scale back up only if the comparison matches.

If the restore itself fails, files-sync stays at 0 replicas and the script says so.

## 5. Verify
- The pod is Ready. `kubectl -n ltops-staging get pod -l app.kubernetes.io/name=files-sync -o yaml` shows `/data`
  with `readOnly: true` and an `nfs` volume, and no `fsGroup`.
- The Access app's policy (dashboard) includes Beau's email and nothing else. Someone outside it is refused at Access.
- In a browser, `https://files-k3s-staging.ledgetop.app/v1/me` asks for Access sign-in. After Beau signs in, it
  returns his identity (`id`, `email`, `name`): the token verified, and the staff check found him active.
  - `/v1/me` returns identity only, not an owner flag.
  - Beau's owner access shows when `id` equals the one value in `ownerStaffIds` and `/v1/list?path=` lists the Jobs
    top-level folders.
- A healthy pod or a quiet log proves neither of those checks. Only an authenticated answer does.
- The Jobs root still has no `.ledgetop` folder (step 2.3).
- Write refusal is not tested on real Jobs data. Any later proof of it must use synthetic data with valid
  preconditions that actually reach storage, not a refusal from auth or an etag.

## Rollback
```sh
K3S_CONTEXT=<staging context> ./apply-staging-live.sh restore ~/files-sync-live-state
```
This uses the same steps as a failed apply:
- stop files-sync;
- put back exactly the saved template and config, and remove the policy;
- check them;
- scale back up.

It touches only what this change made. It never exports a secret, and it doesn't recover the synthetic emptyDir data.
Access, DNS, the NFS share and the rqlite user stay with their owners (Beau, Hermes), who change them in place. The
rqlite user can stay: it reads only.
