# Production Secrets for the K3s cutover

Beau sets every real value himself, on his PC, with `create-prod-secrets.sh`. Agents never see a value. This
page has names only. Staging keeps synthetic values (ACCEPTANCE.md); the script refuses `ltops-staging`.

"Reuse" means the K3s Secret takes the same value Cloudflare holds today. That keeps existing sessions,
signed links, access codes and partner signatures valid. "New" means nothing holds that value today.

## 1. Workers: `ledgetop-ops-secrets`, `ledgetop-clients-secrets`, `ledgetop-ops-sync-secrets`

There is one Secret per Worker. Each key is a Cloudflare secret name, and the pod gets it as
`OPS__<key>`, `CLIENTS__<key>` or `SYNC__<key>`.

**Where the values come from today:** the Cloudflare Worker secret of the same name on that Worker.

**Which keys:** the script decides at run time. The keys are exactly the names
`wrangler secret list --name <worker>` shows, and each must be a name the image reads (from
`base/generated/<worker>.secrets`). If Cloudflare holds a name the image doesn't read, the script refuses,
because workerd would silently drop that value. The lists below are what the source and the image agree on
at 1f4eb1ebeebd. They are for review; the script checks the real lists.

**Reuse or new:** reuse, every one. Do not rotate any value during the cutover. If a value appears on two
Workers, copy each Worker's own value from Cloudflare; don't assume they match.

