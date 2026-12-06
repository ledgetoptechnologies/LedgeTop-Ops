#!/bin/sh
# Regression checks for backup.sh publication and retention, inside A's image (busybox), no network:
#   docker run --rm --pull never --network none --user 1000:1000 -v <backup/base>:/t:ro --entrypoint sh <image> /t/test-backup.sh
# wget and date are stubbed; mv is stubbed only to inject a failed publish. Prints "ok" or stops at the first failure.
set -eu
W=$(mktemp -d); B=$W/bin; mkdir "$B"
printf '#!/bin/sh\ncat "$MOCK_SQLITE"\n' > "$B/wget"
printf '#!/bin/sh\n[ "$*" = "-u +%%s" ] && [ -n "${FAKE_NOW:-}" ] && { echo "$FAKE_NOW"; exit 0; }\nexec /bin/date "$@"\n' > "$B/date"
printf '#!/bin/sh\n[ "${FAIL_PUBLISH:-}" = 1 ] && [ "$1" = -T ] && exit 1\nexec /bin/mv "$@"\n' > "$B/mv"
chmod +x "$B"/*
printf 'SQLite format 3\000old' > "$W/a.sqlite"; printf 'SQLite format 3\000new' > "$W/b.sqlite"
run() { env PATH="$B:$PATH" DB=ops DEST="$W/store" MEMBERS=http://m.invalid:4001 RQ_USER=u RQ_PASSWORD=p "$@" sh /t/backup.sh; }
fail() { echo "FAIL: $*"; exit 1; }
D=$W/store/ops
day1=1764979200  # 2025-12-06T0000Z, ISO week 2025-W49
n1=2025-12-06T0000Z.2025-W49

# 1. A run publishes one directory holding a verified pair.
run MOCK_SQLITE="$W/a.sqlite" FAKE_NOW=$day1 >/dev/null || fail "first run"
(cd "$D/$n1" && sha256sum -c -s "$n1.sqlite.gz.sha256") || fail "first pair does not verify"
before=$(cat "$D/$n1/$n1.sqlite.gz.sha256")

# 2. A same-minute retry refuses, and the published pair is untouched.
run MOCK_SQLITE="$W/b.sqlite" FAKE_NOW=$((day1 + 30)) >/dev/null && fail "same-minute retry was accepted"
[ "$(cat "$D/$n1/$n1.sqlite.gz.sha256")" = "$before" ] || fail "same-minute retry changed the checksum"
(cd "$D/$n1" && sha256sum -c -s "$n1.sqlite.gz.sha256") || fail "same-minute retry spoiled the pair"

# 3. A failed publish leaves nothing of its own and keeps the old pair.
run MOCK_SQLITE="$W/b.sqlite" FAKE_NOW=$((day1 + 3600)) FAIL_PUBLISH=1 >/dev/null && fail "failed publish exited 0"
[ "$(ls -A "$D")" = "$n1" ] || fail "failed publish left: $(ls -A "$D")"

# 4. Retention ranks published pairs only: another run's newer partial and unrelated files never displace
#    or join the newest complete pair. KEEP 1 day / 1 week.
mkdir "$D/.partial-2025-12-07T0000Z.2025-W49.abcdef"; printf x > "$D/.partial-2025-12-07T0000Z.2025-W49.abcdef/data"
printf keep > "$D/foreign.keep"; printf old > "$D/2025-12-05T0000Z.2025-W49.sqlite.gz"  # flat-layout leftover
run PRUNE_ONLY=1 KEEP_DAYS=1 KEEP_WEEKS=1 >/dev/null || fail "prune"
[ -d "$D/$n1" ] && [ -d "$D/.partial-2025-12-07T0000Z.2025-W49.abcdef" ] && [ -f "$D/foreign.keep" ] &&
  [ -f "$D/2025-12-05T0000Z.2025-W49.sqlite.gz" ] || fail "prune removed the newest pair or a file it does not own"

# 5. A newer complete pair displaces the older one under KEEP 1/1; the partial and the unrelated files stay.
n2=2025-12-07T0000Z.2025-W49
run MOCK_SQLITE="$W/b.sqlite" FAKE_NOW=$((day1 + 86400)) KEEP_DAYS=1 KEEP_WEEKS=1 >/dev/null || fail "second day"
[ ! -e "$D/$n1" ] && [ -d "$D/$n2" ] && [ -f "$D/foreign.keep" ] &&
  [ -d "$D/.partial-2025-12-07T0000Z.2025-W49.abcdef" ] || fail "retention after a newer pair: $(ls -A "$D")"

# 6. Invalid generations with final names (Hermes 4b5e probe): a newer EMPTY directory and a newer pair whose
#    checksum does not verify are never ranked, so they neither displace the valid pair nor get deleted.
e=2025-12-08T0000Z.2025-W50; b=2025-12-09T0000Z.2025-W50
mkdir "$D/$e" "$D/$b"
printf 'SQLite format 3\000bad' | gzip -c > "$D/$b/$b.sqlite.gz"
printf '%064d  %s\n' 0 "$b.sqlite.gz" > "$D/$b/$b.sqlite.gz.sha256"
run PRUNE_ONLY=1 KEEP_DAYS=1 KEEP_WEEKS=1 >/dev/null 2>&1 || fail "prune with invalid generations"
[ -d "$D/$n2" ] && (cd "$D/$n2" && sha256sum -c -s "$n2.sqlite.gz.sha256") && [ -d "$D/$e" ] && [ -d "$D/$b" ] ||
  fail "an invalid newer generation displaced the valid one or was deleted: $(ls -A "$D")"

# 7. Linked generations (Hermes d2e4 probe): a newer generation whose gzip is a symlink to the valid pair's gzip
#    (same checksum), and a newer generation that is itself a symlink to it, are never ranked: the valid pair
#    they point at is kept and stays readable.
l=2025-12-10T0000Z.2025-W50; s=2025-12-11T0000Z.2025-W50
mkdir "$D/$l"; ln -s "../$n2/$n2.sqlite.gz" "$D/$l/$l.sqlite.gz"
printf '%s  %s\n' "$(cut -d' ' -f1 "$D/$n2/$n2.sqlite.gz.sha256")" "$l.sqlite.gz" > "$D/$l/$l.sqlite.gz.sha256"
(cd "$D/$l" && sha256sum -c -s "$l.sqlite.gz.sha256") || fail "fixture: the linked pair should verify by itself"
ln -s "$n2" "$D/$s"
run PRUNE_ONLY=1 KEEP_DAYS=1 KEEP_WEEKS=1 >/dev/null 2>&1 || fail "prune with linked generations"
[ -d "$D/$n2" ] && [ ! -L "$D/$n2" ] && (cd "$D/$n2" && sha256sum -c -s "$n2.sqlite.gz.sha256") &&
  [ -e "$D/$l/$l.sqlite.gz" ] && [ -L "$D/$s" ] || fail "a linked generation evicted its backing pair: $(ls -A "$D")"

# 8. A checksum file with an extra record (Hermes 4e93 probe): the same valid line twice. sha256sum -c would pass
#    it; it is not exactly one record, so it is never ranked and the valid pair stays.
x=2025-12-12T0000Z.2025-W50
mkdir "$D/$x"; cp "$D/$n2/$n2.sqlite.gz" "$D/$x/$x.sqlite.gz"
r="$(cut -d' ' -f1 "$D/$n2/$n2.sqlite.gz.sha256")  $x.sqlite.gz"; printf '%s\n%s\n' "$r" "$r" > "$D/$x/$x.sqlite.gz.sha256"
(cd "$D/$x" && sha256sum -c -s "$x.sqlite.gz.sha256") || fail "fixture: the doubled record should pass sha256sum -c"
run PRUNE_ONLY=1 KEEP_DAYS=1 KEEP_WEEKS=1 >/dev/null 2>&1 || fail "prune with an extra checksum record"
[ -d "$D/$n2" ] && (cd "$D/$n2" && sha256sum -c -s "$n2.sqlite.gz.sha256") && [ -d "$D/$x" ] ||
  fail "a generation with an extra checksum record evicted the valid pair: $(ls -A "$D")"

# 9. A gzip whose hash cannot be read (Hermes 032b probe: sha256sum fails) next to a sidecar with an empty digest
#    is invalid: it is never ranked, and the valid pair stays.
y=2025-12-13T0000Z.2025-W50; S=$W/sbin; mkdir "$S"; real=$(command -v sha256sum)
printf '#!/bin/sh\nt=$(mktemp); cat > "$t"; if grep -qx unreadable-new "$t"; then rm -f "$t"; exit 1; fi\n%s < "$t"; rc=$?; rm -f "$t"; exit $rc\n' "$real" > "$S/sha256sum"
chmod +x "$S/sha256sum"
mkdir "$D/$y"; printf unreadable-new > "$D/$y/$y.sqlite.gz"; printf '  %s\n' "$y.sqlite.gz" > "$D/$y/$y.sqlite.gz.sha256"
env PATH="$S:$B:$PATH" DB=ops DEST="$W/store" PRUNE_ONLY=1 KEEP_DAYS=1 KEEP_WEEKS=1 sh /t/backup.sh >/dev/null 2>&1 ||
  fail "prune with an unreadable hash"
[ -d "$D/$n2" ] && (cd "$D/$n2" && sha256sum -c -s "$n2.sqlite.gz.sha256") && [ -d "$D/$y" ] ||
  fail "a generation whose hash could not be read evicted the valid pair: $(ls -A "$D")"
rm -rf "$W"
echo ok
