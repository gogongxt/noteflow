#!/usr/bin/env bash
# Usage:
#   ./start.sh              watch for changes and preview (default)
#   ./start.sh watch        rebuild on change + preview at http://localhost:7060
#   ./start.sh build        build to dist/ and pin missing abbrlinks in the notes
#   ./start.sh check        CI gate: write dist/, never notes, cache or network
#   ./start.sh serve        preview an existing dist/ (optional port: serve 7061)
#                         --host 0.0.0.0 exposes it; --sync arms the mirror daemon
#   ./start.sh lint         check descriptions, duplicate titles, orphans and links
#   ./start.sh auth setup   set a password and enroll an authenticator with a QR code
#
# Build, serve and watch accept --public-only: no private tree or admin login.
# Build, serve, watch and lint accept --config <file>; --help lists command flags.
# PORT selects the preview port (default 7060); PANDOC selects the pandoc binary.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

if [ -t 1 ]; then
  DIM=$'\033[2m'; RED=$'\033[31m'; GREEN=$'\033[32m'; BLUE=$'\033[34m'; RESET=$'\033[0m'
else
  DIM=''; RED=''; GREEN=''; BLUE=''; RESET=''
fi
info() { printf '%s==>%s %s\n' "$BLUE" "$RESET" "$*"; }
ok()   { printf '%s  ✓%s %s\n' "$GREEN" "$RESET" "$*"; }
die()  { printf '%s  ✗%s %s\n' "$RED" "$RESET" "$*" >&2; exit 1; }

case "${1:-}" in
  build|check|serve|watch|lint|auth)
    for _a in "$@"; do
      case "$_a" in -h|--help)
        command_name="$1"
        [ "$command_name" = check ] && command_name=build
        exec node src/cli/help.ts "$command_name"
      ;; esac
    done
    ;;
  --help|-h|help)
    awk 'NR==1{next} /^set -euo/{exit} /^# ?/{sub(/^# ?/,""); print}' "$0"
    exit 0
    ;;
esac

CONFIG_FILE=""
_scan_prev=""
for _a in "$@"; do
  if [ "$_scan_prev" = "--config" ]; then CONFIG_FILE="$_a"; fi
  case "$_a" in --config=*) CONFIG_FILE="${_a#--config=}" ;; esac
  _scan_prev="$_a"
done
HAS_CONFIG_ARG=0
[ -n "$CONFIG_FILE" ] && HAS_CONFIG_ARG=1

if [ "$HAS_CONFIG_ARG" = 1 ]; then
  CFG_OUT="$(node src/cli/config-print.ts --config "$CONFIG_FILE" contentDir outDir)" || die "failed to read config"
else
  CFG_OUT="$(node src/cli/config-print.ts contentDir outDir)" || die "failed to read config"
fi
mapfile -t CFG <<< "$CFG_OUT"
CONTENT_DIR="${CFG[0]:-notes}"
OUT_DIR="${CFG[1]:-dist}"
if [ "$HAS_CONFIG_ARG" = 0 ] && [ ! -d "$CONTENT_DIR" ] && [ -d docs ]; then
  printf '  ! %s/ not found; building the docs content in docs/ as a demo\n' "$CONTENT_DIR" >&2
  CONTENT_DIR=docs
fi
PORT="${PORT:-7060}"
PANDOC="${PANDOC:-pandoc}"

validate_port() {
  if ! [[ "$1" =~ ^[0-9]+$ ]] || [ "$1" -lt 1 ] || [ "$1" -gt 65535 ]; then
    die "invalid port: $1"
  fi
}

need_node() {
  command -v node >/dev/null 2>&1 || die "node not found (need >= 22.18)"
  local v major minor
  v="$(node -v)"; v="${v#v}"
  major="${v%%.*}"; minor="${v#*.}"; minor="${minor%%.*}"
  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 18 ]; }; then
    die "node too old: $(node -v), need >= 22.18 (the builder runs .ts natively)"
  fi
  ok "node $(node -v)"
}

