#!/usr/bin/env bash
# First-time setup on the VM, from this folder:  ./install.sh
# Creates .env with fresh secrets (asking for the domain and admin email), prepares the data
# folders, builds the app and starts it. Safe to run again: it keeps an existing .env.
set -euo pipefail
cd "$(dirname "$0")"
command -v docker >/dev/null || { echo "Docker is not installed. Run ./setup-vm.sh first." >&2; exit 1; }
docker compose version >/dev/null || { echo "The Docker Compose plugin is missing. Run ./setup-vm.sh first." >&2; exit 1; }
SUDO=""; [ "$(id -u)" = 0 ] || SUDO=sudo

secret() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "${1:-40}"; }
setvar() { # setvar NAME VALUE: replace "NAME=..." (or "# NAME=...") in .env
  local v="${2//\\/\\\\}"; v="${v//&/\\&}"; v="${v//|/\\|}"
  if grep -qE "^#? ?$1=" .env; then sed -i -E "s|^#? ?$1=.*|$1=$v|" .env; else echo "$1=$2" >> .env; fi
}

if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  read -r -p "Domain for the app (e.g. ledger.creatign.in): " domain
  read -r -p "Owner's email (only this address can create the first Admin): " email
  setvar DOMAIN "$domain"
  setvar ADMIN_EMAIL "$email"
  echo
  echo "Does another app on this VM already serve websites on ports 80/443 (its own nginx, Caddy or Traefik)?"
  read -r -p "[y/N] " shared
  if [[ "$shared" =~ ^[Yy] ]]; then
    sed -i -E 's|^COMPOSE_PROFILES=caddy|# COMPOSE_PROFILES=caddy|' .env
    read -r -p "Local port for this app (your proxy will forward to it) [4010]: " port
    setvar APP_PORT "${port:-4010}"
  fi
  echo "==> Wrote .env. Keep a copy of it somewhere safe (a password manager)."
else
  echo "==> Using the existing .env"
fi
# Fill in any secret that is still empty (never replaces one that is set).
for pair in DB_PASSWORD:32 DB_ROOT_PASSWORD:32 APP_SECRET:48; do
  name="${pair%%:*}"
  grep -qE "^$name=.+" .env || { setvar "$name" "$(secret "${pair##*:}")"; echo "==> Generated $name"; }
done

owner="${SUDO_USER:-$(id -un)}"
grep -qE "^BACKUP_UID=" .env || { setvar BACKUP_UID "$(id -u "$owner")"; setvar BACKUP_GID "$(id -g "$owner")"; }

set -a; . ./.env; set +a
DATA_DIR="${DATA_DIR:-./data}"
if [ -z "$(docker compose ps -q app 2>/dev/null)" ]; then # first start: make sure our ports are free
  for p in ${APP_PORT:-4010} $( [[ "${COMPOSE_PROFILES:-}" == *caddy* ]] && echo "${HTTP_PORT:-80} ${HTTPS_PORT:-443}" ); do
    if ss -ltnH "sport = :$p" 2>/dev/null | grep -q .; then
      echo "Port $p is already used by something else on this VM. Change it in .env (APP_PORT / HTTP_PORT / HTTPS_PORT)," >&2
      echo "or, if another web server owns 80/443, comment out COMPOSE_PROFILES=caddy and proxy to APP_PORT." >&2
      exit 1
    fi
  done
fi

echo "==> Preparing $DATA_DIR"
$SUDO mkdir -p "$DATA_DIR"/{mysql,app/uploads,app/google,backups,caddy/data,caddy/config}
$SUDO chown -R 1000:1000 "$DATA_DIR/app"
$SUDO chown "${BACKUP_UID}:${BACKUP_GID}" "$DATA_DIR/backups"
$SUDO chmod 700 "$DATA_DIR/backups"

echo "==> Building and starting (the first build takes a few minutes)"
docker compose up -d --build
./scripts/wait-healthy.sh

echo
if [[ "${COMPOSE_PROFILES:-}" == *caddy* ]]; then
  echo "Done. Open https://$DOMAIN (the certificate can take a minute the first time)."
else
  echo "Done. The app answers on http://127.0.0.1:${APP_PORT:-4010}."
  echo "Point your existing web server for $DOMAIN at it (see docs/DEPLOY-ORACLE.md, 'Sharing the VM')."
fi
echo "Sign up with $ADMIN_EMAIL to become the Admin, or bring your books across with ./import-json.sh or ./restore.sh."
