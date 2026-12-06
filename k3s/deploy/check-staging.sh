#!/usr/bin/env bash
# Render the staging overlay and fail if it still carries production values: a production
# hostname, the production Cloudflare account or Access team, or SMTP mail switched on. Unfilled REPLACE_
# placeholders also fail unless --allow-placeholders (for reviewing before a target exists).
#   check-staging.sh [--allow-placeholders] [FILE...]   FILEs: check those rendered files (dry-run-staging.sh passes the
#                                                       very snapshots it pins and submits); none: render both overlays
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
files=(); for a; do [ "$a" = --allow-placeholders ] || files+=("$a"); done
if [ ${#files[@]} -gt 0 ]; then OUT=$(cat "${files[@]}")
else OUT=$(kubectl kustomize "$DIR/staging"; kubectl kustomize "$DIR/cloudflared"); fi # the composition and its optional add-on
fail=0
leaks=$(grep -nE '(^|[^-a-z0-9])(ops|portal|delivery|client|incoming|ops-sync|project-alpha|viewer)?\.?(ledgetop\.app|ledgetopdroneservices\.com|ledgetoptechnologies\.com)' <<<"$OUT" | grep -v 'k3s-staging\.ledgetop\.app' || true)
[ -n "$leaks" ] && { echo "production hostnames in staging:"; echo "$leaks"; fail=1; }
grep -nE '846c924bf17bf4f3dd15c97a4c5d1d51|SMTP_NOTIFICATIONS_ENABLED: "true"' <<<"$OUT" && { echo "production account or SMTP enabled"; fail=1; }
grep -n 'ledgetoptechnologies\.cloudflareaccess\.com' <<<"$OUT" && { echo "production Access team (issuer) in staging"; fail=1; }
if grep -q REPLACE_ <<<"$OUT"; then
  echo "unfilled placeholders: $(grep -oE 'REPLACE_[A-Z_]+' <<<"$OUT" | sort -u | tr '\n' ' ')"
  [[ " $* " == *" --allow-placeholders "* ]] || fail=1
fi
[ $fail = 0 ] && echo "staging render clean"
exit $fail
