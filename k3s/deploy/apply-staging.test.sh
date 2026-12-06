#!/usr/bin/env bash
# Dry run of step 5 (apply-staging.sh) and of rollback-staging.sh, on a copy of k3s/deploy. kubectl is a stub
# that renders with the real `kubectl kustomize` and records every other call; the clock files are fixtures.
# Needs base/generated (extract-env.sh) and PYTHON pointing at a Python with PyYAML (default python3).
#   bash k3s/deploy/apply-staging.test.sh
set -uo pipefail
SRC=$(cd "$(dirname "$0")" && pwd)
REAL_KUBECTL=$(command -v kubectl) || { echo "needs kubectl (for kustomize)"; exit 1; }
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
mkdir -p "$T/bin"
printf '#!/bin/sh\n[ "$1" = kustomize ] && exec "%s" "$@"\necho "$*" >> "%s/kubectl.calls"\ncase "$*" in *--dry-run=server*) exit "${KUBECTL_DRYRUN_EXIT:-0}" ;; *"get secret"*) exit "${KUBECTL_GET_EXIT:-0}" ;; esac\nexit "${KUBECTL_EXIT:-0}"\n' "$REAL_KUBECTL" "$T" > "$T/bin/kubectl"
printf '#!/bin/sh\n[ -f "%s/$1.prom" ] && cat "%s/$1.prom"\n' "$T" "$T" > "$T/read.sh"
chmod +x "$T/bin/kubectl" "$T/read.sh"
prom() { # node synced source_offset [age_s] [read_ok]
  printf 'ltops_clock_read_ok %s\nltops_clock_synced %s\nltops_clock_source_offset_seconds %s\nltops_clock_updated_timestamp_seconds %s\n' "${5:-1}" "$2" "$3" $(( $(date +%s) - ${4:-10} )) > "$T/$1.prom"; }
fresh() { rm -rf "${T:?}/deploy"; cp -r "$SRC" "$T/deploy"; }
D=$T/deploy
fail=0
run() { # name expected_exit expect_apply(yes|no) [script args...]
  local name=$1 want=$2 want_apply=$3; shift 3
  rm -f "$T/kubectl.calls"
  PATH="$T/bin:$PATH" CLOCK_GATE_NODES="prod1 prod2 prod3" CLOCK_GATE_READ="sh $T/read.sh" bash "${SCRIPT:-$D/apply-staging.sh}" "$@" > "$T/out" 2>&1; rc=$?
  applied=no; grep -qx "apply -k $D/staging" "$T/kubectl.calls" 2>/dev/null && applied=yes
  if [ "$rc" = "$want" ] && [ "$applied" = "$want_apply" ]; then echo "ok: $name (exit $rc, applied $applied)"
  else echo "FAIL: $name: exit $rc (want $want), applied $applied (want $want_apply)"; cat "$T/out"; fail=1; fi
}
calls_are() { # name expected-calls (newline separated)
  if [ "$(cat "$T/kubectl.calls" 2>/dev/null)" = "$2" ]; then echo "ok: $1"; else echo "FAIL: $1: kubectl calls were:"; cat "$T/kubectl.calls" 2>/dev/null; fail=1; fi; }
good() { prom prod1 1 0.0001; prom prod2 1 -0.0049; prom prod3 1 0.0012; }

