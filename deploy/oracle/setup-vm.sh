#!/usr/bin/env bash
# Prepare a fresh Oracle Cloud VM (Ubuntu or Oracle Linux): installs Docker + Compose and opens
# ports 80/443 in the VM's own firewall. Skips anything already in place, so it's safe on a VM
# that already runs other apps. Run once:  ./setup-vm.sh
# (You still have to allow 80/443 in the subnet's Security List; see docs/DEPLOY-ORACLE.md.)
set -euo pipefail
SUDO=""; [ "$(id -u)" = 0 ] || SUDO=sudo
. /etc/os-release

if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
  echo "==> Docker and Compose are already installed"
else
  echo "==> Installing Docker"
  case "$ID" in
    ubuntu|debian)
      $SUDO apt-get update -y
      $SUDO apt-get install -y ca-certificates curl
      curl -fsSL https://get.docker.com | $SUDO sh ;;
    ol|rhel|centos|rocky|almalinux|fedora)
      $SUDO dnf install -y dnf-plugins-core
      $SUDO dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
      $SUDO dnf install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
      $SUDO systemctl enable --now docker ;;
    *) echo "Unknown OS '$ID'. Install Docker Engine + Compose plugin by hand." >&2; exit 1 ;;
  esac
  $SUDO usermod -aG docker "${SUDO_USER:-$USER}" || true
  echo "    Log out and back in so you can run docker without sudo."
fi

if [ "${OPEN_PORTS:-1}" = "1" ]; then
  echo "==> Opening ports 80 and 443 in the VM firewall"
  if command -v firewall-cmd >/dev/null && $SUDO firewall-cmd --state >/dev/null 2>&1; then
    $SUDO firewall-cmd --permanent --add-service=http --add-service=https
    $SUDO firewall-cmd --reload
  elif command -v iptables >/dev/null; then
    for p in 80 443; do
      $SUDO iptables -C INPUT -p tcp -m state --state NEW --dport "$p" -j ACCEPT 2>/dev/null \
        || $SUDO iptables -I INPUT 5 -p tcp -m state --state NEW --dport "$p" -j ACCEPT
    done
    if command -v netfilter-persistent >/dev/null; then $SUDO netfilter-persistent save; fi
  fi
fi

if ! swapon --show | grep -q .; then
  mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
  if [ "$mem_mb" -lt 4000 ]; then
    echo "==> Small VM (${mem_mb} MB): adding a 2 GB swap file so builds don't run out of memory"
    $SUDO fallocate -l 2G /swapfile && $SUDO chmod 600 /swapfile && $SUDO mkswap /swapfile && $SUDO swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
  fi
fi
echo "==> VM ready. Next: ./install.sh"
