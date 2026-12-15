#!/usr/bin/env bash
set -Eeuo pipefail

APP_ROOT="${DEPLOY_APP_ROOT:-/home/vtg_be/projects/9router}"
PM2_NAME="${DEPLOY_PM2_NAME:-9router}"
PORT="${DEPLOY_PORT:-20128}"
TARGET="${1:?Usage: rollback-vps.sh /absolute/path/to/previous-release}"
HEALTH_URL="${DEPLOY_HEALTH_URL:-http://127.0.0.1:${PORT}/api/health}"

[[ "$TARGET" = /* && -f "$TARGET/custom-server.js" && -f "$TARGET/.next/BUILD_ID" ]] || {
  echo "Rollback target must be an absolute, built release directory." >&2
  exit 1
}
[[ -L "$APP_ROOT" ]] || {
  echo "Expected APP_ROOT to be a release symlink; refusing to move a live checkout." >&2
  exit 1
}
exec 9>"${DEPLOY_LOCK_FILE:-/home/vtg_be/projects/9router-backups/deploy.lock}"
flock -n 9 || { echo "Deployment lock is held." >&2; exit 1; }

LINK_TMP="${APP_ROOT}.rollback.$$"
ln -s "$TARGET" "$LINK_TMP"
mv -Tf "$LINK_TMP" "$APP_ROOT"
pm2 restart "$PM2_NAME"
for _ in $(seq 1 45); do
  if curl --fail --silent "$HEALTH_URL" >/dev/null; then
    echo "Rollback successful: $(git -C "$APP_ROOT" rev-parse HEAD)"
    exit 0
  fi
  sleep 2
done
echo "Rollback target failed health check; inspect PM2 logs." >&2
exit 1
