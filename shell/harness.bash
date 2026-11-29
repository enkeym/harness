case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) export PATH="$HOME/.local/bin:$PATH" ;;
esac

export BASH_ENV="${BASH_ENV:-$HOME/.config/harness/bashrc}"

harness_env_file="${XDG_CONFIG_HOME:-$HOME/.config}/harness/env"
if [ -f "$harness_env_file" ]; then
  case $- in
    *a*) set +a; harness_restore_allexport=1 ;;
    *) harness_restore_allexport= ;;
  esac
  harness_names=$(
    export -p | awk '
      function scan(s, i, c, n) {
        n = length(s)
        for (i = 1; i <= n; i++) {
          c = substr(s, i, 1)
          if (q == 0) {
            if (c == "\\") i++
            else if (c == "'"'"'") q = 1
            else if (c == "\"") q = 2
            else if (c == "$" && substr(s, i + 1, 1) == "'"'"'") { q = 3; i++ }
          } else if (q == 1) {
            if (c == "'"'"'") q = 0
          } else if (q == 2) {
            if (c == "\\") i++
            else if (c == "\"") q = 0
          } else if (q == 3) {
            if (c == "\\") i++
            else if (c == "'"'"'") q = 0
          }
        }
      }
      function trailing(s, i, n) {
        n = length(s)
        i = n
        while (i > 0 && substr(s, i, 1) == "\\") i--
        return n - i
      }
      BEGIN { q = 0; cont = 0 }
      {
        if (q == 0 && !cont) {
          if (match($0, /^(export|declare|typeset)([ \t]+-[A-Za-z]+)*[ \t]+/)) {
            rest = substr($0, RLENGTH + 1)
            if (match(rest, /^[A-Za-z_][A-Za-z0-9_]*/)) {
              name = substr(rest, 1, RLENGTH)
              if (!seen[name]++) print name
            }
          }
        }
        cont = (q == 0 && trailing($0) % 2 == 1)
        scan($0)
      }
    '
  )
  harness_i=0
  while IFS= read -r harness_name; do
    [ -n "$harness_name" ] || continue
    case "$harness_name" in
      [A-Za-z_]*) ;;
      *) continue ;;
    esac
    case "$harness_name" in
      *[!A-Za-z0-9_]*) continue ;;
    esac
    harness_i=$((harness_i + 1))
    eval "harness_present_$harness_i=\${$harness_name+x}"
    eval "harness_present=\$harness_present_$harness_i"
    if [ "$harness_present" = x ]; then
      eval "harness_saved_value_$harness_i=\${$harness_name}"
    fi
  done <<EOF
$harness_names
EOF
  [ -n "$harness_restore_allexport" ] && set -a
  case $- in
    *a*) . "$harness_env_file" ;;
    *) set -a; . "$harness_env_file"; set +a ;;
  esac
  set +a
  harness_i=0
  while IFS= read -r harness_name; do
    [ -n "$harness_name" ] || continue
    case "$harness_name" in
      [A-Za-z_]*) ;;
      *) continue ;;
    esac
    case "$harness_name" in
      *[!A-Za-z0-9_]*) continue ;;
    esac
    harness_i=$((harness_i + 1))
    eval "harness_present=\$harness_present_$harness_i"
    eval "harness_now=\${$harness_name+x}"
    if [ "$harness_present" = x ]; then
      eval "harness_now_value=\${$harness_name-}"
      eval "harness_wanted_value=\$harness_saved_value_$harness_i"
      if [ "$harness_now" != x ] || [ "$harness_now_value" != "$harness_wanted_value" ]; then
        eval "$harness_name=\$harness_saved_value_$harness_i"
        export "$harness_name"
      fi
    elif [ "$harness_now" = x ]; then
      unset "$harness_name"
      export "$harness_name"
    fi
    unset "harness_present_$harness_i" "harness_saved_value_$harness_i"
  done <<EOF
$harness_names
EOF
  unset harness_names harness_name harness_i
  unset harness_present harness_now harness_now_value harness_wanted_value
  if [ -n "$harness_restore_allexport" ]; then
    unset harness_restore_allexport
    set -a
  fi
fi
unset harness_env_file