fresh; good;                            run "all checks pass, all nodes within 5 ms: apply runs" 0 yes
calls_are "server dry run, then the apply, nothing else" "apply --dry-run=server -k $D/staging
apply -k $D/staging"
good; prom prod2 1 0.0051;              run "prod2 offset 5.1 ms: refused" 1 no
good; prom prod3 0 0.0001;              run "prod3 unsynchronised: refused" 1 no
good; prom prod1 1 0.0001 600;          run "prod1 metrics stale (600 s): refused" 1 no
good; rm "$T/prod2.prom";               run "prod2 unreadable: refused" 1 no
good; prom prod3 1 0.0001 10 0;         run "prod3 chrony query failed (read_ok 0, UNKNOWN): refused" 1 no
good; sed -i /read_ok/d "$T/prod1.prom"; run "prod1 read_ok missing (UNKNOWN): refused" 1 no
good; echo "ltops_clock_source_offset_seconds 0.0001" >> "$T/prod2.prom"; run "prod2 duplicate offset line (ambiguous): refused" 1 no
good; KUBECTL_DRYRUN_EXIT=4 run "server dry run fails: apply never runs, exit passes through" 4 no
good; KUBECTL_EXIT=3 run "gate and dry run pass but kubectl apply fails: exit passes through" 3 yes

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
fresh; good; sed -i 's|keepAliveTimeout: 4s|keepAliveTimeout: 90s|' "$D/cloudflared/cloudflared.yaml"
run "overlay's cloudflared keepAliveTimeout 90s (over workerd's 5 s): refused" 1 no; calls_are "  ...and kubectl was never called" ""
fresh; good; sed -i 's|port: 7844 }, { protocol: TCP, port: 7844 }|port: 7844 }, { protocol: TCP, port: 443 }|' "$D/cloudflared/cloudflared.yaml"
run "cloudflared egress to the internet on 443: refused" 1 no
grep -q 'may carry port 7844 only' "$T/out" && echo "ok:   ...names the port" || { echo "FAIL: port not named"; fail=1; }
fresh; good; sed -i 's|100.64.0.0/10, ||' "$D/cloudflared/cloudflared.yaml"
run "cloudflared egress without the CGNAT exception: refused" 1 no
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
calls_are "  ...Secret checked by name, server dry run of both, then both applied" "-n ltops-staging get secret cloudflared-tunnel -o name
apply --dry-run=server -k $D/staging
apply --dry-run=server -k $D/cloudflared
apply -k $D/staging
apply -k $D/cloudflared"
KUBECTL_GET_EXIT=1 run "--cloudflared without the Secret: refused" 1 no --cloudflared
calls_are "  ...nothing but the Secret lookup" "-n ltops-staging get secret cloudflared-tunnel -o name"
good; KUBECTL_DRYRUN_EXIT=4 run "--cloudflared, server dry run fails: nothing applied" 4 no --cloudflared
run "unknown flag: usage, nothing called" 2 no --tunnel; calls_are "  ...kubectl was never called" ""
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
# With the Files session's files-sync (PR #907 manifest @F_REF, emptyDir, image tag F_TAG): checked, never applied by B. E admits it on
# rqlite-ops 4001; cloudflared -> files-sync :8080 holds on both sides. Tier 3: with the add-on and E's backup Job, on E's proposed raise.
F_REF=${F_REF:-fd4afca66043365293216c07e163a1fa7558d94d}; F_TAG=${F_TAG:-cb2a462d3517}
fs() { git -C "$SRC/../.." show "$F_REF:apps/files-sync/deploy/staging.yaml" > "$T/fs.yaml" || { echo "FAIL: cannot read files-sync @$F_REF"; exit 1; }; }
fresh; good; rq; fs; FILES_SYNC_MANIFEST=$T/fs.yaml RQLITE_OVERLAY=$E/staging run "files-sync without its tag: refused" 1 no
sed 's|sizeLimit: 1Gi|sizeLimit: 2Gi|' "$T/fs.yaml" > "$T/fs2.yaml"
FILES_SYNC_MANIFEST=$T/fs2.yaml FILES_SYNC_TAG=$F_TAG RQLITE_OVERLAY=$E/staging run "a files-sync manifest other than the pinned one: refused" 1 no
grep -q 'not the pinned files-sync manifest' "$T/out" && echo "ok:   ...names the pin" || { echo "FAIL: files-sync pin not named"; fail=1; }
FILES_SYNC_MANIFEST=$T/fs.yaml FILES_SYNC_TAG=$F_TAG RQLITE_OVERLAY=$E/staging run "files-sync @$F_REF with E: checked on E's proposed raise, apply runs" 0 yes
grep -q 'quota pods: rendered 9 + C/Job 2 = 11 of 12' "$T/out" && grep -q "quota with files-sync and E's backup Job pods: 12 + files-sync 1 + backup Job 1 = 14 of 15 (PROPOSED, NOT APPLIED)" "$T/out" \
  && grep -q "quota with files-sync and E's backup Job cpu_m: 6000 + files-sync 250 + backup Job 200 = 6450 of 7000" "$T/out" && grep -q "backup Job 0 = 6 of 6 (PROPOSED" "$T/out" \
  && echo "ok:   ...composition 11/12 recorded; + files-sync + backup Job 14/15, 6450/7000m, 6 PVCs (proposed, not applied)" || { echo "FAIL: files-sync tier"; grep -E 'FAIL|quota' "$T/out"; fail=1; }

fresh
SCRIPT=$D/rollback-staging.sh run "rollback --remove" 0 no --remove
calls_are "  ...deletes only the add-on's and the overlay's objects" "delete -k $D/cloudflared --ignore-not-found=true --wait=true
delete -k $D/staging --ignore-not-found=true --wait=true"
SCRIPT=$D/rollback-staging.sh run "rollback --undo" 0 no --undo
calls_are "  ...undoes both Deployments, then waits for them" "-n ltops-staging rollout undo deployment/ltds-ops-workers
-n ltops-staging rollout undo deployment/ltds-d1-standin
-n ltops-staging rollout status deployment/ltds-ops-workers --timeout=300s
-n ltops-staging rollout status deployment/ltds-d1-standin --timeout=300s"
SCRIPT=$D/rollback-staging.sh run "rollback with no mode: usage, nothing called" 2 no
calls_are "  ...kubectl was never called" ""
exit $fail
