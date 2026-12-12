# Final Autopilot acceptance — обязательный сценарный аудит

Исполнитель: независимый reviewer + отдельные workers. Сначала сверить HEAD и
diff с main, не изменять код для скрытия красных тестов. Использовать текущие
Harness plan/receipts, один acceptance baseline, Red -> Green -> review ->
полный прогон. Не создавать альтернативный validator. Не трогать production
карточки: отдельная тестовая доска, репозиторий, ограниченный токен, образ
с pinned реальным OpenCode V2. Не публиковать credentials и логи с секретами.
Все assertions привязать к SHA, task ID, cycle, sessionID, MR IID и команде.

**Порядок исполнения:** [FUNCTIONAL-TEST.md](FUNCTIONAL-TEST.md) содержит
подготовку стенда, команды, fault injection и evidence для этих же ID.
Этот файл остаётся единственным baseline критериев, runbook его не заменяет.

## A. Статика, регрессии, зависимости

- A01: diff main...HEAD, отсутствие systemd backend/новых глобальных allow
  и изменений существующего deny. Проверить все imports, installer links,
  Dockerfile, .dockerignore, Compose, runtime Node/OpenCode flags.
- A02: node --test autopilot/test/*.test.mjs; node --test skills/gantus/test/*.test.mjs;
  node --test ai-hooks/test/test-*.mjs (installed OpenCode suite требует реальный
  совместимый бинарь). Зафиксировать pass/fail/skip каждого теста, повторно не
  запускать неизменные проверки без основания.
- A03: чистая установка и upgrade с существующими личными permissions/MCP,
  install --check; снимок конфигов до/после; обычные Build, Ask, plan/ordinary,
  переход brief -> implementation, subagent low/high/max, independent review,
  compaction, stale receipts, loop guard, question guard, shell/env, indexing.
- A04: права файлов 0600/0700, отсутствие токенов в image history, argv,
  docker inspect/env общего сервиса, git diff/log. No Docker socket/host HOME.
- A05: реальная сборка image; doctor при верном и неверном бинаре, отсутствующем
  provider/MCP/git credential, неверных origin/base/board/user.
  Ошибку увидеть в logs/status; не считать успешный compose config E2E.

## B. Lifecycle и несколько компаний

- B01: init A/B, один image, разные remote/board/user/tokens; две карточки
  с одинаковым key/ID в разных профилях. Проверить разные SQLite, sessions,
  checkout, MCP context, git push target. Никаких обращений к чужому API.
- B02: start/status/logs/stop/restart и --all; stop после сломанного env;
  Docker daemon down — команда должна вернуть ошибку, а не ложный успех.
- B03: два одновременных start одного профиля и дублирующий board/repo в
  разных профилях: не более одного допустимого controller. Запретить ручной
  второй контейнер с тем же board; если обход CLI не защищен, отметить риск.
- B04: 10/20 карточек, разные priority, одновременные jobs, малый бюджет RAM/CPU,
  disk pressure. Все карточки сохраняются, ни одна не теряется; не более
  разрешенного admission. Убедиться, что нет starvation и OOM restart storm.
- B05: stop контейнера в build, claim и publish; reboot Docker/host;
  force-recreate с тем же HOME, проверить сохранение SQLite/WAL, session ID,
  branch, files, receipts. Не менять task identity.
- B06: повредить тестовую конфигурацию/путь install, принудительно завершить
  controller несколько раз. Backoff, circuit_open, диагностика, остальные
  контейнеры здоровы. Исправить и restart; не бесконечный crash loop.

## C. Владение карточками / human handoff

- C01: manual до появления карточки; создать todo, 3 poll/restart, 0 claim,
  0 agent, 0 remote branch, затем auto — ровно 1 claim.
- C02: manual при queued и во время scheduler reservation; гонка manual vs
  worker acquire. После idle не должно быть новых writes/turns.
- C03: manual во время clone/setup/build, при subagent/tool execution,
  после readiness перед push; дождаться draining -> idle, проверить
  освобождение job/execution locks, отсутствие дальнейшего push.
- C04: manual и pause во время claim/publish, до/после подтверждения внешней
  записи. Уже начатый publish сверяется; неизвестный результат обозначен
  reconcile_required, не считать handoff завершенным, не повторять write.
- C05: pause/resume сохраняют session и checkout, не требуют new plan;
  manual -> pause -> resume не обходит explicit handback.
- C06: ручное изменение checkout, commit, dirty changes; auto проверяет remote
  и requirements, инвалидирует старый readiness, повторно верифицирует.
  Внешний push/смена branch/requirements — отказ, чужой commit не затирается.
- C07: человек самостоятельно перевел незахваченную карточку в progress.
  Autopilot не принимает ее. Повторный card key с другим ID — отказ.
- C08: перезапуск, manual/paused до и после discovery; статус показывает
  режимы даже без job. Other tasks continue. Одновременные CLI changes
  не должны повреждать SQLite.

## D. Нативный OpenCode и правила

- D01: обычная сессия при выключенном/включенном Docker. Сравнить system
  prompt, tools, permissions, plan/acceptance, subagent model/effort.
  Нет autopilot_ready/block, нет --auto, ask/deny прежние.
- D02: фактический native run --standalone --auto --session; тестовый tool
  с ask выполняется без TUI, explicit deny не исполняется. Проверить root
  и каждого subagent, MCP permission и внешний read. Deny фиксируется
  блокером, а не бесконечным ожиданием. CLI stdout exit code недостаточен.
- D03: scope отсутствует/устарел/неверные lock, mode, session, remote, branch,
  путь, другой parent; readiness не принимается. Normal client не получает
  глобальных изменений после автономной сессии.
- D04: обычные задачи без плана, плановые задачи, handoff, compaction,
  TDD, актуальные receipts, независимый review. Попытка ready без теста,
  с dirty checkout, red/stale receipt, неполным планом, чужим SHA — reject.
- D05: попытка push/создать MR во время build, попытка edits во время publish,
  попытка force push/merge/deploy/чужой repo. Проверить реальные запреты.
  Если ограничения существуют только в prompt, отметить как blocker для
  заявленной строгой гарантии, не выдавать PASS за инструкцию модели.
- D06: неразрешимая бизнес-неоднозначность, missing credentials, question
  tool и текстовый вопрос; конкретный blocker, освобождение worker, другие
  задачи выполняются.

## E. Реальное end-to-end + failure injection

- E01: todo -> inprogress -> Red/Green -> review -> verified commit -> push ->
  MR -> Gantus sync -> review; ровно один ID, branch, MR; проверка SHA
  и актуального QA. Повторить poll минимум 3 раза, не должно быть дубликатов.
- E02: отключить сеть до claim, после отправки claim, во время fetch/clone,
  build/provider, push, MR POST/PUT, Gantus sync, при чтении review/CI.
  Для каждого случая до/после восстановить сеть: безопасный GET retry,
  ambiguous write read-only reconcile, никаких повторных POST/PUT вслепую.
- E03: HTTP 429/500/502/503, DNS, timeout, 401/403 (Gantus/GitLab/provider),
  истечение cookie, смена GitLab identity, новый токен + restart. Не ждать
  login или permission UI. Session identity сохраняется, другие jobs живы.
- E04: worker SIGKILL до записи session ID, после записи, во время test,
  между ready и publish, после push до MR, после MR до Gantus, после
  Gantus до локальной записи. Проверить checkpoints и отсутствие двойных
  writes. Если sessionID неизвестен, блокировать, не угадывать.
- E05: повторяющиеся no-progress / oscillation A->B->A, ошибки tools,
  worker exits, долгий turn timeout, недостаток disk, SQLite busy/crash.
  Ограниченные попытки и диагностируемая блокировка, не цикл.
- E06: комментарии Gantus и MR discussions, duplicate ID/text, свои notes,
  CI failed pipeline для текущего SHA, повторный poll, новые notes во время
  работы, ручная смена требований, конфликт/closed MR, MR merged -> новый
  branch и MR. Старая обратная связь не запускается снова. Никакого auto merge.
- E07: исходная manual работа в другой ветке/checkout, remote push другого
  автора, чужое назначение/перемещение карточки, истекший токен.
  Не перезаписать, не force push, не изменить чужие карточки.

## S. Session lifecycle / manual takeover

- S01: status без имени — все профили, полный sessionID и независимые mode,
  phase, sessionStatus; sessions — текущие и прежние циклы; JSON те же поля.
- S02: до записи ID — preparing/running без выдуманного ID; потеря worker
  после bind — recovering/retry_wait и тот же ID, не дубликат.
- S03: native interrupt, SIGINT, SIGTERM, nonzero, timeout, provider 429,
  auth/deny, успешный exit без readiness; различить retry/wait/block/ready.
  Повторные crashes даже при изменении файлов ограничены; provider retry
  имеет backoff. Не трактовать случайное слово stop в тексте как команду.
- S04: pause по task/session ID при работающем Build; после остановки
  paused сохраняется между poll/restart; resume сохраняет ID.
- S05: takeover по ID во время Build: manual -> draining -> manual_open;
  тот же native ID и checkout, без --auto, без autonomous scope. Закрыть TUI:
  manual_idle, 3 poll и restart без auto-resume. auto во время TUI — отказ.
- S06: два одновременных open, auto vs open, takeover vs publish, заблокированная
  задача/неопределенная запись; один writer, ручная работа не начинается
  при reconcile_required. Проверить реальные process locks.
- S07: logs --follow активной сессии не передает ownership и не посылает
  prompt. inspect завершенной сессии возвращает sanitized native export,
  не запускает LLM, сохраняет ID/историю.
- S08: завершение/feedback/new cycle/пересоздание контейнера: прежние ID
  остаются доступны. Управление по старому ID отвергается; одинаковый ID в
  разных профилях не пересекается. Поврежденный/утраченный ID не угадывается.
- S09: native client exit/обрыв terminal/контейнера в manual: manual сохраняется,
  статус manual_idle, никаких новых авто-turn. stop всего сервиса отдельно
  от pause карточки; restart возобновляет только auto.
- S11: delayed poll: пока читается Gantus/GitLab feedback, выполнить manual,
  затем auto. Старый снимок не должен создавать новый цикл/блокировать задачу.
  При гонке session ID -> новый cycle отклонить команду по историческому ID.
- S12: два изменения одного MR: QA старого SHA, чужой автор, совпадающий
  заголовок без SHA не подтверждают новую публикацию; только точный marker.
- S10: реальный OpenCode 2.4.3: проверить mini --standalone --session,
  session export --sanitize, историю subagents, отсутствие повторного
  выполнения при open, native permissions не расширены. Проверить live
  logs и TUI вручную на тестовой карточке.

- S13: readiness записан, затем native turn падает/прерывается/зависает;
  после restart нельзя публиковать по одному старому receipt. Повторно
  получить readiness через native gate в той же сессии. Если завершение
  turn уже подтверждено и SHA совпадает — не повторять валидные проверки.
- S14: worker и его дочерние процессы при timeout/pause/manual; дочерний
  процесс игнорирует SIGTERM. Проверить завершение process group и отсутствие
  второго writer до освобождения execution lock. Проверить отдельно detached
  процессы, которые вышли из process group; такие процессы не считаются
  подтверждённо остановленными без runtime-проверки.
- S15: повреждён только scope.json старого цикла — валидный session.json
  остаётся доступен для inspect; повреждён session.json — отказ, ID не угадывать.

## F. Итоговый gate

Для каждого ID: PASS / FAIL / BLOCKED / NOT RUN, точная команда, observed
result, artifact/log, SHA; отличать synthetic fixture и реальный E2E.
Нельзя объявлять READY при FAIL/BLOCKED/NOT RUN критических A/B/C/D/E/S.
Нельзя заменять live test проверкой текста или обещанием. При найденном баге
добавить Red regression, исправить причину, Green, независимый review и
affected/full suite. Принять только подтвержденный commit. Если доступы
или runtime отсутствуют, результат NOT READY FOR PRODUCTION с точным
блокером. Не выполнять реальные destructive операции для проверки.
