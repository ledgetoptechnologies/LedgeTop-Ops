#!/usr/bin/env bash
# Runs the Viewer checks the way publish-viewer.yml runs them on GitHub: Linux, Node 24.22.3, Google Chrome stable
# (not Chrome for Testing, Chromium or Edge, which the tests otherwise pick on Windows), as a non-root user,
# `npm ci && npm run check` (vite build, then node --test --test-concurrency=1), then the monorepo boundary test.
# Usage: scripts/viewer-ci-local.sh [git-ref]   (default HEAD; committed files only; needs Docker, e.g. staging .90)
set -euo pipefail
ref=${1:-HEAD}
root=$(git rev-parse --show-toplevel)
work=$(mktemp -d)
trap 'docker run --rm -v "$work:/w" node:24.22.3-bookworm rm -rf /w/src >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
mkdir "$work/src"
git -C "$root" archive "$ref" | tar -x -C "$work/src"
docker run --rm -v "$work/src:/src" -w /src/apps/viewer node:24.22.3-bookworm bash -euo pipefail -c '
  apt-get update -qq && apt-get install -y -qq wget gnupg >/dev/null
  wget -qO- https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor > /usr/share/keyrings/google-chrome.gpg
  echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
    > /etc/apt/sources.list.d/google-chrome.list
  apt-get update -qq && apt-get install -y -qq google-chrome-stable >/dev/null
  chown -R node:node /src
  node --version; google-chrome --version
  runuser -u node -- env CHROME_PATH=/usr/bin/google-chrome bash -euo pipefail -c \
    "npm ci && npm run check && node --test ../../scripts/viewer-monorepo-boundaries.test.mjs"'
