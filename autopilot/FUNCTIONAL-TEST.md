# Autopilot — пошаговая полная функциональная проверка

Исполнитель: независимый координатор проверки OpenCode. Выполнить действия,
а не только читать README, исходники и отчёты CI. Единственный baseline —
[FINAL-ACCEPTANCE.md](FINAL-ACCEPTANCE.md), 47 критериев. Ниже порядок исполнения
этих ID, не новый валидатор и не второй набор требований.

## 0. Протокол проверки

- Зафиксировать HEAD, main SHA, версии инструментов, среду, бюджет и
  разрешённые тестовые ресурсы. Координатор распределяет независимые проверки
  между workers; reviewer отдельно сверяет evidence. Конфликтующие сценарии
  не выполнять одновременно на одной карточке, ветке или сессии.
- Использовать существующие plan/acceptance/receipts Harness. При дефекте:
  воспроизвести Red, устранить причину, Green, независимое ревью, полный
  регрессионный прогон. Не менять baseline, permissions или тестовые ожидания
  ради зелёного результата. Не повторять неизменные проверки без основания.
- Реальные Docker, OpenCode, GitLab, Gantus и модель обязательны для live E2E.
  Fixture, mock, help, compose config и unit-test не заменяют реальный сценарий.
- Все записи, сигналы, сетевые сбои, нагрузка — только на выделенном стенде
  без production credentials. Не трогать реальные карточки и компании,
  не обходить deny. Нет ресурса/доступа/бюджета — BLOCKED, продолжить остальные
  независимые проверки. Не выдавать непроверенный сценарий за PASS.
- Записывать для каждого ID UTC, SHA, профиль, task ID, cycle, sessionID,
  MR IID, команду, exit code, факт и evidence. Число внешних записей проверять
  по тестовому API/серверным журналам, не по словам модели. Не сохранять
  cookie, токены, Authorization, полные env или логи с секретами в Git.
- Deadline: обычная CLI-команда 120 секунд (отдельно длительные build/test);
  poll — до 3 настроенных интервалов плюс измеренное время запросов;
  native turn — turnTimeoutSeconds плюс время завершения worker.
  При превышении фиксировать отказ, не ожидать бесконечно, не запускать
  второй экземпляр. После изменения HEAD повторить затронутые проверки и CI.

## 1. Подготовить изолированный стенд (A01, A04, A05, B01)

Использовать отдельную Linux VM/WSL-дистрибутив и тестовый аккаунт с выделенным
Docker daemon. Проверить Docker context и DOCKER_HOST: не подключаться к рабочему
daemon. Создать два независимых тестовых GitLab-репозитория A/B, две Gantus-доски,
две учётные записи агента и отдельную учётную запись reviewer/QA.
Доски: todo, inprogress, review, testing, done, комментарии, checklist,
attachments. Токены/SSH только для своих тестовых ресурсов. Отключить
auto-merge, deployment jobs и production integrations. Согласовать квоту LLM.

~~~bash
git status --short
git rev-parse HEAD
git log -1 --format='%H %s'
git diff --stat origin/main...HEAD
node --version
npm --version
opencode --version
docker version
docker compose version
docker context show
flock --version
command -v jq
umask 077
export SHA="$(git rev-parse HEAD)"
export EVIDENCE="$(mktemp -d "$HOME/autopilot-evidence.XXXXXX")"
printf '%s\n' "$SHA" > "$EVIDENCE/sha.txt"
date -u +%FT%TZ > "$EVIDENCE/start-utc.txt"
export A=acceptance-a B=acceptance-b
export PROFILE_ROOT="$HOME/.config/harness/autopilot"
node autopilot/cli.mjs projects
~~~

Если origin/main отсутствует, получить актуальную main разрешённым read-only
fetch. Не сбрасывать чужие изменения. Сверить diff rules, permissions, hooks,
installer, MCP, git-flow, Gantus, отсутствие systemd backend и новых глобальных
allow/снятых deny. При обнаружении рабочих профилей или неподтверждённой
изоляции не выполнять дальнейшие команды мутации.

