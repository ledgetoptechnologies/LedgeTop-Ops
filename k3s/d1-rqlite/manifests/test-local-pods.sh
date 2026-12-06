#!/usr/bin/env bash
# Ownership checks for local-pods.sh against a record-only docker stub (no Docker needed):
#   bash k3s/d1-rqlite/manifests/test-local-pods.sh </dev/null
# 1. A network with this run's name that it did not create (e.g. after the caller's preflight) is refused.
# 2. A NETID that is not this run's network is refused. Neither starts or records anything.
# 3. Two clusters of one run share one network by ID (never looked up by name) and record what they acquired.
# 4. A container that was created but failed to start is already recorded, so the caller's cleanup removes it.
# 5. restart1 without NETID, or with a NETID that is not this run's, refuses before it removes the member.
# 6. A network created but not recordable (the ledger is a directory) is removed again (Hermes aa25 probe).
# 7. A same-label volume that existed before is reused; if it cannot be recorded it is kept (Hermes 61d6 probe).
# 8. The volume lookup fails (transient): nothing is created or removed, the run stops (Hermes 2eed probe).
# 9. The exact-name match itself fails (grep exit 2): nothing is created or removed (Hermes 4023 probe).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
mkdir "$W/bin"
cat > "$W/bin/docker" <<'EOF'
#!/usr/bin/env bash
# State: $DS/net.<id> holds "<id> <label>", $DS/name.<name> marks a taken network name, $DS/vol.<name> a label.
echo "$*" >> "$DS/log"
lbl() { local a; for a in "$@"; do case $a in ltops.run=*) echo "${a#ltops.run=}"; return ;; esac; done; }
case "$1 $2" in
  "network create") n=${*: -1}; [ -e "$DS/name.$n" ] && exit 1; : > "$DS/name.$n"
    echo "id-$n $(lbl "$@")" > "$DS/net.id-$n"; echo "id-$n" ;;
  "network inspect") n=${*: -1}; [ -e "$DS/net.$n" ] || exit 1; cat "$DS/net.$n" ;;
  "volume create") n=${*: -1}; [ -e "$DS/vol.$n" ] || lbl "$@" > "$DS/vol.$n"; echo "$n" ;;
  "volume inspect") n=${*: -1}; [ -e "$DS/vol.$n" ] || exit 1; cat "$DS/vol.$n" ;;
  "volume ls") [ -z "${FAIL_LS:-}" ] || exit 1; f=${*: -1}; f=${f#name=}  # substring filter, like Docker's
    for v in "$DS"/vol.*; do [ -e "$v" ] || continue; v=${v##*/vol.}; case $v in *"$f"*) echo "$v" ;; esac; done ;;
  "create "*) echo "cid-$RANDOM$RANDOM" ;;
  "start "*) [ -z "${FAIL_START:-}" ] ;;
  "run "*) case "$*" in *"--entrypoint cat"*) echo pw ;; *" -i "*) cat >/dev/null ;; esac ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$W/bin/docker"
# grep shim: with FAIL_MATCH=1, the exact-name matcher (grep -qxF) fails with exit 2; every other use is real grep.
printf '#!/usr/bin/env bash\nif [ "${FAIL_MATCH:-}" = 1 ] && [ "${1:-}" = -qxF ]; then : > "$DS/matcher-failed"; exit 2; fi\nexec %q "$@"\n' \
  "$(command -v grep)" > "$W/bin/grep"
chmod +x "$W/bin/grep"
fail() { echo "FAIL: $*"; exit 1; }
export PATH="$W/bin:$PATH"
refused() {  # refused <case>: up failed, no container created, nothing recorded as a network
  ! grep -q "^create " "$DS/log" || fail "$1: a member was created"
  ! grep -q "^network " "$ACQ" 2>/dev/null || fail "$1: a foreign network was recorded as acquired"
}

# 1. A foreign network holds this run's name.
export DS=$W/s1 ACQ=$W/s1/acq PFX=rqt1; mkdir "$DS"; unset NETID
: > "$DS/name.rqt1-ltops-staging"; echo "id-foreign " > "$DS/net.id-foreign"
SVC=rqlite-ops bash "$here/local-pods.sh" up 2>"$DS/err" </dev/null && fail "1: a foreign network was adopted"
grep -q "not rqt1's" "$DS/err" || fail "1: no refusal message: $(cat "$DS/err")"; refused 1

# 2. NETID names a network this run does not own.
export DS=$W/s2 ACQ=$W/s2/acq PFX=rqt2 NETID=id-foreign; mkdir "$DS"; echo "id-foreign " > "$DS/net.id-foreign"
SVC=rqlite-ops bash "$here/local-pods.sh" up 2>"$DS/err" </dev/null && fail "2: a foreign NETID was adopted"
grep -q "not rqt2's" "$DS/err" || fail "2: no refusal message: $(cat "$DS/err")"; refused 2

# 3. One run, two clusters, one network by ID.
export DS=$W/s3 ACQ=$W/s3/acq PFX=rqt3; mkdir "$DS"; unset NETID
SVC=rqlite-ops bash "$here/local-pods.sh" up 2>"$DS/err" </dev/null || fail "3: first cluster: $(cat "$DS/err")"
id=$(sed -n 's/^NETID=//p' "$DS/err"); [ "$id" = id-rqt3-ltops-staging ] || fail "3: NETID not printed"
NETID=$id SVC=rqlite-drill PORT=4401 bash "$here/local-pods.sh" up </dev/null || fail "3: second cluster by NETID"
[ "$(ls "$DS" | grep -c '^net\.')" = 1 ] || fail "3: not exactly one network"
! grep -q "^network inspect .* rqt3-ltops-staging$" "$DS/log" || fail "3: the network was looked up by name"
[ "$(grep -c "^create " "$DS/log")" = 6 ] && [ "$(grep "^create " "$DS/log" | grep -c -- "--network $id ")" = 6 ] ||
  fail "3: members not attached to the network ID"
