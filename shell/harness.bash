case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) export PATH="$HOME/.local/bin:$PATH" ;;
esac

export BASH_ENV="${BASH_ENV:-$HOME/.config/harness/bashrc}"

harness_env="${HARNESS_ENV_FILE:-$HOME/.config/harness/repo/.env.local}"

if [ "${HARNESS_AUTOPILOT_ISOLATED_ENV:-}" != 1 ] && [ -f "$harness_env" ]; then
  case $- in
    *a*) . "$harness_env" ;;
    *) set -a; . "$harness_env"; set +a ;;
  esac
fi
