#!/usr/bin/env bash
set -euo pipefail

umask 077
exec 9<"${HARNESS_AUTOPILOT_SCOPE%/*}/execution.lock"
flock -n 9
bash /opt/harness/install.sh
setup_done="$HOME/.harness-autopilot-setup-done"
if [[ -n "${HARNESS_AUTOPILOT_WRITER_SETUP:-}" && ! -f "$setup_done" ]]; then
  "$HARNESS_AUTOPILOT_WRITER_SETUP" "$PWD"
  changes=$(git status --porcelain --untracked-files=normal)
  if [[ -n "$changes" ]]; then
    echo "Setup must not create tracked or non-ignored changes" >&2
    exit 1
  fi
  touch "$setup_done"
fi
exec opencode "$@"
