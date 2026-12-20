#!/usr/bin/env bash
# One backup: a consistent MySQL dump plus an archive of attachments, in /backups.
# Runs inside the "backup" container. Take one now with:  docker compose exec backup bash /scripts/backup.sh
# An optional label (e.g. pre-restore) is added to the file names.
set -euo pipefail
umask 077
cd /backups
ts="$(date +%Y%m%d-%H%M%S)${1:+-$1}"
keep="${BACKUP_KEEP_DAYS:-14}"

mysqldump -h "${MYSQL_HOST:-mysql}" -uroot --single-transaction --quick --routines --triggers \
  --set-gtid-purged=OFF --no-tablespaces --databases creatign_ledger | gzip -6 > "db-$ts.sql.gz.part"
gzip -t "db-$ts.sql.gz.part"
mv "db-$ts.sql.gz.part" "db-$ts.sql.gz"

if [ -d /appdata ]; then
  tar -czf "files-$ts.tar.gz.part" -C /appdata .
  mv "files-$ts.tar.gz.part" "files-$ts.tar.gz"
fi

find /backups -maxdepth 1 \( -name 'db-*.sql.gz' -o -name 'files-*.tar.gz' \) -mtime +"$keep" -delete
find /backups -maxdepth 1 -name '*.part' -mmin +120 -delete
echo "[backup] $(date '+%F %T') saved db-$ts.sql.gz ($(du -h "db-$ts.sql.gz" | cut -f1)), keeping $keep days"
