#!/usr/bin/env bash
# Dry run of step 5 (apply-staging.sh) and its receipt (apply-receipt.py), on a copy of k3s/deploy. kubectl is a stub
# that renders with the real `kubectl kustomize` and records every other call; the clock files are fixtures.
# Needs base/generated (extract-env.sh) and PYTHON pointing at a Python with PyYAML (default python3).
#   bash k3s/deploy/apply-staging.test.sh
set -uo pipefail
SRC=$(cd "$(dirname "$0")" && pwd)
REAL_KUBECTL=$(command -v kubectl) || { echo "needs kubectl (for kustomize)"; exit 1; }
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
mkdir -p "$T/bin"
# A file given with -f is recorded as SNAP/<name> and its sha256 kept (files.sha), so a test can show it was the pinned render.
# A real apply (-o json) is acknowledged like the API server would: each object of the file with a uid (ack.py), unless
# KUBECTL_ACK=0 (exit 0, no response) or the apply fails (KUBECTL_EXIT, KUBECTL_FAIL_FILE: no response).
{ printf "#!/bin/sh\nT='%s'\nREAL='%s'\n" "$T" "$REAL_KUBECTL"; cat <<'STUB'
[ "$1" = kustomize ] && { echo "$2" >> "$T/kustomize.calls"; exec "$REAL" "$@"; }
for a; do f=$a; done
case "$*" in *" -f "*) sha256sum < "$f" | sed "s| .*|  $(basename "$f" .yaml)|" >> "$T/files.sha" ;; esac
echo "$*" | sed "s| -f [^ ]*/| -f SNAP/|" >> "$T/kubectl.calls"
case "$*" in
  "get -o json --ignore-not-found -f "*) exit 0 ;;
  *--dry-run=server*) exit "${KUBECTL_DRYRUN_EXIT:-0}" ;;
  *"get secret"*) exit "${KUBECTL_GET_EXIT:-0}" ;;
  "apply -o json -f "*"${KUBECTL_FAIL_FILE:-@none@}") exit 5 ;;
  "apply -o json -f "*) [ "${KUBECTL_EXIT:-0}" = 0 ] || exit "$KUBECTL_EXIT"; [ "${KUBECTL_ACK:-1}" = 0 ] || exec "${PYTHON:-python3}" -I "$T/ack.py" "$f" ;;
esac
exit "${KUBECTL_EXIT:-0}"
STUB
} > "$T/bin/kubectl"
cat > "$T/ack.py" <<'ACK'
import json, sys, yaml
with open(sys.argv[1], encoding="utf-8") as f:
    docs = [d for d in yaml.safe_load_all(f) if isinstance(d, dict)]
for i, d in enumerate(docs):
    d["metadata"].update(uid=f"uid-{i}", generation=1)
print(json.dumps({"kind": "List", "items": docs}))
ACK
printf '#!/bin/sh\n[ -f "%s/$1.prom" ] && cat "%s/$1.prom"\n' "$T" "$T" > "$T/read.sh"
chmod +x "$T/bin/kubectl" "$T/read.sh"
prom() { # node synced source_offset [age_s] [read_ok]
  printf 'ltops_clock_read_ok %s\nltops_clock_synced %s\nltops_clock_source_offset_seconds %s\nltops_clock_updated_timestamp_seconds %s\n' "${5:-1}" "$2" "$3" $(( $(date +%s) - ${4:-10} )) > "$T/$1.prom"; }
fresh() { rm -rf "${T:?}/deploy"; cp -r "$SRC" "$T/deploy"; }
D=$T/deploy
fail=0
run() { # name expected_exit expect_apply(yes|no) [script args...]
  local name=$1 want=$2 want_apply=$3; shift 3
  rm -f "$T/kubectl.calls" "$T/files.sha" "$T/kustomize.calls" "$T/receipt.json"
  APPLY_RECEIPT=${RECEIPT:-$T/receipt.json} PATH="$T/bin:$PATH" CLOCK_GATE_NODES="prod1 prod2 prod3" CLOCK_GATE_READ="sh $T/read.sh" bash "${SCRIPT:-$D/apply-staging.sh}" "$@" > "$T/out" 2>&1; rc=$?
  applied=no; grep -qx "apply -o json -f SNAP/staging.yaml" "$T/kubectl.calls" 2>/dev/null && applied=yes
  if [ "$rc" = "$want" ] && [ "$applied" = "$want_apply" ]; then echo "ok: $name (exit $rc, applied $applied)"
  else echo "FAIL: $name: exit $rc (want $want), applied $applied (want $want_apply)"; cat "$T/out"; fail=1; fi
}
calls_are() { # name expected-calls (newline separated)
  if [ "$(cat "$T/kubectl.calls" 2>/dev/null)" = "$2" ]; then echo "ok: $1"; else echo "FAIL: $1: kubectl calls were:"; cat "$T/kubectl.calls" 2>/dev/null; fail=1; fi; }
good() { prom prod1 1 0.0001; prom prod2 1 -0.0049; prom prod3 1 0.0012; }

