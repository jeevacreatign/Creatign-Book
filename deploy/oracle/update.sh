#!/usr/bin/env bash
# Update to the latest code: backup, pull, rebuild, restart. The app is offline for about a minute.
set -euo pipefail
cd "$(dirname "$0")"
echo "==> Backup before updating"
docker compose exec -T backup bash /scripts/backup.sh pre-update
echo "==> Pulling the latest code"
git -C ../.. pull --ff-only
echo "==> Building"
docker compose build app
echo "==> Restarting"
docker compose up -d
./scripts/wait-healthy.sh
