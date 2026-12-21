# Команды `tasker`

Справочник по всем командам CLI Tasker. Установленная команда — `tasker`.
Профили и настройки проекта лежат в
`.tasker/` установленного checkout Harness, runtime-состояние — в
`~/.local/state/harness/tasker/`.

`NAME` — имя профиля (например, `web_groza`). `TASK` — ключ карточки
(например, `STR-153`) или сохранённый `sessionID` (`ses_...`).

## Установка и образ

    docker build -f tasker/docker/Dockerfile \
      --build-arg BASE_IMAGE=YOUR_PINNED_OPENCODE_RUNTIME_IMAGE \
      -t harness-tasker:local .
    ./install.sh

`install.sh` создаёт `~/.local/bin/tasker`.
Образ должен быть собран из доверенного pinned runtime с Node >= 22.13,
OpenCode V2, Python >= 3.12, git/curl/bash/flock.

## Профили и доступы

| Команда | Что делает |
| --- | --- |
| `tasker projects` | Показывает известные профили, их включённость и remote. |
| `tasker init NAME` | Создаёт `.tasker/NAME.json` и `.tasker/NAME.env`. После заполнения полей выполните `tasker auth NAME` и поставьте `"enabled": true` в JSON. |
| `tasker init NAME --docker` | То же для Docker-профиля (совместимый вариант вызова). |
| `tasker auth NAME` | Интерактивно проверяет GitLab (пользователь и базовая ветка) и Gantus (пользователь и доска), сохраняя токен и session cookie в приватный `NAME.env` с правами `600`. Ввод скрыт. |
| `tasker migrate NAME` | Переносит существующий Docker-профиль из `~/.config/harness/tasker/` или legacy `~/.config/harness/autopilot/` в `.tasker/`: JSON/env, SQLite state и job-папки с `repo`/`cycle-*`, без расширения `taskKeys`. Требует остановки обеих версий, writer и `writer-broker`; проверяет локальный совместимый образ (`--pull=never`). При сбое оставляет маркер, блокирующий запуск; повтор под блокировками проверяет остановку, сохраняет неизменённые собственные артефакты в приватном карантине и безопасно завершает архив до/после `complete`, при конфликте сохраняет данные. |
| `tasker doctor NAME` | Preflight без публикации: проверяет Gantus, GitLab и Docker readiness. Если у профиля нет собственных учётных данных, отдельно проверяет хост, явно пишет `Docker readiness: NOT CHECKED` и readiness контроллера не показывает. С учётными данными запускает `doctor` контроллера: его JSON содержит `readiness` с `automaticPublication` (`external-confirmation-required`, если контроллер принимает внешние подтверждения из приватного каталога, иначе `unavailable`), `confirmationDirectory`, `confirmationReader`, `builtInTrustSource: unavailable` и `reason`; встроенного доверенного источника нет. |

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
| `tasker start NAME` | Запускает Docker-профиль. Требует `enabled=true`, `flock` и проходящий preflight. |
| `tasker start --all` | Запускает все включённые профили. |
| `tasker stop NAME` | Останавливает профиль; данные и HOME сохраняются. Сеть профиля не удаляется. |
| `tasker stop --all` | Останавливает все профили. |
| `tasker restart NAME` | Пересоздаёт контейнер с тем же HOME и перечитывает env/config. |
| `tasker status` | Таблица сервисов и активных задач. |
| `tasker status NAME` | Состояние одного профиля. |
| `tasker status NAME --json` | То же в JSON (используется автоматизацией). |
| `tasker sessions [NAME] [--json]` | История циклов и наблюдения последнего turn. |
| `tasker logs NAME` | Последние 80 строк журнала контейнера. |
| `tasker logs NAME --follow` | Следить за журналом контейнера. |
| `tasker logs NAME TASK` | Логи конкретной задачи. |
| `tasker logs NAME TASK --follow` | Следить за логами задачи без отправки prompt и смены владельца. |
| `tasker writer-broker NAME` | Запускает на Docker-хосте брокер writer для профиля. Держите его запущенным; нужен для Build. |

`status` показывает `mode` (auto/manual/paused), `phase`, `sessionStatus` и
`sessionID`. `running` означает удержание execution lock, а не гарантию
активной генерации LLM. Контроллерский `status` печатает
`Automatic publication: <automaticPublication> | <reason>`, а `status NAME --json`
включает объект `readiness`.

