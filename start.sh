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
# Run ./start.sh <command> --help for flags. PORT defaults to 7060.
# PANDOC or PANDOC_BIN selects the pandoc binary.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

die() { printf '  ✗ %s\n' "$*" >&2; exit 1; }

if (( $# == 0 )); then set -- watch; fi
command_name=$1
shift
case "$command_name" in
  --help|-h|help)
    awk 'NR==1{next} /^set -euo/{exit} /^# ?/{sub(/^# ?/,""); print}' "$0"
    exit 0 ;;
  build|lint) set -- --demo-fallback "$@" ;;
  check) command_name=build; set -- --demo-fallback "$@" --check ;;
  watch) command_name=serve; set -- --watch --demo-fallback "$@" ;;
  serve|auth) ;;
  *) die "unknown command: $command_name (see ./start.sh --help)" ;;
esac

version=$(node -v) || die 'node not found (need >= 22.18)'
IFS=. read -r major minor _ <<< "${version#v}"
(( major > 22 || (major == 22 && minor >= 18) )) || die "node too old: $version, need >= 22.18"

exec node "src/cli/$command_name.ts" "$@"
