#!/usr/bin/env bash
# The live staging apply for files-sync (STAGING-LIVE.md step 4). It fails closed in two ways:
# - Nothing changes until every preflight check passes against the real filled inputs and the live Deployment.
# - After the first change, any failure stops files-sync (0 replicas), then restores exactly what was saved.
#
#   K3S_CONTEXT=<kube context> apply-staging-live.sh apply <filled files-sync.json> <filled patch.yaml> <new state dir>
#   K3S_CONTEXT=<kube context> apply-staging-live.sh restore <state dir>   # undo a finished apply the same way
#
# The state dir holds the Deployment, the ConfigMap's files-sync.json and the replica count from before the apply.
# None of these is a secret. PYTHON (default python3) needs PyYAML.
set -Eeuo pipefail
NS=ltops-staging
HERE=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
K=${KUBECTL:-kubectl}
: "${K3S_CONTEXT:?set K3S_CONTEXT to the kube context of the staging cluster}"
k() { "$K" --context "$K3S_CONTEXT" -n "$NS" "$@"; }
die() { echo "apply-staging-live: $*" >&2; exit 1; }

restore() {  # each step ends the restore on failure (set -e does not apply inside the ERR trap's || list)
  local s=$1
  echo "apply-staging-live: stopping files-sync, then restoring the state saved in $s" >&2
  k scale deployment files-sync --replicas=0 || return 1
  k create configmap files-sync-config --from-file=files-sync.json="$s/config-before.json" --dry-run=client -o yaml |
    k apply -f - || return 1
  k patch deployment files-sync --type json --patch-file "$s/template-restore.json" || return 1
  k delete networkpolicy files-sync-access-keys --ignore-not-found || return 1
  # Checked while still at 0 replicas: only a verified restore is started again.
  k get deployment files-sync -o json > "$s/deployment-after-restore.json" || return 1
  k get configmap files-sync-config -o json > "$s/configmap-after-restore.json" || return 1
  "$PY" -I - "$s" <<'PYEOF' || return 1
import json, sys
s = sys.argv[1]
load = lambda name: json.load(open(f"{s}/{name}", encoding="utf-8"))
assert load("deployment-after-restore.json")["spec"]["template"] == load("deployment.json")["spec"]["template"], "template differs"
assert load("configmap-after-restore.json")["data"]["files-sync.json"] == open(f"{s}/config-before.json", encoding="utf-8").read(), "config differs"
PYEOF
  [ -z "$(k get networkpolicy files-sync-access-keys --ignore-not-found -o name)" ] || return 1
  k scale deployment files-sync --replicas="$(cat "$s/replicas")" || return 1
  k rollout status deployment/files-sync --timeout=180s || return 1
  echo "apply-staging-live: restored and verified (synthetic emptyDir data is not recovered)" >&2
}

case "${1:-}" in
  restore)
    [ $# -eq 2 ] && [ -s "$2/template-restore.json" ] || die "usage: restore <state dir from an apply>"
    restore "$2" || die "RESTORE FAILED; files-sync may be at 0 replicas"; exit 0 ;;
  apply)
    [ $# -eq 4 ] || die "usage: apply <filled config> <filled patch> <new state dir>" ;;
  *) die "usage: apply|restore ..." ;;
esac
config=$2 patch=$3 s=$4
mkdir "$s"  # must be new: a second apply never overwrites the first one's saved state

# Preflight: reads and dry runs only.
enforce=$("$K" --context "$K3S_CONTEXT" get namespace "$NS" -o 'jsonpath={.metadata.labels.pod-security\.kubernetes\.io/enforce}')
[ "$enforce" != restricted ] || die "namespace enforces restricted pod security: inline NFS is refused (see STAGING-LIVE.md)"
[ -z "$(k get networkpolicy files-sync-access-keys --ignore-not-found -o name)" ] || die "files-sync-access-keys exists already"
k get deployment files-sync -o json > "$s/deployment.json"
k get configmap files-sync-config -o json > "$s/configmap.json"
"$PY" -I - "$s" <<'EOF'
import json, sys
s = sys.argv[1]
deployment = json.load(open(f"{s}/deployment.json", encoding="utf-8"))
config = json.load(open(f"{s}/configmap.json", encoding="utf-8"))["data"]["files-sync.json"]
assert "jwksFile" in json.loads(config), "files-sync-config is not the synthetic one: apply only from the synthetic base"
open(f"{s}/config-before.json", "w", encoding="utf-8", newline="").write(config)
open(f"{s}/replicas", "w").write(str(deployment["spec"]["replicas"]))
json.dump([{"op": "replace", "path": "/spec/template", "value": deployment["spec"]["template"]}],
          open(f"{s}/template-restore.json", "w", encoding="utf-8"))
EOF
"$PY" -I "$HERE/check-staging-live.py" --filled --base "$s/deployment.json" --config "$config" --patch "$patch"
k apply --dry-run=server -f "$HERE/staging-live-egress.yaml"
k patch deployment files-sync --type json --patch-file "$patch" --dry-run=server -o name

# Changes. From here, a failure stops files-sync and restores the saved state.
trap 'trap - ERR; restore "$s" || echo "apply-staging-live: RESTORE FAILED; files-sync may be at 0 replicas" >&2; exit 1' ERR
k apply -f "$HERE/staging-live-egress.yaml"
k create configmap files-sync-config --from-file=files-sync.json="$config" --dry-run=client -o yaml | k apply -f -
k patch deployment files-sync --type json --patch-file "$patch"
k rollout status deployment/files-sync --timeout=180s
trap - ERR
echo "apply-staging-live: applied; saved state in $s (undo: $0 restore $s)"