prepare_build() {
  need_node
  command -v "$PANDOC" >/dev/null 2>&1 || die "pandoc not found (need >= 3.0, see https://pandoc.org/installing.html)"
  local ver major
  ver="$("$PANDOC" --version | head -1 | sed 's/^pandoc //')" || die "failed to determine pandoc version"
  major="${ver%%.*}"
  [ "${major:-0}" -ge 3 ] || die "pandoc too old: $ver, need >= 3.0"
  [ -d "$CONTENT_DIR" ] || die "content directory not found: $CONTENT_DIR"
  PANDOC_BIN="$(command -v "$PANDOC")"
  export PANDOC_BIN
}

run_content_cli() {
  local cli="$1"
  shift
  if [ "$HAS_CONFIG_ARG" = 1 ]; then
    node "$cli" "$@"
  else
    node "$cli" --content "$CONTENT_DIR" "$@"
  fi
}

do_build() {
  prepare_build
  info "Building site → $OUT_DIR/"
  run_content_cli src/cli/build.ts "$@"
  ok "Build complete"
}

# Only a stale preview belonging to this project may be stopped automatically.
port_pids() {
  if command -v ss >/dev/null 2>&1; then
    ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u || true
  elif command -v lsof >/dev/null 2>&1; then
    lsof -wn -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | sort -u || true
  fi
}

free_port() {
  local pids cmd pid
  pids="$(port_pids)"
  [ -n "$pids" ] || return 0
  for pid in $pids; do
    cmd="$(ps -o args= -p "$pid" 2>/dev/null || true)"
    case "$cmd" in
      *src/cli/serve.ts*) [[ "$cmd" == *--sync* ]] || continue ;;
    esac
    printf '%s  !%s port %s is held by another process (pid %s): %s\n' "$RED" "$RESET" "$PORT" "$pid" "${cmd:-unknown}" >&2
    die "refusing to kill it; stop it yourself or pick another port: ./start.sh serve 7061"
  done
  # Word splitting is intended: $pids is a newline-separated PID list.
  # shellcheck disable=SC2086
  kill $pids 2>/dev/null || true
  for _ in $(seq 1 20); do
    [ -z "$(port_pids)" ] && { ok "Stopped the previous preview (pid $pids)"; return 0; }
    sleep 0.1
  done
  # shellcheck disable=SC2086
  kill -9 $pids 2>/dev/null || true
  sleep 0.2
  [ -z "$(port_pids)" ] || die "port $PORT is still in use after killing pid $pids"
  ok "Stopped the previous preview (pid $pids)"
}

do_serve() {
  case " $* " in
    *" --sync "*) ;;
    *) [ -d "$OUT_DIR" ] || die "$OUT_DIR/ does not exist; run ./start.sh build first" ;;
  esac
  need_node
  free_port
  info "Local preview http://localhost:${PORT}/  ${DIM}(Ctrl+C to stop)${RESET}"
  exec node src/cli/serve.ts --root "$OUT_DIR" --port "$PORT" "$@"
}

do_watch() {
  prepare_build
  free_port
  local watch_pid=
  trap '[ -n "$watch_pid" ] && kill "$watch_pid" 2>/dev/null || true' EXIT INT TERM HUP
  if [ "$HAS_CONFIG_ARG" = 1 ]; then
    node src/cli/watch.ts "$@" &
  else
    node src/cli/watch.ts --content "$CONTENT_DIR" "$@" &
  fi
  watch_pid=$!
  info "Watching for changes; preview http://localhost:${PORT}/  ${DIM}(Ctrl+C to stop both)${RESET}"
  node src/cli/serve.ts --root "$OUT_DIR" --port "$PORT" --dev "$@"
}

case "${1:-watch}" in
  watch) shift; do_watch "$@" ;;
  build) shift; do_build "$@" ;;
  check) shift; do_build --check "$@" ;;
  serve)
    shift
    if [[ "${1:-}" =~ ^[0-9]+$ ]]; then PORT="$1"; shift; fi
    validate_port "$PORT"
    do_serve "$@"
    ;;
  lint) shift; prepare_build; run_content_cli src/cli/lint.ts "$@" ;;
  auth) shift; need_node; exec node src/cli/auth.ts "$@" ;;
  *) die "unknown command: ${1:-} (see ./start.sh --help)" ;;
esac
