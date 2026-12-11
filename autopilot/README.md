# Harness Autopilot

Экспериментальный opt-in для OpenCode V2 (Linux/WSL, Node 22.13+ с node:sqlite,
git, curl, util-linux flock). Не запускается при обычной работе Harness.
Один хост и один Gantus-исполнитель на доску/репозиторий. Gantus не предоставляет
атомарного CAS на перенос карточки; несколько независимых хостов не поддерживаются.
Используйте выделенную учетную запись ОС, ограниченные токены GitLab и только
доверенный проект. Режим --auto утверждает разрешения ask, но не explicit deny.
Это не контейнер безопасности: произвольный код проекта выполняется под UID сервиса.

## Подготовка

Установите именно ветку autopilot через обычный install.sh (сначала проверьте
существующий install-link). Для автономного проекта требуется чистый удаленный
репозиторий, доступный через git clone (SSH-ключ/credential helper).
В отдельном профиле .env настройте переменные GANTUS_BASE_URL, GANTUS_TEAM_ID,
GANTUS_USER_ID, GANTUS_SESSION_COOKIE, GANTUS_GIT_REMOTE,
GANTUS_REVIEW_COLUMN_ID, GANTUS_REVIEW_FROM_COLUMN_IDS (включает inprogress),
при необходимости GANTUS_TESTING_COLUMN_ID и GITLAB_TOKEN.
Для прежней конфигурации с одним проектом допускается ~/.config/harness/env.
Не записывайте секреты в JSON. Cookie должна оставаться
действующей; 401 не запускает повторную авторизацию.

    autopilot init webgraza
    # или для контейнера: autopilot init webgraza --docker

В JSON укажите точный remote (тот же, что GANTUS_GIT_REMOTE), базовую ветку,
префикс веток согласно правилам WebGraza; enabled=true — явное разрешение
обрабатывать назначенные текущему сотруднику карточки, реализовывать задачи,
делать commit, push, создавать/обновлять MR и переносить на ревью.
Не разрешает merge, force-push, удаление карточек, деплой, изменение секретов
или работу с чужими задачами.

Если проекту нужна локальная конфигурация MCP, сборка зависимостей или индексы,
задайте setupScript: абсолютный путь к своему доверенному идемпотентному
исполняемому скрипту. Он получает путь checkout первым аргументом, выполняется
в нем и не должен менять tracked/non-ignored файлы. Не копируйте рабочую
директорию с незакоммиченными изменениями. Существующий MCP и Harness должны
быть доступны в private standalone процессе.

    node autopilot/controller.mjs doctor ~/.config/harness/autopilot/webgraza.json
    node autopilot/controller.mjs run ~/.config/harness/autopilot/webgraza.json

doctor — чтение доски, GitLab identity, проверка CLI, доступности базовой
ветки и install-link, не пробная публикация. run проверяет локальную установку,
затем опрашивает API с backoff, не перезапускаясь при временном сбое сети.
На Linux/WSL с systemd пользовательский unit устанавливается обычным install.sh:

    autopilot doctor webgraza
    autopilot start webgraza
    autopilot status
    autopilot restart webgraza
    autopilot stop webgraza

Если Node/OpenCode установлен через nvm, добавьте его абсолютный PATH
через systemctl --user edit. Для запуска после reboot без логина
администратор может включить loginctl enable-linger для выделенного UID.
KillMode=control-group обязателен для остановки private server и дочерних процессов.

## Статус

    node autopilot/controller.mjs status ~/.config/harness/autopilot/webgraza.json
    node autopilot/controller.mjs status ~/.config/harness/autopilot/webgraza.json --json
    node autopilot/controller.mjs logs ~/.config/harness/autopilot/webgraza.json STR-152
    journalctl --user -u harness-autopilot@webgraza.service -f
    systemctl --user stop harness-autopilot@webgraza.service

logs печатает пути журналов, используйте tail -f для просмотра. Журналы и
состояние могут содержать приватные данные задачи, не публикуйте их.
SQLite и checkout: ~/.local/state/harness/autopilot/<scope hash>/.
Не удаляйте эту директорию для повторного запуска: она содержит историю,
ID карточек, MR, идентификаторы сессий, обратную связь и блокировки.

