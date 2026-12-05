#!/usr/bin/env bash
# Writes this node's K3s health as ltops_* metrics for node-exporter's textfile collector, which the NAS
# Prometheus already scrapes (job k3s-nodes, :9100). Run as root every 30 s by k3s-textfile.timer.
# What has no Prometheus endpoint of its own is read here, the same way kubelet's probes reach the pods.
# Each metric claims only what its probe measured:
#   - rqlite members on this node (rqlite 10.6.6, anonymous `ready` permission, no credential):
#       ltops_rqlite_readyz_noleader_ok  /readyz?noleader: the member's HTTP service answers ready, leader
#                                        check skipped. It does not prove the member is still a Raft voter.
#       ltops_rqlite_readyz_ok           /readyz: composite readiness (leader contact, store), probed only
#                                        when noleader is 1. A 0 is not proof that no leader exists.
#       ltops_rqlite_readyz_sync_ok      /readyz?sync&timeout=2s: also waits until the local Raft commit index
#                                        reaches the last leader commit index it saw (not SQLite apply).
#                                        Probed only when /readyz is 1. A 0 is any sync-readiness failure.
#   - Workers pods: ltops_worker_health_ok, Ops and Clients /health with the Host header from the pod's own
#     probes (Sync's /health needs Access, so it is not probed; one workerd process serves all three);
#   - renderer pods (app.kubernetes.io/name=ltds-thumbnail-renderer, PR #900): ltops_renderer_health_ok, /healthz;
#   - PVC usage: this node's kubelet volume stats, complete used/capacity pairs only;
#   - Longhorn volumes attached to this node: size and actual size, complete rows only;
#   - expiry of the K3s certificates on this node: server/tls with its subdirectories, agent top level only.
# Probe values: 1 = HTTP 200; 0 = another HTTP status, or the pod is not Running; -1 = UNKNOWN (curl failed,
# timed out or the transfer was incomplete, or the probe's Host header is missing). Never 1 without a
# complete 200.
# ltops_k3s_read_ok{source} is 1 only when that source was read completely and every row was valid. On 0,
# the valid rows are still written, and the source's state is partly UNKNOWN.
set -uo pipefail
NS=${LTOPS_NAMESPACE:-ltops-staging}
NODE=${LTOPS_NODE:-$(hostname -s)}
OUT=${LTOPS_TEXTFILE:-/var/lib/node_exporter/textfile_collector/ltops_k3s.prom}
CERT_DIRS=${LTOPS_CERT_DIRS:-/var/lib/rancher/k3s/server/tls}  # walked recursively (server/tls/etcd ...)
CERT_TOP_DIRS=${LTOPS_CERT_TOP_DIRS:-/var/lib/rancher/k3s/agent} # top level only: below are containerd image snapshots
KUBECTL=${KUBECTL:-k3s kubectl} # word-split on purpose
CURL=${CURL:-curl}
OPENSSL=${OPENSSL:-openssl}

tmp=$(mktemp "$OUT.XXXXXX") || exit 1
trap 'rm -f "$tmp"' EXIT
m() { printf '%s\n' "$*" >> "$tmp"; }
# One GET, 3 s: 1 for a complete 200, 0 for another complete HTTP status, -1 when curl itself failed.
probe() {
  local code rc
  code=$($CURL -s -o /dev/null -m 3 -w '%{http_code}' "$@" 2>/dev/null); rc=$?
  if [ $rc -ne 0 ] || ! [[ $code =~ ^[1-5][0-9][0-9]$ ]]; then echo -1
  elif [ "$code" = 200 ]; then echo 1; else echo 0; fi
}

# ---- pods scheduled on this node ----
# name, app.kubernetes.io/name, pod IP, phase, readiness Host header, liveness Host header
if pods=$($KUBECTL get pods -n "$NS" --field-selector "spec.nodeName=$NODE" -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.labels.app\.kubernetes\.io/name}{"\t"}{.status.podIP}{"\t"}{.status.phase}{"\t"}{.spec.containers[0].readinessProbe.httpGet.httpHeaders[0].value}{"\t"}{.spec.containers[0].livenessProbe.httpGet.httpHeaders[0].value}{"\n"}{end}' 2>/dev/null)
then m 'ltops_k3s_read_ok{source="pods"} 1'; else m 'ltops_k3s_read_ok{source="pods"} 0'; pods=; fi
# awk keeps empty tab-separated fields (bash `read` with IFS=tab would merge them and shift the columns)
while IFS='|' read -r pod app ip phase ready_host live_host; do
  [ -n "$pod" ] || continue
  running=0; [ "$phase" = Running ] && [ -n "$ip" ] && running=1
  case "$app" in
    rqlite-ops|rqlite-delivery)
      l="cluster=\"$app\",member=\"$pod\",node=\"$NODE\""
      noleader=0; [ $running = 1 ] && noleader=$(probe "http://$ip:4001/readyz?noleader")
      m "ltops_rqlite_readyz_noleader_ok{$l} $noleader"
      if [ "$noleader" = 1 ]; then
        ready=$(probe "http://$ip:4001/readyz"); m "ltops_rqlite_readyz_ok{$l} $ready"
        [ "$ready" = 1 ] && m "ltops_rqlite_readyz_sync_ok{$l} $(probe "http://$ip:4001/readyz?sync&timeout=2s")"
      fi ;;
    ltds-ops-workers) # ports per B's workers.yaml: ops 8080, clients 8081
      for w in "ops 8080 $ready_host" "clients 8081 $live_host"; do
        set -- $w; v=0
        if [ $running = 1 ]; then v=-1; [ -n "${3:-}" ] && v=$(probe -H "Host: $3" "http://$ip:$2/health"); fi
        m "ltops_worker_health_ok{worker=\"$1\",pod=\"$pod\",node=\"$NODE\"} $v"
      done ;;
    ltds-thumbnail-renderer)
      v=0; [ $running = 1 ] && v=$(probe "http://$ip:8080/healthz")
      m "ltops_renderer_health_ok{pod=\"$pod\",node=\"$NODE\"} $v" ;;
  esac