[ "$(grep -c "^container cid-" "$ACQ")" = 6 ] && [ "$(grep -c "^volume rqt3-" "$ACQ")" = 8 ] &&
  [ "$(grep "^network " "$ACQ")" = "network $id" ] || fail "3: acquisitions not recorded: $(cat "$ACQ")"

# 4. Created, then start fails: the container is recorded before the start.
export DS=$W/s4 ACQ=$W/s4/acq PFX=rqt4 FAIL_START=1; mkdir "$DS"; unset NETID
SVC=rqlite-ops bash "$here/local-pods.sh" up 2>/dev/null </dev/null && fail "4: a failed start passed"
[ "$(grep -c "^container cid-" "$ACQ")" = 1 ] || fail "4: the created container was not recorded: $(cat "$ACQ")"
unset FAIL_START

# 5. restart1 refuses before removing member 1: no NETID (a network with the name exists), then a foreign one.
export DS=$W/s5 ACQ=$W/s5/acq PFX=rqt5; mkdir "$DS"; unset NETID
: > "$DS/name.rqt5-ltops-staging"; echo "id-rqt5-ltops-staging rqt5" > "$DS/net.id-rqt5-ltops-staging"
echo "id-foreign " > "$DS/net.id-foreign"
SVC=rqlite-ops bash "$here/local-pods.sh" restart1 2>/dev/null </dev/null && fail "5: restart1 without NETID passed"
NETID=id-foreign SVC=rqlite-ops bash "$here/local-pods.sh" restart1 2>/dev/null </dev/null && fail "5: foreign NETID passed"
! grep -q "^rm " "$DS/log" 2>/dev/null || fail "5: member removed before the network was verified"
NETID=id-rqt5-ltops-staging SVC=rqlite-ops bash "$here/local-pods.sh" restart1 </dev/null || fail "5: restart1 by NETID"
grep -q "^rm -f rqt5-rqlite-ops-1$" "$DS/log" || fail "5: restart1 did not replace the member"

# 6. The ledger cannot be written: the network just created is removed again, nothing else is created.
export DS=$W/s6 ACQ=$W/s6/acq PFX=rqt6; mkdir "$DS" "$W/s6/acq"; unset NETID
SVC=rqlite-ops bash "$here/local-pods.sh" up 2>/dev/null </dev/null && fail "6: an unrecordable acquisition passed"
grep -q "^network rm id-rqt6-ltops-staging$" "$DS/log" || fail "6: the unrecorded network was left: $(cat "$DS/log")"
! grep -q "^create \|^volume create" "$DS/log" || fail "6: went on after the failed record"

# 7. Verified NETID, a pre-existing auth volume with this run's label: control passes; unrecordable, it is kept.
for c in control unwritable; do
  export DS=$W/s7$c ACQ=$W/s7$c/acq PFX=rqt7 NETID=id-owned; mkdir "$DS"
  echo "id-owned rqt7" > "$DS/net.id-owned"; echo rqt7 > "$DS/vol.rqt7-auth-rqlite-ops"
  if [ $c = control ]; then
    SVC=rqlite-ops bash "$here/local-pods.sh" up 2>/dev/null </dev/null || fail "7: reuse of an own volume refused"
    grep -qx "kept-volume rqt7-auth-rqlite-ops" "$ACQ" && ! grep -q "^volume rqt7-auth-rqlite-ops$" "$ACQ" ||
      fail "7: the reused volume was not recorded as kept: $(cat "$ACQ")"
  else
    mkdir "$ACQ"
    SVC=rqlite-ops bash "$here/local-pods.sh" up 2>/dev/null </dev/null && fail "7: an unrecordable reuse passed"
  fi
  ! grep -q "^volume rm rqt7-auth-rqlite-ops$" "$DS/log" || fail "7 $c: the pre-existing volume was removed"
done
unset NETID

# 8. Verified NETID, a pre-existing same-label auth volume, an unwritable ledger and a failing volume lookup.
export DS=$W/s8 ACQ=$W/s8/acq PFX=rqt8 NETID=id-owned FAIL_LS=1; mkdir "$DS" "$W/s8/acq"
echo "id-owned rqt8" > "$DS/net.id-owned"; echo rqt8 > "$DS/vol.rqt8-auth-rqlite-ops"
SVC=rqlite-ops bash "$here/local-pods.sh" up 2>/dev/null </dev/null && fail "8: a failed lookup passed"
! grep -q "^volume create\|^volume rm" "$DS/log" || fail "8: a volume was created or removed: $(cat "$DS/log")"
unset NETID FAIL_LS

# 9. As 8, but the lookup succeeds and the exact-name matcher fails (exit 2): that is not absence.
export DS=$W/s9 ACQ=$W/s9/acq PFX=rqt9 NETID=id-owned FAIL_MATCH=1; mkdir "$DS" "$W/s9/acq"
echo "id-owned rqt9" > "$DS/net.id-owned"; echo rqt9 > "$DS/vol.rqt9-auth-rqlite-ops"
SVC=rqlite-ops bash "$here/local-pods.sh" up 2>/dev/null </dev/null && fail "9: a failed match passed"
[ -e "$DS/matcher-failed" ] || fail "9: the matcher fault did not fire"
! grep -q "^volume create\|^volume rm" "$DS/log" || fail "9: a volume was created or removed: $(cat "$DS/log")"
unset NETID FAIL_MATCH
echo ok
