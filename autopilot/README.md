# Harness Autopilot (Docker)

Один образ Harness, отдельный Docker Compose-контейнер и постоянный HOME на
профиль. Никаких systemd-backend, Docker socket, общего host HOME или privileged.
Один проект и одна доска на профиль, один хост; распределенная блокировка
между хостами не реализована. Gantus не дает атомарный CAS переноса карточки.
Доверенные проекты и ограниченные credentials обязательны.

## Установка и запуск

Ветка autopilot, Linux/WSL, Docker Engine + Compose, Node >=22.13 на хосте.
Обычный install.sh создает ~/.local/bin/autopilot; запускайте из проверенного
checkout, не перезаписывайте существующие ссылки. Docker daemon должен
автоматически запускаться на хосте. Соберите образ из доверенного pinned runtime
с Node >=22.13, OpenCode V2, git/curl/bash/flock, MCP и инструментами проекта:

    docker build -f autopilot/docker/Dockerfile \
      --build-arg BASE_IMAGE=YOUR_PINNED_OPENCODE_RUNTIME_IMAGE \
      -t harness-autopilot:local .
    ./install.sh
    autopilot init webgraza
    autopilot init company-b

После установки запускайте `autopilot` на Docker-хосте из любой директории.
`init` создаёт файлы в `.autopilot/` установленного checkout Harness.
Этот каталог исключён из Git и контекста сборки Docker. Для каждого проекта
заполните `.autopilot/<name>.json` (`remote`, `baseBranch`, `branchPrefix`,
`taskKeyPrefix`, `dockerImage`, `enabled=true`, при необходимости
`autoMerge=true`) и отдельный `<name>.env`
в том же каталоге. У обоих файлов должны быть права `600`. В env укажите
GANTUS_BASE_URL, GANTUS_TEAM_ID, GANTUS_USER_ID,
GANTUS_SESSION_COOKIE, GANTUS_REVIEW_COLUMN_ID, GANTUS_REVIEW_FROM_COLUMN_IDS,
GITLAB_TOKEN; при необходимости GANTUS_TESTING_COLUMN_ID, GITLAB_USER_ID,
GANTUS_GIT_REMOTE (совпадает с remote), model/provider/MCP environment.
Не помещайте секреты в JSON/образ/репозиторий. Gantus reviewFrom должен
включать inprogress. Для контроллера настройте SSH identity и known_hosts в
`~/.config/harness/autopilot/containers/<name>/home/`.

Для Build создайте `.autopilot/<name>.writer.env` рядом с JSON (`chmod 600`)
с учётными данными провайдера OpenCode. Для локальных коммитов укажите
`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` и
`GIT_COMMITTER_EMAIL`. Контроллер передаёт в writer снимок требований и
откликов карточки. Профильные GitLab/Gantus credentials, HOME и MCP
контроллера в writer не монтируются.

`setupScript` — абсолютный путь к исполняемому файлу в образе. Он запускается
в writer при первой подготовке checkout, должен быть идемпотентным и
не изменять отслеживаемые и неигнорируемые файлы. Образ writer имеет
read-only файловую систему; для записи доступны checkout, отдельное HOME,
каталог результатов и `/tmp`.

Запустите `autopilot writer-broker webgraza` на Docker-хосте в отдельном
процессе и оставьте его работающим. Повторите для каждого активного профиля.
Broker доступен контроллеру через приватный Unix-сокет. Перед захватом
новой карточки контроллер проверяет доступность broker и `.writer.env`.
После изменения JSON профиля перезапустите broker вместе с профилем.

    autopilot doctor webgraza
    autopilot start webgraza
    autopilot status
    autopilot status webgraza --json
    autopilot logs webgraza --follow
    autopilot restart webgraza
    autopilot stop webgraza
    autopilot start --all
    autopilot stop --all

doctor выполняет только preflight, а не пробную публикацию. restart
пересоздает контейнер с тем же HOME, перечитывает env/config. stop не удаляет
данные. Команды `start`, `stop` и `restart` требуют `flock` из util-linux
и отклоняют параллельную lifecycle-команду для того же профиля.
Если `stop` не подтвердил остановку, повторный вызов проверяет записанные
полные ID контроллера и writer, даже если контейнеры уже не видны в списке
Docker. До подтверждения `start` и `restart` профиль не запускают.
Удаление контейнера до подтверждения не позволяет проверить его состояние
по ID: профиль останется заблокированным.

