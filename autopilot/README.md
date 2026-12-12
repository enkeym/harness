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

Заполните ~/.config/harness/autopilot/<name>.json (remote, baseBranch,
branchPrefix, taskKeyPrefix, dockerImage, enabled=true) и отдельный
<name>.env (chmod 600): GANTUS_BASE_URL, GANTUS_TEAM_ID, GANTUS_USER_ID,
GANTUS_SESSION_COOKIE, GANTUS_REVIEW_COLUMN_ID, GANTUS_REVIEW_FROM_COLUMN_IDS,
GITLAB_TOKEN; при необходимости GANTUS_TESTING_COLUMN_ID, GITLAB_USER_ID,
GANTUS_GIT_REMOTE (совпадает с remote), model/provider/MCP environment.
Не помещайте секреты в JSON/образ/репозиторий. Gantus reviewFrom должен
включать inprogress. Настройте выделенные OpenCode provider credentials, SSH
identity и known_hosts, git identity, MCP в приватном HOME:
~/.config/harness/autopilot/containers/<name>/home/.
Пути setupScript должны существовать внутри контейнера; setupScript
идемпотентен и не изменяет tracked/non-ignored файлы.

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
Если ранее установлен systemd-unit, остановите и отключите его
вручную перед переходом на Docker. Не запускайте новую пустую БД над
существующими карточками в работе; миграция старого native state требует
переноса checkout/session paths или завершения активных задач.

## Владение задачей

    autopilot manual webgraza STR-153
    autopilot auto webgraza STR-153
    autopilot pause webgraza STR-154
    autopilot resume webgraza STR-154

auto по умолчанию: только назначенные текущему сотруднику карточки из todo,
с уникальными ID/key. manual исключает карточку даже до discovery.
pause временно удерживает задачу без смены владельца. resume только для paused.
Новая карточка, которую человек уже перенес в inprogress, не захватывается.
При manual/pause активный build получает SIGTERM/SIGKILL, состояние и checkout
сохраняются. Начатый claim/publish не прерывается вслепую; дождитесь idle.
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
sessions дополнительно перечисляет прежние циклы и наблюдения последнего turn. ID не удаляются самим Autopilot после
готовности/MR/рестарта; native storage сохраняется в HOME контейнера.
Старый ID разрешён для logs/inspect, но не для передачи управления.
inspect экспортирует native JSON с --sanitize, только когда job не выполняется.
logs --follow читает текущие журналы без отправки prompt и без смены владельца.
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
takeover = manual + ожидание освобождения worker (до 30 секунд) + open.
Если операция еще draining/reconcile_required, команда завершается ошибкой,
но manual сохраняется. Повторите open после безопасного handoff.
open запускает native mini --standalone --session внутри того же HOME,
без --auto и без HARNESS_AUTOPILOT_SCOPE, под исключительными locks.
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
оператор. MR/перенос карточки сериализованы на доску. Сетевой опрос использует
backoff 15,30,60... до pollSeconds; HTTP 401/403 требуют обновления credentials.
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
native test receipts, review и local commit; publish после readiness отдельно
авторизован на push/MR/Gantus sync. Merge, force push, deployment, чужие
задачи и изменение секретов не авторизованы. Существующий acceptanceStatus
переиспользуется; нет второго планового валидатора.
Ограничение: модель выполняет публикацию по инструкциям git-flow/gantus;
это не универсальная sandbox для произвольного shell, а native permissions
и scoped credentials. Независимое ревью требуется правилами Harness;
readiness проверяет native command evidence и план, не качество ревью.
Живой сценарий и реальные серверные deny нужно подтвердить до production.

## Приемка

1. [FUNCTIONAL-TEST.md](FUNCTIONAL-TEST.md) — пошаговая полная проверка на выделенном стенде.
2. [FINAL-ACCEPTANCE.md](FINAL-ACCEPTANCE.md) — единый baseline из 47 критериев и финальный gate.

Не считать CI со статической Compose validation полноценной проверкой реального образа/провайдера.

После аварии readiness из незавершённого native build-turn не даёт разрешения
на публикацию: требуется подтверждённый успешный turn с актуальным receipt.
Восстановление переиспользует существующий sessionID и native acceptance gate.
При остановке worker используется выделенная process group, включая оставшиеся
в ней дочерние процессы. Вышедшие из группы процессы требуют отдельной проверки.