| phase | Значение |
|---|---|
| queued | карточка сохранена, ожидает ресурсы |
| claiming | перенос в работу начат, требует подтверждения |
| building | изолированный OpenCode, план/тесты/ревью |
| ready | готовый commit с нативной проверкой Harness |
| publishing | MR/Gantus sync начаты или сверяются после сбоя |
| awaiting_review | подтвержденный MR и карточка на ревью либо тестировании |
| blocked | конкретный блокер, ничего не повторяется вслепую |
| done | доска отметила задачу завершенной |

active показывает удерживаемую файловую блокировку, а не сохраненный PID.
Статус работает после остановки сервиса, JSON содержит sessionID, branch, MR,
cycle и пути логов. После устранения блокера:

    node autopilot/controller.mjs retry ~/.config/harness/autopilot/webgraza.json STR-152

Повтор сохраняет прежнюю идентичность и фазу, не перезапускает неоднозначную
публикацию. В состоянии publishing сначала сверяются MR, SHA и колонка.
Если частичный результат не подтвержден, оператор завершает/сверяет его
вручную и повторяет retry. Не нужно удалять карточку или базу.
Неизвестный результат запуска без ID сессии блокируется; найдите сессию
в OpenCode до любых ручных действий. Нельзя автоматически угадывать ее ID.

## Параллельность и восстановление

Все подходящие карточки сохраняются в очереди; нет лимита количества задач.
Порядок приоритета P0..P3, затем порядок доски. Доступная RAM/диск/CPU определяют
сколько новых процессов допустить; параметры memoryPerJobMiB, diskPerJobMiB
— оценки резерва для всего дерева дочерних процессов, настройте по реальным
сборкам. При росте нагрузки задачи ждут в очереди, не сбрасываются. Каждый ID
имеет уникальный task key, отдельный checkout, lock и session per feedback cycle.
Никаких git worktrees, force-push или общего изменяемого checkout. Публикация и
перенос карточек сериализованы на доску; работа и тесты независимы. MR в одну
базовую ветку могут конфликтовать семантически — GitLab review/CI остаются
обязательными, auto-merge отсутствует.

Реестр приемки прежний: autopilot_ready обращается к acceptanceStatus,
проверяет закрытие существующего плана, актуальные native command receipts и
чистый SHA. Не создается еще один плановый валидатор. Публикация выполняется
вторым явно авторизованным turn по существующему git-flow/gantus, проверка
наблюдаемого MR/колонки обязательна. Контроллер не считает ответ модели
успехом. Обязательность независимого ревью задается текущим workflow Harness
и запросом; сам readiness gate не оценивает качество ревью.

Комментарии Gantus (ID при наличии, иначе fingerprint с порядком повторения),
GitLab discussions (note ID + содержимое), текущий failed pipeline, возврат
карточки и изменение требований имеют устойчивые идентификаторы. Собственные
комментарии исключаются. Новая доработка использует ту же ветку и MR пока
MR открыт; после merge создает новую ветку с тем же ключом и отдельный MR.
Новые комментарии, появившиеся во время реализации, не считаются обработанными.
Изменение текста, чек-листа и вложений между захватом и публикацией блокирует
старую версию. Новые задачи принимаются только из todo и только назначенные
настроенному сотруднику; уже работающие чужие сессии не подхватываются.
Задачи с ранее существующей удаленной веткой не захватываются.

Период опроса 600 секунд, без расхода LLM-токенов при ожидании.
При падении процесса повторяется только чтение/сверка; безопасное выполнение
продолжается с сохраненным session ID и текущим checkout. Три последовательных
попытки без прогресса (настраиваемое число) блокируют задачу, не очередь.
Реальные неоднозначные POST/PATCH/PUT не повторяются автоматически.

