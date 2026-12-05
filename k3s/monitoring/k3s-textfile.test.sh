#!/usr/bin/env bash
# Offline self-check of k3s-textfile.sh: fake kubectl, curl and openssl; nothing touches a cluster.
# Cases 2-6 are Hermes's 908c hold repros (agent-bus reviews/k3s-system/monitoring908c-main-evidence-20261205.json),
# with the expected results the fix must give.
# Usage: bash k3s/monitoring/k3s-textfile.test.sh
set -u
here=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
mkdir -p "$t/bin" "$t/f"
fail=0; pass=0; case_=
ok() { pass=$((pass + 1)); }
bad() { echo "FAIL [$case_] $*"; fail=1; }
check() { grep -qxF -- "$1" "$t/out.prom" && ok || bad "missing line: $1"; }
absent() { grep -qF -- "$1" "$t/out.prom" && bad "unexpected: $1" || ok; }
no_call() { grep -qF -- "$1" "$t/calls" && bad "unexpected call: $1" || ok; }

# kubectl: prints fixture file f/<pods|kubelet|longhorn>; a missing file is a failed read
cat > "$t/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"get pods"*) f=pods ;; *"get --raw /api/v1/nodes/prod1/proxy/metrics"*) f=kubelet ;; *volumes.longhorn.io*) f=longhorn ;; *) exit 95 ;;
esac
echo "kubectl $f" >> "$CALLS"; [ -f "$FIX/$f" ] && cat "$FIX/$f"
EOF
# curl: f/codes lines "<url>|<host header> <http_code>[:<curl exit>]"; an unlisted URL fails like a refused connection
cat > "$t/bin/curl" <<'EOF'
#!/usr/bin/env bash
host=; url=
while [ $# -gt 0 ]; do case "$1" in -H) host=$2; shift 2 ;; -o|-m|-w) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done
echo "curl $url" >> "$CALLS"
code=$(awk -v k="$url|$host" '{ c = $NF; sub(/ [^ ]+$/, "") } $0 == k { print c }' "$FIX/codes" 2>/dev/null)
[ -n "$code" ] || { printf 000; exit 7; }
printf '%s' "${code%%:*}"; case $code in *:*) exit "${code#*:}" ;; esac
EOF
# openssl: a file named in f/badcerts prints a date but exits 2 (a failed parse with usable-looking output)
cat > "$t/bin/openssl" <<'EOF'
#!/usr/bin/env bash
f=${!#}; echo "openssl $f" >> "$CALLS"
echo "notAfter=Jan  2 03:04:05 2027 GMT"
grep -qxF "$(basename "$f")" "$FIX/badcerts" 2>/dev/null && exit 2; exit 0
EOF
chmod +x "$t/bin/"*

run() { # $1 = case name
  case_=$1; : > "$t/calls"; rm -f "$t/out.prom"
  PATH="${EXTRA_PATH:+$EXTRA_PATH:}$PATH" \
  KUBECTL="$t/bin/kubectl" CURL="$t/bin/curl" OPENSSL="$t/bin/openssl" FIX="$t/f" CALLS="$t/calls" \
    LTOPS_NODE=prod1 LTOPS_TEXTFILE="$t/out.prom" LTOPS_CERT_DIRS="$t/tls" LTOPS_CERT_TOP_DIRS="$t/agent" bash "$here/k3s-textfile.sh" \
    || bad "writer exited non-zero"
  grep -q '^ltops_k3s_updated_timestamp_seconds [0-9]\+$' "$t/out.prom" && ok || bad "no timestamp"
  # every line is valid exposition text: name{labels} value
  if grep -v -E '^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})? -?[0-9]+(\.[0-9]+)?([eE][+]?[0-9]+)?$' "$t/out.prom"; then bad "malformed lines above"; else ok; fi
}
reset() { rm -rf "$t/f" "$t/tls" "$t/agent"; mkdir -p "$t/f" "$t/tls/etcd" "$t/agent"; : > "$t/f/codes"; }
R=ltops_rqlite_readyz
ops0='{cluster="rqlite-ops",member="rqlite-ops-0",node="prod1"}'

# 1. Baseline. ops-0 ready and in sync; delivery-1 answers but fails /readyz; delivery-2 pending.
#    Ops healthy, Clients 503. Renderer healthy. One complete PVC pair. Longhorn ownership. Nested certs.
reset; : > "$t/tls/serving.crt"; : > "$t/tls/etcd/server-client.crt"; : > "$t/agent/client-kubelet.crt"
printf '%s\t%s\t%s\t%s\t%s\t%s\n' \
  rqlite-ops-0 rqlite-ops 10.42.0.10 Running '' '' \
  rqlite-delivery-1 rqlite-delivery 10.42.0.11 Running '' '' \
  rqlite-delivery-2 rqlite-delivery '' Pending '' '' \
  ltds-ops-workers-abc ltds-ops-workers 10.42.0.12 Running ops.example.invalid delivery.example.invalid \
  thumbnail-renderer-x ltds-thumbnail-renderer 10.42.0.13 Running '' '' > "$t/f/pods"
cat > "$t/f/kubelet" <<'EOF'
# HELP kubelet_volume_stats_used_bytes x
kubelet_volume_stats_used_bytes{namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0"} 900
kubelet_volume_stats_capacity_bytes{namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0"} 1000
kubelet_running_pods 5
EOF
printf '%s\t%s\t%s\t%s\t%s\t%s\n' \
  pvc-1 prod1 1073741824 900000000 ltops-staging data-rqlite-ops-0 \
  pvc-2 prod2 1073741824 1 ltops-staging data-rqlite-ops-1 \
  pvc-3 '' 1073741824 0 '' '' > "$t/f/longhorn"
cat > "$t/f/codes" <<'EOF'
http://10.42.0.10:4001/readyz?noleader| 200
http://10.42.0.10:4001/readyz| 200
http://10.42.0.10:4001/readyz?sync&timeout=2s| 200
http://10.42.0.11:4001/readyz?noleader| 200
http://10.42.0.11:4001/readyz| 503
http://10.42.0.12:8080/health|Host: ops.example.invalid 200
http://10.42.0.12:8081/health|Host: delivery.example.invalid 503
http://10.42.0.13:8080/healthz| 200
EOF
run baseline
check "${R}_noleader_ok$ops0 1"; check "${R}_ok$ops0 1"; check "${R}_sync_ok$ops0 1"
check "${R}_noleader_ok{cluster=\"rqlite-delivery\",member=\"rqlite-delivery-1\",node=\"prod1\"} 1"
check "${R}_ok{cluster=\"rqlite-delivery\",member=\"rqlite-delivery-1\",node=\"prod1\"} 0"
absent "${R}_sync_ok{cluster=\"rqlite-delivery\",member=\"rqlite-delivery-1\""
check "${R}_noleader_ok{cluster=\"rqlite-delivery\",member=\"rqlite-delivery-2\",node=\"prod1\"} 0"
absent "${R}_ok{cluster=\"rqlite-delivery\",member=\"rqlite-delivery-2\""
check 'ltops_worker_health_ok{worker="ops",pod="ltds-ops-workers-abc",node="prod1"} 1'
check 'ltops_worker_health_ok{worker="clients",pod="ltds-ops-workers-abc",node="prod1"} 0'
check 'ltops_renderer_health_ok{pod="thumbnail-renderer-x",node="prod1"} 1'
check 'kubelet_volume_stats_used_bytes{namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0"} 900'
check 'kubelet_volume_stats_capacity_bytes{namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0"} 1000'
absent 'kubelet_running_pods'; absent '# HELP'
check 'ltops_longhorn_volume_size_bytes{volume="pvc-1",namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0",node="prod1"} 1073741824'
check 'ltops_longhorn_volume_actual_size_bytes{volume="pvc-1",namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0",node="prod1"} 900000000'
absent 'volume="pvc-2"' # attached to prod2: prod2 reports it
absent 'volume="pvc-3"' # detached
for c in tls/serving.crt tls/etcd/server-client.crt agent/client-kubelet.crt; do
  check "ltops_cert_not_after_timestamp_seconds{path=\"$t/$c\"} 1798859045"
done
for s in pods kubelet longhorn certs; do check "ltops_k3s_read_ok{source=\"$s\"} 1"; done

# 2. Hermes repro: renderer label. Only PR #900's label ltds-thumbnail-renderer is probed.
reset; printf 'thumbnail-renderer-x\tthumbnail-renderer\t10.42.0.13\tRunning\t\t\n' > "$t/f/pods"
echo 'http://10.42.0.13:8080/healthz| 200' > "$t/f/codes"
run renderer-old-label; absent ltops_renderer_health_ok; no_call 'curl http://10.42.0.13:8080/healthz'
printf 'thumbnail-renderer-x\tltds-thumbnail-renderer\t10.42.0.13\tRunning\t\t\n' > "$t/f/pods"
run renderer-pr900-label; check 'ltops_renderer_health_ok{pod="thumbnail-renderer-x",node="prod1"} 1'

# 3. Hermes repro: partial PVC pair, blank Longhorn columns, a failing openssl, a nested cert.
#    Valid rows are kept; the partial ones are dropped, and each source reads 0 (UNKNOWN), never OK.
reset; : > "$t/f/pods"
: > "$t/tls/serving.crt"; : > "$t/tls/first.crt"; : > "$t/tls/etcd/etcd.crt"; echo first.crt > "$t/f/badcerts"
cat > "$t/f/kubelet" <<'EOF'
kubelet_volume_stats_used_bytes{namespace="ltops-staging",persistentvolumeclaim="pvc-a"} 900
kubelet_volume_stats_used_bytes{namespace="ltops-staging",persistentvolumeclaim="pvc-c"} 10
kubelet_volume_stats_capacity_bytes{namespace="ltops-staging",persistentvolumeclaim="pvc-c"} 100
EOF
printf '%s\t%s\t%s\t%s\t%s\t%s\n' \
  pvc-a prod1 1000 '' ltops-staging pvc-a \
  pvc-b prod1 1000 '' '' '' \
  pvc-c prod1 1000 10 ltops-staging pvc-c > "$t/f/longhorn"
run partial
absent 'persistentvolumeclaim="pvc-a"}'
check 'kubelet_volume_stats_used_bytes{namespace="ltops-staging",persistentvolumeclaim="pvc-c"} 10'
check 'kubelet_volume_stats_capacity_bytes{namespace="ltops-staging",persistentvolumeclaim="pvc-c"} 100'
absent 'volume="pvc-a"'; absent 'volume="pvc-b"'
check 'ltops_longhorn_volume_actual_size_bytes{volume="pvc-c",namespace="ltops-staging",persistentvolumeclaim="pvc-c",node="prod1"} 10'
absent 'first.crt'
check "ltops_cert_not_after_timestamp_seconds{path=\"$t/tls/serving.crt\"} 1798859045"
check "ltops_cert_not_after_timestamp_seconds{path=\"$t/tls/etcd/etcd.crt\"} 1798859045"
for s in kubelet longhorn certs; do check "ltops_k3s_read_ok{source=\"$s\"} 0"; done
#    a non-numeric kubelet value is invalid too
printf '%s\n' 'kubelet_volume_stats_used_bytes{namespace="n",persistentvolumeclaim="p"} NaN' \
  'kubelet_volume_stats_capacity_bytes{namespace="n",persistentvolumeclaim="p"} 100' > "$t/f/kubelet"
run kubelet-nan; absent 'persistentvolumeclaim="p"}'; check 'ltops_k3s_read_ok{source="kubelet"} 0'

# 4. Hermes repro: /readyz?sync answers 503. The writer records only "sync readiness not 200" (0); the
#    metric and the rule make no claim about which readiness check failed or about SQLite apply.
reset; printf 'rqlite-ops-0\trqlite-ops\t10.42.0.10\tRunning\t\t\n' > "$t/f/pods"
printf '%s\n' 'http://10.42.0.10:4001/readyz?noleader| 200' 'http://10.42.0.10:4001/readyz| 200' \
  'http://10.42.0.10:4001/readyz?sync&timeout=2s| 503' > "$t/f/codes"
run sync-503; check "${R}_noleader_ok$ops0 1"; check "${R}_ok$ops0 1"; check "${R}_sync_ok$ops0 0"

# 5. Hermes repro: curl exit 18 (partial transfer) with HTTP 200 is UNKNOWN (-1), never OK.
printf '%s\n' 'http://10.42.0.10:4001/readyz?noleader| 200' 'http://10.42.0.10:4001/readyz| 200' \
  'http://10.42.0.10:4001/readyz?sync&timeout=2s| 200:18' > "$t/f/codes"
run sync-curl-exit18; check "${R}_sync_ok$ops0 -1"
#    a timeout on the first probe: UNKNOWN, and nothing further is probed
printf '%s\n' 'http://10.42.0.10:4001/readyz?noleader| 000:28' > "$t/f/codes"
run noleader-timeout; check "${R}_noleader_ok$ops0 -1"; absent "${R}_ok"; no_call 'curl http://10.42.0.10:4001/readyz?sync'
#    a Workers pod without its probe Host header is UNKNOWN, not a failed /health
printf 'w-x\tltds-ops-workers\t10.42.0.12\tRunning\t\t\n' > "$t/f/pods"
run worker-no-host
check 'ltops_worker_health_ok{worker="ops",pod="w-x",node="prod1"} -1'
check 'ltops_worker_health_ok{worker="clients",pod="w-x",node="prod1"} -1'

# 6. Hermes control: every read fails. Each source reads 0; no pod is probed; nothing reads healthy.
reset; rm -f "$t/f/codes"
run all-reads-fail
for s in pods kubelet longhorn certs; do check "ltops_k3s_read_ok{source=\"$s\"} 0"; done
absent ltops_rqlite_; no_call curl

# 7. Hermes 7c31 repros: certificate coverage. A missing configured root, or a find that fails part-way,
#    keeps the certificates found but makes the read partial (certs 0), never complete.
reset; : > "$t/f/pods"; : > "$t/tls/serving.crt"; rmdir "$t/agent"
run cert-root-missing
check "ltops_cert_not_after_timestamp_seconds{path=\"$t/tls/serving.crt\"} 1798859045"
check 'ltops_k3s_read_ok{source="certs"} 0'
mkdir -p "$t/agent" "$t/findbin"
cat > "$t/findbin/find" <<EOF
#!/usr/bin/env bash
# fails on the tls root after printing what it found (an unreadable subtree), passes elsewhere
r=\$1; [ "\$r" = -H ] && r=\$2 # the root is the first operand
/usr/bin/find "\$@"; rc=\$?; [ "\$r" = "$t/tls" ] && exit 1; exit \$rc
EOF
chmod +x "$t/findbin/find"
EXTRA_PATH="$t/findbin" run cert-find-fails
check "ltops_cert_not_after_timestamp_seconds{path=\"$t/tls/serving.crt\"} 1798859045"
check 'ltops_k3s_read_ok{source="certs"} 0'

# 8. Hermes 7c31 repro: certificate paths with a double quote, a backslash and a newline (legal on Linux).
#    Each stays one path and its label value is escaped, so the exposition stays valid. (A fake find emits the
#    names, NUL-separated: this test also runs on filesystems that cannot hold them.)
cat > "$t/findbin/find" <<EOF
#!/usr/bin/env bash
r=\$1; [ "\$r" = -H ] && r=\$2
[ "\$r" = "$t/agent" ] && printf '%s\0' "$t/agent/a\"b.crt" "$t/agent/a\\\\b.crt" "$t/agent/a
b.crt"
[ "\$r" = "$t/tls" ] && printf '%s\0' "$t/tls/serving.crt"
exit 0
EOF
EXTRA_PATH="$t/findbin" run cert-special-names
check "ltops_cert_not_after_timestamp_seconds{path=\"$t/agent/a\\\"b.crt\"} 1798859045"
check "ltops_cert_not_after_timestamp_seconds{path=\"$t/agent/a\\\\b.crt\"} 1798859045"
check "ltops_cert_not_after_timestamp_seconds{path=\"$t/agent/a\\nb.crt\"} 1798859045"
check 'ltops_k3s_read_ok{source="certs"} 1'
[ "$(grep -c '^ltops_cert_not_after_timestamp_seconds' "$t/out.prom")" = 4 ] && ok || bad "expected 4 cert lines"
# every cert label value is a well-formed quoted string (only \\ \" \n escapes)
grep '^ltops_cert_not_after_timestamp_seconds' "$t/out.prom" | grep -v -E '^ltops_cert_not_after_timestamp_seconds\{path="([^"\\]|\\[\\"n])*"\} [0-9]+$' \
  && bad "badly escaped cert label above" || ok
[ "$(grep -c '^openssl ' "$t/calls")" = 4 ] && ok || bad "openssl must see 4 whole paths"

# 9. Hermes 0f338 repro: a configured cert root that is a symlink to a directory is traversed (find -H),
#    so its certificates are read, not silently skipped under a complete read.
reset; : > "$t/f/pods"; : > "$t/tls/serving.crt"; rmdir "$t/agent"
mkdir -p "$t/agent-target"; : > "$t/agent-target/client-kubelet.crt"
MSYS=winsymlinks:nativestrict ln -s "$t/agent-target" "$t/agent" # native symlink also under Git Bash
if [ -L "$t/agent" ]; then
  run cert-root-symlink
  check "ltops_cert_not_after_timestamp_seconds{path=\"$t/agent/client-kubelet.crt\"} 1798859045"
  check "ltops_cert_not_after_timestamp_seconds{path=\"$t/tls/serving.crt\"} 1798859045"
  check 'ltops_k3s_read_ok{source="certs"} 1'
else bad "could not create a symlink: the symlinked-root case was not tested"; fi

# 10. Staging canary on 282c (prod1): agent/containerd image snapshots hold CA bundles that are not K3s
#     certificates (156, two unparseable). Only agent's top level is read; server/tls stays recursive.
reset; : > "$t/f/pods"; : > "$t/tls/serving.crt"; : > "$t/tls/etcd/server-client.crt"
: > "$t/agent/client-kubelet.crt"; : > "$t/agent/serving-kubelet.crt"
snap="$t/agent/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/348/fs/usr/share/pki/ca-trust-legacy"
mkdir -p "$snap" "$t/agent/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/12/fs/etc/ssl/certs"
: > "$snap/ca-bundle.legacy.default.crt"; : > "$snap/ca-bundle.legacy.disable.crt"
: > "$t/agent/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/12/fs/etc/ssl/certs/ca-certificates.crt"
printf '%s\n' ca-bundle.legacy.default.crt ca-bundle.legacy.disable.crt > "$t/f/badcerts" # as on prod1: openssl fails
run agent-image-snapshots
for c in tls/serving.crt tls/etcd/server-client.crt agent/client-kubelet.crt agent/serving-kubelet.crt; do
  check "ltops_cert_not_after_timestamp_seconds{path=\"$t/$c\"} 1798859045"
done
absent containerd; no_call "openssl $t/agent/containerd"
[ "$(grep -c '^ltops_cert_not_after_timestamp_seconds' "$t/out.prom")" = 4 ] && ok || bad "expected exactly 4 cert lines"
check 'ltops_k3s_read_ok{source="certs"} 1'

echo "pass $pass, $([ $fail = 0 ] && echo ok || echo FAILED)"
exit $fail
