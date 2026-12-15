#!/usr/bin/env bash
set -Eeuo pipefail

# One-command release deployment for the PM2 Git-checkout VPS installation.
# Usage: bash deploy-vps.sh [commit-sha] (fetch this script outside the live checkout)
# Recovery after an outage: DEPLOY_ALLOW_UNHEALTHY=1 bash deploy-vps.sh
# Do not git pull inside APP_ROOT; it is the running/rollback release.
# Optional DEPLOY_* variables may override paths/process name for staging drills.

APP_ROOT="${DEPLOY_APP_ROOT:-/home/vtg_be/projects/9router}"
RELEASES_DIR="${DEPLOY_RELEASES_DIR:-/home/vtg_be/projects/9router-releases}"
BACKUPS_DIR="${DEPLOY_BACKUPS_DIR:-/home/vtg_be/projects/9router-backups}"
PM2_NAME="${DEPLOY_PM2_NAME:-9router}"
BRANCH="${DEPLOY_BRANCH:-master}"
PORT="${DEPLOY_PORT:-20128}"
HEALTH_URL="${DEPLOY_HEALTH_URL:-http://127.0.0.1:${PORT}/api/health}"
ORIGIN_URL="git@github.com:tranluong460/9router.git"
ALLOW_UNHEALTHY="${DEPLOY_ALLOW_UNHEALTHY:-0}"
TARGET_REQUESTED="${1:-}"
health_ok() { curl --fail --silent --connect-timeout 3 --max-time 8 "$HEALTH_URL" >/dev/null; }

mkdir -p "$RELEASES_DIR" "$BACKUPS_DIR"
LOCK_FILE="${DEPLOY_LOCK_FILE:-${BACKUPS_DIR}/deploy.lock}"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "Deployment lock is held: $LOCK_FILE" >&2
  exit 1
fi

if ! command -v pm2 >/dev/null || ! command -v git >/dev/null || ! command -v python3 >/dev/null || ! command -v node >/dev/null || ! command -v npm >/dev/null || ! command -v curl >/dev/null; then
  echo "Required command missing (pm2, git, python3, node, npm, curl)." >&2
  exit 1
fi
if ! pm2 describe "$PM2_NAME" >/dev/null 2>&1; then
  echo "PM2 process '$PM2_NAME' is not registered." >&2
  exit 1
fi
if ! health_ok; then
  if [[ "$ALLOW_UNHEALTHY" != 1 ]]; then
    echo "Production is unhealthy. Investigate first; for deliberate recovery set DEPLOY_ALLOW_UNHEALTHY=1." >&2
    exit 1
  fi
  echo "WARNING: recovery deployment with unhealthy production; previous release may also be unhealthy." >&2
fi

if [[ -L "$APP_ROOT" ]]; then
  PREVIOUS_RELEASE="$(readlink -f "$APP_ROOT")"
  REPO_DIR="$PREVIOUS_RELEASE"
  [[ -d "$REPO_DIR" && -d "$REPO_DIR/.git" ]] || { echo "Live symlink has no usable Git release; inspect release directories before recovery." >&2; exit 1; }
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
LIVE_ORIGIN="$(git -C "$REPO_DIR" remote get-url origin)"
case "$LIVE_ORIGIN" in
  git@github.com:tranluong460/9router.git|ssh://git@github.com/tranluong460/9router.git|https://github.com/tranluong460/9router.git|https://github.com/tranluong460/9router) ORIGIN_URL="$LIVE_ORIGIN" ;;
  *) echo "Unexpected origin repository; refusing deployment." >&2; exit 1 ;;
esac

# PM2 restart must follow the stable entry paths, not a physical old release path.
PM2_METADATA="$(pm2 jlist | node -e 'let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s).filter(x=>x.name===process.argv[1]); if(p.length!==1)process.exit(1); const e=p[0].pm2_env||{}; process.stdout.write(JSON.stringify({cwd:e.pm_cwd,script:e.pm_exec_path,data:e.DATA_DIR||e.env?.DATA_DIR||""}));})' "$PM2_NAME")"
PM2_CWD="$(printf '%s' "$PM2_METADATA" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).cwd||""')"
PM2_SCRIPT="$(printf '%s' "$PM2_METADATA" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).script||""')"
DATA_DIR="$(printf '%s' "$PM2_METADATA" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).data||""')"
unset PM2_METADATA
if [[ "$PM2_CWD" != "$APP_ROOT" || "$PM2_SCRIPT" != "$APP_ROOT/custom-server.js" ]]; then
  echo "PM2 is not configured to follow the stable checkout paths. Inspect PM2 cwd/script before deploying." >&2
  echo "cwd=$PM2_CWD script=$PM2_SCRIPT" >&2
  exit 1
