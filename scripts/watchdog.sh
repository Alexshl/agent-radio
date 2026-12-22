#!/usr/bin/env bash
# agent-radio watchdog: one pass of health checks, healing and alerting. Run it every 60 s from a systemd --user timer
# (deploy/systemd/, see README "Watchdog"). Nothing here is specific to one machine: everything comes from the environment.
#
# Checks (a problem is "down" after WATCHDOG_FAILS consecutive failed passes, default 2):
#   front    GET <base>/__front/healthz        the Caddy front is answering
#   app      GET <base>/healthz                the app is answering (through the front)
#   engine   app's /internal/health            the engine runs every station of the database (liquidsoap reachable)
#   lag      liquidsoap's log, last 2 min      more than WATCHDOG_LAG_MAX (20) "Latency is too high" lines: the engine cannot keep real time
#            (a leak of old relays did this: 113 % CPU, streams slower than live) -> restart liquidsoap
#   stream   10 s read of the public stream    valid MP3, no stalls, and after the first 3 s (icecast's start burst) a rate of at least
#            WATCHDOG_RATE_PCT (85) % of real time (STREAM_BITRATE from the env file, default 192 kbps); plus a 3 s read of the light mount
#            /stream/<id>-lo.aac (HTTP 200 and bytes). They use the monitor User-Agent: icecast's listener count (and so "listening: yes"
#            and the grace window) does not see these connections
#   tts      app's /internal/tts-test          a real synthesis (at most once per WATCHDOG_TTS_EVERY seconds, default 3600)
#   llm      app's /internal/llm-check         the AI provider still accepts the saved key (free request, once per WATCHDOG_LLM_EVERY seconds,
#            default 600); nothing to restart, only an alert, repeated at most every 12 hours
# A check that fails is run again on the next pass (the voice and AI-key checks too: their "once per N seconds" pace only applies after a pass).
# Alerting comes first, then healing: the alert is sent BEFORE the restart, so a slow restart cannot make systemd kill the pass before the alert.
# Healing: `docker compose -p <project> restart <service>` (front -> front, app -> app, engine -> liquidsoap or app, stream -> liquidsoap, then
# icecast, then front on repeated failure, tts -> app), at most once per 5 minutes per problem.
# Alerting: WATCHDOG_ALERT_CMD (a shell command; the text is in $WATCHDOG_MESSAGE and in $1) after the problem is down, repeated at most every
# 30 minutes while it lasts; a "recovered" message when it clears (only if the problem was announced). A failed alert command is not counted as
# sent: it is tried again on the next pass. Flapping: a new problem within 30 minutes of the last alert waits until that alert is 5 minutes old
# and may be announced once more in that window, so recovery + new failure costs at most one extra alert.
#
# Blind watchdog: 5 passes in a row that were killed before their end give an alert of their own.
#
# Environment:
#   WATCHDOG_REPO         checkout that holds compose.yaml (and .env) of the stack      (default: the checkout this script is in)
#   WATCHDOG_PROJECT      compose project                                               (default: agent-radio)
#   WATCHDOG_ENV_FILE     compose --env-file                                            (default: <repo>/.env)
#   WATCHDOG_BASE_URL     the front as seen from the host                               (default: http://<host>:<PORT from the env file or 8790>, host = 127.0.0.1)
#   WATCHDOG_STREAM_URL   a full listen URL (with token) to probe                       (default: read from the stack's database)
#   WATCHDOG_ALERT_CMD    e.g. 'curl -s -d "$WATCHDOG_MESSAGE" https://ntfy.sh/my-topic'
#   NO_TARGET=1           ignore <main checkout>/.deploy/target (a remote Docker); on the Docker host itself there is no such file anyway
#   WATCHDOG_STATE_DIR    counters                                                      (default: ~/.local/state/agent-radio-watchdog/<project>)
#   WATCHDOG_LAG_MAX      "Latency is too high" lines per 2 minutes that count as a failure (default 20)
#   WATCHDOG_RATE_PCT     minimum stream rate, % of the real-time byte rate (default 85)
#   WATCHDOG_FAILS, WATCHDOG_TTS_EVERY, WATCHDOG_LLM_EVERY, WATCHDOG_ALERT_EVERY (1800), WATCHDOG_HEAL_EVERY (300), WATCHDOG_FLAP_MIN (300)
# Flags:
#   --dry-run              run the real checks, but restart nothing and run no alert command (it prints what it would do)
#   --simulate a=fail,b=ok replace the real checks (names above) by these results, for testing the logic; restarts are printed, alerts are real
#   --test-alert           send one test alert through WATCHDOG_ALERT_CMD and exit (non-zero when there is no command or it failed)
#   --env-file <file>      first load KEY=VALUE lines (the format of the systemd EnvironmentFile, WATCHDOG_* keys only) from this file:
#                          scripts/watchdog.sh --env-file ~/.config/agent-radio/watchdog.env --test-alert
set -uo pipefail

