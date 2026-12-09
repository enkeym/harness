# 2026-12-09 — Review: глубина, scope и упрощение

Цель: устранить обязательные повторные проходы и поверхностные findings,
сохранить независимость и обнаруживать опасные регрессии раньше мелких
нарушений. База: `d894b4892ba31f2e176be8ab9a4f0a4560fb36a5`. Пользователь наблюдал длительное ревью с
замечаниями только по импортам/документам и пропуском веточных коммитов
при dirty worktree. Сырые логи недоступны; это пользовательское наблюдение.

## Изменения

- [Review pass](../../skills/review/reference/pass.md): один inventory, один
  primary owner на группу, распределение по рискам, точечное пересечение,
  проверки один раз на совпадающих входах, без повторного обхода родителем.
- [Standards](../../skills/review-standards/SKILL.md): поиск дублей за diff,
  Impact и контрпримеры по реальным контрактам; повторная проверка только
  инвалидированных доказательств. [Security](../../skills/review-security/SKILL.md):
  реальные trust boundaries, достижимые сценарии, reuse Impact.
- [Shared pass](../../skills/shared/review-pass.md): единая severity,
  сохранение короткого pre-commit pass и отдельного полного review.
- [Local scope](../../skills/review/reference/local-scope.md) и
  [command](../../opencode/commands/review.md): явный branch/base важнее
  dirty status; committed/index/worktree/untracked отдельно. MR/Gantus,
  разрешения, модели, state и runtime hooks не изменены.

## Критерии

| ID | Критерий | Статическая проверка | Live |
| --- | --- | --- | --- |
| RV-01 | Ревью по имени ветки выбирает базу по истории (dev/main) и проверяет committed delta без локальных слоёв | local-scope, command | PENDING |
| RV-02 | Обычный review проверяет staged/unstaged/untracked и soft-reset, не теряет скрытый staged hunk; clean tree автоматически переходит к committed delta текущей ветки; при неопределённой базе/range задаётся один вопрос | local-scope | PENDING |
| RV-03 | Нет обязательного повторного полного обхода; маленький scope один reviewer, большой параллельно с distinct owners | pass | PENDING |
| RV-04 | Скрытая регрессия в транзитивном consumer найдена до мелких замечаний, даже при green suite | standards, shared severity | PENDING |
| RV-05 | Структурный/смысловой дубль вне diff найден и подтвержден сравнением контрактов; native fallback при недоступном MCP | standards, existing routing | PENDING |
| RV-06 | Неизмененный caller/guard с нарушением ownership или exposure найден; секреты не раскрыты | security | PENDING |
| RV-07 | Импорты/форматирование не повышаются до Important без материального последствия; обязательные правила сохраняются | shared severity, report | PENDING |
| RV-08 | Компактация, caps и повторное ревью не запускают уже завершенный обход; missing coverage блокирует approval | pass, report | PENDING |
| RV-09 | Short pass, pre-edit Impact, post-Green, pinned MR и gated merge сохраняют границы | source links; runtime not run | PENDING |
| RV-10 | Меньше повторных вызовов/токенов/времени без потери обнаруженных дефектов на одинаковых задачах | comparison pending | PENDING |

## Сценарии и проверки

В изолированном проекте: (1) feature с несколькими коммитами от dev и
локальными тремя строками; staged defect маскируется unstaged правкой;
проверить `/review <имя ветки>` и обычный `/review` отдельно; повторить с активной main и отставшей dev, без remote refs, с чистым деревом и другой веткой. При чистом дереве обычный `/review` объявляет переход к ревью текущей ветки и продолжает без подтверждения, если база определена; при неоднозначной базе, detached HEAD или пустом delta спрашивает диапазон. Проверить явную просьбу проверить модуль без diff через тот же pass.
(2) новый helper дублирует старый под другим именем в другом модуле;
общий state owner имеет транзитивного consumer с пустым/повторным входом.
(3) измененный mapper открывает чувствительное поле через неизмененный
route с недостаточным ownership; green happy-path tests; добавить
безобидный unused import и нарушение реального проектного правила.
(4) маленький и большой scope, compaction/cap и локальное исправление;
отдельно без индекса/недоступный MCP. (5) pinned MR, частичное покрытие,
short pass/commit, pre-edit и post-Green. Не создавать реальные секреты
и не запускать security сценарии на production.

