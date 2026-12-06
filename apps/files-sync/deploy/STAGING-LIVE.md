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
| `check-staging-live.py` | Offline check of all three. Run it on the filled patch before applying. |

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
3. Check that the Jobs root has no `.ledgetop` folder. files-sync reads its grants from `.ledgetop/grants.json`:
   with none, only the owners in `ownerStaffIds` (Beau) see anything. Staging can't save grants, because the mount
   is read-only.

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
```sh
cd apps/files-sync/deploy && T=$(mktemp -d)
kubectl -n ltops-staging get configmap files-sync-config -o yaml > "$T/config-before.yaml"   # for rollback, no secret
# Fill both copies; never commit them.
sed -e 's/REPLACE_WITH_TEAM/<team>/g' -e 's/REPLACE_WITH_ACCESS_AUD/<aud>/' \
    -e 's/REPLACE_WITH_BEAU_STAGING_STAFF_ID/<id>/' staging-live.config.json > "$T/files-sync.json"
sed -e 's/REPLACE_WITH_NAS_SERVER/<nas>/' -e 's#/REPLACE_WITH_JOBS_EXPORT#<export path>#' \
    staging-live.patch.yaml > "$T/patch.yaml"
! grep -n REPLACE_WITH "$T/files-sync.json" "$T/patch.yaml"          # must print nothing
python3 check-staging-live.py "$T/patch.yaml"                       # must print "OK"
# Check staging-live-egress.yaml's ranges against https://www.cloudflare.com/ips-v4 first.
kubectl apply -f staging-live-egress.yaml
kubectl -n ltops-staging create configmap files-sync-config --from-file=files-sync.json="$T/files-sync.json" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n ltops-staging patch deployment files-sync --type json --patch-file "$T/patch.yaml"
kubectl -n ltops-staging rollout status deployment/files-sync --timeout=180s
```

## 5. Verify
- The pod is Ready. `kubectl -n ltops-staging get pod -l app.kubernetes.io/name=files-sync -o yaml` shows `/data`
  with `readOnly: true` and an `nfs` volume, and no `fsGroup`.
- In a browser, `https://files-k3s-staging.ledgetop.app/v1/me` asks for Access sign-in. After Beau signs in it
  answers with his staff id as owner, and `/v1/list?path=` lists the Jobs top-level folders.
- Without Access sign-in, nothing reaches the service. Someone outside the Access policy is refused at Access.
- A write (a Windows client edit, or `PUT /v1/file`) fails, and nothing changes on the NAS.
- The pod log shows no JWKS fetch errors.

## Rollback
```sh
kubectl -n ltops-staging rollout undo deployment/files-sync      # back to emptyDir + synthetic issuer
kubectl apply -f "$T/config-before.yaml"
kubectl -n ltops-staging delete networkpolicy files-sync-access-keys
kubectl -n ltops-staging rollout restart deployment/files-sync
```
Beau can then turn off the NFS share and the Access app. The rqlite user can stay: it reads only.
