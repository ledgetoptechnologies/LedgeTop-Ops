#!/usr/bin/env bash
# check-origin-keepalive.py on made-up cloudflared configs. PYTHON as for dry-run-staging.sh.
set -uo pipefail
CHECK=$(cd "$(dirname "$0")" && pwd)/check-origin-keepalive.py
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
fail=0
run() { # name expected_exit config-content
  printf '%b' "$3" > "$T/config.yaml"
  out=$("${PYTHON:-python3}" -I "$CHECK" "$T/config.yaml" 2>&1); rc=$?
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
run "inside a ConfigMap (config.yaml key): ok" 0 "apiVersion: v1\nkind: ConfigMap\nmetadata: { name: cloudflared }\ndata:\n  config.yaml: |\n    originRequest:\n      keepAliveTimeout: 4s\n    ingress:\n      - hostname: ops.example.test\n        service: http://ltds-ops-workers:8080\n      - service: http_status:404\n"
run "inside a ConfigMap with the default: refused" 1 "apiVersion: v1\nkind: ConfigMap\nmetadata: { name: cloudflared }\ndata:\n  config.yaml: |\n    ingress:\n      - hostname: ops.example.test\n        service: http://ltds-ops-workers:8080\n      - service: http_status:404\n"
# RED: values that are not a finite duration above 0 must be refused, never read as "at most 4 s".
for v in 0s 0 0ms .nan .NaN .inf -1 -4 -1s -0.5s true "" 4 s 4sec 1d; do
  run "keepAliveTimeout '$v': refused" 1 "originRequest:\n  keepAliveTimeout: '$v'\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
done
for v in 0 .nan .inf -1 -4.5 true; do # unquoted: YAML gives an int, float or bool, not a string
  run "keepAliveTimeout $v (unquoted YAML): refused" 1 "originRequest:\n  keepAliveTimeout: $v\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
done
run "keepAliveTimeout 4 (unquoted, seconds): ok" 0 "originRequest:\n  keepAliveTimeout: 4\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
run "keepAliveTimeout 1ms: ok (finite, above 0)" 0 "originRequest:\n  keepAliveTimeout: 1ms\ningress:\n  - hostname: ops.example.test\n$W$TAIL"
exit $fail
