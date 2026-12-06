#!/usr/bin/env bash
# check-origin-keepalive.py: --detached on made-up cloudflared configs, then the manifest mode (the one dry runs use)
# on the real add-on render and broken copies of it. PYTHON as for dry-run-staging.sh; needs kubectl (kustomize).
set -uo pipefail
SRC=$(cd "$(dirname "$0")" && pwd); CHECK=$SRC/check-origin-keepalive.py
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
fail=0
run() { # name expected_exit config-content (checked --detached)
  printf '%b' "$3" > "$T/config.yaml"
  out=$("${PYTHON:-python3}" -I "$CHECK" --detached "$T/config.yaml" 2>&1); rc=$?
  if [ "$rc" = "$2" ]; then echo "ok: $1 (exit $rc)"; else echo "FAIL: $1: exit $rc (want $2): $out"; fail=1; fi
}
W='    service: http://ltds-ops-workers.ltops-staging.svc:8080\n'
TAIL='  - service: http_status:404\n'
run "top-level 4s: ok" 0 "originRequest:\n  keepAliveTimeout: 4s\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
run "unset: cloudflared default 1m30s is refused" 1 "ingress:\n  - hostname: ops.example.test\n$W$TAIL"
run "5s, equal to workerd's close: refused" 1 "originRequest:\n  keepAliveTimeout: 5s\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
run "4000ms: ok" 0 "originRequest:\n  keepAliveTimeout: 4000ms\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
run "top 4s but one rule overrides with 90s: refused" 1 "originRequest:\n  keepAliveTimeout: 4s\ningress:\n  - hostname: ops.example.test\n$W  - hostname: portal.example.test\n    service: http://ltds-ops-workers.ltops-staging.svc:8081\n    originRequest:\n      keepAliveTimeout: 90s\n$TAIL"
run "top 1m30s, every Workers rule overrides with 3s: ok" 0 "originRequest:\n  keepAliveTimeout: 1m30s\ningress:\n  - hostname: ops.example.test\n$W    originRequest:\n      keepAliveTimeout: 3s\n$TAIL"
run "not a duration: refused" 1 "originRequest:\n  keepAliveTimeout: soon\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
run "no rule for ltds-ops-workers: refused (nothing checked)" 1 "originRequest:\n  keepAliveTimeout: 4s\ningress:\n  - hostname: other.example.test\n    service: http://files-sync:8080\n$TAIL"
# RED: values that are not a finite duration above 0 must be refused, never read as "at most 4 s".
for v in 0s 0 0ms .nan .NaN .inf -1 -4 -1s -0.5s true "" 4 s 4sec 1d; do
  run "keepAliveTimeout '$v': refused" 1 "originRequest:\n  keepAliveTimeout: '$v'\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
done
for v in 0 .nan .inf -1 -4.5 true; do # unquoted: YAML gives an int, float or bool, not a string
  run "keepAliveTimeout $v (unquoted YAML): refused" 1 "originRequest:\n  keepAliveTimeout: $v\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
done
run "keepAliveTimeout 4 (unquoted, seconds): ok" 0 "originRequest:\n  keepAliveTimeout: 4\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
run "keepAliveTimeout 1ms: ok (finite, above 0)" 0 "originRequest:\n  keepAliveTimeout: 1ms\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
# Manifest mode: what the Deployment actually mounts, and exactly the approved ingress in order (first match wins).
man() { # name expected_exit sed-script-on-the-real-render text-the-output-must-have
  kubectl kustomize "$SRC/cloudflared" | sed -e "$3" > "$T/m.yaml"
  out=$("${PYTHON:-python3}" -I "$CHECK" "$T/m.yaml" 2>&1); rc=$?
  if [ "$rc" = "$2" ] && grep -qF -- "$4" <<< "$out"; then echo "ok: manifest: $1 (exit $rc)"
  else echo "FAIL: manifest: $1: exit $rc (want $2, output with '$4'): $out"; fail=1; fi
}
man "the real add-on render: ok" 0 "" "ConfigMap cloudflared-config-"
man "a Worker route missing: refused" 1 "/hostname: incoming-k3s-staging/d" "is not the approved ordered routes"
man "a route to the wrong Worker port: refused" 1 's|portal-k3s-staging.ledgetop.app, service: "http://ltds-ops-workers:8081|portal-k3s-staging.ledgetop.app, service: "http://ltds-ops-workers:8080|' "is not the approved ordered routes"
man "an extra Worker route: refused" 1 's|^\( *\)- { hostname: ops-k3s-staging|\1- { hostname: extra.example.test, service: "http://ltds-ops-workers:8080" }\n&|' "extra.example.test"
man "an earlier http_status:403 rule shadowing the ops route: refused" 1 's|^\( *\)- { hostname: ops-k3s-staging|\1- { hostname: ops-k3s-staging.ledgetop.app, service: "http_status:403" }\n&|' "is not the approved ordered routes"
man "the ops route duplicated: refused" 1 's|^\( *\)\(- { hostname: ops-k3s-staging.*\)$|\1\2\n\1\2|' "is not the approved ordered routes"
man "the catch-all moved first: refused" 1 '/- service: http_status:404/d; s|^\( *\)- { hostname: ops-k3s-staging|\1- service: http_status:404\n&|' "is not the approved ordered routes"
man "--config not under any mount: refused" 1 "s|/etc/cloudflared/config/config.yaml|/etc/other/config.yaml|" "under 0 volume mounts"
man "the mounted key is not in the ConfigMap: refused" 1 "s|^  config.yaml: |  other.yaml: |" "is not in the manifest"
man "mounted config left at the default: refused" 1 "/^      keepAliveTimeout: 4s/d" "1m30s"
{ kubectl kustomize "$SRC/cloudflared" | sed '/^      keepAliveTimeout: 4s/d'; printf -- '---\napiVersion: v1\nkind: ConfigMap\nmetadata: { name: decoy }\ndata:\n  config.yaml: |\n    originRequest: { keepAliveTimeout: 4s }\n    ingress: [{ hostname: ops-k3s-staging.ledgetop.app, service: "http://ltds-ops-workers:8080" }]\n'; } > "$T/m.yaml"
out=$("${PYTHON:-python3}" -I "$CHECK" "$T/m.yaml" 2>&1); rc=$?
[ "$rc" = 1 ] && echo "ok: manifest: a decoy ConfigMap with 4s does not hide the mounted default (exit 1)" || { echo "FAIL: decoy: exit $rc: $out"; fail=1; }
exit $fail
