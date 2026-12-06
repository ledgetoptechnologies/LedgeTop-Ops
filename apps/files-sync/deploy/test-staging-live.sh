#!/usr/bin/env bash
# Offline tests for the live staging add-on: the checker on good and broken inputs, and apply-staging-live.sh
# against a record-only fake kubectl (no cluster). PYTHON (default python3) needs PyYAML.
#   bash apps/files-sync/deploy/test-staging-live.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fails=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; fails=$((fails + 1)); }
expect() {  # expect <exit code> <name> <command...>
  local want=$1 name=$2; shift 2
  "$@" > "$T/out" 2>&1; local got=$?
  if [ "$got" = "$want" ]; then pass "$name (exit $got)"; else fail "$name: exit $got, wanted $want"; sed 's/^/  /' "$T/out"; fi
}
check() { "$PY" -I "$HERE/check-staging-live.py" "$@"; }

# Fixtures: the live-like base is staging.yaml's Deployment; filled inputs use synthetic values only.
"$PY" -I - "$HERE/staging.yaml" "$T" <<'EOF'
import json, sys, yaml
base = next(d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d["kind"] == "Deployment")
json.dump(base, open(f"{sys.argv[2]}/deployment.json", "w"))
synthetic = {"listen": "0.0.0.0:8080", "dataRoot": "/data", "issuer": "https://ltops-staging-synthetic.cloudflareaccess.com",
             "audience": "ltops-staging-files-aud", "jwksFile": "/issuer/jwks", "rqliteUrl": "http://rqlite-ops:4001",
             "rqliteAuthFile": "/secrets/rqlite-auth", "ownerStaffIds": ["staff-synthetic"]}
json.dump({"kind": "ConfigMap", "data": {"files-sync.json": json.dumps(synthetic)}}, open(f"{sys.argv[2]}/configmap.json", "w"))
EOF
sed -e 's/REPLACE_WITH_TEAM/example-team/g' -e "s/REPLACE_WITH_ACCESS_AUD/$(printf 'a%.0s' $(seq 64))/" \
    -e 's/REPLACE_WITH_BEAU_STAGING_STAFF_ID/staff-test-1/' "$HERE/staging-live.config.json" > "$T/config.json"
sed -e 's/REPLACE_WITH_NAS_SERVER/10.0.0.5/' -e 's#/REPLACE_WITH_JOBS_EXPORT#/mnt/pool/jobs#' \
    "$HERE/staging-live.patch.yaml" > "$T/patch.yaml"
cp "$T/patch.yaml" "$T/patch-mount.yaml"
printf -- '- {op: replace, path: /spec/template/spec/containers/0/volumeMounts/0/mountPath, value: /wrong-config}\n' >> "$T/patch-mount.yaml"
cp "$T/patch.yaml" "$T/patch-root.yaml"
printf -- '- {op: replace, path: /spec/template/spec/securityContext/runAsNonRoot, value: false}\n' >> "$T/patch-root.yaml"
sed 's/value: issuer}/value: issuerX}/' "$T/patch.yaml" > "$T/patch-index.yaml"
sed 's/10.0.0.5/REPLACE_WITH_NAS_SERVER/' "$T/patch.yaml" > "$T/patch-left.yaml"
filled=(--filled --base "$T/deployment.json" --config "$T/config.json")

# Checker (item 3).
expect 0 "checker: authored templates" check
expect 0 "checker: filled inputs on the live-like base" check "${filled[@]}" --patch "$T/patch.yaml"
expect 1 "checker: a changed config mount fails" check "${filled[@]}" --patch "$T/patch-mount.yaml"
expect 1 "checker: runAsNonRoot false fails" check "${filled[@]}" --patch "$T/patch-root.yaml"
expect 1 "checker: a wrong index test fails" check "${filled[@]}" --patch "$T/patch-index.yaml"
expect 1 "checker: a placeholder left in a filled patch fails" check "${filled[@]}" --patch "$T/patch-left.yaml"
expect 1 "checker: the unfilled config fails --filled" check --filled --base "$T/deployment.json" --patch "$T/patch.yaml"
expect 2 "checker: an unreadable input is an error, not a pass" check --patch "$T/missing.yaml"

