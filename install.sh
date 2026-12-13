#!/usr/bin/env bash
set -euo pipefail
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) echo "Используйте WSL." >&2; exit 2 ;; esac
HARNESS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ "${1:-}" = "--venv" ]; then
  exec bash "$HARNESS/bin/ragsave-venv.sh"
fi
for arg in "$@"; do
  if [ "$arg" = "--uninstall" ]; then
    exec node "$HARNESS/bin/opencode-install.mjs" "$@"
  fi
done
npm_local() { npm_config_global=false npm "$@"; }
if ! npm_local --prefix "$HARNESS/opencode" ls --all --omit=dev >/dev/null 2>&1; then
  for arg in "$@"; do
    if [ "$arg" = "--check" ]; then
      echo 'Установите зависимости: ./install.sh' >&2
      exit 1
    fi
  done
  npm_local --prefix "$HARNESS/opencode" ci --ignore-scripts
fi
exec node "$HARNESS/bin/opencode-install.mjs" "$@"
