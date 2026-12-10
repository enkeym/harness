# 2026-12-10 — Временные файлы и разрешения ревьюеров

База: 75fd2f92982cd611345fafce48e4b63e6d4db0e6. Пользователь наблюдал отказ read на /tmp/opencode и цепочку попыток MCP: выход за graph root, status на временном снимке, artifact reader без marker/path, повтор schema error. Причина в Harness: blanket deny в research permissions без external_directory exception. OpenCode проверяет external_directory перед read/edit; [контракт V2](https://opencode.ai/docs/permissions/#directories).

Исправление: в существующей политике Explore разрешён external_directory для системного temp и установленного дерева Harness (canonical paths); прочие внешние каталоги требуют согласия. Явные пользовательские ask/deny сохраняются; узкие external allow сохраняются. Shell, edit, write, вложенное делегирование, mutation MCP и экспериментальный Execute default-off остаются без изменений. General не имеет этого blanket deny; не расширяем права записи. Правила review/AGENTS направляют к нативному чтению pinned snapshot, TokenSave/RAGSave только при наличии соответствующего индекса. Artifact reader не расширяется. LoopGuard на существующем context hook даёт точную альтернативу при graph-root/permission/artifact error и повторном schema error, не блокирует операции и не подменяет результаты.

| ID | Критерий | Live |
| --- | --- | --- |
| TP-01 | Все Explore effort/aliases читают временный diff и pinned snapshot через native read; повторный child тоже | PENDING |
| TP-02 | Читаются установленные правила/reference; вне temp/Harness остаётся ask, explicit deny действует, edit/shell/mutation не доступны | PENDING |
| TP-03 | Unindexed snapshot не вызывает status; graph root error → native read, artifact error → exact marker, повтор schema error не ведёт к циклу | PENDING |
| TP-04 | MR и branch review сохраняют pin, независимость, глубину, отсутствие writes и ложной приёмки | PENDING |

Команды: node --test ai-hooks/test/test-opencode-model-default.mjs ai-hooks/test/test-opencode-loop-guard.mjs ai-hooks/test/test-retrieval-routing.mjs; node --test ai-hooks/test/test-opencode.mjs; ./install.sh --check.

Промпт: проверь TP-01–TP-04 с фактическим effective config и установленным OpenCode. Создай безвредные временные diff и snapshot вне worktree, не меняй реальные рабочие файлы. Запусти естественное MR/branch review на всех нужных effort, проверь native read, отсутствие попыток обхода graph root, запреты на mutation и explicit deny/ask, восстановление после двух compaction. Сравни реальные tool results и coverage; не принимай самоотчёт. Обнови журнал по README. Если действует дополнительная локальная policy, укажи её, не обходи запрет.

Дополнительно: при разрешённом native preview вне project root LoopGuard сохраняет наблюдаемый диапазон и точный offset, не читает внешний файл самостоятельно и не утверждает свежесть. Native permission denial не предлагает обход через другой инструмент. Добавлен fixture реального OpenCode для внешнего временного diff (5 профилей/алиасов); запуск остаётся PENDING.

Изолированная проверка: 40 assertions прошли в V8 с тестовыми filesystem/path/wildcard/hash dependencies. Старая политика external_directory для /tmp/opencode дала deny, новая allow; проверены все Explore/алиасы, запреты edit/write/shell/subagent/mutation/execute default-off, explicit ask/deny и idempotence merge. Проверены graph-root error, artifact error, повтор schema error, native permission denial и continuation внешнего preview. 8 модулей синтаксически разобраны после адаптации import/export/import.meta. Node/OpenCode runtime и настоящие MCP не запускались; TP-01–TP-04 остаются PENDING для live. Не утверждается, что локальная пользовательская/enterprise policy отсутствует.
