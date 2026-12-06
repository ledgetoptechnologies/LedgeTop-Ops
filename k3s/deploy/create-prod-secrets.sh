#!/usr/bin/env bash
# Creates the production Kubernetes Secrets on Beau's PC from his local env or hidden prompts.
# Prints Secret and key names only, never a value. Creates nothing unless every value is present
# and non-empty. Inventory and sources: k3s/deploy/PRODUCTION-SECRETS.md.
#
#   k3s/deploy/create-prod-secrets.sh --namespace <ns> --cloudflare <dir> [--names <dir>] [--check]
#
# --cloudflare <dir>  one JSON file per Worker, the output of
#                     `wrangler secret list --name <worker> --format json` (names only), e.g. <dir>/ledgetop-ops.json.
#                     The keys of each Worker Secret are exactly the names set in Cloudflare today.
# --names <dir>       the image's secret-name lists (default k3s/deploy/base/generated, from extract-env.sh run
#                     on the production image). Every Cloudflare name must be one the image reads, or this refuses:
#                     workerd would never see that value.
# --check             validate and print what would be created; call no kubectl.
# Values: Worker key K of ledgetop-ops / ledgetop-clients / ledgetop-ops-sync comes from env OPS__K / CLIENTS__K /
# SYNC__K; rqlite users from RQLITE_<OPS|DELIVERY>_<APP|PEER|PROBE|OPERATOR|BACKUP|RESTORE>_PASSWORD; the tunnel from
# CLOUDFLARED_TUNNEL_TOKEN. Unset ones are asked for on the terminal without echo. PYTHON: a Python 3.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
NS="" CF="" NAMES="$DIR/base/generated" CHECK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --namespace) NS=${2:?}; shift 2 ;;
    --cloudflare) CF=${2:?}; shift 2 ;;
    --names) NAMES=${2:?}; shift 2 ;;
    --check) CHECK=1; shift ;;
    *) sed -n '2,17p' "$0" >&2; exit 2 ;;
  esac
done
[ -n "$NS" ] && [ -n "$CF" ] || { sed -n '2,17p' "$0" >&2; exit 2; }
[ "$NS" != ltops-staging ] || { echo "REFUSED: ltops-staging takes synthetic Secrets only (ACCEPTANCE.md)" >&2; exit 2; }

T=$(mktemp -d); chmod 700 "$T"; trap 'rm -rf "${T:?}"' EXIT
fail=0
value() { # env-var-name destination-file: the value from env or a hidden prompt; refuses empty
  local var=$1 v
  if [ -n "${!var+x}" ]; then v=${!var}
  elif [ -t 0 ]; then read -rs -p "value for $var (hidden): " v; echo >&2
  else echo "MISSING: $var is not set" >&2; fail=1; return 1; fi
  [ -n "$v" ] || { echo "EMPTY: $var" >&2; fail=1; return 1; }
  printf '%s' "$v" > "$2"
}

# Workers: keys = names set in Cloudflare today, each one the image reads.
WORKERS="ledgetop-ops:OPS ledgetop-clients:CLIENTS ledgetop-ops-sync:SYNC"
for wp in $WORKERS; do
  w=${wp%%:*} p=${wp##*:}
  [ -f "$CF/$w.json" ] || { echo "MISSING: $CF/$w.json (wrangler secret list --name $w --format json)" >&2; fail=1; continue; }
  [ -f "$NAMES/$w.secrets" ] || { echo "MISSING: $NAMES/$w.secrets (run extract-env.sh on the production image)" >&2; fail=1; continue; }
  "$PY" -I -c 'import json,sys; print("\n".join(sorted({e["name"] for e in json.load(open(sys.argv[1], encoding="utf-8"))})))' "$CF/$w.json" | tr -d '\r' > "$T/$w.cf"
  tr -d '\r' < "$NAMES/$w.secrets" > "$T/$w.names"
  for k in $(grep -vxFf "$T/$w.names" "$T/$w.cf"); do
    echo "NOT READ BY THE IMAGE: $w $k (set in Cloudflare; workerd would drop it)" >&2; fail=1
  done
  mkdir -p "$T/s/$w-secrets"
  for k in $(grep -xFf "$T/$w.names" "$T/$w.cf"); do value "${p}__$k" "$T/s/$w-secrets/$k" || :; done
done

# rqlite (stream E's Secrets) and the Workers' matching rqlite client headers.
for c in ops delivery; do
  C=$(echo "$c" | tr a-z A-Z); mkdir -p "$T/s/rqlite-$c-auth" "$T/in/$c"
  for u in app peer probe operator backup restore; do value "RQLITE_${C}_$(echo "$u" | tr a-z A-Z)_PASSWORD" "$T/in/$c/$u" || :; done
done
mkdir -p "$T/s/ltops-cloudflared"; value CLOUDFLARED_TUNNEL_TOKEN "$T/s/ltops-cloudflared/token" || :
[ "$fail" = 0 ] || { echo "create-prod-secrets: REFUSED, nothing created" >&2; exit 1; }

for c in ops delivery; do
  # The auth file in stream E's shape (k3s/d1-rqlite/manifests/local-pods.sh @127f1bf46 (#905), documented at #904 ab2c0ca50: rq-ready.sh reads /status; the backup CronJobs read backup-password); passwords go by file, never argv.
  "$PY" -I -c '
import json, sys
d = sys.argv[1]; pw = lambda u: open(f"{d}/{u}", encoding="utf-8").read()
perms = {"app": ["query", "execute"], "peer": ["join", "status", "nodes", "ready"], "probe": ["query", "status", "ready"],
         "operator": ["query", "execute", "nodes", "status", "ready", "remove"], "backup": ["backup", "ready"],
         "restore": ["load", "backup", "query", "nodes", "status", "ready"]}
users = [{"username": u, "password": pw(u), "perms": p} for u, p in perms.items()] + [{"username": "*", "perms": ["ready"]}]
open(sys.argv[2], "w", encoding="utf-8", newline="").write(json.dumps(users))' "$T/in/$c" "$T/s/rqlite-$c-auth/auth.json"
  cp "$T/in/$c/probe" "$T/s/rqlite-$c-auth/probe-password"
  cp "$T/in/$c/backup" "$T/s/rqlite-$c-auth/backup-password"   # E's #905 backup CronJobs read it by key
  cp "$T/in/$c/restore" "$T/s/rqlite-$c-auth/restore-password" # restore or its drill only; no workload mounts it
  printf 'Basic %s' "$({ printf 'app:'; cat "$T/in/$c/app"; } | base64 | tr -d '\n')" > "$T/s/rqlite-$c-auth/app-header"
done

for s in "$T"/s/*; do
  name=$(basename "$s") keys=$(ls "$s" | tr '\n' ' ')
  if [ "$CHECK" = 1 ]; then echo "would create secret $NS/$name: ${keys% } (values not shown)"; continue; fi
  args=(); for k in $keys; do args+=(--from-file="$k=$k"); done # relative: no path conversion on Windows
  cd "$s"; kubectl -n "$NS" create secret generic "$name" "${args[@]}" --dry-run=client -o yaml | kubectl apply -f - >/dev/null; cd "$DIR" # no subshell: it would run the EXIT trap
  echo "secret $NS/$name: ${keys% } (values not shown)"
done
[ "$CHECK" = 1 ] && echo "create-prod-secrets: ok (check only, nothing created)" || echo "create-prod-secrets: ok"
