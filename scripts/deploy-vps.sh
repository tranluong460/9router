#!/usr/bin/env bash
set -Eeuo pipefail

# One-command release deployment for the PM2 Git-checkout VPS installation.
# Usage: bash /home/vtg_be/projects/9router/scripts/deploy-vps.sh [commit-sha]
# Optional DEPLOY_* variables may override paths/process name for staging drills.

APP_ROOT="${DEPLOY_APP_ROOT:-/home/vtg_be/projects/9router}"
RELEASES_DIR="${DEPLOY_RELEASES_DIR:-/home/vtg_be/projects/9router-releases}"
BACKUPS_DIR="${DEPLOY_BACKUPS_DIR:-/home/vtg_be/projects/9router-backups}"
PM2_NAME="${DEPLOY_PM2_NAME:-9router}"
BRANCH="${DEPLOY_BRANCH:-master}"
PORT="${DEPLOY_PORT:-20128}"
HEALTH_URL="${DEPLOY_HEALTH_URL:-http://127.0.0.1:${PORT}/api/health}"
ORIGIN_URL="git@github.com:tranluong460/9router.git"
TARGET_REQUESTED="${1:-}"

mkdir -p "$RELEASES_DIR" "$BACKUPS_DIR"
LOCK_FILE="${DEPLOY_LOCK_FILE:-${BACKUPS_DIR}/deploy.lock}"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "Deployment lock is held: $LOCK_FILE" >&2
  exit 1
fi

if ! command -v pm2 >/dev/null || ! command -v git >/dev/null || ! command -v python3 >/dev/null; then
  echo "Required command missing (pm2, git, python3)." >&2
  exit 1
fi
if ! pm2 describe "$PM2_NAME" >/dev/null 2>&1; then
  echo "PM2 process '$PM2_NAME' is not registered." >&2
  exit 1
fi
if ! curl --fail --silent --show-error "$HEALTH_URL" >/dev/null; then
  echo "Production health check failed before deployment; refusing to continue." >&2
  exit 1
fi

if [[ -L "$APP_ROOT" ]]; then
  PREVIOUS_RELEASE="$(readlink -f "$APP_ROOT")"
  REPO_DIR="$PREVIOUS_RELEASE"
elif [[ -d "$APP_ROOT/.git" ]]; then
  REPO_DIR="$APP_ROOT"
  PREVIOUS_RELEASE=""
else
  echo "Expected Git checkout or release symlink at $APP_ROOT" >&2
  exit 1
fi

if [[ -n "$(git -C "$REPO_DIR" status --porcelain)" ]]; then
  echo "Production source has uncommitted changes; refusing deployment." >&2
  exit 1
fi
if [[ "$(git -C "$REPO_DIR" remote get-url origin)" != "$ORIGIN_URL" ]]; then
  echo "Unexpected origin repository; expected $ORIGIN_URL" >&2
  exit 1
fi

git -C "$REPO_DIR" fetch --prune origin "$BRANCH"
REMOTE_SHA="$(git -C "$REPO_DIR" rev-parse "origin/${BRANCH}^{commit}")"
TARGET_SHA="${TARGET_REQUESTED:-$REMOTE_SHA}"
if [[ ! "$TARGET_SHA" =~ ^[0-9a-fA-F]{40}$ ]] || ! git -C "$REPO_DIR" cat-file -e "${TARGET_SHA}^{commit}" 2>/dev/null; then
  echo "Target must be a fetched commit SHA." >&2
  exit 1
fi
if ! git -C "$REPO_DIR" merge-base --is-ancestor "$TARGET_SHA" "origin/${BRANCH}"; then
  echo "Target is not reachable from origin/${BRANCH}." >&2
  exit 1
fi

TARGET_RELEASE="${RELEASES_DIR}/${TARGET_SHA}"
if [[ ! -d "$TARGET_RELEASE" ]]; then
  git clone --quiet --no-hardlinks --no-checkout "$ORIGIN_URL" "$TARGET_RELEASE"
  git -C "$TARGET_RELEASE" checkout --quiet --detach "$TARGET_SHA"
fi
if [[ "$(git -C "$TARGET_RELEASE" rev-parse HEAD)" != "$TARGET_SHA" ]]; then
  echo "Release checkout SHA mismatch." >&2
  exit 1
fi
if [[ -n "$(git -C "$TARGET_RELEASE" status --porcelain)" ]]; then
  echo "Target release checkout is dirty." >&2
  exit 1
fi

echo "Building candidate ${TARGET_SHA} in ${TARGET_RELEASE}"
(
  cd "$TARGET_RELEASE"
  node --version
  npm --version
  npm ci
  NEXT_TELEMETRY_DISABLED=1 npm run build
)
test -s "${TARGET_RELEASE}/.next/BUILD_ID"
test -s "${TARGET_RELEASE}/.next/standalone/server.js"
test -s "${TARGET_RELEASE}/custom-server.js"

