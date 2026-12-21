#!/usr/bin/env bash
# One-time setup of a fresh Oracle Cloud VM (Ubuntu 24.04, Ampere A1 or AMD) for Creatign Ledger.
# Run on the VM, from the repository folder:
#
#   sudo ./deploy/oracle/setup-server.sh
#
# It installs Docker, opens ports 80 and 443, creates the database and its own user on the
# Oracle managed MySQL, writes deploy/oracle/.env, starts the app and schedules nightly backups.
# Safe to run again: it keeps an existing .env and database.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo." >&2; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ENV_FILE="$HERE/.env"
DATA=/srv/ledger

echo "==> Installing Docker and security updates"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q docker.io docker-compose-v2 git openssl unattended-upgrades iptables-persistent
systemctl enable --now docker
dpkg-reconfigure -f noninteractive unattended-upgrades

echo "==> Opening ports 80 and 443 on the VM firewall"
# Oracle's Ubuntu images reject everything except SSH by default.
for port in 80 443; do
  iptables -C INPUT -p tcp --dport "$port" -m state --state NEW -j ACCEPT 2>/dev/null ||
    iptables -I INPUT 5 -p tcp --dport "$port" -m state --state NEW -j ACCEPT
done
netfilter-persistent save >/dev/null

echo "==> Folders for attachments and backups"
mkdir -p "$DATA/uploads" "$DATA/backups" "$DATA/archives"
chown -R 1000:1000 "$DATA/uploads" "$DATA/backups"   # the app runs as user 'node' (uid 1000)
chmod 750 "$DATA" "$DATA/archives"

mysql_cli() { docker run --rm -i -e MYSQL_PWD mysql:8.4 mysql --ssl-mode=REQUIRED "$@"; }

if [ ! -f "$ENV_FILE" ]; then
  echo "==> Database details (from Oracle Console > Databases > HeatWave MySQL > your DB system)"
  read -r -p "Private IP address of the MySQL DB system: " DB_HOST
  read -r -p "Admin username you chose when creating it: " ADMIN_USER
  read -r -s -p "Admin password: " ADMIN_PASS; echo
  read -r -p "Owner email (only this address can create the first Admin) [info@creatign.in]: " OWNER
  OWNER="${OWNER:-info@creatign.in}"

  # Oracle's MySQL password policy needs upper and lower case, a digit and a symbol.
  LEDGER_PASS="$(openssl rand -hex 12)-Lg7_$(openssl rand -hex 4)"
  APP_SECRET="$(openssl rand -hex 32)"

  echo "==> Creating the creatign_ledger database and its own user"
  MYSQL_PWD="$ADMIN_PASS" mysql_cli -h "$DB_HOST" -u "$ADMIN_USER" <<SQL
CREATE DATABASE IF NOT EXISTS creatign_ledger CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'ledger'@'%' IDENTIFIED BY '$LEDGER_PASS' REQUIRE SSL;
ALTER USER 'ledger'@'%' IDENTIFIED BY '$LEDGER_PASS';
GRANT ALL PRIVILEGES ON creatign_ledger.* TO 'ledger'@'%';
SQL

  umask 077
  sed -e "s|^DB_HOST=.*|DB_HOST=$DB_HOST|" \
      -e "s|^DB_PASSWORD=.*|DB_PASSWORD=$LEDGER_PASS|" \
      -e "s|^APP_SECRET=.*|APP_SECRET=$APP_SECRET|" \
      -e "s|^ADMIN_EMAIL=.*|ADMIN_EMAIL=$OWNER|" \
      "$HERE/env.example" > "$ENV_FILE"
  echo "    Wrote $ENV_FILE (readable by root only)."
  echo "    IMPORTANT: copy APP_SECRET from that file into your password manager."
else
  echo "==> Keeping the existing $ENV_FILE"
fi

echo "==> Nightly backup of attachments at 02:30"
cat > /etc/cron.d/creatign-ledger <<CRON
30 2 * * * root $HERE/backup.sh >> /var/log/creatign-ledger-backup.log 2>&1
CRON

echo "==> Building and starting the app (the first build takes a few minutes)"
cd "$HERE"
docker compose up -d --build

DOMAIN="$(grep -E '^LEDGER_DOMAIN=' "$ENV_FILE" | cut -d= -f2)"
echo
echo "Done. Once the DNS record for $DOMAIN points at this VM, open https://$DOMAIN"
echo "Check the app with:  cd $HERE && docker compose ps && docker compose logs -f app"
