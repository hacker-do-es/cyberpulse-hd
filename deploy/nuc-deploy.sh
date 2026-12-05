#!/usr/bin/env bash
# =============================================================================
# CyberPulse HD: deploy a commit on the NUC, with automatic rollback.
#
#   cd ~/cyberpulse-hd && ./src/deploy/nuc-deploy.sh <bundle> [--image <tag>]
#
#   <bundle>       git bundle whose HEAD is the commit to deploy (its base
#                  must already be in ./src).
#   --image <tag>  reuse an image already built and tested (cyberpulse-hd:<tag>)
#                  instead of building; it is retagged with the commit.
#
# Steps: check out the commit in ./src (detached) -> build the image (the
# Dockerfile runs the typecheck and the tests) -> back up the database from
# the running container -> point the compose default tag at the commit ->
# up -d -> wait for healthy -> check integrity, foreign keys, the public URL
# (200) and an API call without a session (401). If anything after "up"
# fails, the previous compose file goes back, the old image is started again
# and the script exits 1 (the backup to restore, if the new version migrated
# the database, is printed). Then rotation: newest 10 database backups,
# newest 5 compose copies; the bundle is removed.
#
# Settings (environment, defaults for the production NUC):
#   CP_DIR=~/cyberpulse-hd  CP_CONTAINER=cyberpulse-hd  CP_IMAGE=cyberpulse-hd
#   CP_URL=https://cyberpulse.hacker-do.es  CP_KEEP_BACKUPS=10  CP_KEEP_COMPOSE=5
# =============================================================================
set -euo pipefail

DIR="${CP_DIR:-$HOME/cyberpulse-hd}"
CONTAINER="${CP_CONTAINER:-cyberpulse-hd}"
IMAGE="${CP_IMAGE:-cyberpulse-hd}"
URL="${CP_URL:-https://cyberpulse.hacker-do.es}"
KEEP_BACKUPS="${CP_KEEP_BACKUPS:-10}"
KEEP_COMPOSE="${CP_KEEP_COMPOSE:-5}"
HEALTH_WAIT="${CP_HEALTH_WAIT:-240}"

log() { printf '[deploy %s] %s\n' "$(TZ=Europe/Madrid date +%H:%M:%S)" "$*"; }
die() { log "ERROR: $*"; exit 1; }

[ $# -ge 1 ] || die "usage: $0 <bundle> [--image <tag>]"
BUNDLE="$(realpath "$1")"; shift
FROM_IMAGE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --image) FROM_IMAGE="${2:?--image needs a tag}"; shift 2 ;;
    *) die "unknown option $1" ;;
  esac
done

cd "$DIR"
[ -f docker-compose.yml ] || die "no docker-compose.yml in $DIR"
[ -f "$BUNDLE" ] || die "bundle not found: $BUNDLE"
mkdir -p backups

PREV_TAG="$(grep -oE 'IMAGE_TAG:-[0-9a-zA-Z._-]+' docker-compose.yml | head -1 | cut -d- -f2-)"
[ -n "$PREV_TAG" ] || die "no IMAGE_TAG default in docker-compose.yml"
RUNNING="$(docker inspect -f '{{.Config.Image}}' "$CONTAINER" 2>/dev/null || true)"
log "current: compose default $PREV_TAG, container runs ${RUNNING:-nothing}"

# --- 1. source ----------------------------------------------------------------
git -C src fetch -q "$BUNDLE" HEAD
git -C src checkout -q --detach FETCH_HEAD
NEW_TAG="$(git -C src rev-parse --short=7 HEAD)"
log "source: $(git -C src log --oneline -1)"
[ "$NEW_TAG" != "$PREV_TAG" ] || die "$NEW_TAG is already the deployed version"

# --- 2. image -----------------------------------------------------------------
if [ -n "$FROM_IMAGE" ]; then
  docker image inspect "$IMAGE:$FROM_IMAGE" >/dev/null 2>&1 || die "image $IMAGE:$FROM_IMAGE not found"
  docker tag "$IMAGE:$FROM_IMAGE" "$IMAGE:$NEW_TAG"
  log "image: $IMAGE:$FROM_IMAGE retagged as $NEW_TAG"