PM2_ENV_JSON="$(pm2 jlist)"
DATA_DIR="$(printf '%s' "$PM2_ENV_JSON" | node -e 'let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{const xs=JSON.parse(s); const p=xs.find(x=>x.name===process.argv[1]); process.stdout.write(p?.pm2_env?.DATA_DIR||"")})' "$PM2_NAME")"
unset PM2_ENV_JSON
if [[ -z "$DATA_DIR" || ! -d "$DATA_DIR" ]]; then
  echo "Could not resolve the live PM2 DATA_DIR; refusing to back up the wrong data." >&2
  exit 1
fi

OLD_SHA="$(git -C "$REPO_DIR" rev-parse HEAD)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="${BACKUPS_DIR}/${STAMP}-${OLD_SHA}"
mkdir -m 700 "$BACKUP_DIR"
chmod 700 "$BACKUPS_DIR"
printf '%s\n' "$OLD_SHA" >"$BACKUP_DIR/source.sha"
printf '%s\n' "$TARGET_SHA" >"$BACKUP_DIR/target.sha"
printf '%s\n' "$DATA_DIR" >"$BACKUP_DIR/data-dir.path"

# Use SQLite's online backup API for a consistent database snapshot (including WAL),
# and copy non-database configuration/data without exposing it in the repository.
python3 - "$DATA_DIR" "$BACKUP_DIR/data" <<'PY'
import os, shutil, sqlite3, sys
from pathlib import Path
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
dst.mkdir(mode=0o700, parents=True, exist_ok=False)
for root, dirs, files in os.walk(src):
    rel = Path(root).relative_to(src)
    (dst / rel).mkdir(mode=0o700, parents=True, exist_ok=True)
    dirs[:] = [d for d in dirs if d not in {"runtime", "logs"}]
    for name in files:
        source = Path(root) / name
        target = dst / rel / name
        if name.endswith(("-wal", "-shm")):
            continue
        if name.endswith((".sqlite", ".sqlite3", ".db")):
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with sqlite3.connect(f"file:{source}?mode=ro", uri=True, timeout=30) as origin:
                with sqlite3.connect(target) as backup:
                    origin.backup(backup)
                    check = backup.execute("PRAGMA integrity_check").fetchone()[0]
                    if check != "ok":
                        raise RuntimeError(f"SQLite integrity check failed for {source.name}: {check}")
            os.chmod(target, 0o600)
        else:
            shutil.copy2(source, target)
            os.chmod(target, 0o600)
if not any(p.is_file() and p.suffix in {".sqlite", ".sqlite3", ".db"} for p in dst.rglob("*")):
    raise RuntimeError("No SQLite database found in DATA_DIR; refusing incomplete backup")
PY
chmod -R go-rwx "$BACKUP_DIR"

if [[ -z "$PREVIOUS_RELEASE" ]]; then
  PREVIOUS_RELEASE="${RELEASES_DIR}/initial-${OLD_SHA}"
  if [[ -e "$PREVIOUS_RELEASE" ]]; then
    echo "Initial source archive already exists at $PREVIOUS_RELEASE" >&2
    exit 1
  fi
  mv "$APP_ROOT" "$PREVIOUS_RELEASE"
fi

LINK_TMP="${APP_ROOT}.new.$$"
ln -s "$TARGET_RELEASE" "$LINK_TMP"
mv -Tf "$LINK_TMP" "$APP_ROOT"

rollback() {
  local status=$?
  trap - ERR
  echo "Deployment failed (exit ${status}); rolling back to ${PREVIOUS_RELEASE}" >&2
  local rollback_link="${APP_ROOT}.rollback.$$"
  ln -s "$PREVIOUS_RELEASE" "$rollback_link"
  mv -Tf "$rollback_link" "$APP_ROOT"
  pm2 restart "$PM2_NAME" >/dev/null || true
  for _ in $(seq 1 30); do
    if curl --fail --silent "$HEALTH_URL" >/dev/null; then
      echo "Rollback health check passed; database/config backup: $BACKUP_DIR" >&2
      exit "$status"
    fi
    sleep 2
  done
  echo "Rollback health check failed. Database/config backup is at $BACKUP_DIR" >&2
  exit 1
}
trap rollback ERR

pm2 restart "$PM2_NAME" >/dev/null
for _ in $(seq 1 45); do
  if curl --fail --silent "$HEALTH_URL" >/dev/null; then
    break
  fi
  sleep 2
done
curl --fail --silent --show-error "$HEALTH_URL" >/dev/null

# LLM API route smoke: either successful API-key response or its expected auth gate.
API_STATUS="$(curl --silent --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:${PORT}/v1/models")"
if [[ "$API_STATUS" != "200" && "$API_STATUS" != "401" && "$API_STATUS" != "403" ]]; then
  echo "Unexpected /v1/models status: $API_STATUS" >&2
  false
fi

trap - ERR
echo "Deployment successful"
echo "Running commit: $(git -C "$APP_ROOT" rev-parse HEAD)"
echo "PM2 process: $PM2_NAME"
echo "Health: $HEALTH_URL (HTTP 200)"
echo "API smoke: /v1/models HTTP $API_STATUS"
echo "Backup: $BACKUP_DIR"
echo "Rollback command: bash ${APP_ROOT}/scripts/rollback-vps.sh ${PREVIOUS_RELEASE}"