### Перенос существующих Docker-профилей

Профили с JSON в `~/.config/harness/autopilot/` работают до переноса:
контроллер и broker берут файлы окружения рядом с выбранным JSON. Если JSON
с одним именем есть в обоих каталогах, `autopilot projects` покажет конфликт.
`stop` остаётся доступен при конфликте и повреждённых настройках.

Чтобы перенести профиль, выполните `autopilot stop NAME`, завершите его
процесс `writer-broker` и запустите `autopilot migrate NAME`. Команда
скопирует JSON, его `envFile` (по умолчанию `<name>.env`) и, при наличии,
`<name>.writer.env` в `.autopilot/`. Различающиеся файлы не перезаписываются;
после прерывания повторите команду с тем же именем. Исходный JSON сохранится
в закрытом каталоге `<name>.json.bak-autopilot-migrate/` рядом со старыми
настройками. Старые env-файлы останутся на месте:
их может использовать другой профиль.

Запустите `autopilot writer-broker NAME` и `autopilot start NAME` с тем же
именем, проверьте `autopilot sessions NAME`. После проверки можно убрать
каталог с резервным JSON и старые env-файлы, на которые больше не ссылаются другие
профили. С удалением checkout Harness удалятся настройки в `.autopilot/`.
Docker-контейнеры и данные под `~/.config/harness/autopilot/`, включая HOME
и историю сессий, остаются отдельно.

Если ранее установлен systemd-unit, остановите и отключите его
вручную перед переходом на Docker. Не запускайте новую пустую БД над
существующими карточками в работе; миграция старого native state требует
переноса checkout/session paths или завершения активных задач.

## Публикация и autoMerge

По умолчанию publisher создаёт MR, публикует QA и переносит карточку в
review; авто-мёрж выключен. Флаг `"autoMerge": true` в JSON профиля включает
немедленный merge MR после подтверждённой публикации и переноса карточки в
review. Значение должно быть boolean; другой тип останавливает запуск.

Перед первой записью publisher проверяет уровень доступа профильного
GitLab-пользователя к проекту: нужен Developer или выше. Если GitLab сообщает
уровень ниже Developer, публикация не начинается, а задача блокируется с
ошибкой про Developer и merge rights — отключите `autoMerge` или выдайте права.
Если GitLab не сообщает уровень (например, администратор или общий доступ через
группу), проверка не блокирует публикацию: окончательное решение принимает сам
merge. Ограничения защищённой ветки (Allowed to merge, approvals, pipeline,
обсуждения, конфликты) этим preflight не проверяются. Если GitLab не может
слить MR сразу, MR остаётся открытым в review, а задача блокируется с причиной;
повторный merge вслепую не выполняется. Восстановление: слейте MR вручную или
отключите `autoMerge` в профиле и перезапустите контроллер. Если задача
в `blocked`, после ручной сверки используйте `retry` для возобновления
reconciliation; перезапуск сам по себе блокировку не снимает. Флаг действует в доверенном publisher; пока публикация
заблокирована до подключения D05, он не меняет live-цикл.

## Владение задачей

    autopilot manual webgraza STR-153
    autopilot auto webgraza STR-153
    autopilot pause webgraza STR-154
    autopilot resume webgraza STR-154

auto по умолчанию: только назначенные текущему сотруднику карточки из todo,
с уникальными ID/key. manual исключает карточку даже до discovery.

Чтобы оставить определённые приоритеты в ручной работе, добавьте в
`.autopilot/<name>.env`, например, `AUTOPILOT_MANUAL_PRIORITIES=P0,P1` и
перезапустите профиль. Указывайте точные значения из `P0`, `P1`, `P2`, `P3`
через запятую (`P0` — самый высокий). Пустое или отсутствующее значение
выключает правило. Оно действует только в этом профиле.

При совпадении Autopilot сохраняет локальный режим `manual` для новой карточки
или карточки в очереди до первого захвата. Статус и исполнитель в Gantus
не меняются. Перед захватом Autopilot ещё раз проверяет актуальный приоритет.
Уже начатая работа и возвраты после review продолжаются по прежним правилам.
Снижение приоритета или отключение правила не снимает сохранённый `manual`.
Когда карточка перестанет совпадать с правилом, её можно вернуть командой
`autopilot auto <профиль> <ключ>`.

