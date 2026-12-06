#!/usr/bin/env bash
# create-prod-secrets.sh with synthetic values only and a stub kubectl that captures what would be created.
# The Cloudflare lists are fixtures holding the Worker names in PRODUCTION-SECRETS.md, checked against the
# image's real name lists (base/generated, from extract-env.sh). Needs PYTHON (default python3).
#   bash k3s/deploy/create-prod-secrets.test.sh
set -uo pipefail
SRC=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
mkdir -p "$T/bin" "$T/cf"
cat > "$T/bin/kubectl" <<EOF
#!/bin/sh
echo "\$*" >> "$T/calls"
if [ "\$3 \$4" = "create secret" ]; then
  mkdir -p "$T/cap"; cp -r . "$T/cap/\$6" # the script runs it in the Secret's dir, one file per --from-file key
  echo "kind: Secret"
else cat >/dev/null; fi
EOF
chmod +x "$T/bin/kubectl"
# Worker names per PRODUCTION-SECRETS.md section 1 (those image bd072e2f2074 reads; section 1b lists the rest).
OPS="AUDIT_IP_SECRET CLIENT_ONBOARDING_HANDOFF_KEYRING DELIVERY_ACCESS_CODE_PEPPER DELIVERY_PREVIOUS_ACCESS_CODE_PEPPER DELIVERY_PREVIOUS_TOKEN_SECRET DELIVERY_TOKEN_SECRET DROPBOX_CLIENT_SECRET DROPBOX_IMPORT_TOKEN_SECRET INCOMING_ACCESS_CODE_PEPPER INCOMING_PICKUP_SECRET INCOMING_SESSION_SECRET LOGS_BACKEND_ACCESS_CLIENT_SECRET MAPBOX_PUBLIC_TOKEN NATIVE_STAFF_HANDOFF_KEYRING OPERATIONS_SESSION_SECRET PROJECT_ALPHA_API_KEY PROJECT_ALPHA_CONNECTOR_CREDENTIALS PROJECT_ALPHA_CONNECTOR_EVENT_CREDENTIALS PROJECT_ALPHA_CONNECTOR_SNAPSHOT_CREDENTIALS PROJECT_ALPHA_CONNECTOR_SOURCES PROJECT_ALPHA_DRAFT_QUOTE_API_KEY PROJECT_ALPHA_DRAFT_QUOTE_HMAC_SECRET PROJECT_ALPHA_PORTAL_APPLICATION_KEY PROJECT_ALPHA_PORTAL_HMAC_SECRET PROJECT_ALPHA_PORTAL_PREVIOUS_HMAC_SECRET PROJECT_ALPHA_WEBHOOK_HMAC_SECRET R2_ACCESS_KEY_ID R2_DELIVERY_UPLOAD_ACCESS_KEY_ID R2_DELIVERY_UPLOAD_SECRET_ACCESS_KEY R2_SECRET_ACCESS_KEY SMTP_PASSWORD STREAM_API_TOKEN THUMBNAIL_INGEST_SECRET TURNSTILE_SECRET TURNSTILE_SITE_KEY VIEWER_EVENT_HMAC_SECRET VIEWER_EVENT_PREVIOUS_HMAC_SECRET VIEWER_SERVICE_HMAC_SECRET"
CLIENTS="AUDIT_IP_SECRET CLIENT_DELEGATED_SHARE_SESSION_SECRET CLIENT_PORTAL_ADDRESS_BOOK_FINGERPRINT_SECRET CLIENT_PORTAL_CONTENT_AUDIT_HMAC_SECRET CLIENT_PORTAL_NATIVE_RECIPIENT_ENROLLMENT_CSRF_SECRET CLIENT_PORTAL_OPERATIONS_NATIVE_CONTENT_AUDIT_HMAC_SECRET CLIENT_PORTAL_RECIPIENT_ENROLLMENT_CSRF_SECRET CLIENT_REQUEST_ATTACHMENT_R2_ACCESS_KEY_ID CLIENT_REQUEST_ATTACHMENT_R2_SECRET_ACCESS_KEY CLIENT_REQUEST_ATTACHMENT_SCANNER_SECRET CLOUD_TRANSFER_PREVIOUS_TOKEN_SECRET CLOUD_TRANSFER_TOKEN_SECRET DELIVERY_ACCESS_CODE_PEPPER DELIVERY_PREVIOUS_ACCESS_CODE_PEPPER DELIVERY_PREVIOUS_SESSION_SECRET DELIVERY_SESSION_SECRET DROPBOX_CLIENT_SECRET GOOGLE_CLIENT_SECRET MAPBOX_PUBLIC_TOKEN PROJECT_ALPHA_CATALOG_APPLICATION_KEY PROJECT_ALPHA_PORTAL_HMAC_SECRET PROJECT_ALPHA_PORTAL_PREVIOUS_HMAC_SECRET PROJECT_ALPHA_PRICING_HINT_API_KEY PROJECT_ALPHA_PRICING_HINT_HMAC_SECRET"
SYNC="CF_ACCESS_GROUP_API_TOKEN PROJECT_ALPHA_CONNECTOR_EVENT_CREDENTIALS PROJECT_ALPHA_CONNECTOR_SOURCES PROJECT_ALPHA_WEBHOOK_HMAC_SECRET"
cf() { printf '%s\n' $2 | "$PY" -I -c 'import json,sys; print(json.dumps([{"name": l.strip(), "type": "secret_text"} for l in sys.stdin if l.strip()]))' > "$T/cf/$1.json"; }
cf ledgetop-ops "$OPS"; cf ledgetop-clients "$CLIENTS"; cf ledgetop-ops-sync "$SYNC"
# One distinct synthetic 32-byte hex value per variable, in a file sourced per run (never printed).
{ for k in $OPS; do echo "OPS__$k"; done; for k in $CLIENTS; do echo "CLIENTS__$k"; done; for k in $SYNC; do echo "SYNC__$k"; done
  for c in OPS DELIVERY; do for u in APP PEER PROBE OPERATOR BACKUP RESTORE; do echo "RQLITE_${c}_${u}_PASSWORD"; done; done; echo CLOUDFLARED_TUNNEL_TOKEN; } \
  | "$PY" -I -c 'import secrets,sys; [print(f"export {l.strip()}={secrets.token_hex(32)}") for l in sys.stdin]' > "$T/env.sh"
