#!/usr/bin/env bash
# Ownership checks for local-pods.sh against a record-only docker stub (no Docker needed):
#   bash k3s/d1-rqlite/manifests/test-local-pods.sh
# 1. A network that appears, unlabelled, after the caller's preflight is refused: nothing starts, nothing recorded.
# 2. Two clusters of one run share the network this run created, attach by its ID, and record what they acquired.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
mkdir "$W/bin"
cat > "$W/bin/docker" <<'EOF'
#!/usr/bin/env bash
# State: $DS/net.<name> holds "<id> <label>", $DS/vol.<name> holds "<label>"; every call is logged.
echo "$*" >> "$DS/log"
lbl() { local a; for a in "$@"; do case $a in ltops.run=*) echo "${a#ltops.run=}"; return ;; esac; done; }
case "$1 $2" in
  "network create") n=${*: -1}; [ -e "$DS/net.$n" ] && exit 1; echo "id-$n $(lbl "$@")" > "$DS/net.$n"; echo "id-$n" ;;
  "network inspect") n=${*: -1}; [ -e "$DS/net.$n" ] || exit 1; cat "$DS/net.$n" ;;
  "volume create") n=${*: -1}; [ -e "$DS/vol.$n" ] || lbl "$@" > "$DS/vol.$n"; echo "$n" ;;
  "volume inspect") n=${*: -1}; [ -e "$DS/vol.$n" ] || exit 1; cat "$DS/vol.$n" ;;
  "run -d") echo "cid-$RANDOM$RANDOM" ;;
  run*) case "$*" in *"--entrypoint cat"*) echo pw ;; *) cat >/dev/null ;; esac ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$W/bin/docker"
fail() { echo "FAIL: $*"; exit 1; }
export PATH="$W/bin:$PATH"

# 1. A foreign network (no label) with this run's name, created after its preflight.
export DS=$W/s1 ACQ=$W/s1/acq PFX=rqt1; mkdir "$DS"
echo "id-foreign " > "$DS/net.rqt1-ltops-staging"
SVC=rqlite-ops bash "$here/local-pods.sh" up 2>"$DS/err" && fail "a foreign network was adopted"
grep -q "not rqt1's" "$DS/err" || fail "no refusal message: $(cat "$DS/err")"
! grep -q "^run -d" "$DS/log" || fail "a member started on the foreign network"
! grep -q "^network " "$ACQ" 2>/dev/null || fail "the foreign network was recorded as acquired"

# 2. One run, two clusters: one network, created once, every member attached to its ID, all acquisitions recorded.
export DS=$W/s2 ACQ=$W/s2/acq PFX=rqt2; mkdir "$DS"
SVC=rqlite-ops bash "$here/local-pods.sh" up || fail "first cluster"
SVC=rqlite-drill PORT=4401 bash "$here/local-pods.sh" up || fail "second cluster reusing the run's network"
[ "$(cat "$DS/net.rqt2-ltops-staging")" = "id-rqt2-ltops-staging rqt2" ] && [ "$(ls "$DS" | grep -c '^net\.')" = 1 ] ||
  fail "not exactly one network, created and labelled by this run"
[ "$(grep -c "^run -d" "$DS/log")" = 6 ] && [ "$(grep "^run -d" "$DS/log" | grep -c -- "--network id-rqt2-ltops-staging ")" = 6 ] ||
  fail "members not attached to the verified network ID"
[ "$(grep -c "^container cid-" "$ACQ")" = 6 ] && [ "$(grep -c "^volume rqt2-" "$ACQ")" = 8 ] &&
  [ "$(grep "^network " "$ACQ" | sort -u)" = "network id-rqt2-ltops-staging" ] || fail "acquisitions not recorded: $(cat "$ACQ")"
echo ok
