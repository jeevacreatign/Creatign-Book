#!/usr/bin/env bash
# Copy existing books into the Oracle database, REPLACING what is there. Run on the VM:
#
#   sudo ./deploy/oracle/import.sh /path/to/backup.json [attachments.tar.gz]
#
# backup.json: Settings > Data & Backup > Download Backup (JSON) from the old site, or the full
#              server/data/db.json from a computer (that one also keeps everyone's passwords).
# attachments.tar.gz (optional): the old uploads folder, packed with tar.
set -euo pipefail
FILE="${1:-}"; FILES="${2:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f "$FILE" ] || { echo "Usage: $0 backup.json [attachments.tar.gz]" >&2; exit 1; }

read -r -p "This replaces ALL books in the Oracle database with $FILE. Type REPLACE to continue: " ok
[ "$ok" = "REPLACE" ] || { echo "Stopped, nothing changed."; exit 1; }

cd "$HERE"
echo "==> Stopping the app"
docker compose stop app
trap 'echo "==> Starting the app"; docker compose start app' EXIT

echo "==> Importing the books"
docker compose run --rm --no-deps -v "$(realpath "$FILE"):/import/db.json:ro" app \
  node --import tsx server/import-json.ts /import/db.json --force

if [ -n "$FILES" ]; then
  echo "==> Unpacking attachments"
  tmp="$(mktemp -d)"; tar -xzf "$FILES" -C "$tmp"
  src="$tmp"; [ -d "$tmp/uploads" ] && src="$tmp/uploads"
  cp -a "$src/." /srv/ledger/uploads/
  chown -R 1000:1000 /srv/ledger/uploads
  rm -rf "$tmp"
fi
echo "Import finished."
