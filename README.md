# Agent harness

Общие инструкции, skills, MCP и фоновые hooks для OpenCode.

```bash
./install.sh
./install.sh --check
./install.sh --venv
```

Нужны OpenCode, tokensave и Node 22.13+, 23.4+ или 24+. Linux, WSL и macOS.
Установщик подключает инструкции, skills и hooks в каталогах клиента
и регистрирует MCP из mcp/servers.json. Существующие заменяемые файлы
сохраняются в .bak-<timestamp>; чужие skills и MCP остаются.
Модель, авторизация, sandbox и approval policy не заменяются.

Нативные `instructions` задают выбор MCP и загрузку skills.
Плагин OpenCode прогревает модель RAG и обновляет существующие индексы в фоне.
Доверие к hooks и разрешения управляются клиентом.
--check проверяет установленные файлы и MCP. Поддерживается OPENCODE_CONFIG_DIR;
opencode.jsonc обновляется с сохранением пользовательских настроек.

- opencode/ — инструкции и конфигурация интеграции клиента.
- skills/ — рабочие процедуры по областям.
- ai-hooks/ — запуск MCP, карта связей и ручные задачи индексации.
- ragsave/ — смысловой поиск; окружение собирается через --venv.
- mcp/servers.json — единый список серверов.
- vscode/ и git/ — сохранённые пользовательские настройки; автоматически не ставятся.

По умолчанию запускайте тесты затронутого поведения. Команда полного набора
приведена для случаев, когда он явно требуется:

```bash
node --test --test-concurrency=1 ai-hooks/test/test-*.mjs
```

Проверка реестра MCP:

```bash
node bin/mcp-sync.mjs --check
```

Подробности: [OpenCode](docs/opencode.md), [результаты аудита](docs/harness-audit.md).
Практики экономии: [управление контекстом](docs/context-automation.md),
[итоги и показатели проверки](docs/context-optimization-validation.md).

Чтение кода: scoped search → tokensave_read с mode="lines" вокруг нужного
попадания. Правки выполняются доступным инструментом редактирования;
разрешения и sandbox остаются под управлением активного клиента.