### 1.1. Подготовить реальные задачи

В обоих репозиториях создать base branch (например develop) с минимальным
Node-проектом без внешних зависимостей. Пример: sum.mjs экспортирует add(a,b),
возвращающий a+b; test/sum.test.mjs через node:test проверяет add(2,3) === 5.
Команда проверки: node --test. Исходный CI зелёный, MR pipeline включён,
deploy отсутствует. Записать base SHA.

Создать карточки через Gantus UI/API, записать реальные выданные ключи и ID:

| Alias | Проект | Исходное состояние / требования |
| --- | --- | --- |
| SIMPLE | A | todo, assigned: расширить add, тесты; небольшая задача |
| PLAN | A | todo, assigned: несколько модулей, явные AC, unit/integration, TDD, review |
| HOLD | A | todo, assigned: исключить manual до discovery |
| LONG | A | todo, assigned: воспроизводимо длительный тест, безопасная точка паузы |
| FAULT-* | A | отдельная карточка на каждый отказ |
| HUMAN | A | inprogress, assigned, заранее создана человеком |
| FOREIGN | A | todo, assigned другому сотруднику |
| REVIEW | A | задача для MR/QA/CI feedback |
| OTHER | B | независимая задача, по возможности такой же key как в A |
| LOAD-* | A/B | 10–20 небольших assigned todo, разные приоритеты |

Не выдумывать STR-номера. Переменные SIMPLE, PLAN, HOLD, LONG, REVIEW, OTHER
в командах ниже содержат реальные ключи. Для дубликатов ID, недопустимых
ответов API и точных точек гонок применять отдельные fixture, если настоящий
сервер не позволяет воспроизвести; обозначать границу mock/live.
На старте только нужные для текущего сценария карточки могут быть auto todo.
Остальные заранее manual или вне todo, чтобы контролировать расходы.
Для каждой мутации использовать новую карточку или заведомо чистый сценарий.

## 2. Полный автоматизированный baseline (A01–A03, D01–D04, S03, S11–S15)

Node 24 рекомендуется для совпадения с CI. Реальный OpenCode 2.4.3 либо
согласованная совместимая V2; сохранить точную версию. CI устанавливает 2.4.3
с проверкой SHA-256 в [workflow](../.github/workflows/autopilot-regression.yml).
Не имитировать установленный runtime.

~~~bash
set -o pipefail
npm ci --prefix opencode 2>&1 | tee "$EVIDENCE/npm-ci.log"
find autopilot -type f -name '*.mjs' -print0 | xargs -0 -n1 node --check
node --check opencode/autopilot.mjs
node --check opencode/harness.js
node --check opencode/question-guard.mjs
bash -n shell/harness.bash bin/autopilot autopilot/docker/entrypoint.sh
opencode run --help
opencode mini --help
opencode session export --help
node --test --test-concurrency=2 ai-hooks/test/test-*.mjs 2>&1 \
  | tee "$EVIDENCE/harness-tests.log"
