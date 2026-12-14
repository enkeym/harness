---
paths:
  - "ai-hooks/bin/background.sh"
  - "ai-hooks/bin/project-init.sh"
  - "ai-hooks/test/test-project-init.mjs"
  - "ai-hooks/bin/ragsave-sync.sh"
  - "ai-hooks/bin/tokensave-sync.sh"
  - "ai-hooks/test/test-tokensave-sync.mjs"
  - "ai-hooks/bin/log-error.sh"
  - "ai-hooks/test/test-ragsave-sync.mjs"
  - "opencode/harness.js"
  - "ai-hooks/test/test-opencode-events.mjs"
---

## Жизненный цикл индексов
- `session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted` — `opencode/harness.js` подписывается на поток OpenCode V2 и запускает оба sync-скрипта с `context.location.directory`; при загрузке дополнительно прогревается RAG. `ai-hooks/test/test-opencode-events.mjs` проверяет все события в отдельном проекте. Подмена каталога на cwd общего сервера синхронизирует чужой индекс.
- `ai-hooks/bin/background.sh:cleanup_sync_logs` используется обоими sync hooks:
  удаляет старые `sync.log.*` по `AI_HOOKS_SYNC_LOG_RETENTION_MINUTES` (1440 минут
  по умолчанию), сохраняя свежие файлы и основной отчёт. Прерванный TokenSave sync
  также убирает временный лог через EXIT trap, кроме аварийного SIGKILL.
- Клиентские `SessionStart` и `Stop` вызывают `ai-hooks/bin/tokensave-sync.sh`: независимый фоновый sync существующего ближайшего индекса, без init, с `.tokensave-disable`, отчётом `.tokensave/sync.log` и общим журналом ошибок. Конкуренцию регулирует lock CLI; занятый lock сохраняет прошлый отчёт. Сценарии проверяет `ai-hooks/test/test-tokensave-sync.mjs`.
- `ai-hooks/bin/log-error.sh` — общий приёмник ошибок обоих hooks; `ai-hooks/test/test-project-init.mjs` и `ai-hooks/test/test-ragsave-sync.mjs` проверяют запись ошибок и продолжение следующих шагов. При изменении фильтров или формата обновлять обе проверки.

- База TokenSave + `.tokensave/dirty` — `ai-hooks/bin/project-init.sh:need_ts` допускает повторный проход, который вызывает `sync` через `ai-hooks/bin/project-init.sh:run_step`. После прерванного `init` база уже существует: повторный `init` откажется, а пропуск по одному наличию базы оставит индекс неполным. Убрать отдельный путь можно, когда `init` сам достраивает частичную базу. `ai-hooks/test/test-project-init.mjs` проверяет вызов `sync` при двух файлах. Неудача TokenSave не отменяет отдельную проверку RAGSave.
- Клиентские `SessionStart` и `Stop` вызывают `ai-hooks/bin/ragsave-sync.sh`, на SessionStart с `--warm`: он синхронизирует только уже созданную базу, уважает `.ragsave-disable`, выбирает ближайший индекс монорепозитория, пишет ошибки и не принимает занятый индексный lock за отказ. `ai-hooks/test/test-ragsave-sync.mjs` покрывает выбор корня, отсутствие первичного init, занятый lock и ошибки; при изменении поведения согласованно обновлять скрипт, `opencode/harness.js` и `ai-hooks/test/test-ragsave-sync.mjs`.
