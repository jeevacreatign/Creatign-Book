#!/usr/bin/env bash
# Publish the latest code from GitHub. Run on the VM:  sudo ./deploy/oracle/update.sh
# The app is down for about 10-20 seconds while the new version starts.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/../.."
git pull --ff-only
cd "$HERE"
docker compose up -d --build
docker image prune -f >/dev/null
docker compose ps