fail=0
run() { # name expected_exit [args...]; env tweaks come in $PRE (shell code run after sourcing env.sh)
  local name=$1 want=$2; shift 2; rm -rf "$T/calls" "$T/cap"
  ( . "$T/env.sh"; eval "${PRE:-}"; PATH="$T/bin:$PATH" timeout 300 bash "$SRC/create-prod-secrets.sh" "$@" < /dev/null ) > "$T/out" 2>&1; rc=$?
  if [ "$rc" = "$want" ]; then echo "ok: $name (exit $rc)"; else echo "FAIL: $name: exit $rc (want $want)"; cat "$T/out"; fail=1; fi
}
check() { if eval "$2"; then echo "ok:   ...$1"; else echo "FAIL: $1"; fail=1; fi; }

run "every value present: all Secrets created" 0 --namespace ltops --cloudflare "$T/cf"
check "creates the 3 Worker Secrets, both rqlite auth Secrets (with the Workers' app-header) and the tunnel token: 6, no ltds-rqlite-auth" \
  '[ "$(ls "$T/cap" | tr "\n" " ")" = "ledgetop-clients-secrets ledgetop-ops-secrets ledgetop-ops-sync-secrets ltops-cloudflared rqlite-delivery-auth rqlite-ops-auth " ]'
