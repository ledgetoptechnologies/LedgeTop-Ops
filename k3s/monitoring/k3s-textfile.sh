#!/usr/bin/env bash
# Writes this node's K3s health as ltops_* metrics for node-exporter's textfile collector, which the NAS
# Prometheus already scrapes (job k3s-nodes, :9100). Run as root every 30 s by k3s-textfile.timer.
# What has no Prometheus endpoint of its own is read here, the same way kubelet's probes reach the pods:
#   - rqlite members on this node: /readyz?noleader (member up), /readyz (leader known) and /readyz?sync
#     (applied up to the leader's commit index within 2 s: raft lag). All anonymous `ready`: no credential;
#   - Workers pods on this node: Ops and Clients /health, with the Host header from the pod's own probes
#     (Sync's /health needs Access, so it is not probed; one workerd process serves all three);
#   - the renderer pod on this node: /healthz;
#   - PVC usage: this node's kubelet volume stats (kubelet_volume_stats_*), passed through unchanged;
#   - Longhorn volumes attached to this node: size and actual size;
#   - expiry of the K3s certificates on this node.
# Each node reports only what runs on it, so every series appears once. A source that cannot be read is
# reported as ltops_k3s_read_ok{source=...} 0 (UNKNOWN), never as healthy.
set -uo pipefail
NS=${LTOPS_NAMESPACE:-ltops-staging}
NODE=${LTOPS_NODE:-$(hostname -s)}
OUT=${LTOPS_TEXTFILE:-/var/lib/node_exporter/textfile_collector/ltops_k3s.prom}
CERT_DIRS=${LTOPS_CERT_DIRS:-/var/lib/rancher/k3s/server/tls /var/lib/rancher/k3s/agent}
KUBECTL=${KUBECTL:-k3s kubectl} # word-split on purpose
CURL=${CURL:-curl}
OPENSSL=${OPENSSL:-openssl}

tmp=$(mktemp "$OUT.XXXXXX") || exit 1
trap 'rm -f "$tmp"' EXIT
m() { printf '%s\n' "$*" >> "$tmp"; }
# HTTP status of one GET, 000 if it could not be made. 3 s per call.
http() { $CURL -s -o /dev/null -m 3 -w '%{http_code}' "$@" 2>/dev/null || true; }
up() { [ "$(http "$@")" = 200 ] && echo 1 || echo 0; }

# ---- pods scheduled on this node ----
# name, app.kubernetes.io/name, pod IP, phase, readiness Host header, liveness Host header
if pods=$($KUBECTL get pods -n "$NS" --field-selector "spec.nodeName=$NODE" -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.labels.app\.kubernetes\.io/name}{"\t"}{.status.podIP}{"\t"}{.status.phase}{"\t"}{.spec.containers[0].readinessProbe.httpGet.httpHeaders[0].value}{"\t"}{.spec.containers[0].livenessProbe.httpGet.httpHeaders[0].value}{"\n"}{end}' 2>/dev/null)
then m 'ltops_k3s_read_ok{source="pods"} 1'; else m 'ltops_k3s_read_ok{source="pods"} 0'; pods=; fi
while IFS=$'\t' read -r pod app ip phase ready_host live_host; do
  [ -n "$pod" ] || continue
  running=0; [ "$phase" = Running ] && [ -n "$ip" ] && running=1
  case "$app" in
    rqlite-ops|rqlite-delivery)
      l="cluster=\"$app\",member=\"$pod\",node=\"$NODE\""
      member=0; leader=0
      [ $running = 1 ] && member=$(up "http://$ip:4001/readyz?noleader")
      [ $member = 1 ] && leader=$(up "http://$ip:4001/readyz")
      m "ltops_rqlite_member_up{$l} $member"
      m "ltops_rqlite_leader_ok{$l} $leader"
      # sync only means something with a leader: without one, leader_ok 0 already says so
      [ $leader = 1 ] && m "ltops_rqlite_sync_ok{$l} $(up "http://$ip:4001/readyz?sync&timeout=2s")" ;;
    ltds-ops-workers) # ports per B's workers.yaml: ops 8080, clients 8081
      for w in "ops 8080 $ready_host" "clients 8081 $live_host"; do
        set -- $w; v=0
        [ $running = 1 ] && [ -n "${3:-}" ] && v=$(up -H "Host: $3" "http://$ip:$2/health")
        m "ltops_worker_health_ok{worker=\"$1\",pod=\"$pod\",node=\"$NODE\"} $v"
      done ;;
    thumbnail-renderer)
      v=0; [ $running = 1 ] && v=$(up "http://$ip:8080/healthz")
      m "ltops_renderer_health_ok{pod=\"$pod\",node=\"$NODE\"} $v" ;;
  esac
done <<< "$pods"

# ---- PVC usage, from this node's kubelet ----
if vols=$($KUBECTL get --raw "/api/v1/nodes/$NODE/proxy/metrics" 2>/dev/null)
then m 'ltops_k3s_read_ok{source="kubelet"} 1'; grep -E '^kubelet_volume_stats_(used|capacity)_bytes\{' <<< "$vols" >> "$tmp"
else m 'ltops_k3s_read_ok{source="kubelet"} 0'; fi

# ---- Longhorn volumes attached to this node ----
if lh=$($KUBECTL get volumes.longhorn.io -n longhorn-system -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.currentNodeID}{"\t"}{.spec.size}{"\t"}{.status.actualSize}{"\t"}{.status.kubernetesStatus.namespace}{"\t"}{.status.kubernetesStatus.pvcName}{"\n"}{end}' 2>/dev/null)
then m 'ltops_k3s_read_ok{source="longhorn"} 1'; else m 'ltops_k3s_read_ok{source="longhorn"} 0'; lh=; fi
while IFS=$'\t' read -r vol owner size actual pvcns pvc; do
  [ -n "$vol" ] && [ "$owner" = "$NODE" ] || continue # detached volumes have no owner and do not grow
  l="volume=\"$vol\",namespace=\"$pvcns\",persistentvolumeclaim=\"$pvc\",node=\"$NODE\""
  m "ltops_longhorn_volume_size_bytes{$l} ${size:-0}"
  m "ltops_longhorn_volume_actual_size_bytes{$l} ${actual:-0}"
done <<< "$lh"

# ---- K3s certificate expiry ----
certs=1 n=0
for f in $(for d in $CERT_DIRS; do ls "$d"/*.crt 2>/dev/null; done); do
  n=$((n + 1))
  end=$($OPENSSL x509 -noout -enddate -in "$f" 2>/dev/null | cut -d= -f2-)
  if [ -n "$end" ] && t=$(date -u -d "$end" +%s 2>/dev/null); then m "ltops_cert_not_after_timestamp_seconds{path=\"$f\"} $t"; else certs=0; fi
done
[ $n -gt 0 ] || certs=0 # no certificate found is not "all fine"
m "ltops_k3s_read_ok{source=\"certs\"} $certs"

m "ltops_k3s_updated_timestamp_seconds $(date +%s)"
chmod 0644 "$tmp" && mv "$tmp" "$OUT" # atomic: node-exporter never reads a half-written file
