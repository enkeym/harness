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

mkdir -p "$HOME/.rag-mcp"
if [[ ! -e "$HOME/.rag-mcp/venv" ]]; then
  ln -sfnT /opt/harness/autopilot/search/venv "$HOME/.rag-mcp/venv"
fi

exclude=$(git rev-parse --git-path info/exclude)
mkdir -p "$(dirname "$exclude")"
for pattern in /.tokensave/ /.ragsave/; do
  if ! grep -Fxq -- "$pattern" "$exclude" 2>/dev/null; then
    printf '\n%s\n' "$pattern" >> "$exclude"
  fi
done
bash /opt/harness/ai-hooks/bin/project-init.sh --required "$PWD"
exec opencode "$@"