После первого обнаружения новой карточки есть 10 минут на `manual`: до конца
окна Autopilot не резервирует worker и не переносит карточку. Отсчёт
сохраняется при повторном опросе и перезапуске, не зависит от `pollSeconds`
и не применяется к возврату после review.
Для прогона одной карточки задайте в JSON профиля `"taskKeys": ["STR-153"]`
с её точным ключом и перезапустите профиль. `[]` исключает все карточки;
если `taskKeys` отсутствует, действуют обычные правила отбора. Ранее записанные
задачи вне списка остаются доступны в статусе, но не обрабатываются автоматически.
pause временно удерживает задачу без смены владельца. resume только для paused.
Новая карточка, которую человек уже перенес в inprogress, не захватывается.
Во время Build карточка проверяется примерно раз в минуту отдельно от
общего опроса. При смене исполнителя, исчезновении карточки или выходе из
`inprogress` Autopilot блокирует задачу и останавливает writer. Checkout и
записанная сессия сохраняются; после сверки можно использовать `retry`.
Если первый запуск прервался до записи ID сессии, нужна ручная сверка:
Autopilot не создаёт возможный дубль. Временный сбой чтения доски не
считается сменой назначения.
При manual/pause контроллер запрашивает остановку активного Docker writer.
Состояние и checkout сохраняются; ограждение снимается после подтверждения
остановки контейнера с тем же полным ID. Начатый claim/publish не прерывается
вслепую; дождитесь idle.
draining = еще удерживается lock; reconcile_required = неопределенная
внешняя запись, не начинайте ручной push до сверки. status показывает путь
checkout на хосте для manual. При auto после ручной работы в известном checkout
проверяются remote и требования, прежний readiness удаляется и проверка
повторяется; изменения удаленной ветки не усыновляются автоматически.
Новая manual-задача, уже имеющая remote branch, также не усыновляется.
Для неизвестного результата записи auto возвращает только фазу сверки;
если blocked, после ручной сверки используйте retry. Нельзя обойти передачу
manual -> auto последовательностью pause/resume. Режимы хранятся в той же
SQLite (ownership), не в памяти модели. Не удаляйте HOME/SQLite для retry.

## Сессии OpenCode: просмотр и передача управления

    autopilot status
    autopilot sessions webgraza
    autopilot sessions --json
    autopilot logs webgraza ses_123 --follow
    autopilot inspect webgraza ses_123
    autopilot pause webgraza ses_123
    autopilot resume webgraza ses_123
    autopilot manual webgraza ses_123
    autopilot open webgraza ses_123
    autopilot takeover webgraza ses_123
    autopilot auto webgraza ses_123

status показывает все проекты и текущие задачи с полным sessionID.
sessions дополнительно перечисляет прежние циклы и наблюдения последнего turn.
Native storage Docker writer сохраняется в его отдельном HOME на хосте.
Старый ID разрешён для logs. Для прежних неизолированных сессий `inspect`
экспортирует native JSON с `--sanitize`, только когда job не выполняется.
Изолированные сессии пока не поддерживают `inspect`, `open` и интерактивную
часть `takeover`; команда `manual` сохраняет владение.
`logs --follow` читает журналы без отправки prompt и смены владельца.
Вывод отдельного writer попадает в `build.log` после подтверждения остановки.
Это просмотр вывода, не подключение к приватному серверу работающего worker.
При смене цикла запустите logs с новым ID. Экспорт и логи могут содержать
конфиденциальную информацию, не публикуйте их.

mode (auto/manual/paused), phase (этап карточки) и sessionStatus (наблюдаемое
состояние) независимы. running означает удержание execution lock, а не
гарантию активности LLM каждую секунду. preparing/claiming/reconciling
означают работу контроллера; waiting_provider/retry_wait/recovering —
восстановление того же session ID; service_offline — сервис недоступен;
blocked — необходим конкретный разбор. completed/awaiting_review — задача
завершена/ожидает ревью, а не аварийно остановлена.
native interrupt/SIGINT/timeout без записанного намерения оператора считается
незапланированным прерыванием: ограниченный retry с тем же ID, не manual.
pause записывает намерение до остановки, resume возобновляет. manual запрещает
autopilot возобновлять задачу даже после закрытия TUI/ребута.
Если операция ещё `draining`/`reconcile_required`, `takeover` завершается
ошибкой, но `manual` сохраняется. Для прежних неизолированных сессий
`takeover` ждёт освобождения worker до 30 секунд, затем вызывает `open`.
В этих сессиях `open` запускает `mini --standalone --session` внутри того же
HOME, без `--auto` и без `HARNESS_AUTOPILOT_SCOPE`, под исключительными locks.
manual_open означает открытый клиент, не обязательную генерацию.
Закрытие клиента переводит в manual_idle; только явный auto возвращает
задачу контроллеру. Нельзя вернуть auto пока клиент открыт. Не запускайте
второй native клиент в обход CLI и не переключайтесь из TUI на другую задачу.
При неопределённом publish ручной takeover не разрешает редактирование до
сверки. Native standalone mini и export необходимо подтвердить на runtime.