else
  log "image: building $IMAGE:$NEW_TAG (typecheck + tests run inside)"
  docker build -q -t "$IMAGE:$NEW_TAG" src/app >/dev/null || die "build failed: nothing was changed"
fi

# --- 3. database backup --------------------------------------------------------
STAMP="$(TZ=Europe/Madrid date +%Y%m%d-%H%M)"
BK="cyberpulse-pre-$NEW_TAG-$STAMP.db"
docker exec -w /app "$CONTAINER" node -e "
  const D = require('better-sqlite3');
  new D('/app/data/cyberpulse.db', { readonly: true }).backup('/app/data/$BK').then(() => 0, (e) => { console.error(e); process.exit(1); });
" || die "database backup failed: nothing was changed"
docker cp "$CONTAINER:/app/data/$BK" "backups/$BK" >/dev/null
docker exec -u 0 "$CONTAINER" rm -f "/app/data/$BK"
[ "$(python3 -c "import sqlite3,sys;print(sqlite3.connect('backups/$BK').execute('pragma integrity_check').fetchone()[0])")" = ok ] \
  || die "backup backups/$BK is not a sound database: nothing was changed"
log "backup: backups/$BK ($(du -h "backups/$BK" | cut -f1))"

# --- 4. switch ----------------------------------------------------------------
cp docker-compose.yml "docker-compose.yml.bak-pre-$NEW_TAG"
sed -i -E "s/IMAGE_TAG:-[0-9a-zA-Z._-]+/IMAGE_TAG:-$NEW_TAG/" docker-compose.yml

wait_healthy() {
  local s=""
  for _ in $(seq 1 $((HEALTH_WAIT / 3))); do
    s="$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || echo missing)"
    [ "$s" = healthy ] && return 0
    [ "$s" = unhealthy ] && break
    sleep 3
  done
  log "container is $s"
  return 1
}

rollback() {
  log "ROLLBACK to $PREV_TAG: $*"
  cp "docker-compose.yml.bak-pre-$NEW_TAG" docker-compose.yml
  docker compose up -d >/dev/null 2>&1 || true
  if wait_healthy; then log "rolled back: $PREV_TAG is running and healthy"; else log "rollback container NOT healthy: look at docker logs $CONTAINER"; fi
  log "if $NEW_TAG migrated the database and $PREV_TAG misbehaves, restore backups/$BK"
  exit 1
}

log "starting $NEW_TAG"
docker compose up -d >/dev/null 2>&1 || rollback "docker compose up failed"
wait_healthy || rollback "not healthy after ${HEALTH_WAIT}s"
[ "$(docker inspect -f '{{.Config.Image}}' "$CONTAINER")" = "$IMAGE:$NEW_TAG" ] || rollback "container is not running $IMAGE:$NEW_TAG"

# --- 5. checks ----------------------------------------------------------------
CHECK="$(docker exec -w /app "$CONTAINER" node -e "
  const D = require('better-sqlite3');
  const d = new D('/app/data/cyberpulse.db', { readonly: true });
  console.log(d.pragma('integrity_check')[0].integrity_check + ' ' + d.pragma('foreign_key_check').length);
")" || rollback "database check failed to run"
[ "$CHECK" = "ok 0" ] || rollback "database check: $CHECK (integrity, foreign key errors)"
PUB="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$URL/")"
[ "$PUB" = 200 ] || rollback "$URL/ answered $PUB"
ANON="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$URL/api/risk")"
[ "$ANON" = 401 ] || rollback "$URL/api/risk without a session answered $ANON"
docker logs --since 5m "$CONTAINER" 2>&1 | grep -E '^\[DB\]' | sed 's/^/  /' || true
log "OK: $NEW_TAG healthy, database ok, public 200, anonymous API 401 (rollback: IMAGE_TAG=$PREV_TAG)"

# --- 6. rotation --------------------------------------------------------------
ls -1t backups/cyberpulse-pre-*.db 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | xargs -r rm -f --
ls -1t docker-compose.yml.bak-pre-* 2>/dev/null | tail -n +$((KEEP_COMPOSE + 1)) | xargs -r rm -f --
rm -f "$BUNDLE"
log "kept the newest $KEEP_BACKUPS database backups and $KEEP_COMPOSE compose copies"
