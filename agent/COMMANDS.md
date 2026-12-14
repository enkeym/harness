# Команды `agent`

Справочник по всем командам CLI Autopilot. Установленная команда — `agent`;
совместимый алиас — `autopilot`. Профили и настройки проекта лежат в
`.autopilot/` установленного checkout Harness, runtime-состояние — в
`~/.local/state/harness/autopilot/`.

`NAME` — имя профиля (например, `web_groza`). `TASK` — ключ карточки
(например, `STR-153`) или сохранённый `sessionID` (`ses_...`).

## Установка и образ

    docker build -f agent/docker/Dockerfile \
      --build-arg BASE_IMAGE=YOUR_PINNED_OPENCODE_RUNTIME_IMAGE \
      -t harness-autopilot:local .
    ./install.sh

`install.sh` создаёт `~/.local/bin/agent` и алиас `~/.local/bin/autopilot`.
Образ должен быть собран из доверенного pinned runtime с Node >= 22.13,
OpenCode V2, Python >= 3.12, git/curl/bash/flock.

## Профили и доступы

| Команда | Что делает |
| --- | --- |
| `agent projects` | Показывает известные профили, их включённость и remote. |
| `agent init NAME` | Создаёт `.autopilot/NAME.json` и `.autopilot/NAME.env`. После заполнения полей выполните `agent auth NAME` и поставьте `"enabled": true` в JSON. |
| `agent init NAME --docker` | То же для Docker-профиля (совместимый вариант вызова). |
| `agent auth NAME` | Интерактивно проверяет GitLab (пользователь и базовая ветка) и Gantus (пользователь и доска), сохраняя токен и session cookie в приватный `NAME.env` с правами `600`. Ввод скрыт. |
| `agent migrate NAME` | Переносит существующий Docker-профиль из `~/.config/harness/autopilot/` в `.autopilot/`. Требует остановленного профиля. |
| `agent doctor NAME` | Preflight без публикации: проверяет Gantus, GitLab и Docker readiness. Если у профиля нет собственных учётных данных, отдельно проверяет хост и явно пишет `Docker readiness: NOT CHECKED`. |

Минимальные поля `NAME.json`: `remote`, `baseBranch`, `branchPrefix`,
`taskKeyPrefix`, `dockerImage`, `enabled`. В `NAME.env` обязательны
`GANTUS_BASE_URL`, `GANTUS_TEAM_ID`, `GANTUS_USER_ID`,
`GANTUS_SESSION_COOKIE`, `GANTUS_REVIEW_COLUMN_ID`,
`GANTUS_REVIEW_FROM_COLUMN_IDS`; для GitLab — `GITLAB_TOKEN` (или `glab`
авторизация). Для HTTP-адреса Gantus в приватной сети нужен
`GANTUS_ALLOW_HTTP_ORIGIN`.

## Запуск и наблюдение

| Команда | Что делает |
| --- | --- |
| `agent start NAME` | Запускает Docker-профиль. Требует `enabled=true`, `flock` и проходящий preflight. |
| `agent start --all` | Запускает все включённые профили. |
| `agent stop NAME` | Останавливает профиль; данные и HOME сохраняются. Сеть профиля не удаляется. |
| `agent stop --all` | Останавливает все профили. |
| `agent restart NAME` | Пересоздаёт контейнер с тем же HOME и перечитывает env/config. |
| `agent status` | Таблица сервисов и активных задач. |
| `agent status NAME` | Состояние одного профиля. |
| `agent status NAME --json` | То же в JSON (используется автоматизацией). |
| `agent sessions [NAME] [--json]` | История циклов и наблюдения последнего turn. |
| `agent logs NAME` | Последние 80 строк журнала контейнера. |
| `agent logs NAME --follow` | Следить за журналом контейнера. |
| `agent logs NAME TASK` | Логи конкретной задачи. |
| `agent logs NAME TASK --follow` | Следить за логами задачи без отправки prompt и смены владельца. |
| `agent writer-broker NAME` | Запускает на Docker-хосте брокер writer для профиля. Держите его запущенным; нужен для Build. |

`status` показывает `mode` (auto/manual/paused), `phase`, `sessionStatus` и
`sessionID`. `running` означает удержание execution lock, а не гарантию
активной генерации LLM.

## Владение задачей

| Команда | Что делает |
| --- | --- |
| `agent manual NAME TASK` | Переводит задачу в ручное владение: Autopilot не возобновляет её автоматически. |
| `agent auto NAME TASK` | Возвращает задачу контроллеру. |
| `agent pause NAME TASK` | Временно удерживает задачу без смены владельца. |
| `agent resume NAME TASK` | Снимает `pause` (только для paused). |
| `agent retry NAME TASK` | Перечитывает результат без запуска нового turn и возобновляет reconciliation после `blocked`. Не сбрасывает identity, session, branch и неоднозначную запись. |

`auto` — режим по умолчанию: берутся только назначенные текущему сотруднику
карточки из колонки `todo` с уникальными ID/key. `manual` исключает карточку
даже до discovery.

Приоритеты, которые нужно оставить в ручной работе, задаются в
`.autopilot/NAME.env`:

    AUTOPILOT_MANUAL_PRIORITIES=P0,P1

Допустимы точные значения `P0`–`P3`; пустое значение выключает правило.
Ограничить прогон одной карточкой можно в JSON профиля:

    "taskKeys": ["STR-153"]

Пустой массив исключает все карточки; отсутствие поля означает обычные
правила.

## Сессии OpenCode

| Команда | Что делает |
| --- | --- |
| `agent inspect NAME TASK` | Экспортирует native JSON с `--sanitize`; только для прежних неизолированных сессий и когда job не выполняется. |
| `agent open NAME TASK` | Открывает native-сессию в том же HOME без `--auto` и без autopilot scope. Только для legacy-сессий. |
| `agent takeover NAME TASK` | Передаёт управление оператору; ждёт освобождения worker (до 30 секунд), затем при необходимости вызывает `open`. |

Изолированные Docker-сессии пока не поддерживают `inspect`, `open` и
интерактивную часть `takeover`; для них используйте `manual`, `status` и
`logs`. Экспорт и логи могут содержать конфиденциальные данные — не
публикуйте их.

## Диагностика

    agent doctor NAME
    agent status NAME --json
    agent sessions NAME
    agent logs NAME --follow

`doctor` возвращает код 1, если Docker readiness не подтверждён, даже когда
хостовые проверки Gantus и GitLab успешны. Для сетевого GitLab-доступа
используется токен профиля (или адресная авторизация `glab`); глобальный и
системный Git-конфиг не читаются, `credential.helper` отключён.

Сеть Docker-профиля создаётся с MTU минимального активного интерфейса хоста
(не выше 1500), включая writer-контейнеры. Если сеть профиля существовала до
обновления, удалите её вручную (`<container>_default`) и запустите профиль:
`agent stop` сеть не удаляет.

## Внутренние операции контроллера

CLI вызывает контроллер сам; запускать эти операции вручную не нужно.
Служебные имена: `run`, `serve`, `worker`, `internal`, `recover-writer`,
`status`, `doctor`, `logs`, `retry`, `manual`, `auto`, `pause`, `resume`,
`open`, `takeover`, `inspect`, `ownership`, `export-session`,
`manual-session`.
