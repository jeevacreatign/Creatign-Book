#!/usr/bin/env bash
# Nightly copy of attachments (receipts, bills, logos) into /srv/ledger/archives, keeping 14 days.
# The books themselves are backed up by Oracle's managed MySQL automatically.
# setup-server.sh schedules this; to run it by hand:  sudo ./deploy/oracle/backup.sh
set -euo pipefail
DATA=/srv/ledger
KEEP_DAYS="${KEEP_DAYS:-14}"
stamp="$(date +%Y%m%d-%H%M)"
tar -czf "$DATA/archives/uploads-$stamp.tar.gz" -C "$DATA" uploads
find "$DATA/archives" -name 'uploads-*.tar.gz' -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) saved uploads-$stamp.tar.gz"