## Проверки

    node --test autopilot/test/*.test.mjs

Перед включением на рабочей доске прогоните одноразовую тестовую карточку:
todo -> inprogress -> commit -> MR -> review, затем замечание и CI failure,
остановку во время build и публикации, две карточки одновременно.
Живой сценарий требует вашей сети, GitLab, Gantus и настроенной LLM.

## Несколько компаний и Docker

Профили находятся в ~/.config/harness/autopilot/<name>.json и <name>.env.
Разные компании требуют отдельный env-файл (chmod 600); общие LLM-переменные
для native-режима можно явно перечислить по именам в sharedEnv.
Одновременно разрешена одна конфигурация на доску и один репозиторий;
для разных репозиториев на одной доске нужен явный маршрутизатор задач.
taskKeyPrefix (по умолчанию STR) позволяет использовать ключи другой компании.
Native-процессы разделяют host-wide SQLite-резервы ресурсов. Это не security
изоляция, для разных компаний предпочтительны разные контейнеры.

Docker Compose — альтернативный backend того же контроллера, не второй
планировщик. Образ строится из доверенного совместимого базового образа с
Node 22.13+, OpenCode V2, git/curl/bash/flock и инструментами проекта.
Не используйте произвольный latest: сначала проверьте версии и наличие MCP.

    docker build -f autopilot/docker/Dockerfile \
      --build-arg BASE_IMAGE=YOUR_PINNED_OPENCODE_RUNTIME_IMAGE \
      -t harness-autopilot:local .
    autopilot init webgraza --docker
    autopilot init company-b --docker

Для каждого профиля заполните JSON (remote, baseBranch, branchPrefix,
taskKeyPrefix, backend=docker, dockerImage, enabled=true) и отдельный .env.
В контейнере используются только смонтированные env/config этого профиля.
Положите необходимые OpenCode provider credentials, SSH credentials,
known_hosts, проектные MCP-настройки в его собственный HOME:
~/.config/harness/autopilot/containers/<name>/home/.
При необходимости сначала создайте эту директорию с chmod 700. Не копируйте
в нее общий HOME с чужими credentials. Git clone/push требуют корректной
SSH или HTTPS авторизации именно этого репозитория. Все пути setupScript
должны существовать внутри контейнера. Host sharedEnv в контейнер автоматически
не передается; провайдеры настраиваются отдельно.

    autopilot doctor webgraza
    autopilot start webgraza
    autopilot start company-b
    autopilot status
    autopilot status company-b --json
    autopilot logs company-b --follow
    autopilot restart company-b
    autopilot stop --all

dockerMemoryMiB и dockerCpus ограничивают ресурсный бюджет одного контейнера,
а не размер очереди. Суммарный бюджет контейнеров не должен превышать бюджет
машины. Внутри контейнера контроллер учитывает cgroup v2; независимые HOME
имеют отдельные базы и журналы. SQLite, checkout, OpenCode storage и credentials
сохраняются в bind-mounted HOME при пересоздании. Нет Docker socket, общего
host HOME или privileged. restart: unless-stopped восстанавливает контейнер
после выхода процесса/перезапуска Docker, но ручной stop сохраняется.
Не используйте systemd и Docker одновременно для одной доски. Для миграции
существующей очереди необходимо остановить исходный сервис и перенести
состояние/checkout/сессии с сохранением путей или завершить его активные задачи
до переключения backend. Не запускайте новую пустую базу поверх старых работ.

YOLO активен исключительно для worker: private scope, совпадение checkout,
ветки, remote, session и активные flock-блокировки. Обычный OpenCode, даже
при запущенном сервисе, не наследует --auto или scope. Explicit deny, чужой
репозиторий и отсутствующая авторизация остаются блокерами; ожидание TUI
не требуется. Docker не означает автоматическое разрешение любой операции.

Сеть: опрос 15s, 30s, 60s ... до штатного интервала при сбоях; 401/403 виден
как auth_required. GET и явные transient provider events повторяются;
неопределенная запись только сверяется. Если ее результат нельзя подтвердить,
задача блокируется, остальные продолжают работу. Для обновления токена
измените env и выполните restart соответствующего профиля.

Проверки Docker требуют реального образа, Docker Engine/Compose и доступов
к конкретному проекту; статическая проверка Compose не заменяет живой запуск.