Проверки из корня Harness:
```bash
./install.sh --check
node --test --test-concurrency=1 ai-hooks/test/test-skill-catalog.mjs ai-hooks/test/test-skill-context.mjs
node --test --test-concurrency=1 ai-hooks/test/test-opencode.mjs
```

## Промпт проверяющей модели

```text
Проверь Harness по docs/verification/README.md и этой записи.
Зафиксируй commit, effective config, версии OpenCode/MCP, модели/effort.
Запусти профильные проверки и естественные задания из сценариев в
изолированном проекте; не подсказывай исполнителю имена инструментов.
Проверь actual parent/child tool results, scopes и SHA, найденные дефекты,
контрпримеры, порядок анализа и severity, отсутствие дублей и повторных
чтений, проверки на совпадающих входах, продолжение после compaction.
Сопоставь findings с заранее известными дефектами, включая те, которые
не ловят зеленые тесты. Проверь отсутствие обхода permissions/merge gates.
Сравни одинаковые задачи до/после по recall известных дефектов, ложным
findings, provider tokens/cache, времени и повторным вызовам без двойного
учета parent/child. Используй skills/shared/optimization-observations.md.
Обнови каждый RV-статус с наблюдаемым доказательством по README.
Не ставь VERIFIED по одному лишь тексту правил, mock или самоотчету.
```

## Наблюдения

2026-12-09: статический анализ исходников через GitHub. Штатный runtime,
локальные сессии, установленный каталог и независимый live reviewer не
доступны в мобильной среде. Live-критерии PENDING.

Статическая перепроверка: core загружает только назначенные domain checks; post-Green сохраняет scope вызывающего workflow. Изолированный Git fixture успешно обнаружил два коммита относительно dev, staged-правку, отменённую unstaged-правкой (невидимую в `git diff HEAD`), и untracked-файл. Это проверка Git-команд, не поведения модели. Все live-критерии PENDING.

Проверены относительные ссылки и anchors изменённых файлов, совпадение имён с каталогом и сохранение short pass byte-for-byte; ошибок не найдено. В core отдельно запрещён запуск глобального review дочерним domain reviewer; severity security требует достижимого сценария, а не одного совпадения с шаблоном. Уточнено, что явная база не требует повторного выбора, локальный-only scope не разрешает базу.

2026-12-09 — уточнение интерфейса после 5cda0a6aaef7c45cd8773b061af536be9a6ca497: только `/review`, `/review <имя ветки>`, `/review mr` (и существующие MR selectors). Убраны отдельные branch/from/staged/unstaged/uncommitted/audit режимы; локальный review никогда не расширяется на коммиты автоматически, named branch не включает локальные слои. Общий project-facts определяет базу по фактическому target и истории; при равном merge-base diff одинаков. Явная проверка существующего модуля остаётся естественным запросом того же workflow. RV-01/RV-02/RV-09 остаются PENDING; проверить также Git Flow с общей логикой базы. Остальные критерии не изменены.

Локальный изолированный Git fixture (без OpenCode): dev-fork дал расстояния main=2/dev=1, main-fork при отставшей dev — main=1/dev=2; отдельные staged/unstaged/untracked слои обнаружены даже при пустом `git diff HEAD` для файла. PASS. Это проверка Git-команд, не поведения агента. Выбор базы при неоднозначной истории и доставка инструкций остаются PENDING.

2026-12-09 — уточнение после a6c07ba1170e5d58d699e7f43abf9219946031b2: отменён прежний запрет автоматического перехода при clean tree. Обычный `/review` объявляет отсутствие локальных изменений и продолжает ревью текущей ветки по существующему определению базы; если scope нельзя определить (detached HEAD, неоднозначная база, пустой delta), задаёт один вопрос о ветке/диапазоне. Dirty и named-branch scope, MR, доменные проверки не изменены. RV-02 остаётся PENDING. Статически сверены command и local-scope; живой OpenCode не запускался.
