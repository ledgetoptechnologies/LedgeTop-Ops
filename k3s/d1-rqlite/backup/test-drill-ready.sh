#!/usr/bin/env bash
# local-drill.sh's ready() against a docker stub (no Docker needed): bash k3s/d1-rqlite/backup/test-drill-ready.sh
# With a 4 s budget, a member that always fails, one whose probe hangs, and one that would succeed only late must
# each be refused within the budget (SECONDS counts whole seconds: +1 s slack); a quick one passes.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
mkdir "$W/bin"
cat > "$W/bin/docker" <<'EOF'
#!/usr/bin/env bash
case $MODE in ok) exit 0 ;; fail) sleep 0.5; exit 1 ;; hang) sleep 30 ;; late) sleep 6; exit 0 ;; esac
EOF
chmod +x "$W/bin/docker"
eval "$(sed -n '/^ready() {/,/^}/p' "$here/local-drill.sh")"
export PATH="$W/bin:$PATH" PFX=rqt READY_S=4
for MODE in ok fail hang late; do
  export MODE; s=$SECONDS
  if ready rqlite-x 2>/dev/null; then rc=0; else rc=1; fi
  e=$((SECONDS - s))
  if [ $MODE = ok ]; then [ $rc = 0 ] || { echo "FAIL: $MODE refused"; exit 1; }
  else [ $rc = 1 ] || { echo "FAIL: $MODE accepted"; exit 1; }; fi
  [ $e -le 5 ] || { echo "FAIL: $MODE took $e s for a 4 s budget"; exit 1; }
done
echo ok
