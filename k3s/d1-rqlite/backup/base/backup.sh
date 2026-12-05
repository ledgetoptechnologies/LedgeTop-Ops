#!/bin/sh
# One rqlite backup: a consistent SQLite copy (GET /db/backup, served by the leader) -> gzip -> sha256 ->
# $DEST/$DB/, then retention, then the last-success metric. Runs in the CronJob (busybox in A's rqlite image).
#   DB=ops MEMBERS="http://rqlite-ops-0.rqlite-ops:4001 ..." RQ_USER=backup RQ_PASSWORD=... DEST=/nas sh backup.sh
# Files: <UTC stamp>.<ISO week>.sqlite.gz and .sha256 (sha256sum -c format). Retention keeps the newest backup of
# each of the KEEP_DAYS (7) newest days and of each of the KEEP_WEEKS (4) newest ISO weeks; nothing else.
# PRUNE_ONLY=1 runs only the retention (tests). Exits non-zero, keeping every older backup, on any failure.
set -eu
set -o pipefail
db=${DB:?DB}
dir=${DEST:?DEST}/$db
keep_days=${KEEP_DAYS:-7}
keep_weeks=${KEEP_WEEKS:-4}
log() { echo "{\"db\":\"$db\",$1}"; }

prune() {
  # Newest first. Field 1 is the day (YYYY-MM-DD), field 2 the ISO week. Names that do not match are left alone.
  ls "$dir" | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{4}Z\.[0-9]{4}-W[0-9]{2}\.sqlite\.gz$' | sort -r |
    awk -v kd="$keep_days" -v kw="$keep_weeks" '{
      day = substr($0, 1, 10); split($0, p, "."); week = p[2]; keep = 0
      if (!(day in d) && nd < kd) { d[day] = 1; nd++; keep = 1 }
      if (!(week in w) && nw < kw) { w[week] = 1; nw++; keep = 1 }
      if (!keep) print
    }' | while read -r old; do
      rm -f "$dir/$old" "$dir/$old.sha256"
      log "\"pruned\":\"$old\""
    done
}

mkdir -p "$dir"
if [ "${PRUNE_ONLY:-}" = 1 ]; then prune; exit 0; fi

start=$(date -u +%s)
name="$(date -u -d "@$start" +%Y-%m-%dT%H%MZ).$(date -u -d "@$start" +%G-W%V).sqlite.gz"
tmp="$dir/.partial-$name"
trap 'rm -f "$tmp"' EXIT
ok=""
for m in $MEMBERS; do  # any member: rqlite serves the backup from the leader
  host=${m#http://}
  if wget -q -T 120 -O - "http://$RQ_USER:$RQ_PASSWORD@$host/db/backup" | gzip -c > "$tmp"; then ok=$host; break; fi
  log "\"member_failed\":\"$host\""
done
[ -n "$ok" ] || { log '"ok":false,"error":"no member returned a backup"'; exit 1; }
gzip -t "$tmp"
# A SQLite file starts with this 16-byte header; an error page or an empty body does not.
[ "$(gzip -dc "$tmp" | head -c 15)" = "SQLite format 3" ] || { log '"ok":false,"error":"not a SQLite file"'; exit 1; }
raw=$(gzip -dc "$tmp" | wc -c)
sha=$(sha256sum "$tmp" | cut -d' ' -f1)
sync
mv "$tmp" "$dir/$name"
printf '%s  %s\n' "$sha" "$name" > "$dir/.partial-$name.sha256" && mv "$dir/.partial-$name.sha256" "$dir/$name.sha256"
prune
end=$(date -u +%s)
# For C's alert, besides kube-state-metrics' kube_cronjob_status_last_successful_time.
cat > "$dir/.partial-metrics" <<EOF
# HELP ltops_rqlite_backup_last_success_timestamp_seconds Unix time of the last backup that reached the NAS.
# TYPE ltops_rqlite_backup_last_success_timestamp_seconds gauge
ltops_rqlite_backup_last_success_timestamp_seconds{db="$db"} $end
# HELP ltops_rqlite_backup_last_size_bytes Uncompressed size of that backup.
# TYPE ltops_rqlite_backup_last_size_bytes gauge
ltops_rqlite_backup_last_size_bytes{db="$db"} $raw
EOF
mv "$dir/.partial-metrics" "$dir/last-success.prom"
log "\"ok\":true,\"file\":\"$name\",\"sha256\":\"$sha\",\"bytes\":$raw,\"member\":\"$ok\",\"seconds\":$((end - start))"