check "prints no value" '! grep -o "[0-9a-f]\{64\}" "$T/out" | grep -q . && ! grep -qF "$(grep -o "=.*" "$T/env.sh" | head -1 | cut -c2-)" "$T/out"'
for wp in ledgetop-ops:OPS ledgetop-clients:CLIENTS ledgetop-ops-sync:SYNC; do
  w=${wp%%:*} p=${wp##*:}
  for f in "$T/cap/$w-secrets"/*; do printf '%s=%s\n' "$(basename "$f")" "$(cat "$f")"; done > "$T/$w.env"
  check "$w: every key is one the image reads, every value the synthetic one (--secrets-subset)" \
    '"$PY" -I "$SRC/check-env-allowlist.py" --secrets-subset "$SRC/base/generated/$w.secrets" "$T/$w.env" >/dev/null'
  check "$w: values are exactly the ${p}__ env values" \
    '( . "$T/env.sh"; for f in "$T/cap/$w-secrets"/*; do v="${p}__$(basename "$f")"; [ "$(cat "$f")" = "${!v}" ] || exit 1; done )'
done
check "rqlite auth.json: E's 6 users and permissions @127f1bf46 (backup, restore included) plus anonymous ready, passwords as given; probe-, backup- and restore-password match" '( . "$T/env.sh"; "$PY" -I -c "
import json, os, sys
for c in (\"ops\", \"delivery\"):
    u = {x[\"username\"]: x for x in json.load(open(sys.argv[1] + f\"/rqlite-{c}-auth/auth.json\"))}
    assert {n: x[\"perms\"] for n, x in u.items()} == {\"app\": [\"query\", \"execute\"], \"peer\": [\"join\", \"status\", \"nodes\", \"ready\"], \"probe\": [\"query\", \"status\", \"ready\"], \"operator\": [\"query\", \"execute\", \"nodes\", \"status\", \"ready\", \"remove\"], \"backup\": [\"backup\", \"ready\"], \"restore\": [\"load\", \"backup\", \"query\", \"nodes\", \"status\", \"ready\"], \"*\": [\"ready\"]}
    for n in (\"app\", \"peer\", \"probe\", \"operator\", \"backup\", \"restore\"): assert u[n][\"password\"] == os.environ[f\"RQLITE_{c.upper()}_{n.upper()}_PASSWORD\"]
    for n in (\"probe\", \"backup\", \"restore\"): assert open(sys.argv[1] + f\"/rqlite-{c}-auth/{n}-password\").read() == u[n][\"password\"]
" "$T/cap" )'
check "rqlite-ops-auth / rqlite-delivery-auth app-header = Basic base64(app:<app password>)" \
  '( . "$T/env.sh"; [ "$(cat "$T/cap/rqlite-ops-auth/app-header")" = "Basic $(printf "app:%s" "$RQLITE_OPS_APP_PASSWORD" | base64 | tr -d "\n")" ] && [ "$(cat "$T/cap/rqlite-delivery-auth/app-header")" = "Basic $(printf "app:%s" "$RQLITE_DELIVERY_APP_PASSWORD" | base64 | tr -d "\n")" ] )'

PRE='unset OPS__SMTP_PASSWORD' run "a Worker value unset (no terminal): refused" 1 --namespace ltops --cloudflare "$T/cf"
check "names the variable, kubectl never called" 'grep -qx "MISSING: OPS__SMTP_PASSWORD is not set" "$T/out" && [ ! -e "$T/calls" ]'
PRE='export RQLITE_DELIVERY_PEER_PASSWORD=' run "an rqlite password empty: refused" 1 --namespace ltops --cloudflare "$T/cf"
check "names it, kubectl never called" 'grep -qx "EMPTY: RQLITE_DELIVERY_PEER_PASSWORD" "$T/out" && [ ! -e "$T/calls" ]'
PRE='unset CLOUDFLARED_TUNNEL_TOKEN' run "tunnel token unset: refused" 1 --namespace ltops --cloudflare "$T/cf"
cp "$T/cf/ledgetop-ops-sync.json" "$T/sync.bak"; cf ledgetop-ops-sync "$SYNC NOT_A_NAME_THE_IMAGE_READS"
PRE='export SYNC__NOT_A_NAME_THE_IMAGE_READS=x' run "a Cloudflare secret the image does not read: refused" 1 --namespace ltops --cloudflare "$T/cf"
check "names it" 'grep -q "NOT READ BY THE IMAGE: ledgetop-ops-sync NOT_A_NAME_THE_IMAGE_READS" "$T/out"'
cp "$T/sync.bak" "$T/cf/ledgetop-ops-sync.json"
mv "$T/cf/ledgetop-clients.json" "$T/clients.bak"
run "a Worker's Cloudflare list missing: refused" 1 --namespace ltops --cloudflare "$T/cf"
mv "$T/clients.bak" "$T/cf/ledgetop-clients.json"
run "ltops-staging: refused (synthetic only)" 2 --namespace ltops-staging --cloudflare "$T/cf"
run "--check: validates, creates nothing" 0 --namespace ltops --cloudflare "$T/cf" --check
check "kubectl never called; 6 Secrets listed by name" '[ ! -e "$T/calls" ] && [ "$(grep -c "^would create secret ltops/" "$T/out")" = 6 ]'
exit $fail
