---
paths:
  - "mcp/servers.json"
  - "mcp/servers.md"
  - "bin/mcp-sync.mjs"
  - "bin/env-bootstrap.mjs"
  - "bin/playwright-env.mjs"
  - "ai-hooks/bin/mcp-serve.sh"
  - "ai-hooks/bin/mcp-proxy.mjs"
  - "ai-hooks/bin/context-state.mjs"
  - "ai-hooks/bin/mcp-policy.mjs"
  - "ai-hooks/mcp-policy.json"
  - "ai-hooks/test/test-context-*.mjs"
  - "bin/mcp-catalog.mjs"
  - "mcp/playwright-tools.json"
  - "ai-hooks/test/test-mcp-serve.mjs"
  - "ai-hooks/test/test-mcp-proxy.mjs"
  - "tasker/docker/Dockerfile"
  - "tasker/docker/writer-entrypoint.sh"
  - "ai-hooks/test/test-opencode-installed.mjs"
---

## Реестр и запуск MCP
- OpenCode — `bin/opencode-install.mjs` подключает `opencode/AGENTS.md`, навыки и RAG hooks;
  `bin/mcp-sync.mjs:syncOpenCode` переносит общий реестр в opencode.jsonc.
  `ai-hooks/test/test-opencode-mcp.mjs` и `ai-hooks/test/test-mcp-serve.mjs` проверяют
  сохранение настроек и выбор проекта.
`mcp/servers.json` — общий источник списка серверов: `bin/mcp-sync.mjs:syncOpenCode` регистрирует его через `bin/opencode-install.mjs`; `ai-hooks/test/test-opencode-mcp.mjs` проверяет регистрацию и сохранение пользовательских настроек. `ai-hooks/bin/mcp-serve.sh` выбирает ближайший проект с нужным индексом и запускает один сервер; `ai-hooks/test/test-mcp-serve.mjs` проверяет выбор корня, команду запуска и коды отказа. При смене транспорта или правил выбора обновлять документацию и соответствующие проверки.

`ai-hooks/bin/mcp-proxy.mjs` сокращает описания TokenSave и запускает Playwright при первом
браузерном вызове. В режиме extension без `PLAYWRIGHT_MCP_EXTENSION_TOKEN`
такой вызов сразу получает ошибку, а backend не запускается. Изолированный
Tasker writer получает native MCP-инструменты через `bin/mcp-sync.mjs` и запускает
Chromium из образа без extension, с `--no-sandbox` внутри Docker-изоляции
writer. Проверка тракта до `context_cache` находится в
`ai-hooks/test/test-opencode-installed.mjs`. Версия и аргументы Playwright связаны с
`mcp/playwright-tools.json`; после их изменения обновить каталог через
`bin/mcp-catalog.mjs playwright` и проверить `--check`. `ai-hooks/test/test-mcp-proxy.mjs` проверяет
запуск по первому вызову, отказ без токена, один backend при параллельных вызовах
и сохранение схем, уведомлений и ответов.

- `harness_read_result` и `_meta.harnessFullResult` — пишет
  `ai-hooks/bin/context-state.mjs:boundTextResult`, читает
  `ai-hooks/bin/mcp-proxy.mjs:artifactCall`. MCP и `opencode/output-bounds.mjs`
  используют `ai-hooks/bin/context-artifact.mjs:readArtifactResult`: последний
  диапазон возвращает `nextOffset: null`, MCP дублирует курсор каждого диапазона
  в текстовой подсказке.
  `opencode/loop-guard.mjs` отмечает точные повторы чтения артефакта. Полный ответ
  обходит усечение; удаление свежего артефакта ломает восстановление результата.
- `HARNESS_MCP_POLICY_FILE` — читает `ai-hooks/bin/mcp-policy.mjs:loadMcpPolicy`;
  `ai-hooks/bin/mcp-proxy.mjs:prepareCall` использует retry-политику, а
  `ai-hooks/bin/context-state.mjs:boundTextResult` — лимиты объёма.
- `HARNESS_MCP_TRACE_FILE` — необязательный путь JSON-lines диагностики
  `ai-hooks/bin/mcp-proxy.mjs:trace`: поколение, seq, категория
  discovery/extension/command, метод/инструмент/action, стадии и исход без
  payload, URL, токенов и текстов ошибок.
- `PLAYWRIGHT_MCP_EXECUTABLE_PATH` — определяет `bin/playwright-env.mjs:playwrightEnv`,
  применяет `ai-hooks/bin/mcp-proxy.mjs:launch` при старте браузерного backend.
- `PLAYWRIGHT_MCP_EXTENSION_TOKEN` — берётся из `~/harness/.env`;
  `bin/mcp-sync.mjs:syncOpenCode` не записывает переменные в конфиг OpenCode,
  процесс наследует окружение. `mcp/playwright-tools.json` не должен закреплять
  путь, профиль или токен в аргументах.
- `bin/env-bootstrap.mjs` подгружает `~/harness/.env` в окружение MCP-прокси,
  а `bin/mcp-sync.mjs:syncOpenCode` удаляет ссылки `{env:...}`;
  `ai-hooks/test/test-opencode-mcp.mjs` проверяет отсутствие переменных в
  opencode.jsonc.
- Дополнительные `mcp.servers` сохраняются при синхронизации штатного реестра.
  `tasker/host-writer.mjs:validateWriterEnvironment` допускает явные ключи
  `WRITER_MCP_*` из приватного env файла writer; `tasker/test/host-writer.test.mjs`
  проверяет запуск и отсутствие значений в аргументах Docker.
- `project` у RAG и `graph_root` у TokenSave — `ai-hooks/bin/mcp-proxy.mjs:prepareCall`
  выбирает по ним БД для снятия защиты ошибок; отслеживание cwd вместо явно
  выбранного проекта задерживает восстановление до истечения circuit.
