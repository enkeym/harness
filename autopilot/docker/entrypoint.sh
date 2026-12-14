#!/usr/bin/env bash
set -euo pipefail
umask 077
cd /opt/harness
if [[ "$#" -eq 0 ]]; then
  echo "Pass controller operation and profile path" >&2
  exit 2
fi
if [[ "$1" == run ]]; then
  exec node /opt/harness/autopilot/docker/supervisor.mjs "$@"
fi
if [[ "$1" == doctor ]]; then
  ./install.sh
fi
exec node /opt/harness/autopilot/controller.mjs "$@"
