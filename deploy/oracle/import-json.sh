#!/usr/bin/env bash
# Bring existing books in from a JSON file, REPLACING what is in this server's database.
#
#   ./import-json.sh ~/db.json
#
# Best is the full server/data/db.json from the computer that ran the app (it keeps everyone's
# passwords). A "Download Backup (JSON)" file from Settings also works, but leaves passwords out,
# so each person then uses "Forgot password" (set up email in Settings first).
set -euo pipefail
cd "$(dirname "$0")"
FILE="${1:-}"
[ -f "$FILE" ] || { echo "Usage: $0 path/to/db.json" >&2; exit 1; }
ABS="$(cd "$(dirname "$FILE")" && pwd)/$(basename "$FILE")"

read -r -p "This REPLACES all books on this server with $FILE. Type REPLACE to continue: " ok
[ "$ok" = "REPLACE" ] || { echo "Stopped, nothing changed."; exit 1; }

echo "==> Safety backup of what is there now"
docker compose exec -T backup bash /scripts/backup.sh pre-import || echo "(no safety backup; continuing)"

echo "==> Stopping the app (only one copy may write to the database)"
docker compose stop app
trap 'echo "==> Starting the app"; docker compose start app' EXIT

echo "==> Importing"
docker compose run --rm --no-deps -T -v "$ABS:/import/db.json:ro" app \
  node --import tsx server/import-json.ts /import/db.json --force
echo "==> Import finished"