| Secret | Keys (all reuse, Cloudflare secret of the same name) |
|---|---|
| `ledgetop-ops-secrets` | AUDIT_IP_SECRET, CLIENT_ONBOARDING_HANDOFF_KEYRING, DELIVERY_ACCESS_CODE_PEPPER, DELIVERY_PREVIOUS_ACCESS_CODE_PEPPER, DELIVERY_PREVIOUS_TOKEN_SECRET, DELIVERY_TOKEN_SECRET, DROPBOX_CLIENT_SECRET, DROPBOX_IMPORT_TOKEN_SECRET, INCOMING_ACCESS_CODE_PEPPER, INCOMING_PICKUP_SECRET, INCOMING_SESSION_SECRET, LOGS_BACKEND_ACCESS_CLIENT_SECRET (Access service token), MAPBOX_PUBLIC_TOKEN, NATIVE_STAFF_HANDOFF_KEYRING, OPERATIONS_SESSION_SECRET, PROJECT_ALPHA_API_KEY, PROJECT_ALPHA_CONNECTOR_CREDENTIALS, PROJECT_ALPHA_CONNECTOR_EVENT_CREDENTIALS, PROJECT_ALPHA_CONNECTOR_SNAPSHOT_CREDENTIALS, PROJECT_ALPHA_CONNECTOR_SOURCES, PROJECT_ALPHA_DRAFT_QUOTE_API_KEY, PROJECT_ALPHA_DRAFT_QUOTE_HMAC_SECRET, PROJECT_ALPHA_PORTAL_APPLICATION_KEY, PROJECT_ALPHA_PORTAL_HMAC_SECRET, PROJECT_ALPHA_PORTAL_PREVIOUS_HMAC_SECRET, PROJECT_ALPHA_WEBHOOK_HMAC_SECRET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_DELIVERY_UPLOAD_ACCESS_KEY_ID, R2_DELIVERY_UPLOAD_SECRET_ACCESS_KEY, SMTP_PASSWORD, STREAM_API_TOKEN, THUMBNAIL_INGEST_SECRET (the renderer's lease key), TURNSTILE_SECRET, TURNSTILE_SITE_KEY, VIEWER_EVENT_HMAC_SECRET, VIEWER_EVENT_PREVIOUS_HMAC_SECRET, VIEWER_SERVICE_HMAC_SECRET |
| `ledgetop-clients-secrets` | AUDIT_IP_SECRET, CLIENT_DELEGATED_SHARE_SESSION_SECRET, CLIENT_PORTAL_ADDRESS_BOOK_FINGERPRINT_SECRET, CLIENT_PORTAL_CONTENT_AUDIT_HMAC_SECRET, CLIENT_PORTAL_NATIVE_RECIPIENT_ENROLLMENT_CSRF_SECRET, CLIENT_PORTAL_OPERATIONS_NATIVE_CONTENT_AUDIT_HMAC_SECRET, CLIENT_PORTAL_RECIPIENT_ENROLLMENT_CSRF_SECRET, CLIENT_REQUEST_ATTACHMENT_R2_ACCESS_KEY_ID, CLIENT_REQUEST_ATTACHMENT_R2_SECRET_ACCESS_KEY, CLIENT_REQUEST_ATTACHMENT_SCANNER_SECRET, CLOUD_TRANSFER_TOKEN_SECRET, CLOUD_TRANSFER_PREVIOUS_TOKEN_SECRET, DELIVERY_ACCESS_CODE_PEPPER, DELIVERY_PREVIOUS_ACCESS_CODE_PEPPER, DELIVERY_SESSION_SECRET, DELIVERY_PREVIOUS_SESSION_SECRET, DROPBOX_CLIENT_SECRET, GOOGLE_CLIENT_SECRET, MAPBOX_PUBLIC_TOKEN, PROJECT_ALPHA_CATALOG_APPLICATION_KEY, PROJECT_ALPHA_PORTAL_HMAC_SECRET, PROJECT_ALPHA_PORTAL_PREVIOUS_HMAC_SECRET, PROJECT_ALPHA_PRICING_HINT_API_KEY, PROJECT_ALPHA_PRICING_HINT_HMAC_SECRET |
| `ledgetop-ops-sync-secrets` | CF_ACCESS_GROUP_API_TOKEN (a Cloudflare API token for the Access group), PROJECT_ALPHA_CONNECTOR_EVENT_CREDENTIALS, PROJECT_ALPHA_CONNECTOR_SOURCES, PROJECT_ALPHA_WEBHOOK_HMAC_SECRET |

The `PREVIOUS_*` keys only exist during a rotation. If Cloudflare doesn't hold one today, it isn't created.

### 1b. Read by current source but not by image 1f4eb1ebeebd

| Worker | Names | What to do |
|---|---|---|
| ledgetop-ops | WINDOWS_EMPLOYEE_GATEWAY_SIGNING_KEY, WINDOWS_EMPLOYEE_HANDLE_KEY, WINDOWS_EMPLOYEE_QUEUE_KEY | Read only by `windows-files-staging-worker.ts`, a separate Worker, not one of these three. Nothing to carry. |
| ledgetop-clients | WINDOWS_PORTAL_QUEUE_KEY | The same, for the clients side. |
| ledgetop-clients | PROJECT_ALPHA_CATALOG_HMAC_SECRET, PROJECT_ALPHA_CATALOG_PREVIOUS_HMAC_SECRET, PROJECT_ALPHA_CONNECTOR_CREDENTIALS | Source files declare them, but no code path reachable from `src/worker/index.ts` reads them. The bundler drops that code, and the shipped bundle contains none of these names. The image matches current source: `apps/` is unchanged since the branch base, and main has not moved. wrangler bundles the same way, so the deployed Worker doesn't read them either. If Cloudflare still holds them they are stale. The script refuses until Beau decides: delete the stale secret in Cloudflare, or tell us which code should read it. |

## 2. rqlite (new: production has no rqlite today, and D1 needs no password)

| Secret | Key | Built from (env on Beau's PC) | Reuse or new |
|---|---|---|---|
| `rqlite-ops-auth` | `auth.json` | RQLITE_OPS_APP_PASSWORD, _PEER_, _PROBE_, _OPERATOR_, _BACKUP_, _RESTORE_ | new |
| `rqlite-ops-auth` | `probe-password`, `backup-password`, `restore-password` | RQLITE_OPS_{PROBE,BACKUP,RESTORE}_PASSWORD (backup: E's #905 CronJobs; restore: a restore or its drill only, no workload mounts it) | new |
| `rqlite-ops-auth` | `app-header` | `Basic base64(app:<RQLITE_OPS_APP_PASSWORD>)`, the Workers' header; rqlite does not mount it | derived, so it always matches `auth.json` |
| `rqlite-delivery-auth` | `auth.json`, `probe-password`, `backup-password`, `restore-password`, `app-header` | RQLITE_DELIVERY_{APP,PEER,PROBE,OPERATOR,BACKUP,RESTORE}_PASSWORD | new; `app-header` derived as above |

`auth.json` follows stream E's format (`k3s/d1-rqlite/manifests/local-pods.sh` @127f1bf46, #905; keys documented at #904 `ab2c0ca50`):
- `app`: query, execute (used by the Workers);
- `peer`: join, status, nodes, ready (raft join);
- `probe`: query, status, ready (A's rq-ready.sh reads `/status`);
- `operator`: query, execute, nodes, status, ready, remove;
- `backup`: backup, ready (E's #905 backup CronJobs);
- `restore`: load, backup, query, nodes, status, ready (a restore, its drill, or cutover step 2 with RQLITE_USER=restore);
- anonymous: ready only.

Use six different passwords per cluster, and different ones for the two clusters.

## 3. Thumbnail renderer: no Secret

- C's manifest (`k3s/bindings/manifests` @5adf3e57e) mounts no Secret.
- Today's renderer, the Cloudflare Container in `apps/operations/containers/thumbnail-renderer`, reads no secret either.
- The renderer's link to ops is keyed by THUMBNAIL_INGEST_SECRET in `ledgetop-ops-secrets` (section 1).
- If C adds a Secret, it gets a row here.

## 4. Tunnel and Access

| Secret | Key | Value from | Reuse or new |
|---|---|---|---|
| `ltops-cloudflared` | `token` | CLOUDFLARED_TUNNEL_TOKEN: the token of the tunnel that will front K3s (`cloudflared tunnel token <name>`) | new: the Workers serve from Cloudflare's edge today, so no tunnel exists to reuse. Hermes owns the cloudflared manifests; confirm the Secret name with Hermes. |

Access has no Secret of its own in production:
- The Workers check Access JWTs against the team domain and AUD vars, which live in the ConfigMap.
- `ltds-synthetic-issuer` is for staging only and must not exist in production.
- The two Access credentials already sit in the Worker Secrets in section 1: LOGS_BACKEND_ACCESS_CLIENT_SECRET (ops) and CF_ACCESS_GROUP_API_TOKEN (sync).

## 5. SMTP

- SMTP_PASSWORD goes in `ledgetop-ops-secrets`. Reuse it.
- SMTP_HOST, SMTP_USERNAME and SMTP_FROM are wrangler `vars`, so they reach the pod through the ConfigMap, not a Secret.

## 6. Beau's run (his PC, production cluster context)

1. Extract the env from the production image: `k3s/deploy/extract-env.sh ltds-ops-workers:<production tag>`. This writes `base/generated/<worker>.secrets`, the names only.
2. For each Worker, save its secret names: `npx wrangler secret list --name <worker> --format json > <dir>/<worker>.json`. This lists names, never values. JSON is also wrangler's default for `secret list`; the flag wasn't checked against the repo's wrangler, which isn't installed in this checkout.
3. Export the values (`OPS__<KEY>`, `CLIENTS__<KEY>`, `SYNC__<KEY>`, the eight `RQLITE_*_PASSWORD`s and `CLOUDFLARED_TUNNEL_TOKEN`), or leave any unset and the script prompts for it without echo.
4. Check first: `k3s/deploy/create-prod-secrets.sh --namespace <prod ns> --cloudflare <dir> --check`. It lists the 6 Secrets and their keys. It creates nothing.
5. Run the same command without `--check`. It prints `secret <ns>/<name>: <keys> (values not shown)` for each Secret.

The script refuses, and creates nothing, if:
- any value is missing or empty;
- a Cloudflare list is missing;
- Cloudflare holds a name the image doesn't read.

Values pass only through a 0700 temp directory, which is removed on exit, and never through argv. To check
afterwards, use `kubectl get secret -n <ns>` (names only). Never use `-o yaml`.

## 7. What agents verified (synthetic values only)

`create-prod-secrets.test.sh` uses a stub kubectl and distinct synthetic 32-byte hex values. It checks:
- all 6 Secrets are created;
- no value appears in the output;
- every Worker key is one the image reads, with the right value (`check-env-allowlist.py --secrets-subset`);
- `auth.json` has E's users and permissions;
- each rqlite Secret's `app-header` equals `Basic base64(app:…)`;
- the script refuses on an unset value, an empty value, an unset tunnel token, a name the image doesn't read, a missing Cloudflare list, or `ltops-staging`;
- `--check` never calls kubectl.

Nothing ran against a cluster, Cloudflare or a production value.
