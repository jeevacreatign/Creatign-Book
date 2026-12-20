#!/usr/bin/env bash
# Restore a backup made by the backup job (or any mysqldump of creatign_ledger), REPLACING the books.
#
#   ./restore.sh data/backups/db-20261220-023000.sql.gz [data/backups/files-20261220-023000.tar.gz]
#
# Also works for a dump from another server, e.g. your local MySQL:
#   mysqldump -uledger -p --single-transaction --databases creatign_ledger | gzip > ledger.sql.gz
set -euo pipefail
cd "$(dirname "$0")"
DB_FILE="${1:-}"; FILES="${2:-}"
[ -f "$DB_FILE" ] || { echo "Usage: $0 db-....sql.gz [files-....tar.gz]" >&2; exit 1; }
[ -z "$FILES" ] || [ -f "$FILES" ] || { echo "No file $FILES" >&2; exit 1; }
set -a; . ./.env; set +a
DATA_DIR="${DATA_DIR:-./data}"
SUDO=""; [ "$(id -u)" = 0 ] || SUDO=sudo

read -r -p "This REPLACES all books${FILES:+ and attachments} with $DB_FILE. Type REPLACE to continue: " ok
[ "$ok" = "REPLACE" ] || { echo "Stopped, nothing changed."; exit 1; }

echo "==> Safety backup of what is there now"
docker compose exec -T backup bash /scripts/backup.sh pre-restore || echo "(no safety backup; continuing)"

echo "==> Stopping the app"
docker compose stop app
trap 'echo "==> Starting the app"; docker compose start app' EXIT

echo "==> Restoring the database"
docker compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "DROP DATABASE IF EXISTS creatign_ledger; CREATE DATABASE creatign_ledger CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; GRANT ALL ON creatign_ledger.* TO \"ledger\"@\"%\";"'
case "$DB_FILE" in
  *.gz) gunzip -c "$DB_FILE" ;;
  *) cat "$DB_FILE" ;;
esac | sed -E '/^(CREATE DATABASE|USE) /d' | docker compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" creatign_ledger'

if [ -n "$FILES" ]; then
  echo "==> Restoring attachments"
  $SUDO find "$DATA_DIR/app" -mindepth 1 -delete
  $SUDO tar -xzf "$FILES" -C "$DATA_DIR/app"
  $SUDO chown -R 1000:1000 "$DATA_DIR/app"
fi
echo "==> Restore finished"