# the env file has to be read before the defaults below are computed
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  if [ "${args[$i]}" = --env-file ]; then
    envf=${args[$((i + 1))]:-}
    [ -r "$envf" ] || {
      echo "watchdog: cannot read the env file '$envf'" >&2
      exit 2
    }
    while IFS= read -r line || [ -n "$line" ]; do
      case $line in
        WATCHDOG_*=*)
          val=${line#*=}
          case $val in
            \"*\") val=${val#\"}; val=${val%\"} ;;
            \'*\') val=${val#\'}; val=${val%\'} ;;
          esac
          export "${line%%=*}=$val"
          ;;
      esac
    done <"$envf"
  fi
done
unset args i envf line val

HERE=$(cd "$(dirname "$0")/.." && pwd)
REPO=${WATCHDOG_REPO:-$HERE}
PROJECT=${WATCHDOG_PROJECT:-agent-radio}
ENV_FILE=${WATCHDOG_ENV_FILE:-$REPO/.env}
FAILS_NEEDED=${WATCHDOG_FAILS:-2}
TTS_EVERY=${WATCHDOG_TTS_EVERY:-3600}
LLM_EVERY=${WATCHDOG_LLM_EVERY:-600}
ALERT_EVERY=${WATCHDOG_ALERT_EVERY:-1800}
HEAL_EVERY=${WATCHDOG_HEAL_EVERY:-300}
STATE=${WATCHDOG_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/agent-radio-watchdog/$PROJECT}
ALERT_CMD=${WATCHDOG_ALERT_CMD:-}
LAG_MAX=${WATCHDOG_LAG_MAX:-20}
RATE_PCT=${WATCHDOG_RATE_PCT:-85}
FLAP_MIN=${WATCHDOG_FLAP_MIN:-300}
NOW=${WATCHDOG_NOW:-$(date +%s)}

[ -r "$HERE/scripts/lib.sh" ] || {
  echo "watchdog: $HERE/scripts/lib.sh is missing: update the checkout this script runs from (git pull)" >&2
  exit 2
}
PROJECT=$PROJECT ENV_FILE=$ENV_FILE COMPOSE_PATH=$REPO/compose.yaml
# shellcheck source=scripts/lib.sh
. "$HERE/scripts/lib.sh"
MAIN=$(HERE=$REPO main_checkout)
load_target "$MAIN/.deploy"

DRY=0
SIM=""
TEST_ALERT=0
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) DRY=1 ;;
    --simulate)
      SIM=${2:-}
      shift
      ;;
    --test-alert) TEST_ALERT=1 ;;
    --env-file) shift ;; # already read above
    *)
      echo "watchdog: unknown option $1" >&2
      exit 2
      ;;
  esac
  shift
done

mkdir -p "$STATE"
log() { printf '%s watchdog[%s]: %s\n' "$(date +%FT%T)" "$PROJECT" "$*"; }

