#!/usr/bin/env bash
# Waits for the app's health check (run on the VM, from deploy/oracle).
set -uo pipefail
cd "$(dirname "$0")/.."
for _ in $(seq 1 60); do
  if docker compose exec -T app node -e "fetch('http://127.0.0.1:4000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    echo "==> The app is up"; exit 0
  fi
  sleep 3
done
echo "The app did not become healthy. See: docker compose logs --tail 100 app" >&2
exit 1