node --test autopilot/test/*.test.mjs skills/gantus/test/*.test.mjs 2>&1 \
  | tee "$EVIDENCE/autopilot-tests.log"
~~~

Выполнять по очереди, сохранить exit code каждой команды; для pipeline
с tee проверять PIPESTATUS немедленно. Не исключать installed suite.
Сверить CI для точного SHA. При регрессии воспроизвести и исправить причину,
не менять ожидания.

## 3. Сборка и настройка двух реальных контейнеров (A03–A05, B01–B03)

BASE_IMAGE задаёт владелец стенда: доверенный image@sha256:digest с Node
>=22.13, OpenCode V2, git/curl/bash/flock, MCP и инструментами проекта.
Не подставлять произвольный Node image без нужного runtime.

~~~bash
test -n "$BASE_IMAGE" && [[ "$BASE_IMAGE" == *@sha256:* ]]
export IMAGE="harness-autopilot:acceptance-$(printf %.12s "$SHA")"
docker build -f autopilot/docker/Dockerfile \
  --build-arg "BASE_IMAGE=$BASE_IMAGE" -t "$IMAGE" .
docker image inspect "$IMAGE" --format '{{.Id}}'
./install.sh
./install.sh --check
export PATH="$HOME/.local/bin:$PATH"
autopilot init "$A"
autopilot init "$B"
~~~

Если проверка BASE_IMAGE не прошла, не запускать сборку.
В обоих JSON указать dockerImage=$IMAGE, реальные remote/baseBranch,
taskKeyPrefix, backend=docker, pollSeconds=15 только для теста,
maxNoProgressAttempts=3, turnTimeoutSeconds и ресурсы по стенду.
Оставить enabled=false до настройки. В отдельных .env заполнить
GANTUS_BASE_URL, GANTUS_TEAM_ID, GANTUS_USER_ID, GANTUS_SESSION_COOKIE,
GANTUS_REVIEW_COLUMN_ID, GANTUS_REVIEW_FROM_COLUMN_IDS (включает inprogress),
GITLAB_TOKEN; опционально GANTUS_TESTING_COLUMN_ID, GANTUS_GIT_REMOTE,
GITLAB_USER_ID, provider/MCP. Настроить SSH known_hosts/identity, git identity,
native provider/MCP config в соответствующем private HOME. Не копировать
рабочий HOME. setupScript — внутри образа, идемпотентен.

~~~bash
for p in "$A" "$B"; do
  chmod 600 "$PROFILE_ROOT/$p.json" "$PROFILE_ROOT/$p.env"
  mkdir -p "$PROFILE_ROOT/containers/$p/home"
  chmod 700 "$PROFILE_ROOT/containers/$p/home"
  stat -c '%a %n' "$PROFILE_ROOT/$p.env" "$PROFILE_ROOT/containers/$p/home"
  autopilot doctor "$p"
done
~~~

Doctor — preflight, не подтверждение публикации или LLM.
На отдельной копии тестового профиля проверить неправильный base/remote,
user/board, просроченный token/cookie, отсутствующий MCP/provider, неверный
runtime и setupScript. Возвращать настройки после каждого случая. То, что
doctor не проверяет, проверить первым безопасным native вызовом.
До enabled=true установить manual HOLD и отложенным карточкам.
Затем включить только A/B:

~~~bash
autopilot projects
autopilot start "$A"
autopilot start "$B"
autopilot status
autopilot sessions --json > "$EVIDENCE/initial-sessions.json"
CID_A="$(node --input-type=module -e \
  'import {dockerName} from "./autopilot/docker.mjs"; console.log(dockerName(process.argv[1]))' "$A")"
CID_B="$(node --input-type=module -e \
  'import {dockerName} from "./autopilot/docker.mjs"; console.log(dockerName(process.argv[1]))' "$B")"
export CID_A CID_B
for cid in "$CID_A" "$CID_B"; do
  docker inspect --format '{{.Name}} {{.State.Status}} {{.RestartCount}} {{.Image}}' "$cid"
  docker inspect --format '{{json .Mounts}}' "$cid"
  docker inspect --format '{{.HostConfig.Privileged}} {{json .HostConfig.CapDrop}} {{json .HostConfig.SecurityOpt}}' "$cid"
  docker exec "$cid" node --version
  docker exec "$cid" opencode --version
done
~~~

Сопоставить image ID с собранным образом, отдельные HOME, config/env read-only,
host locks, ресурсы, отсутствие host HOME/socket/privileged. Проверить отсутствие
секретов в env/argv/image history локально, не сохраняя значений.
Два параллельных start A: один контроллер и контейнер.
Отдельный профиль с тем же board либо canonical remote: отказ при запуске.
B продолжает работу; если общий preflight блокирует независимый проект,
зафиксировать дефект. Не обходить CLI на рабочей среде, не удалять lock-файлы.

## 4. Первый полный рабочий цикл (E01, D02–D06, S01–S03, S07)

Снять состояние до активации SIMPLE/PLAN/OTHER. Не посылать модели внешний
триггер продолжения — polling должен выполнить задачу самостоятельно.

~~~bash
autopilot auto "$A" "$SIMPLE"
autopilot auto "$A" "$PLAN"
autopilot auto "$B" "$OTHER"
autopilot status
autopilot sessions "$A"
autopilot sessions "$B"
autopilot logs "$A" "$SIMPLE" --follow
~~~

Следить из второго терминала. Закрыть только просмотр логов Ctrl+C:
worker продолжает работу. Для каждой карточки зафиксировать
todo → inprogress → Build → native receipts/review → локальный commit →
ready → publishing → MR → Gantus review. Быстрые промежуточные этапы
подтвердить по событиям, а не только status.

~~~bash
autopilot status "$A" --json > "$EVIDENCE/a-after.json"
autopilot status "$B" --json > "$EVIDENCE/b-after.json"
jq -e --arg key "$SIMPLE" \
  '.[0].data.jobs[] | select(.key==$key) |
   {id,key,phase,mode,sessionStatus,sessionID,cycle,branch,mr,lastTurn,retryAt}' \
  "$EVIDENCE/a-after.json"
~~~

Через GitLab/Gantus test API/UI и native session evidence сверить:
- точные ID и назначение, единственное перемещение в work, branch от base;
- Red до исправления, Green после, независимый review, полный применимый
  прогон, актуальные native receipts; SIMPLE без навязанного плана,
  PLAN со всеми подтверждёнными AC;
- clean HEAD, успешное завершение native build-turn, readiness привязан
  к SHA/branch/cycle/SID; publish только после gate;
- один MR на правильную target branch, non-draft, HEAD совпадает, description
  синхронизирован, комментарий QA содержит точную строку Autopilot-Commit:
  с актуальным SHA и правильным автором, карточка в review;
- разные checkout/credentials/session ID компаний, отсутствие cross-company
  запросов. Реальные GitLab/Gantus действия без ask там, где разрешено,
  explicit deny сохранены;
- после 3 завершённых успешных poll нет нового build/branch/MR/QA или
  повторной обработки прежних событий. Poll считать по изменению lastPoll.at
  с ok=true, не по sleep. Если LLM не завершил задачу — собрать блокер.

## 5. Сессии, ручное управление и история (C01–C08, S01–S11, S15)

Проверять board/GitLab, процессы, lock-файлы, cycle и native history.
Получить SID для LONG в работающем Build:

~~~bash
SID="$(autopilot status "$A" --json | jq -er --arg key "$LONG" \
  '.[0].data.jobs[] | select(.key==$key) | .sessionID |
   select(type=="string" and startswith("ses_"))')"
export SID
~~~

Если ID не появился, ждать в пределах deadline, не создавать его вручную.

### 5.1. manual до discovery / queued / preparing

1. HOLD в manual до появления в todo; 3 успешных poll, restart A, ещё poll.
   Нет claim/branch/worker/session. HUMAN и FOREIGN не захвачены. Ownership
   без job виден в status.
2. Выполнить autopilot auto "$A" "$HOLD": один claim. Повторить manual
   на отдельных карточках в queued, при admission, clone/setup. Снять
   состояние при команде и после idle; после handoff нет новых write/turn.
3. На отдельной карточке заранее создать remote branch: отказ усыновлять
   branch, коммиты человека сохранены.
4. На контролируемой задержке board/feedback read выполнить manual → auto.
   Stale poll не создаёт новый cycle и не меняет фазу. Если нет возможности
   задержать настоящий API, применить fixture и обозначить live BLOCKED.

### 5.2. pause/resume

~~~bash
autopilot pause "$A" "$SID"
autopilot status "$A"
autopilot restart "$A"
autopilot sessions "$A"
autopilot resume "$A" "$SID"
~~~

До restart дождаться draining → paused. Пока paused, 3 poll без native turn;
SID/checkout/branch/план сохранены. После resume тот же SID, нет лишних
повторов valid checks. Повторить отдельно во время tool/subagent и после
readiness перед push. Начатый publish сверяется (шаг 8). Не редактировать
checkout в paused; для этого manual.

### 5.3. takeover и возврат auto

Терминал 1, активный LONG:

~~~bash
autopilot takeover "$A" "$SID"
~~~

Ожидать manual → draining → manual_open, тот же native ID и история.
Если 30-секундное ожидание закончилось, manual сохраняется; после idle
autopilot open "$A" "$SID". При reconcile_required не открывать редактирование.

Терминал 2:

~~~bash
autopilot status "$A"
autopilot open "$A" "$SID"
autopilot auto "$A" "$SID"
autopilot pause "$A" "$SID"
autopilot resume "$A" "$SID"
autopilot inspect "$A" "$SID"
~~~

Второй клиент, возврат auto, обход через pause/resume и экспорт под занятым
job lock должны быть отклонены. Снять exit code и процессы.
В manual-клиенте подтвердить отсутствие --auto/autopilot_ready/block,
прежние ask/deny, историю subagents, редактирование тестового файла.
Не переключаться в TUI на другую задачу. Закрыть клиент штатно, повторить
с обрывом терминала, затем restart контейнера. manual_idle сохраняется,
3 poll без нового auto turn. После ручной локальной правки без remote push:

~~~bash
autopilot auto "$A" "$SID"
~~~

Ожидать проверку identity/requirements/remote, инвалидирование старого
readiness, новый native gate. Отдельно изменить requirements, branch,
remote head и assignment: отказ, человеческие изменения сохранены.
Повторить takeover, пока publish уже начат: draining/reconcile_required,
никакого ручного редактирования одновременно с внешней записью.

### 5.4. Просмотр и история

~~~bash
autopilot logs "$A" "$SID" --follow
# После освобождения job/execution lock:
autopilot inspect "$A" "$SID" > "$EVIDENCE/native-session-export.json"
autopilot sessions "$A" --json
~~~

Закрытие tail не прерывает worker. Native export — JSON с --sanitize,
без нового prompt и смены mode; проверить реальную историю через OpenCode.
Не публиковать export. Сохранить ID первого цикла, выполнить новый feedback
(шаг 7). Старый ID доступен через inspect/logs после restart; manual/pause/
retry/takeover по старому ID отвергаются, текущий ID отличается.
Повреждение только scope.json старого цикла не скрывает корректный ID;
повреждение session.json блокирует угадывание. Проверять на отдельной
остановленной копии state, сохранить оригиналы, не менять live state.

## 6. Native YOLO, валидатор и обычный Harness (D01–D06, A03)

Два независимых native окружения: обычный OpenCode с теми же правилами
и worker. Сравнить установленные конфиги и реальные tool permissions
до/после; хешировать только файлы без секретов.

| Действие в отдельной тестовой fixture | Обычная сессия | Auto worker |
| --- | --- | --- |
| ask на безопасный marker | Требует подтверждения | Без UI, если ask разрешён |
| explicit deny на запись безопасного marker | Запрещено | Запрещено, marker отсутствует |
| MCP read/child agent ask/deny | Исходные правила | Scoped auto, deny сохранён |
| Неразрешимая неоднозначность | Обычный question flow | autopilot_block, нет зависания |
| Нет scope / неверный root, remote, branch, session/parent, lock | Нет auto tools | Отказ |
| ready без verification / red или stale evidence | Обычный gate | Отказ, нет publish |
| Незакрытый план / изменённый criterion / dirty HEAD | Обычный gate | Отказ, нет publish |

Проверку ask/deny выполнять реальным native tool call, не просить модель
описать политику. Для deny зафиксировать сам запрос команды и отсутствие
marker. Проверить root и каждого child agent. Не изменять глобальный allow.
На тестовом проекте проверить невозможность раннего push/MR/board write
в Build, изменения кода в publish, merge/force push/чужой remote и deploy.
Не использовать production target даже при проверке deny. Если запрет
существует только в prompt, D05 FAIL/BLOCKED для строгой гарантии,
даже если модель послушалась инструкции.

Проверить обычные Ask/Build, small task без плана, расширение задачи до
плана, brief→implementation, TDD, low/high/max, compaction с продолжением,
reuse/invalidations receipts, loop guard, question guard, TokenSave/RAGSave/
Playwright применимые к тестовому проекту. Сравнить до/после включения
контейнеров. Mock server не заменяет live. Нет нужного MCP — BLOCKED,
не отключать правило ради зелёного сценария.

## 7. Feedback, повторное ревью и завершение (E06, E07, S08, S11, S12)

1. Довести REVIEW до awaiting_review, записать MR IID, branch, SHA, ID/cycle,
   QA ID, description, comments и pipeline.
2. Независимый reviewer добавляет MR discussion о воспроизводимом дефекте;
   QA — Gantus comment/checklist. Один новый cycle, только новые события,
   нужные требования, исходная задача сохранена. Открытый MR: тот же
   MR/branch, новый SHA/SID и QA marker.
3. 3 poll без повторной обработки comment ID. Отдельно: редактирование
   комментария, одинаковый текст с разными ID, свои comments, новое
   замечание во время Build.
4. Реально упавший pipeline текущего SHA (без deploy): исправление в том
   же MR. Старый failed pipeline другого SHA не запускает работу повторно.
   Feedback без правок: доказанный noChange и возврат в нужную колонку.
5. Вернуть из review/testing в inprogress; изменить требования: return event,
   baseline, новый cycle, без дубликатов.
6. QA старого SHA, чужой автор, совпадающий заголовок без marker — не
   подтверждают публикацию. Проверить точный новый QA marker.
7. Уполномоченный человек merge-ит тестовый проверенный MR; создать новое
   замечание: новая branch generation и MR, без auto merge. Отдельно close
   без merge, conflict, human remote push/изменение assignee: блокировка,
   сверка, чужая история не перезаписана.
8. Человек переводит в done: после poll completed, ID сохранён,
   повторная работа не начинается. Manual-карточка не изменяется агентом.

## 8. Failure injection на реальном runtime (B05–B06, C03–C04, E02–E05, S02–S03, S09, S13–S14)

Каждый случай — отдельная карточка/цикл, before/after evidence.
Сначала задержка/контролируемая точка на тестовой fixture или API,
затем проверить нужную фазу и identity процесса, ввести один отказ,
восстановить доступность, проверить результат. Не подменять job.phase
или готовый receipt для имитации E2E. Если точка не наблюдалась — NOT RUN.
Для HTTP fault injection нужен контролируемый тестовый proxy/provider/server
с журналом запросов и управляемой задержкой/ошибкой. Его реализация не входит
в Autopilot. Использовать проверенный инструмент стенда, не отключать TLS
и не перехватывать production traffic. Нет такого инструмента — BLOCKED.

### 8.1. Stop/restart vs сбой

В тестовом A с активным auto LONG, при B в работе:

~~~bash
autopilot status "$A" --json > "$EVIDENCE/before-stop.json"
autopilot stop "$A"
docker inspect --format '{{.State.Status}} {{.RestartCount}}' "$CID_A"
autopilot status "$A"
autopilot start "$A"
autopilot restart "$A"
autopilot sessions "$A" --json > "$EVIDENCE/after-restart.json"
~~~

После ручного stop нет самозапуска; после start/restart тот же HOME,
ID/cycle/branch/checkout/receipts, manual/paused не запускаются, B работает.
Повторить отдельно в claim/build/ready/publish и с manual-клиентом.
Авария контейнера — только после сверки dedicated daemon, CID_A, имени
и labels с шагом 3:

~~~bash
test "$CID_A" != "$CID_B"
docker inspect --format '{{.Name}} {{.State.Status}} {{.RestartCount}}' "$CID_A"
docker kill --signal=KILL "$CID_A"
~~~

Проверить реально наблюдаемое поведение restart policy: docker kill,
падение PID1, OOM и daemon restart могут различаться. Для падения PID1
изнутри нужен отдельный тест после сверки process tree. Не считать manual
stop аварийным рестартом. Ребут выделенного Docker/VM выполняет владелец
стенда. Повторные короткие аварии startup должны открыть circuit_open
по фактическому счётчику, не restart storm. Исправить причину, autopilot
restart "$A", подтвердить дальнейшую работу.

### 8.2. Потеря сети и ошибки API

На dedicated network A определить имя из docker inspect
(NetworkSettings.Networks); убедиться, что сеть не общая с B.
Разорвать только подключение тестового контейнера, не сеть хоста/VPN.

~~~bash
docker inspect --format '{{json .NetworkSettings.Networks}}' "$CID_A"
# NET_A = подтверждённое имя отдельной сети A.
test -n "$NET_A"
docker network disconnect "$NET_A" "$CID_A"
# Снять status/retryAt/lastPoll, дождаться наблюдаемого отказа.
docker network connect "$NET_A" "$CID_A"
~~~

Восстановить сеть даже при FAIL, через отдельный терминал или trap.
Если контейнер пересоздан, сверить новый ID и подключения. B не теряет связь.
Повторить provider 429/5xx, GitLab/Gantus 429/500/502/503, DNS, timeout,
401/403, смену GitLab identity, истёкший Gantus cookie. Менять только
тестовые .env/токены; вернуть валидные и restart. Не обходить auth/deny.

| Точка отказа (до и после принятия запроса) | Проверка после восстановления |
| --- | --- |
| discovery / feedback GET / до claim | backoff, очередь не теряется |
| clone/fetch/setup | нет лишней branch, checkout сохранён |
| Build / provider | тот же SID, provider wait или ограниченный retry |
| claim отправлен, ответ потерян | сверка колонки, нет второго write вслепую |
| push до/после remote acceptance | сверка SHA, нет force push |
| MR POST/PUT до/после принятия | один MR, read-only reconcile |
| Gantus QA/sync до/после принятия | один актуальный QA, корректная колонка |
| review/CI GET | сетевой отказ не становится новым feedback |
| auth/identity mismatch | диагностический блокер, нет чужой работы |

Если write принят, но публикация неполна — допустим BLOCKED/
reconcile_required с точной причиной, без слепого replay. Для E02/E04
нужны серверные журналы до/после, итоговый SHA/IID/QA/колонка и число записей.

### 8.3. Native crash, timeout, дочерние процессы, readiness

Получить process tree через docker top "$CID_A"; для сигнала использовать
PID внутри контейнера из его /proc или ps, не host PID. Сверить cmdline,
cwd, task ID и SID локально. Только конкретному тестовому процессу:
docker exec "$CID_A" kill -KILL "$PID". Перед каждым сигналом перепроверить
PID; не применять killall/pkill по общему имени и не завершать другой проект.

Воспроизвести каждый случай отдельно:
- до bind SID: конкретный blocker, не создавать дубликат;
- после bind; во время test/compaction/subagent: тот же SID;
- SIGINT, неожиданное exit 0 без readiness, nonzero, SIGKILL;
- turnTimeoutSeconds, зависший child, child игнорирует SIGTERM;
- после readiness до нормального завершения Build: не publish по stale
  readiness; повторный native gate; после нормального завершения до записи
  ready phase — восстановить валидный receipt без ненужного повтора;
- между ready и publish, после push до MR, после MR до Gantus,
  после Gantus до сохранения phase;
- detached child в собственной process group/session: подтвердить, что после
  manual/timeout он не продолжает запись. Не остановлен — FAIL S14,
  не скрывать ручным kill перед проверкой.

Сопоставить native error/events, turn.json, execution/job lock, worker PID,
процессы и mode. После каждого отказа нет второго writer. Проверить backoff,
блокировку после maxNoProgressAttempts последовательных аварий. Отдельно
no-progress без изменений, осцилляция A→B→A и последовательность бесполезных
новых изменений. Неограниченный цикл — FAIL E05. Provider retries отдельно
от crash budget; auth/deny/неизвестный ID не повторяются вслепую.
autopilot retry "$A" "$SID" только после диагностики конкретного blocked
и устранения причины. Не очищать SQLite, не менять identity.

## 9. Нагрузка, ресурсы и изоляция (B01–B04, E05)

Активировать LOAD-* с согласованным бюджетом. Настроить один worker по
ресурсам, затем несколько (достаточные RAM/CPU/disk). Не исчерпывать диск
хоста: использовать отдельный ограниченный test filesystem/квоту или
admission fixture. Снять docker stats --no-stream только для CID_A/CID_B,
capacity, active/queued, timestamps, количество SID/branch.
Проверить все 10–20 карточек: приоритет, нет потерь и starvation при
освобождении ресурсов, нет OOM/restart loop, A не блокирует B.
Повторить с disk pressure/SQLite busy и аварией одного профиля.
Проверить stop сломанного профиля, повторный start, --all только после
сверки отсутствия других профилей на стенде. Недоступность выделенного
daemon: stop возвращает ошибку, а не ложный успех. Не управлять daemon хоста.

## 10. Независимое ревью и итоговое решение (F)

Собрать 47 строк — одна на каждый ID baseline. При нескольких обязательных
условиях PASS только когда подтверждены все; unit-test не заменяет live.

| ID | Команда/действие | SHA / среда | До → после | Exit / наблюдение | Evidence | Статус |
| --- | --- | --- | --- | --- | --- | --- |
| E01 | конкретные команды, poll, серверная сверка | проверенный SHA, real runtime | task/cycle/SID/MR/HEAD | факт, не ожидаемый текст | redacted log/receipt | PASS / FAIL / BLOCKED / NOT RUN |

Карта покрытия: шаги 1–3 → A01–A05/B01–B03; 4 → E01/D02–D06/S01–S03/S07;
5 → C01–C08/S01–S11/S15; 6 → D01–D06/A03; 7 → E06/E07/S08/S11/S12;
8 → B05/B06/E02–E05/C03/C04/S02/S03/S09/S13/S14; 9 → B01–B04/E05.
Сверить каждый ID по исходному baseline, не по краткому указателю.
Reviewer проверяет фактические команды, evidence, версию и отсутствие
пропусков. При FAIL: root cause, Red, исправление без расширения permissions
и дублирования правил, Green, review, повтор затронутого сценария и полный CI.
Сохранить redacted evidence вне Git; при необходимости добавить только
краткий датированный итог в docs/verification/README.md по его формату.

После сбора evidence восстановить сети/токены/fixture, остановить только
A/B (autopilot stop "$A"; autopilot stop "$B"), сохранить HOME и историю.
Не удалять данные автоматически.

Финальный вывод: проверенный SHA и main SHA, реальные версии Docker/
OpenCode/Node, числа PASS/FAIL/BLOCKED/NOT RUN, ссылки на evidence,
отдельно fixture и live, причины оставшихся ошибок и блокеры.
**READY FOR PRODUCTION** только при PASS всех обязательных live критериев
и review на том же SHA; иначе **NOT READY FOR PRODUCTION**.
Не объединять ветку с main только потому, что CI зелёный.