## Владение задачей

| Команда | Что делает |
| --- | --- |
| `tasker manual NAME TASK` | Переводит задачу в ручное владение: Tasker не возобновляет её автоматически. |
| `tasker auto NAME TASK` | Снимает ручное владение и возвращает задачу контроллеру. Не снимает `blocked` и не запускает сверку заблокированной задачи. После ручной работы контроллер сверяет remote и требования; при неизвестном результате внешней записи задача проходит только сверку без повторного неоднозначного переноса. |
| `tasker pause NAME TASK` | Временно удерживает задачу без смены владельца. |
| `tasker resume NAME TASK` | Снимает `pause` (только для paused). |
| `tasker retry NAME TASK` | Для `blocked`-задачи в режиме `auto` возвращает фазу `blockedFrom` в очередь сверки без нового turn. CLI сам доску не перечитывает: последующая сверка контроллером перечитывает результат и доску. Не сбрасывает identity, session, branch и неоднозначную запись, не повторяет неоднозначную внешнюю запись автоматически. Валидное независимое подтверждение в ожидании подтверждения контроллер применяет сам и переводит задачу в `ready` без нового turn. |

`auto` — режим по умолчанию: берутся только назначенные текущему сотруднику
карточки из колонки `todo` с уникальными ID/key. `manual` исключает карточку
даже до discovery.

Приоритеты, которые нужно оставить в ручной работе, задаются в
`.tasker/NAME.env`:

    TASKER_MANUAL_PRIORITIES=P0,P1

Допустимы точные значения `P0`–`P3`; пустое значение выключает правило.
Для карточки, удержанной по приоритету, сохраняется время первого наблюдения
с привязкой к ID/key в профиле, без создания задания и занятия worker;
повторный опрос и рестарт срок не сдвигают, новый ID время не наследует, для
старых записей без метки отсчёт идёт от первого доступного наблюдения. При
явном `auto` после снижения приоритета окно в 600 000 мс считается от
сохранённого времени; изменение приоритета не снимает `pause`/`manual`,
ошибки и явные запреты.
Ограничить прогон одной карточкой можно в JSON профиля:

    "taskKeys": ["STR-153"]

Пустой массив исключает все карточки; отсутствие поля означает обычные
правила.

## Сессии OpenCode

| Команда | Что делает |
| --- | --- |
| `tasker inspect NAME TASK` | Экспортирует native JSON с `--sanitize`; только для прежних неизолированных сессий и когда job не выполняется. |
| `tasker open NAME TASK` | Открывает native-сессию в том же HOME без `--auto` и без tasker scope. Только для legacy-сессий. |
| `tasker takeover NAME TASK` | Передаёт управление оператору; ждёт освобождения worker (до 30 секунд), затем при необходимости вызывает `open`. |

Изолированные Docker-сессии пока не поддерживают `inspect`, `open` и
интерактивную часть `takeover`; для них используйте `manual`, `status` и
`logs`. Экспорт и логи могут содержать конфиденциальные данные — не
публикуйте их.

## Диагностика

    tasker doctor NAME
    tasker status NAME --json
    tasker sessions NAME
    tasker logs NAME --follow

`doctor` возвращает код 1, если Docker readiness не подтверждён, даже когда
хостовые проверки Gantus и GitLab успешны. Для сетевого GitLab-доступа
используется токен профиля (или адресная авторизация `glab`); глобальный и
системный Git-конфиг не читаются, `credential.helper` отключён.

Сеть Docker-профиля создаётся с MTU минимального активного интерфейса хоста
(не выше 1500), включая writer-контейнеры. Если сеть профиля существовала до
обновления, удалите её вручную (`<container>_default`) и запустите профиль:
`tasker stop` сеть не удаляет.

## Внутренние операции контроллера

CLI вызывает контроллер сам; запускать эти операции вручную не нужно.
Служебные имена: `run`, `serve`, `worker`, `internal`, `recover-writer`,
`status`, `doctor`, `logs`, `retry`, `manual`, `auto`, `pause`, `resume`,
`open`, `takeover`, `inspect`, `ownership`, `export-session`,
`manual-session`.