done < <(awk -F'\t' 'NF { print $1 "|" $2 "|" $3 "|" $4 "|" $5 "|" $6 }' <<< "$pods")

# ---- PVC usage, from this node's kubelet: complete, numeric used/capacity pairs only ----
pvc_pairs() {
  awk '
    /^kubelet_volume_stats_(used|capacity)_bytes\{/ {
      b = index($0, "{"); e = index($0, "} ")
      if (!e) { bad = 1; next }
      name = substr($0, 1, b - 1); lab = substr($0, b, e - b + 1); v = substr($0, e + 2)
      if (v !~ /^[0-9]+(\.[0-9]+)?([eE][+]?[0-9]+)?$/) { bad = 1; next }
      val[name, lab] = v; seen[lab] = 1
    }
    END {
      u = "kubelet_volume_stats_used_bytes"; c = "kubelet_volume_stats_capacity_bytes"
      for (l in seen) {
        if (((u, l) in val) && ((c, l) in val) && val[c, l] + 0 > 0) {
          print u l " " val[u, l]; print c l " " val[c, l]
        } else bad = 1
      }
      exit bad
    }'
}
if vols=$($KUBECTL get --raw "/api/v1/nodes/$NODE/proxy/metrics" 2>/dev/null) && pairs=$(pvc_pairs <<< "$vols")
then ok=1; else ok=0; fi
[ -n "${pairs:-}" ] && m "$pairs"
m "ltops_k3s_read_ok{source=\"kubelet\"} $ok"

# ---- Longhorn volumes attached to this node: complete rows only ----
lh_rows() {
  awk -F'\t' -v node="$NODE" '
    NF == 0 { next }
    NF != 6 { bad = 1; next }
    $2 != node { next } # detached volumes (no owner) do not grow; other nodes report their own
    $1 == "" || $3 !~ /^[0-9]+$/ || $3 + 0 == 0 || $4 !~ /^[0-9]+$/ || $5 == "" || $6 == "" { bad = 1; next }
    {
      l = "{volume=\"" $1 "\",namespace=\"" $5 "\",persistentvolumeclaim=\"" $6 "\",node=\"" node "\"}"
      print "ltops_longhorn_volume_size_bytes" l " " $3; print "ltops_longhorn_volume_actual_size_bytes" l " " $4
    }
    END { exit bad }'
}
if lh=$($KUBECTL get volumes.longhorn.io -n longhorn-system -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.currentNodeID}{"\t"}{.spec.size}{"\t"}{.status.actualSize}{"\t"}{.status.kubernetesStatus.namespace}{"\t"}{.status.kubernetesStatus.pvcName}{"\n"}{end}' 2>/dev/null) \
  && rows=$(lh_rows <<< "$lh")
then ok=1; else ok=0; fi
[ -n "${rows:-}" ] && m "$rows"
m "ltops_k3s_read_ok{source=\"longhorn\"} $ok"

# ---- K3s certificate expiry ----
# LTOPS_CERT_DIRS roots are walked recursively (server/tls and its etcd, temporary-certs ... subdirectories).
# LTOPS_CERT_TOP_DIRS roots are read at their top level only: K3s keeps its agent certificates directly in
# agent/, and agent/containerd holds image snapshots whose CA bundles are not this node's certificates
# (staging canary on 282c: 156 image certs, two of them unparseable legacy placeholders).
# Every configured root is required and followed if it is a symlink (find -H; nested links are not). A missing
# root or a failed find (e.g. an unreadable subtree) makes the read partial (certs 0) while the certificates
# that were found are still reported. A node without one of the default roots (an agent-only node has no
# server/tls) must set LTOPS_CERT_DIRS or LTOPS_CERT_TOP_DIRS in its unit.
certs=1 n=0
list=$(mktemp) || exit 1
trap 'rm -f "$tmp" "$list"' EXIT
for spec in $(for d in $CERT_DIRS; do echo "r:$d"; done; for d in $CERT_TOP_DIRS; do echo "1:$d"; done); do
  d=${spec#?:}; depth=(); [ "${spec%%:*}" = 1 ] && depth=(-maxdepth 1)
  if [ -d "$d" ]; then find -H "$d" "${depth[@]}" -type f -name '*.crt' -print0 >> "$list" 2>/dev/null || certs=0; else certs=0; fi
done
# Prometheus label value escaping: backslash, double quote, newline
esc() { local s=${1//\\/\\\\}; s=${s//\"/\\\"}; printf '%s' "${s//$'\n'/\\n}"; }
while IFS= read -r -d '' f; do # NUL-separated: any legal file name stays one path
  n=$((n + 1))
  if out=$($OPENSSL x509 -noout -enddate -in "$f" 2>/dev/null) && [[ $out == notAfter=* ]] \
    && t=$(date -u -d "${out#notAfter=}" +%s 2>/dev/null) && [[ $t =~ ^[0-9]+$ ]]
  then m "ltops_cert_not_after_timestamp_seconds{path=\"$(esc "$f")\"} $t"; else certs=0; fi
done < "$list"
[ $n -gt 0 ] || certs=0 # no certificate found is not "all fine"
m "ltops_k3s_read_ok{source=\"certs\"} $certs"

m "ltops_k3s_updated_timestamp_seconds $(date +%s)"
chmod 0644 "$tmp" && mv "$tmp" "$OUT" # atomic: node-exporter never reads a half-written file