# apply-staging-live.sh against a fake kubectl that records every call and answers reads from the fixtures.
cat > "$T/kubectl" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$T/calls"
[ "\$*" = "\${FAKE_FAIL:-}" ] && exit 1
case "\$*" in
  *"get namespace"*) echo baseline ;;
  *"get deployment files-sync -o json"*) cat "$T/deployment.json" ;;
  *"get configmap files-sync-config -o json"*) cat "$T/configmap.json" ;;
  *"apply -f -"*) cat > /dev/null ;;
esac
exit 0
EOF
chmod +x "$T/kubectl"
run() { rm -f "$T/calls"; KUBECTL="$T/kubectl" K3S_CONTEXT=fake PYTHON="$PY" bash "$HERE/apply-staging-live.sh" "$@"; }
changes() { grep -E ' (apply|patch|create|delete|scale|replace) ' "$T/calls" 2>/dev/null | grep -v -- '--dry-run' || true; }

# Item 1: a failed preflight changes nothing.
for bad in patch-root patch-mount patch-left; do
  expect 1 "apply: preflight refuses $bad" run apply "$T/config.json" "$T/$bad.yaml" "$T/state-$bad"
  if [ -z "$(changes)" ]; then pass "apply: no change after the refused $bad"; else fail "apply: changes after $bad:"; changes; fi
done
expect 1 "apply: an existing state dir is refused" run apply "$T/config.json" "$T/patch.yaml" "$T/state-patch-root"
if [ -z "$(changes)" ]; then pass "apply: no change with a reused state dir"; else fail "apply: changes with a reused state dir"; fi

# A good apply: changes in order, nothing else.
expect 0 "apply: filled inputs" run apply "$T/config.json" "$T/patch.yaml" "$T/state-ok"
want=$'--context fake -n ltops-staging apply -f '"$HERE"$'/staging-live-egress.yaml\n--context fake -n ltops-staging apply -f -\n--context fake -n ltops-staging patch deployment files-sync --type json --patch-file '"$T"'/patch.yaml'
if [ "$(changes)" = "$want" ]; then pass "apply: exactly egress, config, patch"; else fail "apply: changes were:"; changes; fi

# Item 2: a failed patch stops files-sync first, then restores the saved config and template, and checks them.
FAKE_FAIL="--context fake -n ltops-staging patch deployment files-sync --type json --patch-file $T/patch.yaml" expect 1 "apply: a failed patch restores" run apply "$T/config.json" "$T/patch.yaml" "$T/state-fail"
after=$(changes | sed -n '/--patch-file .*\/patch.yaml/,$p' | sed 1d)
first=$(printf '%s\n' "$after" | head -1)
case "$first" in *"scale deployment files-sync --replicas=0") pass "restore: stops files-sync first" ;; *) fail "restore began with: $first" ;; esac
for step in "apply -f -" "template-restore.json" "delete networkpolicy files-sync-access-keys" "scale deployment files-sync --replicas=1"; do
  if printf '%s\n' "$after" | grep -qF -- "$step"; then pass "restore: $step"; else fail "restore: missing $step"; fi
done
if grep -q "replicas=1" <<<"$(printf '%s\n' "$after" | tail -1)"; then pass "restore: starts again only after the checks"; else fail "restore: order"; printf '%s\n' "$after"; fi

# A restore whose config read-back differs stays stopped.
"$PY" -I -c 'import json,sys; c=json.load(open(sys.argv[1])); c["data"]["files-sync.json"]="{}"; json.dump(c,open(sys.argv[1],"w"))' "$T/configmap.json"
expect 1 "restore: a mismatch after restore fails" run restore "$T/state-ok"
if grep -q "replicas=1" "$T/calls"; then fail "restore: scaled up after a failed check"; else pass "restore: stays at 0 after a failed check"; fi

echo "$fails failed"
[ "$fails" -eq 0 ]