fresh; good;                            run "all checks pass, all nodes within 5 ms: apply runs" 0 yes
calls_are "pre-apply state read, server dry run, then the apply, all of the verified snapshot; no read after it" "get -o json --ignore-not-found -f SNAP/staging.yaml
apply --dry-run=server -f SNAP/staging.yaml
apply -o json -f SNAP/staging.yaml"
[ "$(sort "$T/kustomize.calls")" = "$(printf '%s
' "$D/cloudflared" "$D/staging")" ] && echo "ok:   ...each overlay rendered once: the denylist, every check and the apply read the same snapshot" || { echo "FAIL: overlays rendered more than once"; cat "$T/kustomize.calls"; fail=1; }
grep -q '"pre": null' "$T/receipt.json" && [ "$(grep -o '"effect": "[a-z-]*"' "$T/receipt.json" | sort -u)" = '"effect": "absent-before"' ] \
  && echo "ok:   ...the receipt names each object and its effect, taken from the acknowledged apply response (absent before)" || { echo "FAIL: receipt effects"; cat "$T/receipt.json"; fail=1; }
grep -q "^$(grep '  staging$' "$SRC/composition.sha256")\$" "$T/last-good" && grep -qx "receipt $T/receipt.json" "$T/last-good" && grep -q 'selection: composition only' "$T/last-good" \
  && echo "ok:   ...last-good records the pinned overlay, its selection and receipt" || { echo "FAIL: last-good"; cat "$T/last-good"; fail=1; }
[ "$(sort -u "$T/files.sha")" = "$(grep '  staging$' "$SRC/composition.sha256")" ] && echo "ok:   ...the file applied is the pinned staging render"   || { echo "FAIL: applied file is not the pinned render"; cat "$T/files.sha"; fail=1; }
good; prom prod2 1 0.0051;              run "prod2 offset 5.1 ms: refused" 1 no
[ "$(grep -o '"effect": "[a-z]*"' "$T/receipt.json" | sort -u)" = '"effect": "none"' ] && calls_are "  ...only the pre-apply read" "get -o json --ignore-not-found -f SNAP/staging.yaml" \
  && grep -q 'not applied (its apply never started): ' "$T/out" && ! grep -qE 'acknowledged: |UNKNOWN' "$T/out" && grep -q 'FAILED, exit 1 (clock' "$T/out" \
  && echo "ok:   ...the clock refused before any apply (Hermes countercase): zero effects, the gate's exit 1 kept, report says not applied" || { echo "FAIL: clock-refused effects"; cat "$T/receipt.json" "$T/out"; fail=1; }
good; prom prod3 0 0.0001;              run "prod3 unsynchronised: refused" 1 no
good; prom prod1 1 0.0001 600;          run "prod1 metrics stale (600 s): refused" 1 no
good; rm "$T/prod2.prom";               run "prod2 unreadable: refused" 1 no
good; prom prod3 1 0.0001 10 0;         run "prod3 chrony query failed (read_ok 0, UNKNOWN): refused" 1 no
good; sed -i /read_ok/d "$T/prod1.prom"; run "prod1 read_ok missing (UNKNOWN): refused" 1 no
good; echo "ltops_clock_source_offset_seconds 0.0001" >> "$T/prod2.prom"; run "prod2 duplicate offset line (ambiguous): refused" 1 no
good; KUBECTL_DRYRUN_EXIT=4 run "server dry run fails: apply never runs, exit passes through" 4 no
good; KUBECTL_EXIT=7 run "gate and dry run pass but kubectl apply fails: its exit 7 passes through" 7 yes
grep -q 'UNKNOWN, writes may be live: ' "$T/out" && grep -q 'FAILED, exit 7 (effects unresolved' "$T/out" && grep -q 'last fully acknowledged overlay (a forward-fix candidate, not proof of a healthy release):' "$T/out" \
  && echo "ok:   ...report: its objects UNKNOWN, and the last good overlay to forward-fix to" || { echo "FAIL: failed-apply report"; cat "$T/out"; fail=1; }
good; KUBECTL_ACK=0 run "apply exits 0 but acknowledges nothing (Hermes ack 0): exit 3, never 0 with no effects" 3 yes
[ "$(tail -1 "$T/kubectl.calls")" = "apply -o json -f SNAP/staging.yaml" ] && [ "$(grep -o '"effect": "[a-z]*"' "$T/receipt.json" | sort -u)" = '"effect": "unknown"' ] \
  && grep -q 'UNKNOWN, writes may be live: ' "$T/out" && ! grep -q 'acknowledged: ' "$T/out" \
  && echo "ok:   ...no read after the apply can stand in for its response: every object unknown" || { echo "FAIL: ack 0"; cat "$T/receipt.json" "$T/out"; fail=1; }
rm -f "$T/last-good"; good; KUBECTL_ACK=0 run "no last-good recorded here: exit 3" 3 yes
grep -q 'no recorded baseline; this does NOT mean a first deploy' "$T/out" && echo "ok:   ...report: no baseline, which is not proof of a first deploy" || { echo "FAIL: first-deploy report"; cat "$T/out"; fail=1; }
rm -f "$T/kept.json"; good; RECEIPT=$T/kept.json run "receipt at an explicit path: apply runs" 0 yes
RECEIPT=$T/kept.json run "a second attempt on the same receipt: refused before the gate" 1 no
grep -q 'already exists; each attempt needs its own receipt' "$T/out" && calls_are "  ...only the pre-apply read" "get -o json --ignore-not-found -f SNAP/staging.yaml" || { echo "FAIL: receipt reuse"; cat "$T/out"; fail=1; }
# Reserved paths: the receipt is a new *.json outside k3s/deploy; refused before the cluster is read.
good; RECEIPT=$T/st/last-good run "APPLY_RECEIPT at last-good: refused" 1 no; calls_are "  ...kubectl was never called" ""
RECEIPT=$D/staging/r.json run "APPLY_RECEIPT inside an overlay: refused" 1 no; calls_are "  ...kubectl was never called" ""
[ ! -e "$D/staging/r.json" ] && echo "ok:   ...and nothing was written there" || { echo "FAIL: receipt written into the overlay"; fail=1; }
# last-good unwritable (a directory stands there): exit 3 with the inventory; an unreadable last-good does not stop it.
rm -rf "${T:?}/lg"; mkdir -p "$T/lg/last-good/keep"; good; RECEIPT=$T/lg/r.json run "applied but last-good cannot be written: exit 3" 3 yes
grep -q 'last-good could not be written' "$T/out" && grep -q 'acknowledged: apps/Deployment/ltops-staging/' "$T/out" && grep -q 'no last-good readable here' "$T/out" \
  && [ -z "$(ls -A "$T/lg" | grep -v -e '^last-good$' -e '^r.json$')" ] \
  && echo "ok:   ...report still lists what was acknowledged; no temporary file left" || { echo "FAIL: last-good failure"; cat "$T/out"; ls -A "$T/lg"; fail=1; }

# Local checks refuse before the cluster is touched at all (no kubectl call, not even the dry run).
fresh; good; sed -i '/SYNC__CF_ACCESS_GROUP_NAME=/d' "$D/staging/env-allowlist.txt"
run "env var not on the allowlist: refused" 1 no; calls_are "  ...and kubectl was never called" ""
fresh; good; sed -i 's|SMTP_HOST=$|SMTP_HOST=smtp.example.test|' "$D/staging/kustomization.yaml"
run "allowlisted var with another value: refused" 1 no
fresh; good; sed -i 's|PROJECT_ALPHA_BASE_URL=https://project-alpha.k3s-staging.invalid|PROJECT_ALPHA_BASE_URL=https://ops.ledgetop.app|' "$D/staging/kustomization.yaml"
run "production hostname in the overlay: refused" 1 no
fresh; good; printf '    - to: [{ podSelector: {} }]\n      ports: [{ protocol: TCP, port: 4001 }]\n' >> "$D/base/network-policy.yaml"
run "NetworkPolicy widened to any pod: refused" 1 no
fresh; good; sed -i 's|value: 2 }|value: 4 }|' "$D/staging/kustomization.yaml"
run "4 Workers replicas (pod quota): refused" 1 no
printf 'ingress:\n  - hostname: ops.example.test\n    service: http://ltds-ops-workers:8080\n  - service: http_status:404\n' > "$T/cfd.yaml"
fresh; good; CLOUDFLARED_CONFIG=$T/cfd.yaml run "cloudflared keepAliveTimeout left at its 1m30s default: refused" 1 no
calls_are "  ...and kubectl was never called" ""
sed -i '1i originRequest: { keepAliveTimeout: 4s }' "$T/cfd.yaml"
fresh; good; CLOUDFLARED_CONFIG=$T/cfd.yaml run "cloudflared keepAliveTimeout 4s (under workerd's 5 s): apply runs" 0 yes
# The cloudflared add-on (cloudflared/) is checked on every run, and its address peers are held to two shapes.
fresh; good; sed -i 's|keepAliveTimeout: 4s|keepAliveTimeout: 90s|' "$D/cloudflared/config.yaml"
run "overlay's mounted cloudflared keepAliveTimeout 90s (over workerd's 5 s): refused" 1 no; calls_are "  ...and kubectl was never called" ""
fresh; good; sed -i 's|keepAliveTimeout: 4s|keepAliveTimeout: 90s|' "$D/cloudflared/config.yaml"; printf 'originRequest: { keepAliveTimeout: 4s }\ningress: [{ hostname: a.test, service: "http://ltds-ops-workers:8080" }]\n' > "$T/good.yaml"
CLOUDFLARED_CONFIG=$T/good.yaml run "a good detached CLOUDFLARED_CONFIG does not stand in for the mounted 90s: refused" 1 no
fresh; good; sed -i 's|port: 7844 }, { protocol: TCP, port: 7844 }|port: 7844 }, { protocol: TCP, port: 443 }|' "$D/cloudflared/cloudflared.yaml"
run "cloudflared egress to the edge on 443: refused" 1 no
grep -q 'may carry port 7844 only' "$T/out" && echo "ok:   ...names the port" || { echo "FAIL: port not named"; fail=1; }
fresh; good; sed -i 's|- to: \[{ ipBlock: { cidr: 198.41.192.0/24 } }, { ipBlock: { cidr: 198.41.200.0/24 } }\]|- to: [{ ipBlock: { cidr: 0.0.0.0/0, except: [10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16] } }]|' "$D/cloudflared/cloudflared.yaml"
run "cloudflared egress to all public IPv4, not Cloudflare's tunnel ranges: refused" 1 no
grep -q "must be address peers alone, with no except" "$T/out" && echo "ok:   ...names the rule" || { echo "FAIL: edge rule not named"; fail=1; }
fresh; good; sed -i 's|{ ipBlock: { cidr: 198.41.200.0/24 } }|{ ipBlock: { cidr: 198.41.200.0/24 } }, { podSelector: { matchLabels: { app.kubernetes.io/name: ltds-d1-standin } } }|' "$D/cloudflared/cloudflared.yaml"
run "cloudflared edge rule with an extra pod peer: refused" 1 no
fresh; good; sed -i 's|{ protocol: TCP, port: 7844 }\]|{ protocol: TCP, port: 7844, endPort: 7900 }]|' "$D/cloudflared/cloudflared.yaml"
run "cloudflared edge rule with an endPort: refused" 1 no
fresh; good; sed -i 's|nodePort: 30820|nodePort: 30821|' "$D/cloudflared/cloudflared.yaml"
run "add-on metrics on NodePort 30821, not 30820: refused" 1 no
grep -q "the add-on's only NodePort is Service/cloudflared-metrics" "$T/out" && echo "ok:   ...names the tuple" || { echo "FAIL: tuple not named"; fail=1; }
fresh; good; sed -i 's|cidr: 192.168.50.80/32|cidr: 192.168.70.20/32|' "$D/cloudflared/cloudflared.yaml"
run "metrics ingress from a node address, not the NAS: refused" 1 no
grep -q 'must be the NAS alone (192.168.50.80/32)' "$T/out" && echo "ok:   ...names the NAS" || { echo "FAIL: NAS not named"; fail=1; }
fresh; good; sed -i '/^  externalTrafficPolicy: Local$/d' "$D/cloudflared/cloudflared.yaml"
run "add-on NodePort without externalTrafficPolicy Local (NAS source lost): refused" 1 no
grep -q 'Service/cloudflared-metrics: NodePort needs externalTrafficPolicy Local' "$T/out" && echo "ok:   ...names the policy" || { echo "FAIL: Local not named"; fail=1; }
fresh; good; sed -i 's|^  selector: { app.kubernetes.io/name: ltds-ops-workers }$|  type: NodePort\n  externalTrafficPolicy: Local\n&|' "$D/base/workers.yaml"
run "a NodePort on the composition (recorded NodePort quota 0): refused" 1 no
grep -q 'Service/ltds-ops-workers: type NodePort: only the cloudflared add-on may' "$T/out" && echo "ok:   ...names the Service" || { echo "FAIL: NodePort not named"; fail=1; }
fresh; good; sed -i 's|replicas: 1 # a second connector|replicas: 5 # a second connector|' "$D/cloudflared/cloudflared.yaml"
run "add-on over the recorded quota with its NodePort exception (16 pods of 12): refused" 1 no
grep -q 'quota with cloudflared add-on pods: 16 exceeds 12 (recorded + NodePort exception)' "$T/out" && grep -q 'quota pods: rendered 3 + A(constant)/C/Job 8 = 11 of 12' "$T/out" \
  && echo "ok:   ...the composition alone still fits the recorded quota" || { echo "FAIL: add-on tier not named"; grep quota "$T/out"; fail=1; }
fresh; good; sed -i 's|^RENDERER_SURGE = .*|RENDERER_SURGE = {"pods": 1, "services": 0, "pvcs": 0, "nodeports": 0, "cpu_m": 1000, "mem_mi": 1024}|' "$D/check-render.py"
run "C's renderer on the default strategy (surges 1 pod at 1 CPU / 1Gi): refused on the peak" 1 no
grep -q 'quota peak cpu_m: 6850 exceeds 6000 during a rollout that surges (Deployment/thumbnail-renderer' "$T/out" && grep -q 'quota cpu_m: rendered 2250 + A(constant)/C/Job 3600 = 5850 of 6000' "$T/out" \
  && echo "ok:   ...steady 5850m fits, the rollout peak 6850m does not" || { echo "FAIL: peak not named"; grep quota "$T/out"; fail=1; }
fresh; bash "$D/dry-run-staging.sh" > "$T/out" 2>&1
grep -q 'quota peak pods: steady 11 + rollout surge 0 = 11 of 12' "$T/out" && echo "ok: renderer pinned to maxSurge 0 (C @306d43f0a): peak = steady 11 pods" || { echo "FAIL: peak not 11"; grep peak "$T/out"; fail=1; }
fresh; good; sed -i 's|periodSeconds: 20, failureThreshold: 6|periodSeconds: 30, failureThreshold: 6|' "$D/cloudflared/cloudflared.yaml"
run "a change that passes every other check but is not the pinned composition: refused" 1 no
grep -q 'not the pinned composition (composition.sha256)' "$T/out" && echo "ok:   ...names composition.sha256" || { echo "FAIL: pin not named"; fail=1; }
calls_are "  ...and kubectl was never called" ""

# The add-on is applied only with --cloudflared, and only once Beau's Secret cloudflared-tunnel exists.
fresh; good; run "--cloudflared with the Secret present: both applied" 0 yes --cloudflared
calls_are "  ...Secret checked by name, pre-apply state of both read, server dry run of both, then both applied" "-n ltops-staging get secret cloudflared-tunnel -o name
get -o json --ignore-not-found -f SNAP/staging.yaml
get -o json --ignore-not-found -f SNAP/cloudflared.yaml
apply --dry-run=server -f SNAP/staging.yaml
apply --dry-run=server -f SNAP/cloudflared.yaml
apply -o json -f SNAP/staging.yaml
apply -o json -f SNAP/cloudflared.yaml"
KUBECTL_GET_EXIT=1 run "--cloudflared without the Secret: refused" 1 no --cloudflared
calls_are "  ...nothing but the Secret lookup" "-n ltops-staging get secret cloudflared-tunnel -o name"
good; KUBECTL_DRYRUN_EXIT=4 run "--cloudflared, server dry run fails: nothing applied" 4 no --cloudflared
good; KUBECTL_FAIL_FILE=cloudflared.yaml run "--cloudflared, the add-on's apply fails after the composition's: exit passes through" 5 yes --cloudflared
grep -q 'acknowledged: apps/Deployment/ltops-staging/ltds-ops-workers uid ' "$T/out" && grep -q 'UNKNOWN, writes may be live: apps/Deployment/ltops-staging/cloudflared' "$T/out" && grep -q 'FAILED, exit 5 (effects unresolved' "$T/out" \
  && grep -q 'Nothing is rolled back: reconcile by hand from the report' "$T/out" \
  && echo "ok:   ...the earlier failure's exit 5 kept; report: composition acknowledged, add-on unknown; nothing rolled back" || { echo "FAIL: partial apply not named"; cat "$T/out"; fail=1; }
run "unknown flag: usage, nothing called" 2 no --tunnel; calls_are "  ...kubectl was never called" ""
# The private preflight (dry-run-staging.sh --server) selects exactly what the apply would: the composition alone,
# or with --cloudflared the add-on too; and it sends the verified render, never a second one from the source.
fresh; good; SCRIPT=$D/dry-run-staging.sh run "dry run --server: composition only" 0 no --server
calls_are "  ...server dry run of the verified staging render alone" "apply --dry-run=server -f SNAP/staging.yaml"
SCRIPT=$D/dry-run-staging.sh run "dry run --server --cloudflared: composition and add-on" 0 no --server --cloudflared
calls_are "  ...server dry run of both verified renders" "apply --dry-run=server -f SNAP/staging.yaml
apply --dry-run=server -f SNAP/cloudflared.yaml"
[ "$(sort "$T/files.sha")" = "$(grep -E '  (cloudflared|staging)$' "$SRC/composition.sha256" | sort)" ] && echo "ok:   ...both files are the pinned renders"   || { echo "FAIL: server dry run files are not the pinned renders"; cat "$T/files.sha"; fail=1; }
SCRIPT=$D/dry-run-staging.sh run "dry run, unknown flag: usage" 2 no --tunnel
SCRIPT=$D/dry-run-staging.sh run "dry run, no flag: local only, kubectl never called for the cluster" 0 no; calls_are "  ...no cluster call" ""
fresh; good; sed -i 's|    - to: \[{ podSelector: { matchLabels: { app.kubernetes.io/name: ltds-d1-standin } } }\]|    - to: [{ ipBlock: { cidr: 0.0.0.0/0, except: [10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16, 127.0.0.0/8] } }]|' "$D/base/network-policy.yaml"
run "an address peer on the Workers' policy: refused" 1 no
grep -q 'is allowed only on cloudflared' "$T/out" && echo "ok:   ...names the rule" || { echo "FAIL: rule not named"; fail=1; }

# With E's real rqlite render (RQLITE_OVERLAY, pinned to E's commit): counted once, flows checked from both sides.
E_REF=${E_REF:-8cb75e73f}
rq() { rm -rf "${T:?}/e"; mkdir -p "$T/e"; git -C "$SRC/../.." archive "$E_REF:k3s/d1-rqlite/manifests" | tar -x -C "$T/e" || { echo "FAIL: cannot read E @$E_REF"; exit 1; }; }
E=$T/e
fresh; good; rq; RQLITE_OVERLAY=$E/staging run "with E's rqlite @$E_REF: apply runs" 0 yes
grep -q 'quota pods: rendered 9 + C/Job 2 = 11 of 12' "$T/out" && grep -q 'quota pvcs: rendered 6 + C/Job 0 = 6 of 6' "$T/out" \
  && grep -q 'quota with cloudflared add-on pods: 11 + add-on 1 = 12 of 12 (recorded + NodePort exception)' "$T/out" \
  && echo "ok:   ...rqlite counted once (11/12 pods; 12/12 with the add-on on the recorded quota + NodePort exception; 6/6 PVCs)" || { echo "FAIL: rqlite double counted"; grep quota "$T/out"; fail=1; }
fresh; good; rq; sed -i 's/values: \[ltds-ops-workers, rqlite-verify, files-sync\]/values: [rqlite-verify, files-sync]/' "$E/base/rqlite.yaml"
RQLITE_OVERLAY=$E/staging run "E's policies refuse the Workers on 4001 (one-sided flow): refused" 1 no
grep -q 'ltds-ops-workers -> StatefulSet/rqlite-ops :4001 is allowed on one side' "$T/out" && echo "ok:   ...names the one-sided flow" || { echo "FAIL: one-sided flow not named"; fail=1; }
fresh; good; rq; sed -i 's|value: 2 }|value: 4 }|' "$D/staging/kustomization.yaml"
RQLITE_OVERLAY=$E/staging run "4 Workers replicas with E rendered (13 pods of 12 recorded): refused" 1 no
fresh; good; rq; sed -i '0,/updateStrategy: { type: RollingUpdate }/s//updateStrategy: { type: RollingUpdate, rollingUpdate: { maxUnavailable: 2 } }/' "$E/base/rqlite.yaml"
RQLITE_OVERLAY=$E/staging run "rqlite StatefulSet replacing 2 members at once: refused" 1 no
grep -q 'StatefulSet/rqlite-ops: updateStrategy must be' "$T/out" && echo "ok:   ...names the StatefulSet strategy" || { echo "FAIL: strategy not named"; fail=1; }
# With the Files session's files-sync (main @F_REF after #909, emptyDir, image tag F_TAG): checked, never applied by B. E admits it on
# rqlite-ops 4001; cloudflared -> files-sync :8080 holds on both sides. Tier 3: with the add-on and E's backup Job, on E's proposed raise.
F_REF=${F_REF:-7d963248b08f68c25ac7ddaddd12c3a587244ccb}; F_TAG=${F_TAG:-7d963248b08f}
fs() { git -C "$SRC/../.." show "$F_REF:apps/files-sync/deploy/staging.yaml" > "$T/fs.yaml" || { echo "FAIL: cannot read files-sync @$F_REF"; exit 1; }; }
fresh; good; rq; fs; FILES_SYNC_MANIFEST=$T/fs.yaml RQLITE_OVERLAY=$E/staging run "files-sync without its tag: refused" 1 no
sed 's|sizeLimit: 1Gi|sizeLimit: 2Gi|' "$T/fs.yaml" > "$T/fs2.yaml"
FILES_SYNC_MANIFEST=$T/fs2.yaml FILES_SYNC_TAG=$F_TAG RQLITE_OVERLAY=$E/staging run "a files-sync manifest other than the pinned one: refused" 1 no
grep -q 'not the pinned files-sync manifest' "$T/out" && echo "ok:   ...names the pin" || { echo "FAIL: files-sync pin not named"; fail=1; }
FILES_SYNC_MANIFEST=$T/fs.yaml FILES_SYNC_TAG=$F_TAG RQLITE_OVERLAY=$E/staging run "files-sync @$F_REF with E: checked on E's proposed raise, apply runs" 0 yes
grep -q 'quota pods: rendered 9 + C/Job 2 = 11 of 12' "$T/out" && grep -q "quota with files-sync and E's backup Job pods: 12 + files-sync 1 + backup Job 1 = 14 of 15 (PROPOSED, NOT APPLIED)" "$T/out" \
  && grep -q "quota with files-sync and E's backup Job cpu_m: 6000 + files-sync 250 + backup Job 200 = 6450 of 7000" "$T/out" && grep -q "backup Job 0 = 6 of 6 (PROPOSED" "$T/out" \
  && echo "ok:   ...composition 11/12 recorded; + files-sync + backup Job 14/15, 6450/7000m, 6 PVCs (proposed, not applied)" || { echo "FAIL: files-sync tier"; grep -E 'FAIL|quota' "$T/out"; fail=1; }
grep -q "quota secrets: 6 distinct of 8" "$T/out" && grep -q "quota secrets with cloudflared add-on: 7 distinct of 8" "$T/out" \
  && grep -q "quota secrets with files-sync: 8 distinct of 8: cloudflared-tunnel files-sync-rqlite ledgetop-clients-secrets ledgetop-ops-secrets ledgetop-ops-sync-secrets ltds-synthetic-issuer rqlite-delivery-auth rqlite-ops-auth" "$T/out" \
  && echo "ok:   ...Secrets 6, 7, 8 of 8 by tier" || { echo "FAIL: Secret tiers"; grep secrets "$T/out"; fail=1; }
FILES_SYNC_MANIFEST=$T/fs.yaml FILES_SYNC_TAG=cb2a462d3517 RQLITE_OVERLAY=$E/staging run "files-sync with the pre-#909 image tag: refused" 1 no
grep -q 'not the pinned files-sync image' "$T/out" && echo "ok:   ...names the image pin" || { echo "FAIL: image pin not named"; fail=1; }
FILES_SYNC_MANIFEST=$T/fs.yaml FILES_SYNC_TAG=84cf77ec00cc RQLITE_OVERLAY=$E/staging run "files-sync with the superseded 84cf77ec00cc image (c53a1f9e): refused" 1 no
git -C "$SRC/../.." show fd4afca66043365293216c07e163a1fa7558d94d:apps/files-sync/deploy/staging.yaml > "$T/fs-old.yaml"
FILES_SYNC_MANIFEST=$T/fs-old.yaml FILES_SYNC_TAG=$F_TAG RQLITE_OVERLAY=$E/staging run "the pre-#909 files-sync manifest (c57fbf93): refused" 1 no
fresh; good; rq; sed -i 's|{ secretKeyRef: { name: rqlite-ops-auth, key: app-header, optional: true } }|{ secretKeyRef: { name: ltds-rqlite-auth, key: ops, optional: true } }|' "$D/base/workers.yaml"
sed -i 's|LTDS_RQLITE_OPS_AUTH=secret:rqlite-ops-auth/app-header?|LTDS_RQLITE_OPS_AUTH=secret:ltds-rqlite-auth/ops?|' "$D/staging/env-allowlist.txt"
FILES_SYNC_MANIFEST=$T/fs.yaml FILES_SYNC_TAG=$F_TAG RQLITE_OVERLAY=$E/staging run "a ninth Secret (the old ltds-rqlite-auth) in tier 3: refused" 1 no
grep -q "quota secrets with files-sync: 9 distinct Secrets exceed 8" "$T/out" && echo "ok:   ...names 9 of 8" || { echo "FAIL: 9 Secrets not named"; grep secrets "$T/out"; fail=1; }
# Tier membership is the input, not a label: a NodePort or address peer in the files-sync input is refused.
fresh; good; rq; sed 's|spec: {selector: {app.kubernetes.io/name: files-sync}, ports: \[{port: 8080, targetPort: 8080}\]}|spec: {type: NodePort, externalTrafficPolicy: Local, selector: {app.kubernetes.io/name: files-sync}, ports: [{port: 8080, targetPort: 8080}]}|' "$T/fs.yaml" > "$T/fs3.yaml"
grep -q 'type: NodePort' "$T/fs3.yaml" || { echo "FAIL: fs3 sed"; fail=1; }
kubectl kustomize "$D/staging" > "$T/b.yaml"; sed 's|files-sync:TAG|files-sync:7d963248b08f|' "$T/fs3.yaml" > "$T/fs3r.yaml"
"${PYTHON:-python3}" -I "$D/check-render.py" "$T/b.yaml" "fsync=$T/fs3r.yaml" > "$T/out" 2>&1
grep -q 'Service/files-sync: type NodePort: only the cloudflared add-on may' "$T/out" && echo "ok: a NodePort in the files-sync input is refused, whatever its labels" || { echo "FAIL: fsync NodePort"; cat "$T/out"; fail=1; }
kubectl kustomize "$D/cloudflared" > "$T/cf.yaml"
"${PYTHON:-python3}" -I "$D/check-render.py" "$T/b.yaml" "$T/cf.yaml" > "$T/out" 2>&1
grep -q "is allowed only on cloudflared's policy (the add-on input)" "$T/out" && grep -q 'Service/cloudflared-metrics: type NodePort: only the cloudflared add-on may' "$T/out" \
  && echo "ok: the add-on's objects given as composition input are refused (its label does not make it the add-on)" || { echo "FAIL: addon-by-label"; cat "$T/out"; fail=1; }

# The receipt alone (apply-receipt.py): never holds a Secret, never overwritten, effects written once.
printf 'apiVersion: v1\nkind: Secret\nmetadata: { name: s, namespace: ltops-staging }\n' > "$T/secret.yaml"; : > "$T/secret.live"
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/r1.json" "$T/secret.yaml" "$T/secret.live" > "$T/out" 2>&1
[ $? != 0 ] && [ ! -e "$T/r1.json" ] && grep -q 'never holds Secret content' "$T/out" && echo "ok: a Secret in the inventory: capture refused, no receipt" || { echo "FAIL: Secret capture"; cat "$T/out"; fail=1; }
printf 'apiVersion: v1\nkind: ConfigMap\nmetadata: { name: c, namespace: ltops-staging }\n' > "$T/c.yaml"; : > "$T/c.live"
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/r2.json" "$T/c.yaml" "$T/c.live" > /dev/null 2>&1
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" effects "$T/r2.json" "$T/c.yaml" > /dev/null 2>&1; e1=$?
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" effects "$T/r2.json" "$T/c.yaml" > "$T/out" 2>&1; e2=$?
[ "$e1:$e2" = 0:1 ] && grep -q 'already has its effects' "$T/out" && echo "ok: effects recorded once (never started: none, exit 0); a second write refused" || { echo "FAIL: effects twice ($e1:$e2)"; cat "$T/out"; fail=1; }
: > "$T/c.yaml.started"; echo '{"kind": "List", "items": [{"kind": "ConfigMap", "metadata": {"name": "c", "namespace": "ltops-staging"}}]}' > "$T/c.yaml.applied"
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/r3.json" "$T/c.yaml" "$T/c.live" > /dev/null 2>&1
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" effects "$T/r3.json" "$T/c.yaml" > "$T/out" 2>&1; e=$?
[ "$e" = 3 ] && grep -q '"effect": "unknown"' "$T/r3.json" && echo "ok: a response without a uid acknowledges nothing: unknown, exit 3" || { echo "FAIL: uid-less ack ($e)"; cat "$T/out"; fail=1; }
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/r4.json" "$T/c.yaml" "$T/c.live" > /dev/null 2>&1; echo "# changed" >> "$T/c.yaml"
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" effects "$T/r4.json" "$T/c.yaml" > "$T/out" 2>&1
[ $? = 1 ] && grep -q 'not the ones' "$T/out" && echo "ok: effects for other snapshot bytes: refused" || { echo "FAIL: snapshot check"; cat "$T/out"; fail=1; }
# Per-snapshot acknowledgement (Hermes cross-overlay probe): each started snapshot counts only its own response.
cm() { printf '{"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "%s", "namespace": "ltops-staging"%s}}' "$1" "${2:+, $2}"; }
acktest() { # name expected-exit expected-effects(sorted "key=effect" lines); A.applied and B.applied already written
  rm -f "$T/x.json"; "${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/x.json" "$T/A.yaml" "$T/A.live" "$T/B.yaml" "$T/B.live" > /dev/null 2>&1
  "${PYTHON:-python3}" -I "$SRC/apply-receipt.py" effects "$T/x.json" "$T/A.yaml" "$T/B.yaml" > "$T/out" 2>&1; e=$?
  got=$("${PYTHON:-python3}" -I -c 'import json,sys; [print(k+"="+v["effect"]) for k,v in sorted(json.load(open(sys.argv[1]))["effects"].items())]' "$T/x.json" | tr -d '\r')
  [ "$e" = "$2" ] && [ "$got" = "$3" ] && echo "ok: $1 (exit $e)" || { echo "FAIL: $1: exit $e (want $2)"; echo "$got"; cat "$T/out"; fail=1; }; }
{ cm a; echo; echo ---; cm a2; } > "$T/A.yaml"; cm b > "$T/B.yaml"; : > "$T/A.live"; : > "$T/B.live"; : > "$T/A.yaml.started"; : > "$T/B.yaml.started"
U='"uid": "u-1", "generation": 1'
echo "{\"kind\": \"List\", \"items\": [$(cm a "$U"), $(cm a2 "$U"), $(cm b "$U")]}" > "$T/A.yaml.applied"; : > "$T/B.yaml.applied"
acktest "A's response also names B's object, B's is empty: both unknown, never borrowed" 3 "/ConfigMap/ltops-staging/a=unknown
/ConfigMap/ltops-staging/a2=unknown
/ConfigMap/ltops-staging/b=unknown"
echo "{\"kind\": \"List\", \"items\": [$(cm a "$U")]}" > "$T/A.yaml.applied"; echo "$(cm b "$U")" > "$T/B.yaml.applied"
acktest "valid partial response (A acknowledges a, not a2): a kept, a2 unknown" 3 "/ConfigMap/ltops-staging/a=absent-before
/ConfigMap/ltops-staging/a2=unknown
/ConfigMap/ltops-staging/b=absent-before"
echo "{\"kind\": \"List\", \"items\": [$(cm a "$U"), $(cm a "$U"), $(cm a2 "$U")]}" > "$T/A.yaml.applied"
acktest "A's response names an object twice: A unknown, B's own valid response kept" 3 "/ConfigMap/ltops-staging/a=unknown
/ConfigMap/ltops-staging/a2=unknown
/ConfigMap/ltops-staging/b=absent-before"
for bad in '"uid": "", "generation": 1' '"uid": true, "generation": 1' '"uid": 7, "generation": 1' '"uid": "u-1"'   '"uid": "u-1", "generation": []' '"uid": "u-1", "resourceVersion": "   "' '"uid": "u-1", "generation": "1"' '"uid": "u-1", "generation": -1'   '"uid": "u-1", "generation": true' '"uid": " u-1", "generation": 1' '"uid": "u-1", "generation": 1, "resourceVersion": ""'; do
  echo "{\"kind\": \"List\", \"items\": [$(cm a "$bad"), $(cm a2 "$U")]}" > "$T/A.yaml.applied"
  acktest "invalid identity in A's response ($bad): A unknown" 3 "/ConfigMap/ltops-staging/a=unknown
/ConfigMap/ltops-staging/a2=unknown
/ConfigMap/ltops-staging/b=absent-before"; done
printf '{"apiVersion": "apps/v1", "kind": "ConfigMap", "metadata": {"name": "a", "namespace": "ltops-staging", %s}}' "$U" > "$T/A.yaml.applied"
acktest "A's response names another API group's object of the same name: A unknown" 3 "/ConfigMap/ltops-staging/a=unknown
/ConfigMap/ltops-staging/a2=unknown
/ConfigMap/ltops-staging/b=absent-before"
for raw in '{"apiVersion": "a/b/v1", "kind": "ConfigMap", "metadata": {"name": "a", "namespace": "ltops-staging", "uid": "u-1", "generation": 1}}' \
  '{"apiVersion": "/v1", "kind": "ConfigMap", "metadata": {"name": "a", "namespace": "ltops-staging", "uid": "u-1", "generation": 1}}' \
  '{"apiVersion": "v1", "kind": "", "metadata": {"name": "a", "namespace": "ltops-staging", "uid": "u-1", "generation": 1}}' \
  '{"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "a", "namespace": "", "uid": "u-1", "generation": 1}}' \
  '{"kind": "List", "items": {"a": 1}}' '[1, 2]' '{"kind": "List", "items": [7]}'; do
  echo "$raw" > "$T/A.yaml.applied"
  acktest "malformed response in A ($(echo "$raw" | cut -c1-60)): A unknown" 3 "/ConfigMap/ltops-staging/a=unknown
/ConfigMap/ltops-staging/a2=unknown
/ConfigMap/ltops-staging/b=absent-before"; done
# Hermes probe B901-1890ea-main-invalid-identity: a lone snapshot acknowledged with a malformed fence is UNKNOWN, exit 3.
cm a > "$T/L.yaml"; : > "$T/L.live"; : > "$T/L.yaml.started"
for md in '"uid": "u-1", "generation": []' '"uid": "u-1", "resourceVersion": "   "'; do
  rm -f "$T/l.json"; "${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/l.json" "$T/L.yaml" "$T/L.live" > /dev/null 2>&1
  cm a "$md" > "$T/L.yaml.applied"; "${PYTHON:-python3}" -I "$SRC/apply-receipt.py" effects "$T/l.json" "$T/L.yaml" > "$T/out" 2>&1; e=$?
  [ "$e" = 3 ] && grep -q '"effect": "unknown"' "$T/l.json" && echo "ok: Hermes probe ($md): unknown, exit 3" || { echo "FAIL: Hermes probe ($md): exit $e"; cat "$T/l.json"; fail=1; }; done
# Hermes probe B901-5e1650 matching-group invalid version: the group matches, the version is malformed: UNKNOWN, exit 3.
dep() { printf '{"apiVersion": "%s", "kind": "Deployment", "metadata": {"name": "a", "namespace": "ltops-staging"%s}}' "$1" "${2:+, $2}"; }
dep apps/v1 > "$T/V.yaml"; : > "$T/V.live"; : > "$T/V.yaml.started"
for api in 'apps/?' 'apps/v0' 'apps/V1' 'apps/v1 ' 'apps/1' 'Apps/v1' 'apps./v1'; do
  rm -f "$T/v.json"; "${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/v.json" "$T/V.yaml" "$T/V.live" > /dev/null 2>&1
  dep "$api" '"uid": "u-1", "generation": 1, "resourceVersion": "1"' > "$T/V.yaml.applied"
  "${PYTHON:-python3}" -I "$SRC/apply-receipt.py" effects "$T/v.json" "$T/V.yaml" > "$T/out" 2>&1; e=$?
  [ "$e" = 3 ] && grep -q '"effect": "unknown"' "$T/v.json" && echo "ok: apps/v1 Deployment acknowledged as apiVersion '$api': unknown, exit 3" || { echo "FAIL: version '$api': exit $e"; cat "$T/v.json"; fail=1; }; done
for api in apps/v1 apps/v1beta2; do
  dep "$api" > "$T/W.yaml"; : > "$T/W.live"; : > "$T/W.yaml.started"; rm -f "$T/w.json"
  "${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/w.json" "$T/W.yaml" "$T/W.live" > /dev/null 2>&1
  dep "$api" '"uid": "u-1", "generation": 1' > "$T/W.yaml.applied"
  "${PYTHON:-python3}" -I "$SRC/apply-receipt.py" effects "$T/w.json" "$T/W.yaml" > "$T/out" 2>&1
  [ $? = 0 ] && grep -q '"effect": "absent-before"' "$T/w.json" && echo "ok: a well-formed $api acknowledgement is accepted" || { echo "FAIL: valid $api"; cat "$T/out"; fail=1; }; done
# The pre-apply read must answer for exactly the snapshot's objects, each with a usable identity, or nothing is recorded.
for live in "$(cm zz '"uid": "u-9", "generation": 1')" "$(cm a '"uid": "u-9", "generation": []')" '{"kind": "List", "items": "x"}'; do
  echo "$live" > "$T/L.live"; rm -f "$T/l.json"
  "${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/l.json" "$T/L.yaml" "$T/L.live" > "$T/out" 2>&1; e=$?
  [ "$e" = 1 ] && [ ! -e "$T/l.json" ] && grep -q 'refused, nothing recorded' "$T/out" && echo "ok: pre-read $(echo "$live" | cut -c1-70): capture refused, no receipt" || { echo "FAIL: pre-read ($live): exit $e"; cat "$T/out"; fail=1; }; done
echo "$(cm a '"uid": "u-9", "resourceVersion": "41"')" > "$T/L.live"; rm -f "$T/l.json"
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" capture "$T/l.json" "$T/L.yaml" "$T/L.live" > /dev/null 2>&1 && grep -q '"uid": "u-9"' "$T/l.json" \
  && echo "ok: a valid pre-read (uid, resourceVersion) is recorded" || { echo "FAIL: valid pre-read"; fail=1; }
# Cleanup is best effort: an rm that fails (injected) never skips the report or changes the exit code.
cat > "$T/bin/rm" <<'RM'
#!/bin/sh
for a; do last=$a; done
case "$last" in *.last-good.*) [ -n "${RM_FAIL_LG:-}" ] && { echo "injected cleanup I/O refusal" >&2; exit 42; } ;; esac
[ -n "${RM_FAIL_SNAP:-}" ] && [ -e "$last/staging.yaml.applied" ] && { echo "injected cleanup I/O refusal" >&2; exit 42; }
exec /usr/bin/rm "$@"
RM
chmod +x "$T/bin/rm"
rm -rf "${T:?}/lg"; mkdir -p "$T/lg/last-good/keep"; fresh; good; RM_FAIL_LG=1 RECEIPT=$T/lg/r.json run "last-good blocked and its temp file's rm fails (Hermes 42 countercase): still exit 3" 3 yes
grep -q 'RECONCILIATION REPORT' "$T/out" && grep -q 'acknowledged: apps/Deployment/ltops-staging/' "$T/out" && grep -q 'writes are live, but last-good could not be written' "$T/out" \
  && echo "ok:   ...with the report and the live-write warning" || { echo "FAIL: cleanup countercase"; cat "$T/out"; fail=1; }
