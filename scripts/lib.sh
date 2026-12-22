# Helpers shared by scripts/deploy.sh, watchdog.sh, backup.sh and diag-tail.sh. Source it, do not run it:
#   HERE=<checkout>; PROJECT=<compose project>; ENV_FILE=<compose --env-file>; . "$HERE/scripts/lib.sh"; load_target
#
# Where the stack runs: without <main checkout>/.deploy/target the local Docker is used. With it (git-ignored, local), see deploy.sh:
#   DOCKER_HOST=ssh://user@host     every docker / compose call goes to that host
#   TARGET_ADDR=host                the address the stacks publish their ports on (HOSTADDR)
# On the Docker host itself (the watchdog runs there) no such file exists, so everything stays local. NO_TARGET=1 ignores the file.
# A copy of the repo on the Docker host must carry this file next to the scripts that source it.

LIB_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
HERE=${HERE:-$LIB_ROOT}
REPO=${REPO:-$HERE}
PROJECT=${PROJECT:-agent-radio}
COMPOSE_PATH=${COMPOSE_PATH:-$HERE/compose.yaml}

say() { printf '%s\n' "$*"; }

# the checkout that owns .env / .deploy (a worktree points to the main one through its git common dir; no git = this folder)
main_checkout() {
  local common
  common=$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || {
    printf '%s\n' "$HERE"
    return 0
  }
  dirname "$common"
}
MAIN=${MAIN:-$(main_checkout)}
ENV_FILE=${ENV_FILE:-$MAIN/.env}

# exports DOCKER_HOST and sets HOSTADDR from <state dir>/target, when it exists
load_target() {
  local state=${1:-$MAIN/.deploy}
  HOSTADDR=127.0.0.1
  if [ "${NO_TARGET:-0}" != 1 ] && [ -f "$state/target" ]; then
    # shellcheck disable=SC1091
    . "$state/target"
    [ -z "${DOCKER_HOST:-}" ] || export DOCKER_HOST
    HOSTADDR=${TARGET_ADDR:-127.0.0.1}
  fi
}

# every compose call goes through here: one project, one env file, one compose file
dc() { docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$COMPOSE_PATH" "$@"; }
dc_timeout() { # <seconds> <compose args...>: dc with a time limit
  local secs=$1
  shift
  timeout "$secs" docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$COMPOSE_PATH" "$@"
}

# run a node snippet inside the app container (it talks to its own stack only); APP_NODE_TIMEOUT seconds at most (default 40)
app_node() { dc_timeout "${APP_NODE_TIMEOUT:-40}" exec -T app node --input-type=module -e "$1"; }

file_hash() { sha256sum "$1" | cut -d' ' -f1; }
