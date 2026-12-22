#!/usr/bin/env bash
# Put a backup of agent-radio back (made by scripts/backup.sh). DESTRUCTIVE: replaces the database of the stack.
#   scripts/restore.sh --yes <radio-<time>.db> [data-<time>.tar.gz] [uploads-<time>.tar.gz]
# Without --yes it only prints what it would do. Steps: stop the app, delete the old database and its stale -wal / -shm files, write the
# database, unpack the data archive (app-secret, clips ...), set the permissions (600 on database and app-secret), run PRAGMA integrity_check on
# the restored database, start the app. liquidsoap and icecast keep running; the app re-syncs the stations when it starts.
# The TTS provider keys inside the database are encrypted with app-secret (or APP_SECRET of .env): restore the data archive of the SAME backup,
# or keep the same APP_SECRET. Without a data archive the current app-secret stays.
# Environment: PROJECT (default agent-radio), ENV_FILE (default <main checkout>/.env), the remote Docker target like deploy.sh.
set -euo pipefail

HERE=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=scripts/lib.sh
. "$HERE/scripts/lib.sh"
load_target
die() { printf 'restore: %s\n' "$*" >&2; exit 1; }

YES=0
FILES=()
for a in "$@"; do
  case $a in
    --yes) YES=1 ;;
    -*) die "unknown option $a" ;;
    *) FILES+=("$a") ;;
  esac
done
[ ${#FILES[@]} -ge 1 ] || die 'usage: scripts/restore.sh --yes <radio-<time>.db> [data-<time>.tar.gz] [uploads-<time>.tar.gz]'
DB=""
DATA=""
UPLOADS=""
for f in "${FILES[@]}"; do
  [ -r "$f" ] || die "cannot read $f"
  case ${f##*/} in
    radio-*.db) DB=$f ;;
    data-*.tar.gz) DATA=$f ;;
    uploads-*.tar.gz) UPLOADS=$f ;;
    *) die "do not know what $f is (expected radio-*.db, data-*.tar.gz, uploads-*.tar.gz)" ;;
  esac
done
[ -n "$DB" ] || die 'the database file radio-<time>.db is required'
[ -z "$DATA" ] || gzip -t "$DATA" || die "$DATA is not a valid archive"
[ -z "$UPLOADS" ] || gzip -t "$UPLOADS" || die "$UPLOADS is not a valid archive"

echo "restore into project $PROJECT: database $DB${DATA:+, data $DATA}${UPLOADS:+, uploads $UPLOADS}"
if [ $YES != 1 ]; then
  echo 'restore: nothing changed. Add --yes to stop the app and replace its database.'
  exit 2
fi
[ -f "$ENV_FILE" ] || die "$ENV_FILE not found"

# one-off containers of the app image on the data volume (the app is stopped; they run as the app's own user, so the files get its owner)
inapp() { dc run --rm --no-deps -T --entrypoint sh app -c "$1"; }

dc stop app
inapp 'rm -f /data/radio.db /data/radio.db-wal /data/radio.db-shm'
if [ -n "$DATA" ]; then
  inapp 'tar xzf - -C /data' <"$DATA"
fi
inapp 'cat > /data/radio.db && chmod 600 /data/radio.db' <"$DB"
inapp '[ ! -e /data/app-secret ] || chmod 600 /data/app-secret'
if [ -n "$UPLOADS" ]; then
  inapp 'tar xzf - -C /music' <"$UPLOADS"
fi
dc run --rm --no-deps -T app node --input-type=module -e "
import Database from 'better-sqlite3'
const db = new Database((process.env.DATA_DIR ?? '/data') + '/radio.db', { readonly: true })
const res = db.pragma('integrity_check')
if (res.length !== 1 || res[0].integrity_check !== 'ok') {
  console.error('integrity_check of the restored database failed: ' + JSON.stringify(res).slice(0, 500))
  process.exit(3)
}
console.log('integrity_check: ok')
" || die 'the restored database failed its integrity check: the app was NOT started'
dc up -d app
echo 'restore: done. Check: docker compose ps, and the sign-in page.'