## Восстановление

SQLite WAL, уникальные ID/key, revision CAS, отдельный checkout/branch/session
на карточку; flock на сервис, доску, job, execution. Docker bind-mount двух
отдельных host lock-файлов (доска и канонический remote) исключает одновременную
обработку одной доски/репозитория несколькими профилями на одном хосте.
Не удаляйте lock-файлы при работающих контейнерах. Все карточки могут
оставаться в очереди; dockerMemoryMiB, dockerCpus и cgroup v2 ограничивают
допуск новых worker, не размер очереди. Суммарный бюджет контейнеров выбирает
оператор. MR/перенос карточки сериализованы на доску. Сетевые чтения идут в
отменяемом дочернем процессе; очередь и остановка не ждут ответа API.
Общий опрос по умолчанию выполняется раз в 10 минут (`pollSeconds: 600`).
При сбое задержка растёт от 15 секунд до `pollSeconds`; HTTP 401/403 требуют
обновления credentials.
Известные временные ошибки LLM сохраняют sessionID, неизвестные ошибки
и повторяющиеся fingerprints блокируются после maxNoProgressAttempts.
Неизвестный результат POST/PUT/PATCH только сверяется; не повторяется вслепую.
Опрос доски применяет результат только если версия ownership и job revision
не изменились за время чтения. QA публикации должен содержать точную строку
Autopilot-Commit: <verified SHA>; старый QA того же MR не подтверждает новый
коммит. При незавершенной публикации из старой версии без этого маркера
требуется ручная сверка, автоматического повторного push нет.
Повторные short-lived crashes открывают circuit_open вместо бесконечного
рестарта; после ремонта autopilot restart пересоздает контейнер. Docker
restart unless-stopped восстанавливает процесс после аварии/ребута, но
не после ручного stop. Внешние действия не считаются успешными без сверки.

## Правила и YOLO

OpenCode V2 run --standalone --auto --format json [--session ID] нативно
auto-approves ask, сохраняя explicit deny. Harness не заменяет permissions,
не меняет глобальные правила и не включает YOLO для обычной сессии.
Scope требует приватного файла и живых service/execution locks, проверяет
repo, branch, checkout, root session. Build авторизован только на реализацию,
native test receipts, review и local commit. Merge, force push, deployment,
чужие задачи и изменение секретов не авторизованы. Существующий
acceptanceStatus переиспользуется. Readiness проверяет native command evidence,
план и запись ревью от дочерней сессии `explore` на финальном SHA.
`autopilot_review` проверяет SHA без выдачи shell ревьюеру. Снимок
доказательств связывается с сессией и Docker turn. Для автоматической
публикации требуется подтвердить происхождение доказательств вне writer.

Новые автоматические push/MR/Gantus sync заблокированы до подключения
доверенного publisher с проверкой происхождения доказательств. Модуль
доверенной записи перед созданием МР заново проверяет ID карточки,
исполнителя, `inprogress` и локальный `auto`. Уже начатая
публикация сверяется чтением. Возврат карточки для feedback `noChange`
сохраняется для прежнего локального пути; для Docker writer он тоже ожидает
доверенного gate.

## Приемка

1. [REMARKS.md](REMARKS.md), Приложение A — единый baseline из 47 критериев и финальный gate.
2. [REMARKS.md](REMARKS.md), Приложение B — пошаговая полная проверка на выделенном стенде.
3. [REMARKS.md](REMARKS.md) — замечания, статусы исправлений и открытые блокеры.

Не считать CI со статической Compose validation полноценной проверкой реального образа/провайдера.

После аварии readiness из незавершённого native build-turn не даёт разрешения
на публикацию: требуется подтверждённый успешный turn с актуальным receipt.
Восстановление переиспользует существующий sessionID и native acceptance gate.
При остановке worker используется выделенная process group, включая оставшиеся
в ней дочерние процессы. Вышедшие из группы процессы требуют отдельной проверки.
