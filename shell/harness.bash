case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) export PATH="$HOME/.local/bin:$PATH" ;;
esac

export BASH_ENV="${BASH_ENV:-$HOME/.config/harness/bashrc}"

harness_env="${HARNESS_ENV_FILE:-$HOME/.config/harness/repo/.env}"

harness_env_key() {
  _harness_env_line=$1
  case "$_harness_env_line" in
    *'='*) ;;
    *) return 1 ;;
  esac
  _harness_env_line=${_harness_env_line#"${_harness_env_line%%[![:space:]]*}"}
  case "$_harness_env_line" in
    ''|'#'*) return 1 ;;
    export[[:space:]]*)
      _harness_env_line=${_harness_env_line#export}
      _harness_env_line=${_harness_env_line#"${_harness_env_line%%[![:space:]]*}"}
      ;;
  esac
  _harness_env_key_name=${_harness_env_line%%=*}
  _harness_env_key_name=${_harness_env_key_name%"${_harness_env_key_name##*[![:space:]]}"}
  case "$_harness_env_key_name" in
    ''|[0-9]*|*[!A-Za-z0-9_]*) return 1 ;;
  esac
  return 0
}

harness_load_env() {
  _harness_env_file=$1
  while IFS= read -r _harness_env_line || [ -n "$_harness_env_line" ]; do
    harness_env_key "$_harness_env_line" || continue
    eval "_harness_env_prev_set_${_harness_env_key_name}=\${${_harness_env_key_name}+1}"
    eval "_harness_env_prev_val_${_harness_env_key_name}=\${${_harness_env_key_name}-}"
  done < "$_harness_env_file"
  _harness_env_had_a=0
  case $- in
    *a*) _harness_env_had_a=1 ;;
  esac
  set -a
  . "$_harness_env_file"
  if [ "$_harness_env_had_a" = 0 ]; then set +a; fi
  while IFS= read -r _harness_env_line || [ -n "$_harness_env_line" ]; do
    harness_env_key "$_harness_env_line" || continue
    eval "_harness_env_current=\${${_harness_env_key_name}-}"
    if [ -n "$_harness_env_current" ]; then continue; fi
    eval "_harness_env_was_set=\${_harness_env_prev_set_${_harness_env_key_name}-}"
    if [ -n "$_harness_env_was_set" ]; then
      eval "_harness_env_prev=\${_harness_env_prev_val_${_harness_env_key_name}-}"
      eval "${_harness_env_key_name}=\"\$_harness_env_prev\""
      export "$_harness_env_key_name"
    else
      unset "$_harness_env_key_name"
    fi
  done < "$_harness_env_file"
  while IFS= read -r _harness_env_line || [ -n "$_harness_env_line" ]; do
    harness_env_key "$_harness_env_line" || continue
    unset "_harness_env_prev_set_${_harness_env_key_name}" "_harness_env_prev_val_${_harness_env_key_name}"
  done < "$_harness_env_file"
  unset _harness_env_file _harness_env_line _harness_env_key_name _harness_env_had_a _harness_env_current _harness_env_was_set _harness_env_prev
}

if [ "${HARNESS_AUTOPILOT_ISOLATED_ENV:-}" != 1 ] && [ -f "$harness_env" ]; then
  harness_load_env "$harness_env"
fi
unset -f harness_env_key harness_load_env
