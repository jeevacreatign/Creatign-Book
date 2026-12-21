#!/usr/bin/env bash
# Run a one-off data change from tools/oneoff/ against the live books. Run on the VM:
#
#   sudo ./deploy/oracle/run-oneoff.sh <name> [spec.json]
#
# The app is stopped while the change runs (a few seconds) so nothing is edited twice, and started
# again afterwards. Each tool saves a backup before changing anything. A spec file holds the
# business details (amounts, bank details) and stays on the server: keep it out of git.
set -euo pipefail
NAME="${1:-}"; SPEC="${2:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
[ -f "$REPO/tools/oneoff/$NAME.mts" ] || { echo "Usage: $0 <name> [spec.json]   (one of: $(ls "$REPO/tools/oneoff" | sed 's/\.mts$//' | tr '\n' ' '))" >&2; exit 1; }
MOUNTS=(-v "$REPO/tools:/app/tools:ro")
if [ -n "$SPEC" ]; then
  [ -f "$SPEC" ] || { echo "No spec file at $SPEC" >&2; exit 1; }
  MOUNTS+=(-v "$(realpath "$SPEC"):/spec.json:ro")
fi

cd "$HERE"
echo "==> Stopping the app"
docker compose stop app
trap 'echo "==> Starting the app"; docker compose start app' EXIT
echo "==> Running $NAME"
docker compose run --rm --no-deps "${MOUNTS[@]}" app node --import tsx "tools/oneoff/$NAME.mts" /spec.json