good; RM_FAIL_SNAP=1 run "snapshot cleanup fails after a clean apply: exit stays 0" 0 yes
grep -q 'could not remove' "$T/out" && echo "ok:   ...and says so" || { echo "FAIL: trap cleanup not named"; cat "$T/out"; fail=1; }
good; RM_FAIL_SNAP=1 KUBECTL_ACK=0 run "snapshot cleanup fails after an unacknowledged apply: exit stays 3" 3 yes
grep -q 'UNKNOWN, writes may be live' "$T/out" && echo "ok:   ...with the report" || { echo "FAIL: trap cleanup on failure"; cat "$T/out"; fail=1; }
/usr/bin/rm -f "$T/bin/rm"
echo "{\"kind\": \"List\", \"items\": [$(cm a "$U"), $(cm a2 "$U")]}" > "$T/A.yaml.applied"; rm "$T/B.yaml.started" "$T/B.yaml.applied"
acktest "A fully acknowledged, B never started: exit 0, B none" 0 "/ConfigMap/ltops-staging/a=absent-before
/ConfigMap/ltops-staging/a2=absent-before
/ConfigMap/ltops-staging/b=none"
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" report "$T/x.json" > "$T/out" 2>&1
grep -q 'acknowledged: /ConfigMap/ltops-staging/a uid u-1 (absent before the attempt)' "$T/out" && grep -q 'Ownership and any deletion are a human decision after a second review' "$T/out" \
  && ! grep -qiE '^ *(created|delete)|created:' "$T/out" && echo "ok: the report lists acknowledged objects with uids, claims no ownership and proposes no deletion" || { echo "FAIL: report wording"; cat "$T/out"; fail=1; }
"${PYTHON:-python3}" -I "$SRC/apply-receipt.py" report "$T/no-such.json" > "$T/out" 2>&1
[ $? = 1 ] && grep -q 'receipt unreadable' "$T/out" && grep -q 'writes may be live' "$T/out" && echo "ok: an unreadable receipt still reports, writes may be live, exit 1" || { echo "FAIL: unreadable receipt"; cat "$T/out"; fail=1; }
exit $fail
