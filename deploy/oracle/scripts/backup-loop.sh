#!/usr/bin/env bash
# Takes a backup once a day at BACKUP_TIME (HH:MM, in TZ). Also one shortly after the first start.
set -uo pipefail
when="${BACKUP_TIME:-02:30}"
echo "[backup] daily backups at $when ($TZ), kept for ${BACKUP_KEEP_DAYS:-14} days"
last=""
[ -n "$(ls -A /backups/db-*.sql.gz 2>/dev/null)" ] || { sleep 30; bash /scripts/backup.sh && last="$(date +%F)"; }
while true; do
  if [ "$(date +%H:%M)" = "$when" ] && [ "$last" != "$(date +%F)" ]; then
    bash /scripts/backup.sh || echo "[backup] FAILED at $(date '+%F %T')" >&2
    last="$(date +%F)"
  fi
  sleep 20
done
