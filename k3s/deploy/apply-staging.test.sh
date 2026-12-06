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
# A file given with -f is recorded as SNAP/<name> and its sha256 kept (files.sha), so a test can show it was the pinned render.
printf '#!/bin/sh\n[ "$1" = kustomize ] && { echo "$2" >> "%s/kustomize.calls"; exec "%s" "$@"; }\nfor a; do f=$a; done\ncase "$*" in *" -f "*) sha256sum < "$f" | sed "s| .*|  $(basename "$f" .yaml)|" >> "%s/files.sha" ;; esac\necho "$*" | sed "s| -f [^ ]*/| -f SNAP/|" >> "%s/kubectl.calls"\ncase "$*" in "get -o json --ignore-not-found -f "*) exit 0 ;; *--dry-run=server*) exit "${KUBECTL_DRYRUN_EXIT:-0}" ;; *"get secret"*) exit "${KUBECTL_GET_EXIT:-0}" ;; "apply -f "*"${KUBECTL_FAIL_FILE:-@none@}") exit 5 ;; esac\nexit "${KUBECTL_EXIT:-0}"\n' "$T" "$REAL_KUBECTL" "$T" "$T" > "$T/bin/kubectl"
printf '#!/bin/sh\n[ -f "%s/$1.prom" ] && cat "%s/$1.prom"\n' "$T" "$T" > "$T/read.sh"
chmod +x "$T/bin/kubectl" "$T/read.sh"
prom() { # node synced source_offset [age_s] [read_ok]
  printf 'ltops_clock_read_ok %s\nltops_clock_synced %s\nltops_clock_source_offset_seconds %s\nltops_clock_updated_timestamp_seconds %s\n' "${5:-1}" "$2" "$3" $(( $(date +%s) - ${4:-10} )) > "$T/$1.prom"; }
fresh() { rm -rf "${T:?}/deploy"; cp -r "$SRC" "$T/deploy"; }
D=$T/deploy
fail=0
run() { # name expected_exit expect_apply(yes|no) [script args...]
  local name=$1 want=$2 want_apply=$3; shift 3
  rm -f "$T/kubectl.calls" "$T/files.sha" "$T/kustomize.calls" "$T/rollback.json"
  ROLLBACK_RECORD=$T/rollback.json PATH="$T/bin:$PATH" CLOCK_GATE_NODES="prod1 prod2 prod3" CLOCK_GATE_READ="sh $T/read.sh" bash "${SCRIPT:-$D/apply-staging.sh}" "$@" > "$T/out" 2>&1; rc=$?
  applied=no; grep -qx "apply -f SNAP/staging.yaml" "$T/kubectl.calls" 2>/dev/null && applied=yes
  if [ "$rc" = "$want" ] && [ "$applied" = "$want_apply" ]; then echo "ok: $name (exit $rc, applied $applied)"
  else echo "FAIL: $name: exit $rc (want $want), applied $applied (want $want_apply)"; cat "$T/out"; fail=1; fi
}
calls_are() { # name expected-calls (newline separated)
  if [ "$(cat "$T/kubectl.calls" 2>/dev/null)" = "$2" ]; then echo "ok: $1"; else echo "FAIL: $1: kubectl calls were:"; cat "$T/kubectl.calls" 2>/dev/null; fail=1; fi; }
good() { prom prod1 1 0.0001; prom prod2 1 -0.0049; prom prod3 1 0.0012; }

