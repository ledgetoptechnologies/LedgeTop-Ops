#!/usr/bin/env bash
# Offline self-check of k3s-textfile.sh: fake kubectl, curl and openssl; nothing touches a cluster.
# Usage: bash k3s/monitoring/k3s-textfile.test.sh
set -u
here=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
mkdir -p "$t/bin" "$t/tls"; : > "$t/tls/serving.crt"
fail=0; pass=0
check() { if grep -qxF -- "$2" "$t/out.prom"; then pass=$((pass + 1)); else echo "FAIL $1: missing line: $2"; fail=1; fi; }
absent() { if grep -q -- "$2" "$t/out.prom"; then echo "FAIL $1: unexpected: $2"; fail=1; else pass=$((pass + 1)); fi; }

# kubectl: pods on prod1, kubelet metrics, Longhorn volumes; FAIL_<source>=1 makes that read fail
cat > "$t/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"get pods"*) [ -z "${FAIL_PODS:-}" ] || exit 1
    printf 'rqlite-ops-0\trqlite-ops\t10.42.0.10\tRunning\t\t\n'
    printf 'rqlite-delivery-1\trqlite-delivery\t10.42.0.11\tRunning\t\t\n'
    printf 'rqlite-delivery-2\trqlite-delivery\t\tPending\t\t\n'
    printf 'ltds-ops-workers-abc\tltds-ops-workers\t10.42.0.12\tRunning\tops.example.invalid\tdelivery.example.invalid\n'
    printf 'thumbnail-renderer-x\tthumbnail-renderer\t10.42.0.13\tRunning\t\t\n' ;;
  *"get --raw"*) [ -z "${FAIL_KUBELET:-}" ] || exit 1
    echo '# HELP kubelet_volume_stats_used_bytes x'
    echo 'kubelet_volume_stats_used_bytes{namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0"} 900'
    echo 'kubelet_volume_stats_capacity_bytes{namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0"} 1000'
    echo 'kubelet_running_pods 5' ;;
  *volumes.longhorn.io*)
    printf 'pvc-1\tprod1\t1073741824\t900000000\tltops-staging\tdata-rqlite-ops-0\n'
    printf 'pvc-2\tprod2\t1073741824\t1\tltops-staging\tdata-rqlite-ops-1\n'
    printf 'pvc-3\t\t1073741824\t0\t\t\n' ;;
  *) exit 1 ;;
esac
EOF
# curl: the status code for a URL (and Host header) from the CODES table; anything else fails (000)
cat > "$t/bin/curl" <<'EOF'
#!/usr/bin/env bash
host=; url=
while [ $# -gt 0 ]; do case "$1" in -H) host=$2; shift 2 ;; -o|-m|-w) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done
code=$(awk -v k="$url|$host" '{ c = $NF; sub(/ [^ ]+$/, "") } $0 == k { print c }' "$CODES") # key may hold spaces
printf '%s' "${code:-000}"; [ -n "$code" ]
EOF
printf '#!/usr/bin/env bash\necho "notAfter=Jan  2 03:04:05 2027 GMT"\n' > "$t/bin/openssl"
chmod +x "$t/bin/"*

run() {
  KUBECTL="$t/bin/kubectl" CURL="$t/bin/curl" OPENSSL="$t/bin/openssl" CODES="$t/codes" \
    LTOPS_NODE=prod1 LTOPS_TEXTFILE="$t/out.prom" LTOPS_CERT_DIRS="$t/tls" bash "$here/k3s-textfile.sh"
}

# 1. ops-0: up, leader, in sync. delivery-1: up, no leader. delivery-2: pending. Ops healthy, Clients 503.
cat > "$t/codes" <<'EOF'
http://10.42.0.10:4001/readyz?noleader| 200
http://10.42.0.10:4001/readyz| 200
http://10.42.0.10:4001/readyz?sync&timeout=2s| 200
http://10.42.0.11:4001/readyz?noleader| 200
http://10.42.0.11:4001/readyz| 503
http://10.42.0.12:8080/health|Host: ops.example.invalid 200
http://10.42.0.12:8081/health|Host: delivery.example.invalid 503
http://10.42.0.13:8080/healthz| 200
EOF
run || { echo "FAIL writer exited non-zero"; fail=1; }
check rqlite 'ltops_rqlite_member_up{cluster="rqlite-ops",member="rqlite-ops-0",node="prod1"} 1'
check rqlite 'ltops_rqlite_leader_ok{cluster="rqlite-ops",member="rqlite-ops-0",node="prod1"} 1'
check rqlite 'ltops_rqlite_sync_ok{cluster="rqlite-ops",member="rqlite-ops-0",node="prod1"} 1'
check rqlite 'ltops_rqlite_member_up{cluster="rqlite-delivery",member="rqlite-delivery-1",node="prod1"} 1'
check rqlite 'ltops_rqlite_leader_ok{cluster="rqlite-delivery",member="rqlite-delivery-1",node="prod1"} 0'
absent rqlite 'sync_ok{cluster="rqlite-delivery",member="rqlite-delivery-1"'
check rqlite 'ltops_rqlite_member_up{cluster="rqlite-delivery",member="rqlite-delivery-2",node="prod1"} 0'
check workers 'ltops_worker_health_ok{worker="ops",pod="ltds-ops-workers-abc",node="prod1"} 1'
check workers 'ltops_worker_health_ok{worker="clients",pod="ltds-ops-workers-abc",node="prod1"} 0'
check renderer 'ltops_renderer_health_ok{pod="thumbnail-renderer-x",node="prod1"} 1'
check kubelet 'kubelet_volume_stats_used_bytes{namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0"} 900'
absent kubelet 'kubelet_running_pods'
absent kubelet '# HELP'
check longhorn 'ltops_longhorn_volume_actual_size_bytes{volume="pvc-1",namespace="ltops-staging",persistentvolumeclaim="data-rqlite-ops-0",node="prod1"} 900000000'
absent longhorn 'volume="pvc-2"' # attached to prod2: prod2 reports it
absent longhorn 'volume="pvc-3"' # detached
check certs "ltops_cert_not_after_timestamp_seconds{path=\"$t/tls/serving.crt\"} 1798859045"
for s in pods kubelet longhorn certs; do check read_ok "ltops_k3s_read_ok{source=\"$s\"} 1"; done
grep -q '^ltops_k3s_updated_timestamp_seconds [0-9]\+$' "$t/out.prom" && pass=$((pass + 1)) || { echo "FAIL timestamp"; fail=1; }
# every line is valid exposition text: name{labels} value
if grep -v -E '^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})? -?[0-9.e+]+$' "$t/out.prom"; then echo "FAIL malformed lines above"; fail=1; else pass=$((pass + 1)); fi

# 2. Unknown is visible: the API is down, curl answers nothing, no certificate files.
: > "$t/codes"; rm -f "$t/tls/serving.crt"
FAIL_PODS=1 FAIL_KUBELET=1 run
check unknown 'ltops_k3s_read_ok{source="pods"} 0'
check unknown 'ltops_k3s_read_ok{source="kubelet"} 0'
check unknown 'ltops_k3s_read_ok{source="certs"} 0'
absent unknown 'ltops_rqlite_'

echo "pass $pass, $([ $fail = 0 ] && echo ok || echo FAILED)"
exit $fail