alert() { # <text>
  local msg="[agent-radio $PROJECT@$(hostname -s)] $1"
  if [ -z "$ALERT_CMD" ]; then
    log "ALERT (no WATCHDOG_ALERT_CMD set): $msg"
    return 0
  fi
  if [ $DRY = 1 ] && [ -z "$SIM" ]; then
    log "dry run, would alert: $msg"
    return 0
  fi
  log "ALERT: $msg"
  # returns non-zero when the command failed: the caller must not count the alert as sent
  WATCHDOG_MESSAGE=$msg timeout 20 sh -c "$ALERT_CMD" watchdog "$msg" >/dev/null 2>&1 || {
    log 'the alert command failed'
    return 1
  }
}

if [ $TEST_ALERT = 1 ]; then
  if [ -z "$ALERT_CMD" ]; then
    echo 'watchdog: WATCHDOG_ALERT_CMD is not set, so no alert can be sent. Put it into the watchdog env file and run: scripts/watchdog.sh --env-file <that file> --test-alert' >&2
    exit 1
  fi
  alert 'test alert: the watchdog can reach you' || exit 1
  exit 0
fi

exec 9>"$STATE/lock"
flock -n 9 || {
  log 'another pass is still running'
  exit 0
}
# leftovers of passes that were killed (the lock is ours, nobody else uses them)
rm -f "$STATE"/lo.?????? "$STATE"/db.??????

