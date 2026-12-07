#!/bin/sh
# Serve the notes on $PORT. Sync in the project-root config (or a --config
# profile) makes the serve process the mirror daemon; otherwise build once and
# fail closed, like CI.
set -eu

cd "${APP_ROOT:-/app}"

config_args=""
if [ -n "${CONFIG:-}" ]; then
  case "$CONFIG" in
    site.config.*) ;;
    *) echo "entrypoint: CONFIG must name a site.config.* file in /app, got: $CONFIG" >&2; exit 1 ;;
  esac
  [ -f "$CONFIG" ] || { echo "entrypoint: CONFIG file not found in /app: $CONFIG (mount it)" >&2; exit 1; }
  # Unquoted at every use below: it must split into two argv items.
  config_args="--config $CONFIG"
fi

# A source tree mounted over /app arrives without node_modules; install once
# per mount. Without the mount the baked-in one is used and this is a no-op.
if [ ! -d node_modules ] || [ package.json -nt node_modules ]; then
  echo "==> Installing dependencies (source tree mounted?)"
  npm ci || npm install
fi

# A fresh container has no known_hosts; accept the host key on first contact
# unless the operator brings their own ssh setup.
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o StrictHostKeyChecking=accept-new}"

# Unquoted $config_args: empty when there is no profile, else two argv items.
# --project-root-config: a notes-tree site.config.local.mjs must not arm sync.
node src/cli/config-print.ts $config_args --project-root-config --exists sync && sync=1 || sync=0

content_dir="${CONTENT_DIR:-notes}"
if [ "$sync" = 0 ] && [ ! -d "$content_dir" ]; then
  if [ -n "${CONFIG:-}" ]; then
    echo "entrypoint: content directory $content_dir is missing" >&2
    exit 1
  fi
  echo "entrypoint: $content_dir is missing; mounting it is the point — showing the project's own docs instead" >&2
  content_dir=docs
fi

if [ "$sync" = 0 ]; then
  echo "==> Building $content_dir → dist/"
  set +e
  node src/cli/build.ts $config_args --content "$content_dir"
  status=$?
  set -e
  [ "$status" -ne 0 ] && exit "$status"
  exec node src/cli/serve.ts --root dist --host 0.0.0.0 --port "${PORT:-8080}" $config_args
fi

# Sync mode: an absent content dir is the clone target; --sync arms the mirror.
serve_content_args=""
[ -n "${CONTENT_DIR:-}" ] && serve_content_args="--content $CONTENT_DIR"
echo "==> Serving on :${PORT:-8080}, syncing the notes from their remote"
exec node src/cli/serve.ts --root dist --host 0.0.0.0 --port "${PORT:-8080}" --sync $serve_content_args $config_args
