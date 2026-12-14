#!/usr/bin/env bash
# Явный запуск неинтерактивной команды с сохранением полного вывода.
# Аргументы исполняются напрямую; shell-строки и hooks не используются.
set -u
MAX_OUTPUT_BYTES=13000
LOG_RETENTION_DAYS=7
LOG_KEEP_FILES=500
LOG_GRACE_MINUTES=60
if [ "$#" -eq 0 ]; then
  echo 'usage: bash brief-output.sh <command> [args...]' >&2
  exit 2
fi
log_dir=${TMPDIR:-/tmp}
log=$(mktemp "$log_dir/harness-output.XXXXXX") || exit 1
exec 9>>"$log"
flock 9 || exit 1
view=
excerpt=
trap 'rm -f -- "$view" "$excerpt"' EXIT
view=$(mktemp "$log_dir/harness-view.XXXXXX") || exit 1
excerpt=$(mktemp "$log_dir/harness-excerpt.XXXXXX") || exit 1
logs=( "$log_dir" -maxdepth 1 -type f -name 'harness-output.??????' -uid "$EUID" -perm 0600 )
remove_unlocked() (
  flock -n 8 && rm -f -- "$1"
) 8<"$1" 2>/dev/null
while IFS= read -r -d '' old_log; do
  remove_unlocked "$old_log"
done < <(find "${logs[@]}" -mmin "+$((LOG_RETENTION_DAYS * 1440))" -print0 2>/dev/null)
while IFS= read -r -d '' old_log; do
  remove_unlocked "$old_log"
done < <(find "${logs[@]}" -mmin "+$LOG_GRACE_MINUTES" -print0 2>/dev/null |
  node -e '
    const fs = require("node:fs");
    const files = [];
    for (const file of fs.readFileSync(0, "utf8").split("\0")) {
      if (!file) continue;
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile()) files.push({ file, modifiedAt: stat.mtimeMs });
    }
    files.sort((a, b) => b.modifiedAt - a.modifiedAt);
    for (const { file } of files.slice(Number(process.argv[1]))) {
      process.stdout.write(file + "\0");
    }
  ' "$LOG_KEEP_FILES")
"$@" >&9 2>&1
status=$?
touch -- "$log"
tr '\r' '\n' <"$log" >"$view"
display_lines=$(wc -l <"$view")
bytes=$(wc -c <"$log")
if [ "$status" -eq 0 ]; then
  tail -n 20 "$view" >"$excerpt"
elif [ "$display_lines" -le 80 ]; then
  cat "$view" >"$excerpt"
else
  head -n 20 "$view" >"$excerpt"
  printf '%s\n' '… середина сохранена в логе …' >>"$excerpt"
  tail -n 60 "$view" >>"$excerpt"
fi
summary=$(printf 'exit=%s; log_lines=%s; log_bytes=%s; full_log=%s' "$status" "$display_lines" "$bytes" "$log")
summary_bytes=$(printf '%s\n' "$summary" | wc -c)
truncate_marker='… вывод ограничен по размеру; полный лог сохранён …'
marker_bytes=$(printf '%s\n' "$truncate_marker" | wc -c)
excerpt_budget=$((MAX_OUTPUT_BYTES - summary_bytes - marker_bytes))
excerpt_bytes=$(wc -c <"$excerpt")
if [ "$excerpt_bytes" -gt "$excerpt_budget" ]; then
  node --input-type=module -e '
    import fs from "node:fs";
    import { pathToFileURL } from "node:url";
    const { utf8Prefix } = await import(pathToFileURL(process.argv[1]));
    process.stdout.write(utf8Prefix(fs.readFileSync(process.argv[2], "utf8"), Number(process.argv[3])));
  ' "$(dirname "$0")/context-state.mjs" "$excerpt" "$excerpt_budget"
  printf '%s\n' "$truncate_marker"
else
  cat "$excerpt"
fi
printf '%s\n' "$summary"
exit "$status"