PORT=$(sed -n 's/^PORT=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
BITRATE=$(sed -n 's/^STREAM_BITRATE=//p' "$ENV_FILE" 2>/dev/null | tail -n 1 | tr -dc '0-9')
BITRATE=${BITRATE:-192}
MIN_RATE=$((BITRATE * 125 * RATE_PCT / 100)) # bytes per second
BASE=${WATCHDOG_BASE_URL:-http://$HOSTADDR:${PORT:-8790}}

# ---- the checks: each prints a reason on failure and returns non-zero
check_front() { curl -fsS -m 5 -o /dev/null "$BASE/__front/healthz" 2>&1; }
check_app() { curl -fsS -m 5 -o /dev/null "$BASE/healthz" 2>&1; }
check_engine() {
  app_node "const r = await fetch('http://127.0.0.1:' + (process.env.PORT ?? 8790) + '/internal/health'); const j = await r.json(); console.log(JSON.stringify(j)); process.exit(r.ok ? 0 : 1)" 2>&1
}
check_lag() {
  local n
  n=$(dc_timeout 15 logs --no-log-prefix --since 2m liquidsoap 2>&1 | grep -c 'Latency is too high') || true
  [ "${n:-0}" -le "$LAG_MAX" ] || {
    echo "liquidsoap logged 'Latency is too high' $n times in 2 min (limit $LAG_MAX): the engine does not keep real time"
    return 1
  }
}
check_stream() {
  local url=${WATCHDOG_STREAM_URL:-} lo
  if [ -z "$url" ]; then
    # a database that cannot be read is a failure, not "no stations"
    local rc_db=0 err_file
    err_file=$(mktemp "$STATE/db.XXXXXX")
    url=$(app_node "
import Database from 'better-sqlite3'
const db = new Database((process.env.DATA_DIR ?? '/data') + '/radio.db', { readonly: true })
const s = db.prepare('select id, listen_token as t from stations limit 1').get()
if (s) console.log('$BASE/stream/' + s.id + '.mp3?k=' + s.t)
" 2>"$err_file") || rc_db=$?
    if [ $rc_db -ne 0 ]; then
      echo "could not read the stations from the database (exit $rc_db): $(tr '\n' ' ' <"$err_file" | cut -c1-200)"
      rm -f "$err_file"
      return 1
    fi
    rm -f "$err_file"
  fi
  [ -n "$url" ] || return 0 # no station yet: nothing to probe
  # the light mount: /stream/<id>.mp3?k=T -> /stream/<id>-lo.aac?k=T (any bytes will do, it is not MP3)
  lo=$(printf '%s' "$url" | sed 's#\.mp3\(?\|$\)#-lo.aac\1#')
  local lo_out rc_lo=0 rc=0 out
  lo_out=$(mktemp "$STATE/lo.XXXXXX")
  python3 "$HERE/scripts/stream-probe.py" "$lo" --secs 3 --min-bytes 2000 --max-gap 3 --format any >"$lo_out" 2>&1 &
  local lo_pid=$!
  out=$(python3 "$HERE/scripts/stream-probe.py" "$url" --secs 10 --min-bytes 100000 --max-gap 3 --rate-skip 3 --min-rate "$MIN_RATE" 2>&1) || rc=$?
  wait "$lo_pid" || rc_lo=$?
  [ $rc_lo -eq 0 ] || out="$out light mount: $(cat "$lo_out")"
  rm -f "$lo_out"
  [ $rc -eq 0 ] && [ $rc_lo -eq 0 ]
  local r=$?
  [ $r -eq 0 ] || printf '%s\n' "$out"
  return $r
}
check_tts() {
  app_node "const r = await fetch('http://127.0.0.1:' + (process.env.PORT ?? 8790) + '/internal/tts-test', { method: 'POST' }); console.log(await r.text()); process.exit(r.ok ? 0 : 1)" 2>&1
}

check_llm() {
  # (404 = an app version without this check)
  app_node "const r = await fetch('http://127.0.0.1:' + (process.env.PORT ?? 8790) + '/internal/llm-check'); console.log(await r.text()); process.exit(r.ok || r.status === 404 ? 0 : 1)" 2>&1
}

sim_result() { # <name> -> ok | fail | "" (not simulated)
  local kv
  for kv in ${SIM//,/ }; do
    [ "${kv%%=*}" = "$1" ] && {
      echo "${kv#*=}"
      return
    }
  done
  # with --simulate everything not named is fine
  [ -n "$SIM" ] && echo ok
}

get() { cat "$STATE/$1.$2" 2>/dev/null || echo "${3:-0}"; }
put() { printf '%s\n' "$3" >"$STATE/$1.$2"; }

heal_plan() { # <problem> <service...>: choose the service by how many times it was tried, count the try; sets HEALED (empty = nothing to do now)
  local p=$1
  shift
  HEALED=""
  [ $# -gt 0 ] || return 0 # nothing to restart for this problem
  local tries
  tries=$(get "$p" heals)
  local svcs=("$@")
  local idx=$((tries < ${#svcs[@]} ? tries : ${#svcs[@]} - 1))
  if [ $((NOW - $(get "$p" healed_at))) -lt "$HEAL_EVERY" ]; then
    return 0
  fi
  put "$p" healed_at "$NOW"
  put "$p" heals $((tries + 1))
  HEALED=${svcs[$idx]}
}

heal_do() { # <problem>: restart HEALED (after the alert)
  [ -n "$HEALED" ] || return 0
  if [ $DRY = 1 ] || [ -n "$SIM" ]; then
    log "dry run, would run: docker compose -p $PROJECT restart $HEALED"
  else
    log "healing $1: docker compose -p $PROJECT restart $HEALED"
    dc restart "$HEALED" >/dev/null 2>&1 || log "restart of $HEALED failed"
  fi
}

# the problem alert: once per episode, then every ALERT_EVERY while it lasts; a new episode within ALERT_EVERY of the last alert waits FLAP_MIN
# and gets at most one extra alert in that window (flapping). Only a delivered alert is recorded.
alert_problem() { # <name> <text>
  local name=$1 text=$2 last since extras due=0
  last=$(get "$name" sent_at)
  since=$((NOW - last))
  extras=$(get "$name" extras)
  if [ -f "$STATE/$name.alerted_at" ]; then
    [ $((NOW - $(get "$name" alerted_at))) -ge "$ALERT_EVERY" ] && due=1
  elif [ "$since" -ge "$ALERT_EVERY" ]; then
    due=1
    extras=0
  elif [ "$extras" -lt 1 ] && [ "$since" -ge "$FLAP_MIN" ]; then
    due=1
    extras=$((extras + 1))
  fi
  [ $due = 1 ] || return 0
  alert "$text" || return 0
  put "$name" alerted_at "$NOW"
  put "$name" sent_at "$NOW"
  put "$name" extras "$extras"
}

# A pass that is killed (systemd's TimeoutStartSec, a host that hangs) checks nothing and alerts nobody. So every pass first counts itself as
# unfinished and clears the count at its end; after BLIND_AFTER unfinished passes in a row the next one says that nobody is watching.
BLIND_AFTER=5
unfinished=$(get pass unfinished)
put pass unfinished $((unfinished + 1))
if [ "$unfinished" -ge "$BLIND_AFTER" ]; then
  alert_problem pass "PROBLEM: $unfinished watchdog passes in a row were cut off before they finished (is this host or the Docker host overloaded?): the radio is not being checked"
fi

# one problem: run its check, keep the counters, alert, then heal
HEALED=""
run_check() { # <name> <check fn> <heal services...>
  local name=$1 fn=$2
  shift 2
  local out rc sim
  sim=$(sim_result "$name")
  if [ -n "$sim" ]; then
    if [ "$sim" = ok ]; then
      out=''
      rc=0
    else
      out='simulated failure'
      rc=1
    fi
  else
    out=$($fn)
    rc=$?
  fi
  if [ $rc -eq 0 ]; then
    if [ -f "$STATE/$name.down" ]; then
      # announced problems only; the next episode starts with a clean alert state (sent_at / extras keep the flapping guard)
      if [ -f "$STATE/$name.alerted_at" ]; then
        alert "RECOVERED: $name is healthy again" || true
      fi
      rm -f "$STATE/$name.down" "$STATE/$name.alerted_at"
    fi
    put "$name" fails 0
    put "$name" heals 0
    return 0
  fi
  local fails
  fails=$(($(get "$name" fails) + 1))
  put "$name" fails "$fails"
  log "$name check failed ($fails/$FAILS_NEEDED): $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-300)"
  [ "$fails" -lt "$FAILS_NEEDED" ] && return 1
  touch "$STATE/$name.down"
  heal_plan "$name" "$@"
  alert_problem "$name" "PROBLEM: $name failed $fails times in a row${HEALED:+; restarting $HEALED}. Last: $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-200)"
  heal_do "$name"
  return 1
}

# ---- one pass
if ! run_check front check_front front; then
  log 'front is down: the checks that go through it are skipped'
  exit 1
fi
status=0
run_check app check_app app || status=1
if [ $status -eq 0 ]; then
  # the engine problem is liquidsoap when it cannot be reached, the app (re-sync) when stations are missing
  run_check engine check_engine liquidsoap app || status=1
  run_check lag check_lag liquidsoap || status=1
  run_check stream check_stream liquidsoap icecast front || status=1
fi
# the voice test is expensive: once an hour (or when forced by a simulation)
last_tts=$(get tts checked_at)
if [ -n "$(sim_result tts)" ] || [ $((NOW - last_tts)) -ge "$TTS_EVERY" ]; then
  # the time is recorded only after a pass: a failing voice check is run again on the next pass
  # and the app is restarted for it at most once per TTS_EVERY: a voice that stays broken must not restart the app every few minutes
  if HEAL_EVERY=$TTS_EVERY run_check tts check_tts app; then put tts checked_at "$NOW"; else status=1; fi
fi
# the key of the AI model: only when the app answers, its own pace
if [ -n "$(sim_result llm)" ] || { [ $status -eq 0 ] && [ $((NOW - $(get llm checked_at))) -ge "$LLM_EVERY" ]; }; then
  if ALERT_EVERY=43200 run_check llm check_llm; then put llm checked_at "$NOW"; else status=1; fi
fi
if [ -f "$STATE/pass.alerted_at" ]; then
  alert 'RECOVERED: the watchdog finishes its passes again' || true
  rm -f "$STATE/pass.alerted_at"
fi
put pass unfinished 0
[ $status -eq 0 ] && log 'all checks passed'
exit $status