fresh; good;                            run "all checks pass, all nodes within 5 ms: apply runs" 0 yes
calls_are "pre-apply state read, server dry run, the apply, then the effects read, all of the verified snapshot" "get -o json --ignore-not-found -f SNAP/staging.yaml
apply --dry-run=server -f SNAP/staging.yaml
apply -f SNAP/staging.yaml
get -o json --ignore-not-found -f SNAP/staging.yaml"
[ "$(sort "$T/kustomize.calls")" = "$(printf '%s
' "$D/cloudflared" "$D/staging")" ] && echo "ok:   ...each overlay rendered once: the denylist, every check and the apply read the same snapshot" || { echo "FAIL: overlays rendered more than once"; cat "$T/kustomize.calls"; fail=1; }
grep -q '"pre": null' "$T/rollback.json" && grep -q '"effect": "none"' "$T/rollback.json" && echo "ok:   ...the rollback record names the snapshot's objects and the attempt's effects" || { echo "FAIL: no rollback record"; fail=1; }
[ "$(sort -u "$T/files.sha")" = "$(grep '  staging$' "$SRC/composition.sha256")" ] && echo "ok:   ...the file applied is the pinned staging render"   || { echo "FAIL: applied file is not the pinned render"; cat "$T/files.sha"; fail=1; }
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
apply -f SNAP/staging.yaml
apply -f SNAP/cloudflared.yaml
get -o json --ignore-not-found -f SNAP/staging.yaml
get -o json --ignore-not-found -f SNAP/cloudflared.yaml"
KUBECTL_GET_EXIT=1 run "--cloudflared without the Secret: refused" 1 no --cloudflared
calls_are "  ...nothing but the Secret lookup" "-n ltops-staging get secret cloudflared-tunnel -o name"
good; KUBECTL_DRYRUN_EXIT=4 run "--cloudflared, server dry run fails: nothing applied" 4 no --cloudflared
good; KUBECTL_FAIL_FILE=cloudflared.yaml run "--cloudflared, the add-on's apply fails after the composition's: exit passes through" 5 yes --cloudflared
grep -qF "what it applied stays: check, then rollback-staging.sh $T/rollback.json" "$T/out" && echo "ok:   ...says the composition stays applied and how to roll back" || { echo "FAIL: partial apply not named"; cat "$T/out"; fail=1; }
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

# Rollback (rollback-record.py, rollback-staging.sh) on a record-only fake cluster (fake-kubectl.py: UIDs per
# incarnation, resourceVersions, generations, write preconditions; not real Kubernetes): only what this attempt did
# is undone, only while each object is still what the attempt left; anything else refuses before any write.
fresh; PY=${PYTHON:-python3}; mkdir -p "$T/fbin"
printf '#!/bin/sh\nexec "%s" -I "%s/fake-kubectl.py" "%s/state.json" "%s/fcalls" "$@"\n' "$PY" "$D" "$T" "$T" > "$T/fbin/kubectl"; chmod +x "$T/fbin/kubectl"
fk() { PATH="$T/fbin:$PATH" kubectl "$@"; }
seed() { echo '{}' > "$T/state.json"; for f; do fk apply -f "$f" > /dev/null; done; rm -f "$T/fcalls" "$T/rec.json"; }
rec() { local v=$1 p=(); shift; for f; do fk get -o json --ignore-not-found -f "$f" > "$f.$v"; p+=("$f" "$f.$v"); done; "$PY" -I "$D/rollback-record.py" "$v" "$T/rec.json" "${p[@]}" > "$T/out" 2>&1; }
attempt() { # "snapshots" files-the-attempt-applies...: capture, apply, effects (as apply-staging.sh does)
  local snaps=$1; shift; rec capture $snaps; for f; do fk apply -f "$f" > /dev/null; done; rec effects $snaps; }
rollback() { rm -f "$T/fcalls"; PATH="$T/fbin:$PATH" bash "$D/rollback-staging.sh" "$@" > "$T/out" 2>&1; }
obj() { "$PY" -I -c 'import json,sys; s=json.load(open(sys.argv[1])); o=s.get(sys.argv[2]); print("absent" if o is None else "%s writes=%d" % (o["obj"]["spec"]["template"]["spec"]["containers"][0]["image"] if o["obj"]["kind"] == "Deployment" else "present", o["writes"]))' "$T/state.json" "$1"; }
keys() { "$PY" -I -c 'import json,sys; print(sorted(k for k in json.load(open(sys.argv[1])) if not k.startswith("_")))' "$T/state.json"; }
writes() { grep -c -E '^(replace|delete|create|apply) ' "$T/fcalls"; }
check() { if [ "$2" = "$3" ]; then echo "ok:   ...$1"; else echo "FAIL: $1: got '$2', want '$3'"; cat "$T/out"; fail=1; fi; }
kubectl kustomize "$D/staging" > "$T/snap.yaml"; kubectl kustomize "$D/cloudflared" > "$T/snapcf.yaml"
NEW=$(grep -o 'ltds-ops-workers:[0-9a-f]*-[0-9a-f]*' "$T/snap.yaml" | head -1 | cut -d: -f2)
sed "s|:$NEW|:pre000000000-pre0000000|g" "$T/snap.yaml" > "$T/pre.yaml"
wonly() { "$PY" -I -c 'import sys,yaml; print(yaml.safe_dump([d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "ltds-ops-workers"][0]))' "$1"; }
wonly "$T/snap.yaml" > "$T/workers-only.yaml"; sed "s|:$NEW|:third00000000-third000000|" "$T/workers-only.yaml" > "$T/workers-third.yaml"
printf 'apiVersion: v1\nkind: ConfigMap\nmetadata: { name: unrelated, namespace: ltops-staging }\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: { name: cloudflared-config-older, namespace: ltops-staging, labels: { app.kubernetes.io/name: cloudflared } }\n' > "$T/unrelated.yaml"
W=Deployment/ltops-staging/ltds-ops-workers; SI=Deployment/ltops-staging/ltds-d1-standin
# Hermes's model (pre Workers 3 / stand-in 7, partial Workers 4 / stand-in 7): only the Workers changed. Status
# updates afterwards move resourceVersions but not generations: they are not a later write.
seed "$T/pre.yaml" "$T/unrelated.yaml"; attempt "$T/snap.yaml" "$T/workers-only.yaml"; fk _status $W; fk _status $SI
rollback "$T/rec.json"; check "partial apply (only the Workers changed): rollback exits 0" "$?" 0
check "the Workers are back to the recorded template" "$(obj $W)" "ltds-ops-workers:pre000000000-pre0000000 writes=3"
check "the stand-in, untouched by the attempt, is never written" "$(obj $SI)" "ltds-ops-standin:pre000000000-pre0000000 writes=1"
check "kubectl calls: read, replace the Workers alone (fenced), re-read, health of the Workers" "$(sed 's|-f [^ ]*/|-f W/|' "$T/fcalls")" "get -o json --ignore-not-found -f W/inventory.json
replace -f W/replace.json
get -o json --ignore-not-found -f W/inventory.json
-n ltops-staging rollout status deployment/ltds-ops-workers --timeout=300s"
check "objects outside the inventory are untouched" "$(obj ConfigMap/ltops-staging/unrelated) $(obj ConfigMap/ltops-staging/cloudflared-config-older)" "present writes=1 present writes=1"
# Health: a retry keeps the restored targets and checks their health again (Hermes: 1 health call, retry exit 0).
seed "$T/pre.yaml"; attempt "$T/snap.yaml" "$T/workers-only.yaml"
FAKE_UNHEALTHY=1 rollback "$T/rec.json"; check "restored but unhealthy: rollback fails" "$?:$(grep -c 'rollout status deployment/ltds-ops-workers' "$T/fcalls")" "1:1"
FAKE_UNHEALTHY=1 rollback "$T/rec.json"; check "retry, still unhealthy: no write, the same target checked again, still fails" "$?:$(writes):$(grep -c 'rollout status deployment/ltds-ops-workers' "$T/fcalls")" "1:0:1"
grep -q "already restored: $W" "$T/out" && echo "ok:   ...reports the Workers as already restored" || { echo "FAIL: already restored not reported"; cat "$T/out"; fail=1; }
rollback "$T/rec.json"; check "retry, healthy: no write, health checked, exit 0" "$?:$(writes):$(grep -c 'rollout status deployment/ltds-ops-workers' "$T/fcalls")" "0:0:1"
# An attempt that wrote nothing, then a later deploy of the same names: none of it is this attempt's.
seed; attempt "$T/snap.yaml"; fk apply -f "$T/snap.yaml" > /dev/null
rollback "$T/rec.json"; check "no-write attempt, later objects with the same names: exit 0, nothing written" "$?:$(writes)" "0:0"
check "the later objects stay" "$(obj $W)" "ltds-ops-workers:$NEW writes=1"
# Identity changed after the attempt: refuse the whole rollback before any write, with a report.
seed; attempt "$T/snap.yaml" "$T/snap.yaml"; fk delete -f "$T/workers-only.yaml" > /dev/null; fk apply -f "$T/workers-only.yaml" > /dev/null
rollback "$T/rec.json"; check "created by the attempt, then recreated (another UID): refused, nothing written" "$?:$(writes)" "1:0"
grep -q "REFUSED before any write" "$T/out" && grep -q "$W: created by this attempt as uid" "$T/out" && echo "ok:   ...the reconciliation report names it" || { echo "FAIL: report"; cat "$T/out"; fail=1; }
seed "$T/pre.yaml"; attempt "$T/snap.yaml" "$T/workers-only.yaml"; fk apply -f "$T/workers-third.yaml" > /dev/null
rollback "$T/rec.json"; check "changed by the attempt, then written again: refused, nothing written" "$?:$(writes)" "1:0"
grep -q "$W: changed again since the attempt" "$T/out" && echo "ok:   ...the report names the later write" || { echo "FAIL: report"; cat "$T/out"; fail=1; }
check "the later write stays" "$(obj $W)" "ltds-ops-workers:third00000000-third000000 writes=3"
# First deploy, with the add-on: everything it created is deleted, by name and fenced UID, and nothing else.
seed "$T/unrelated.yaml"; attempt "$T/snap.yaml $T/snapcf.yaml" "$T/snap.yaml" "$T/snapcf.yaml"
rollback "$T/rec.json"; check "first deploy: rollback exits 0" "$?" 0
check "only the two unrelated ConfigMaps are left" "$(keys)" "['ConfigMap/ltops-staging/cloudflared-config-older', 'ConfigMap/ltops-staging/unrelated']"
check "one delete of exactly the created objects; no -k, no label selector, no rollout undo" "$(grep -c -E ' -k | -l |rollout undo' "$T/fcalls"):$(grep -c '^delete ' "$T/fcalls")" "0:1"
# A restore that does not take is reported, not passed.
seed "$T/pre.yaml"; attempt "$T/snap.yaml" "$T/workers-only.yaml"
FAKE_REPLACE_NOOP=1 rollback "$T/rec.json"; check "a replace that changes nothing: rollback fails" "$?" 1
grep -q "NOT restored: $W does not match its record" "$T/out" && echo "ok:   ...names the object" || { echo "FAIL: unrestored object not named"; cat "$T/out"; fail=1; }
# PVCs are never deleted or recreated: reported, exit 4.
printf 'apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: { name: data, namespace: ltops-staging }\nspec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 1Gi } } }\n' > "$T/pvc.yaml"
seed; attempt "$T/pvc.yaml" "$T/pvc.yaml"; rollback "$T/rec.json"
check "a PVC the attempt created: left, reported, exit 4" "$?:$(writes):$(obj PersistentVolumeClaim/ltops-staging/data)" "4:0:present writes=1"
grep -q "rollback never deletes or replaces a PVC" "$T/out" && echo "ok:   ...the PVC is in the report" || { echo "FAIL: PVC report"; cat "$T/out"; fail=1; }
# Records: one per attempt, effects once, bound to the snapshot bytes; no effects means refuse.
seed; rec capture "$T/snap.yaml"; rollback "$T/rec.json"; check "no effects recorded: refused, nothing written" "$?:$(writes)" "1:0"
grep -q "the record has no effects" "$T/out" && echo "ok:   ...says why" || { echo "FAIL: no-effects reason"; cat "$T/out"; fail=1; }
rec capture "$T/snap.yaml"; check "a second capture onto the same record: refused" "$?:$(grep -c 'already exists' "$T/out")" "1:1"
rec effects "$T/snapcf.yaml"; check "effects for other snapshot bytes: refused" "$?:$(grep -c 'not the ones' "$T/out")" "1:1"
rec effects "$T/snap.yaml"; rec effects "$T/snap.yaml"; check "effects recorded twice: refused" "$?:$(grep -c 'already has its effects' "$T/out")" "1:1"
printf 'apiVersion: v1\nkind: Secret\nmetadata: { name: s, namespace: ltops-staging }\n' > "$T/secret.yaml"; seed
rec capture "$T/secret.yaml"; check "a Secret in the inventory: capture refused (the record never holds Secret content)" "$?:$(grep -c 'never holds Secret content' "$T/out")" "1:1"
rollback; check "rollback without a record: usage" "$?" 2
rollback "$T/no-such.json"; check "rollback with a missing record: usage" "$?" 2
exit $fail
