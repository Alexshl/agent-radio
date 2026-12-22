#!/usr/bin/env bash
# Backup of agent-radio. Run from the repo folder while the stack is up:
#   scripts/backup.sh [--with-uploads] [--rotate-only] [target-dir]        (default target: ./backups)
#
# What is saved:
#   radio-<time>.db         a consistent SQLite copy; PRAGMA integrity_check is run on the copy and the copy is compared by checksum after it
#                           left the container. Any failure stops the script with a non-zero exit and removes the partial files.
#   data-<time>.tar.gz      the data volume without the database and the piper models (app-secret, clips, diag logs, ...; the models are downloaded again)
#   uploads-<time>.tar.gz   ONLY with --with-uploads (or BACKUP_UPLOADS=1): the music uploaded through the web UI, MUSIC_DIR/uploads.
#                           It is NOT saved by default (it may be large), and the rest of MUSIC_DIR (your own music folder) and .trash/ never are.
# Keep app-secret together with the database: the TTS provider keys inside the database are encrypted with it.
# To put a backup back: scripts/restore.sh (see INSTALL.md "Restore").
#
# Rotation (after a successful backup): the newest BACKUP_KEEP_LAST (default 30) backups are kept, and the newest one of each of the last
# BACKUP_KEEP_MONTHS (default 12) months. Only files named exactly radio-/data-/uploads-<YYYYMMDD-HHMMSS>.(db|tar.gz) in the target are ever deleted.
#
# Environment: PROJECT (compose project, default agent-radio), ENV_FILE (compose --env-file, default <main checkout>/.env); with
# <main checkout>/.deploy/target a remote Docker is used, like deploy.sh does.
set -euo pipefail

HERE=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=scripts/lib.sh
. "$HERE/scripts/lib.sh"
load_target
cd "$HERE"

APP_NODE_TIMEOUT=${APP_NODE_TIMEOUT:-600} # a large database takes a while
KEEP_LAST=${BACKUP_KEEP_LAST:-30}
KEEP_MONTHS=${BACKUP_KEEP_MONTHS:-12}
UPLOADS=${BACKUP_UPLOADS:-0}
ROTATE_ONLY=0
OUT=""
for a in "$@"; do
  case $a in
    --with-uploads) UPLOADS=1 ;;
    --rotate-only) ROTATE_ONLY=1 ;;
    -*)
      echo "backup: unknown option $a" >&2
      exit 2
      ;;
    *) OUT=$a ;;
  esac
done
OUT=${OUT:-./backups}
case $KEEP_LAST$KEEP_MONTHS in *[!0-9]*)
  echo 'backup: BACKUP_KEEP_LAST and BACKUP_KEEP_MONTHS must be numbers' >&2
  exit 2
  ;;
esac

rotate() { # delete the backups that are neither among the newest KEEP_LAST nor the newest of one of the last KEEP_MONTHS months
  local f ts n=0 months=0 keep m
  local -A seen_month=()
  local -a stamps=()
  for f in "$OUT"/radio-*.db; do
    [ -e "$f" ] || continue
    ts=${f##*/radio-}
    ts=${ts%.db}
    [[ $ts =~ ^[0-9]{8}-[0-9]{6}$ ]] && stamps+=("$ts")
  done
  [ ${#stamps[@]} -gt 0 ] || return 0
  # newest first
  mapfile -t stamps < <(printf '%s\n' "${stamps[@]}" | sort -r)
  for ts in "${stamps[@]}"; do
    n=$((n + 1))
    keep=0
    [ "$n" -le "$KEEP_LAST" ] && keep=1
    m=${ts:0:6}
    if [ -z "${seen_month[$m]:-}" ] && [ "$months" -lt "$KEEP_MONTHS" ]; then
      seen_month[$m]=1
      months=$((months + 1))
      keep=1
    fi
    [ $keep = 1 ] && continue
    rm -f -- "$OUT/radio-$ts.db" "$OUT/data-$ts.tar.gz" "$OUT/uploads-$ts.tar.gz"
    echo "backup: rotated out $ts"
  done
}

if [ $ROTATE_ONLY = 1 ]; then
  rotate
  exit 0
fi

TS=$(date +%Y%m%d-%H%M%S)
mkdir -p "$OUT"
REMOTE_TMP=/tmp/ar-backup-$TS.db
DB_OUT="$OUT/radio-$TS.db"
DATA_OUT="$OUT/data-$TS.tar.gz"
UPLOADS_OUT="$OUT/uploads-$TS.tar.gz"

ok=0
cleanup() {
  dc exec -T app rm -f "$REMOTE_TMP" "$REMOTE_TMP-wal" "$REMOTE_TMP-shm" >/dev/null 2>&1 || true
  if [ $ok != 1 ]; then
    rm -f -- "$DB_OUT" "$DATA_OUT" "$UPLOADS_OUT"
    echo "backup: FAILED, the partial files were removed" >&2
  fi
}
trap cleanup EXIT

# the copy is made by SQLite itself (consistent while the app writes) and checked right there
app_node "
import Database from 'better-sqlite3'
const db = new Database(process.env.DB_PATH ?? (process.env.DATA_DIR ?? '/data') + '/radio.db', { readonly: true })
await db.backup('$REMOTE_TMP')
db.close()
const copy = new Database('$REMOTE_TMP', { readonly: true })
const res = copy.pragma('integrity_check')
if (res.length !== 1 || res[0].integrity_check !== 'ok') {
  console.error('integrity_check of the backup copy failed: ' + JSON.stringify(res).slice(0, 500))
  process.exit(3)
}
copy.close()
"
dc cp "app:$REMOTE_TMP" "$DB_OUT"
want=$(dc exec -T app sha256sum "$REMOTE_TMP" | cut -d' ' -f1)
have=$(file_hash "$DB_OUT")
[ -n "$want" ] && [ "$want" = "$have" ] || {
  echo "backup: the database copy changed on its way out of the container (sha256 $have, expected $want)" >&2
  exit 1
}

dc exec -T app tar czf - -C /data --exclude='./radio.db*' --exclude=./piper . >"$DATA_OUT"
gzip -t "$DATA_OUT"
if [ "$UPLOADS" = 1 ]; then
  if dc exec -T app test -d /music/uploads; then
    dc exec -T app tar czf - -C /music uploads >"$UPLOADS_OUT"
    gzip -t "$UPLOADS_OUT"
  else
    echo 'backup: there is no MUSIC_DIR/uploads folder yet, nothing to save there'
  fi
fi
chmod 600 "$DB_OUT" "$DATA_OUT"
[ ! -e "$UPLOADS_OUT" ] || chmod 600 "$UPLOADS_OUT"
ok=1
echo "backup: $DB_OUT  $DATA_OUT"
if [ -e "$UPLOADS_OUT" ]; then
  echo "backup: $UPLOADS_OUT"
elif [ "$UPLOADS" != 1 ]; then
  echo "backup: uploaded music (MUSIC_DIR/uploads) is not included; add --with-uploads to save it"
fi
rotate
