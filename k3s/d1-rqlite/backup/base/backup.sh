#!/bin/sh
# One rqlite backup: a consistent SQLite copy (GET /db/backup, served by the leader) -> gzip -> sha256 ->
# $DEST/$DB/, then retention, then the metrics in $DEST/metrics/ (a node-exporter textfile directory).
# Runs in the CronJob (busybox in A's rqlite image).
#   DB=ops MEMBERS="http://rqlite-ops-0.rqlite-ops:4001 ..." RQ_USER=backup RQ_PASSWORD=... DEST=/nas sh backup.sh
# Each backup is one directory <UTC stamp>.<ISO week>/ holding <same>.sqlite.gz and <same>.sqlite.gz.sha256
# (sha256sum -c format). Both are written and verified in a private .partial-* directory, then published by one
# rename, so a published directory is always a complete, verified pair. An existing name is never replaced.
# Retention ranks only VALID generations: a real directory (not a link) with the final name holding exactly its
# .sqlite.gz and a .sha256, both plain files (not links, FIFOs, ...), the .sha256 being exactly one record:
# that file's digest and its literal name, nothing else. It keeps the newest of each of the KEEP_DAYS (7) newest days and of
# each of the KEEP_WEEKS (4) newest ISO weeks, and deletes only older valid ones. Anything else (an empty or
# damaged directory, another run's .partial-*, unrelated files) is never ranked or deleted.
# PRUNE_ONLY=1 runs only the retention (tests).
# Exits non-zero on any failure, removing only what this run created.
set -eu
set -o pipefail
db=${DB:?DB}
dir=${DEST:?DEST}/$db
keep_days=${KEEP_DAYS:-7}
keep_weeks=${KEEP_WEEKS:-4}
log() { echo "{\"db\":\"$db\",$1}"; }
metric_dir=$DEST/metrics
backup="$db-rqlite"  # C's label value: ops-rqlite, delivery-rqlite
metric() {  # metric <file> <text>: atomic within the directory, as the textfile collector needs
  printf '%s\n' "$2" > "$metric_dir/.partial-$1" && mv "$metric_dir/.partial-$1" "$metric_dir/$1"
}

valid() {  # valid <name>: the generation holds exactly its pair, and the checksum file is exactly its one record
  local g="$dir/$1" f="$1.sqlite.gz" h
  # Links and non-regular files are refused before anything is read: a linked gzip would verify against
  # another generation's data, and that generation could then be pruned under it.
  [ -d "$g" ] && [ ! -L "$g" ] && [ -f "$g/$f" ] && [ ! -L "$g/$f" ] && [ -f "$g/$f.sha256" ] && [ ! -L "$g/$f.sha256" ] &&
    [ "$(ls -A "$g" | sort | tr '\n' ' ')" = "$f $f.sha256 " ] || return 1
  h=$(sha256sum < "$g/$f") || return 1  # a failed read is invalid, never an empty digest
  h=${h%% *}
  [ ${#h} -eq 64 ] && [ -n "${h##*[!0-9a-f]*}" ] || return 1
  printf '%s  %s\n' "$h" "$f" | cmp -s - "$g/$f.sha256"
}

prune() {
  # Valid generations only, newest first. Field 1 is the day (YYYY-MM-DD), field 2 the ISO week.
  for p in "$dir"/*; do if [ -d "$p" ]; then basename "$p"; fi; done |
    { grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{4}Z\.[0-9]{4}-W[0-9]{2}$' || true; } |
    while read -r g; do if valid "$g"; then echo "$g"; else log "\"skipped_invalid\":\"$g\"" >&2; fi; done | sort -r |
    awk -v kd="$keep_days" -v kw="$keep_weeks" '{
      day = substr($0, 1, 10); split($0, p, "."); week = p[2]; keep = 0
      if (!(day in d) && nd < kd) { d[day] = 1; nd++; keep = 1 }
      if (!(week in w) && nw < kw) { w[week] = 1; nw++; keep = 1 }
      if (!keep) print
    }' | while read -r old; do
      rm -rf "${dir:?}/$old"
      log "\"pruned\":\"$old\""
    done
}

mkdir -p "$dir" "$metric_dir"
if [ "${PRUNE_ONLY:-}" = 1 ]; then prune; exit 0; fi

start=$(date -u +%s)
metric "$backup-attempt.prom" "# HELP ltops_backup_last_attempt_timestamp_seconds Unix time the last backup run started.
# TYPE ltops_backup_last_attempt_timestamp_seconds gauge
ltops_backup_last_attempt_timestamp_seconds{backup=\"$backup\"} $start"
name="$(date -u -d "@$start" +%Y-%m-%dT%H%MZ).$(date -u -d "@$start" +%G-W%V)"
file=$name.sqlite.gz
if [ -e "$dir/$name" ]; then  # fail closed: never replace a published backup (e.g. a same-minute retry)
  log "\"ok\":false,\"error\":\"$name exists; not replacing it\""; exit 1
fi
stage=$(mktemp -d "$dir/.partial-$name.XXXXXX")  # this run's own, unique
trap 'rm -rf "$stage"' EXIT
ok=""
for m in $MEMBERS; do  # any member: rqlite serves the backup from the leader
  host=${m#http://}
  if wget -q -T 120 -O - "http://$RQ_USER:$RQ_PASSWORD@$host/db/backup" | gzip -c > "$stage/$file"; then ok=$host; break; fi
  log "\"member_failed\":\"$host\""
done
[ -n "$ok" ] || { log '"ok":false,"error":"no member returned a backup"'; exit 1; }
gzip -t "$stage/$file"
# A SQLite file starts with this 16-byte header; an error page or an empty body does not.
[ "$(gzip -dc "$stage/$file" | head -c 15)" = "SQLite format 3" ] || { log '"ok":false,"error":"not a SQLite file"'; exit 1; }
raw=$(gzip -dc "$stage/$file" | wc -c)
sha=$(sha256sum "$stage/$file" | cut -d' ' -f1)
printf '%s  %s\n' "$sha" "$file" > "$stage/$file.sha256"
(cd "$stage" && sha256sum -c -s "$file.sha256") || { log '"ok":false,"error":"checksum does not verify"'; exit 1; }
sync
mv -T "$stage" "$dir/$name"  # the pair appears at once; -T: never into an existing non-empty directory
trap - EXIT
prune
end=$(date -u +%s)
# For C's alert (written only here, after a verified copy): an old value means no recent success.
metric "$backup.prom" "# HELP ltops_backup_last_success_timestamp_seconds Unix time of the last verified backup on the NAS.
# TYPE ltops_backup_last_success_timestamp_seconds gauge
ltops_backup_last_success_timestamp_seconds{backup=\"$backup\"} $end
# HELP ltops_backup_last_size_bytes Uncompressed size of that backup.
# TYPE ltops_backup_last_size_bytes gauge
ltops_backup_last_size_bytes{backup=\"$backup\"} $raw"
log "\"ok\":true,\"backup\":\"$name\",\"sha256\":\"$sha\",\"bytes\":$raw,\"member\":\"$ok\",\"seconds\":$((end - start))"
