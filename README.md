# Agent harness

Общие инструкции, skills, MCP и фоновые hooks для OpenCode.

```bash
./install.sh
./install.sh --check
./install.sh --venv
./install.sh --restore
./install.sh --uninstall
./install.sh --uninstall --purge
```

Нужны OpenCode, tokensave и Node 22.13+, 23.4+ или 24+. Linux, WSL и macOS.
Установщик подключает инструкции, skills и hooks в каталогах клиента
и регистрирует MCP из mcp/servers.json. Существующие заменяемые файлы
сохраняются в .bak-<timestamp>; чужие skills и MCP остаются.
Модель, авторизация, sandbox и approval policy не заменяются.
Переменные и личные значения хранятся только в `~/harness/.env.local`
(шаблон — `.env.example`); старые env-файлы переносятся при установке.
`--uninstall` убирает интеграции, сохраняя `.env.local`; `--purge` удаляет его и бэкапы env.
Нативные `instructions` задают выбор MCP и загрузку skills.
Плагин OpenCode прогревает модель RAG и обновляет существующие индексы в фоне.
Доверие к hooks и разрешения управляются клиентом.
--check проверяет установленные файлы и MCP. Поддерживается OPENCODE_CONFIG_DIR;
opencode.jsonc обновляется с сохранением пользовательских настроек, включая
providers: персональные провайдеры и модели ставит отдельный `~/personal`.

- opencode/ — инструкции и конфигурация интеграции клиента.
- skills/ — рабочие процедуры по областям.
- ai-hooks/ — запуск MCP, карта связей и ручные задачи индексации.
- ragsave/ — смысловой поиск; окружение собирается через --venv.
- mcp/servers.json — единый список серверов.
- Персональные dotfiles и настройки клиента (VS Code, git) живут в отдельном репозитории `~/personal`; harness их не устанавливает.

По умолчанию запускайте тесты затронутого поведения. Команда полного набора
приведена для случаев, когда он явно требуется:

```bash
node --test --test-concurrency=1 ai-hooks/test/test-*.mjs
```

Проверка реестра MCP:

```bash
node bin/mcp-sync.mjs --check
```

Контракты интеграции: [карта связей](docs/links/INDEX.md). Практики экономии: [optimize](skills/optimize/SKILL.md).

Чтение кода: ограниченный нативный поиск и чтение нужных строк. TokenSave —
структурные связи и область влияния; RAGSave — смысловой поиск. Правки выполняются
доступным инструментом редактирования; разрешения и sandbox остаются под
управлением активного клиента.

[Проверки](docs/verification/): сценарии и фактические результаты; история изменений — в Git.

[Autopilot (опциональный автономный режим Gantus → OpenCode → GitLab)](autopilot/README.md).

[Единый реестр Autopilot: замечания, критерии приёмки и пошаговая проверка](autopilot/REMARKS.md).