fi
if [[ "$DATA_DIR" != /* || ! -d "$DATA_DIR" ]]; then
  echo "Could not resolve the live PM2 DATA_DIR; refusing to back up the wrong data." >&2
  exit 1
fi
case "$(readlink -f "$DATA_DIR")/" in
  "$(readlink -f "$REPO_DIR")/"*) echo "DATA_DIR is inside the moving release; refusing unsafe cutover." >&2; exit 1 ;;
esac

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

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET_RELEASE="${RELEASES_DIR}/${TARGET_SHA}-${STAMP}-$$"
# A unique candidate must never rebuild a running release in place.
git clone --quiet --no-hardlinks --no-checkout "$ORIGIN_URL" "$TARGET_RELEASE"
git -C "$TARGET_RELEASE" checkout --quiet --detach "$TARGET_SHA"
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

OLD_SHA="$(git -C "$REPO_DIR" rev-parse HEAD)"
BACKUP_DIR="${BACKUPS_DIR}/${STAMP}-${OLD_SHA}-$$"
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

# Keep the previous artifact untouched and install rollback before moving paths.
INITIAL_CHECKOUT=0
if [[ -z "$PREVIOUS_RELEASE" ]]; then
  INITIAL_CHECKOUT=1
  PREVIOUS_RELEASE="${RELEASES_DIR}/initial-${OLD_SHA}-${STAMP}-$$"
  [[ ! -e "$PREVIOUS_RELEASE" ]] || { echo "Initial archive exists." >&2; exit 1; }
fi
printf '%s\n' "$PREVIOUS_RELEASE" >"$BACKUP_DIR/previous-release.path"
printf '%s\n' "$TARGET_RELEASE" >"$BACKUP_DIR/target-release.path"

LINK_TMP="${APP_ROOT}.new.$$"
CUTOVER_STARTED=0
rollback() {
  local status="${1:-1}"
  trap - ERR INT TERM
  set +e
  echo "Deployment failed (exit ${status}); previous release: ${PREVIOUS_RELEASE}" >&2
  if [[ "$CUTOVER_STARTED" == 1 && -d "$PREVIOUS_RELEASE" ]]; then
    local rollback_link="${APP_ROOT}.rollback.$$"
    if [[ ! -e "$APP_ROOT" || -L "$APP_ROOT" ]]; then
      if ln -s "$PREVIOUS_RELEASE" "$rollback_link" && mv -Tf "$rollback_link" "$APP_ROOT"; then
        pm2 restart "$PM2_NAME" >/dev/null || true
        for _ in $(seq 1 30); do
          if health_ok; then
            echo "Rollback health check passed; database backup (not restored): $BACKUP_DIR" >&2
            exit "$status"
          fi
          sleep 2
        done
      fi
    fi
  fi
  echo "Previous release recovery not verified; inspect PM2 and paths. Backup: $BACKUP_DIR" >&2
  exit "$status"
}
trap 'rollback $?' ERR
trap 'rollback 130' INT
trap 'rollback 143' TERM

ln -s "$TARGET_RELEASE" "$LINK_TMP"
CUTOVER_STARTED=1
if [[ "$INITIAL_CHECKOUT" == 1 ]]; then
  mv "$APP_ROOT" "$PREVIOUS_RELEASE"
fi
mv -Tf "$LINK_TMP" "$APP_ROOT"

pm2 restart "$PM2_NAME" >/dev/null
for _ in $(seq 1 45); do
  if health_ok; then
    break
  fi
  sleep 2
done
health_ok

# Verify the actual process cwd follows the selected candidate (Linux VPS).
RUN_PID="$(pm2 pid "$PM2_NAME")"
[[ "$RUN_PID" =~ ^[1-9][0-9]*$ && "$(readlink -f "/proc/$RUN_PID/cwd")" == "$(readlink -f "$TARGET_RELEASE")" ]]

# LLM API route smoke: either successful API-key response or its expected auth gate.
API_STATUS="$(curl --silent --connect-timeout 3 --max-time 8 --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:${PORT}/v1/models")"
if [[ "$API_STATUS" != "200" && "$API_STATUS" != "401" && "$API_STATUS" != "403" ]]; then
  echo "Unexpected /v1/models status: $API_STATUS" >&2
  false
fi

trap - ERR INT TERM
echo "Deployment successful"
echo "Running commit: $(git -C "$APP_ROOT" rev-parse HEAD)"
echo "PM2 process: $PM2_NAME"
echo "Health: $HEALTH_URL (HTTP 200)"
echo "API smoke: /v1/models HTTP $API_STATUS"
echo "Backup: $BACKUP_DIR"
echo "Rollback command: bash ${APP_ROOT}/scripts/rollback-vps.sh ${PREVIOUS_RELEASE}"
