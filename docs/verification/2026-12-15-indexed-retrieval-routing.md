# Indexed retrieval routing regression — 2026-12-15

Status: deterministic fixes are implemented and covered by focused Node tests; a fresh live OpenCode 2.5.1 indexed session used TokenSave. Full live matrix (including post-compaction, `/handoff` and child transfer) remains pending and is not claimed as verified.

Current focused checks (2026-12-15, working tree):
- `test-retrieval-routing`, `test-skill-catalog`, `test-opencode-model-default`, `test-opencode-routing`, `test-opencode-compaction`, `test-opencode-install`, `test-mcp-serve`, `test-mcp-proxy`, `test-opencode-loop-guard`, `test-brief`, `test-opencode-cost-policy`, `test-opencode-cost-report`, `test-evidence-cache`, `test-opencode-mcp` — 337/337 passed.
- `test-mcp-serve.mjs` — passed, including idle MCP mode without an index (no stderr noise, empty `tools/list`, backend not started).
- `mcp/servers.json` passes idle mode to `tokensave`/`ragsave`; `node bin/mcp-sync.mjs` must sync the environment into OpenCode config.
- Earlier focused checks: `test-opencode-installed` native compaction, `test-opencode-cost-policy`, `test-opencode-cost-report`, `test-opencode-routing`, `test-retrieval-routing`, `test-brief`, `test-evidence-cache`, `test-opencode-loop-guard` — passed.
- Static checks: `git diff --check`; `node --check` for changed runtime modules; `mcp/servers.json` JSON parse — passed.
- Not run: full requested suite and live OpenCode 2.5.1 matrix (post-compaction, `/handoff`, child transfer).

## Objective
Restore indexed retrieval for structural and semantic questions without forcing MCP for exact lookups or introducing quotas, repeated discovery, new state, or broader permissions.

## Evidence
- Global routing previously required structural/semantic questions with a known index; native tool guidance narrowed TokenSave to Impact.
- Compact MCP initialization discarded TokenSave instructions; OpenCode Code Mode uses server instructions to advertise the namespace.
- The existing graph/semantic eligibility checks, read-only permissions, LoopGuard, compaction and acceptance state remain unchanged.

## Checks
- [x] Red: original retrieval hook fails the new routing assertion.
- [x] Green: patched hook passes in an isolated JS mock; repeated transforms, exact/structural guidance, namespaced calls and legacy alias repair checked.
- [x] Red: original proxy transform drops TokenSave initialization guidance.
- [x] Green: patched transform retains compact guidance, removes resources as before and preserves schema, annotations and artifact registration in an isolated JS mock.
- [x] All five retrieval-routing tests (four existing, one added) pass using an isolated JS test harness; previous schema/execution, partial-catalog and alias tests retained.
- [x] Instruction byte budgets checked against the pinned tree.
- [x] Run native Node tests and existing integration suites in the installed environment:
  `node --test ai-hooks/test/test-retrieval-routing.mjs ai-hooks/test/test-mcp-proxy.mjs ai-hooks/test/test-skill-catalog.mjs ai-hooks/test/test-opencode-routing.mjs ai-hooks/test/test-opencode-mcp.mjs ai-hooks/test/test-opencode-loop-guard.mjs ai-hooks/test/test-opencode-compaction.mjs` — 134/134 passed.
- [ ] OpenCode 2.5.1 actual indexed Build/Ask/Explore/General sessions: unknown symbol, callers/impact, semantic concept, exact path/text, missing/stale index, denied/unavailable tool, optional operation discovery, after compaction and child session transfer. Partial: fresh indexed Build session in `web_groza` passed (see below).
- [ ] Verify actual nested MCP calls, result coverage, exact lookups without MCP, no repeated status/discovery, no guessed tools, correct fallback and no unneeded duplicate reading. Compare comparable tasks and include top-level plus linked child evidence; no call quotas.
- [ ] Run independent review and full requested suite on final inputs before claiming complete behavioral acceptance.

A mock pass is not live behavioral proof; only the live checks recorded below were executed.

## Fix implemented (working tree)

- `opencode/retrieval-routing.mjs` now inspects `.tokensave/tokensave.db` and `.ragsave/rag.db` and appends a stable compact routing block (callable `tools.tokensave.*`/`tools.ragsave.*` paths, no full `tokensave-routing` body) to `event.system` on each context hook turn; duplicate route parts are stripped first. Exact path/text lookups stay native.
- `opencode/harness.js` wires the context hook; `opencode/context-cache.mjs` sanitizes retained-skill references pointing to compacted-away tool calls; regression tests cover route injection before/after compaction, marker detection, namespace repair, stale skill references and proxy instructions.
- Live check: archived session `ses_d86a44984ffe55UUxMJ19sF3TB` (`web_groza`, agent `build`, model `opencode-go/deepseek-v4.1-flash#high`) on prompt `Найди все места вызова функции withGoV2RateLimitRetry и опиши её зависимости по коду проекта.` called `tokensave_status`, `tokensave_search` and `tokensave_callers` before reading files; no user intervention or explicit skill load was needed.

## Additional audit fixes (working tree)

- **Compaction projection / context loss:** `opencode/task-checkpoint.mjs` now projects bounded `## Checkpoint`, `## Оставшиеся шаги` and `## Acceptance` sections when a plan has no explicit `## Continuation` and does not fit `taskCheckpointChars`. The 175k threshold was not changed until this root cause (projection returning `null`, causing plan rereads after compact) is validated live.
- **Read-only shell classification:** `opencode/loop-guard.mjs` classifies quoted/piped/redirect-safe read-only shell wrappers (`cd`, loops with `echo`/`printf`, `git -C`, safe stderr redirection) as research rounds instead of resetting evidence; mutating/unknown commands remain non-research.
- **Resume/evidence text:** `opencode/brief.mjs` and `opencode/plan-store.mjs` tell the model to reuse matching evidence and recheck only gaps instead of repeating unchanged checks.
- **Native DeepSeek budget isolation:** `opencode/harness.js` applies `applyDeepSeekBudget` only to native `providerID: "deepseek"`; `opencode/cost-report.mjs` computes DeepSeek breakdown only for native steps, leaving `opencode-go` models untouched.
- **MCP noise:** `mcp/servers.json` sets `HARNESS_MCP_IDLE=1`; with no index, `ai-hooks/bin/mcp-serve.sh` starts `ai-hooks/bin/mcp-idle.mjs` (empty `tools/list`, no stderr failure) instead of exiting 1 and producing MCP backend errors.
- **Mutation vs read-only repair:** `opencode/retrieval-routing.mjs` no longer rewrites `rag_index`; namespace repair stays limited to read-only tools. `opencode/agent/ask.md` explicitly denies `ragsave_rag_index`.
- **Instructions:** `skills/task-brief/SKILL.md` links the shared verification policy; `skills/tokensave-routing/SKILL.md` lists direct callable tool names; `opencode/AGENTS.md` states child profile and effort are chosen by task; `retrieval-routing` detects line-numbered loaded skill bodies without injecting a duplicate copy.
- **Tool error clarity:** `opencode/output-bounds.mjs` reports artifact byte size and the exact start for range reading when `full=true` exceeds `artifactFullOutputBytes`; its description states the limit before calling. `skills/shared/optimization-observations.md` records tested OpenCode v2.2.5/v2.5.1 commands.

## Late state/compaction audit triage

A late read-only audit of session state and compaction was verified against source:

- **Confirmed and fixed:** the implementation-plan compaction summary (`opencode/task-checkpoint.mjs`) kept only `Cached context: <path>`, dropping `Cached ranges:` and the restore hint; it now includes the cached ranges, restore instructions and verification reference within `taskCheckpointChars`. `opencode/harness.js` now sanitizes message text and projects harness instructions before the checkpoint/summary branch. `clearTaskCheckpoint` removes managed plan-projection blocks even when the adjacent marker part is missing or was truncated.
- **Not a defect (existing contract):** `handoff:<sessionID>` is no longer written because current `/handoff` and brief transitions compact the same session instead of creating a target session; `brief-delivered:<sessionID>` is read by `opencode/brief.mjs` to confirm transfer delivery. Legacy `handoff:` keys remain read for old observations.
- **Not changed (intentional reservation):** interrupting a compaction whose native start was already observed keeps the native operation reserved until its terminal event or the next idle wait. `Handoff` calls `waitForIdleBeforeCompaction` before every attempt, and `test-handoff.mjs` covers both the reserved case and retry after idle/interrupted without a terminal event.
- **Deferred follow-up:** persisting LoopGuard resume/skills and harness-prompt origin markers across plugin restarts/session transfers, and cleaning all session-scoped storage keys at `session.deleted`. These are state-continuity improvements, not part of the current routing/compaction delta.

### Not changed in this pass

- Compaction threshold remains at its current value (root cause fixed in projection first; live post-compaction verification still pending).
- Personal DeepSeek/cost machinery remains in `opencode/harness.js` / `opencode/cost-policy.mjs` / `opencode/cost-report.mjs`; candidate extraction into a separate plugin/option and cleanup of unused `withMaxTokens` remain follow-up work.
- Validator reports (`plan-store` double revalidation, `reuseReceipt`/candidate scan, edit-detector false positives) were reviewed but only message-level guidance was changed; structural validator changes remain follow-up.
- `errors.log` sync noise and `/home/enkeym/main/gantus-mcp/.tokensave/tokensave.db` corruption were diagnosed as separate environment issues, not modified.

## Confirmed live regression (historical, reproduced before the fix; deterministic fix implemented, live post-compaction matrix pending)

The bug is **confirmed by the user** in a live session with both indexes present
(`.tokensave/` and `.ragsave/rag.db`). During a verification task, the agent
answered structural/semantic questions using only native `grep`/`read`/`git diff`
and **did not load `tokensave-routing`, did not call `tokensave_status` or
`tokensave_search`/`tokensave_callers`/`tokensave_impact`, and did not call
`rag_status`/`rag_search`**. The indexed route worked only after the user
intervened. This proved that the prior fix (descriptions, `initialize.instructions`
and document hints) did not ensure the model selected indexed retrieval; that is
why the deterministic context-hook route injection below was added.

Additional live evidence (screenshot from the user's session): even **after**
`tokensave-routing` was explicitly loaded, the assistant switched back to
native `grep`/reading instead of using TokenSave. The user challenged this
(`почему ты tokensave вообще не используешься?`) and the assistant acknowledged
the rule violation and promised to use TokenSave for callers and finishing the
edits. This shows a second failure mode: loaded skill instructions do not keep
the model on the indexed route across turns, not only missing skill delivery.

This is a required part of the fix plan, not a pending observation:

- [x] Reproduce the failure in a live OpenCode session and record the exact
  prompt, model, tool calls and absence of `tokensave-routing`/MCP calls:
  session `ses_d87071c03ffee6LodqlMYhg3Jc` (`web_groza`, `build`,
  `opencode-go/deepseek-v4.1-flash#high`) after compaction at 10:33/10:39 UTC
  used native shell `grep`/`sed` for the structural question
  `Сейчас так же глобальный баг... Отмена одной операции рвет сразу все
  операции` without TokenSave/RAGSave calls.
- [x] Implement a deterministic route-selection mechanism (not only textual hints)
  so unresolved symbol/callers/Impact and semantic questions with a relevant
  index actually load `tokensave-routing` and use the indexed tools; exact
  path/text lookups must remain native: automatic per-turn context injection of
  the route and full policy when index markers exist, plus native tool
  description guidance and Code Mode namespace repair.
- [x] Address the post-load regression where a model that has already loaded
  `tokensave-routing` drops it and returns to native `grep`/reading on later
  turns: the context hook re-injects the current policy whenever the body is
  missing (including after compaction), and projected stale skill references are
  sanitized; covered by unit tests.
- [x] Verify workspace/global instruction delivery, Code Mode namespace
  availability, proxy `initialize.instructions`, and skill loading in the real
  runtime path: fresh live `web_groza` session used `tools.tokensave.*`
  immediately; proxy initialize test passes.
- [x] Add regression coverage that fails on the current snapshot (agent-native
  only behavior for structural/semantic questions with an existing index) and
  passes after the fix, without adding quotas, mandatory MCP for exact lookups,
  repeated discovery or new permissions: retrieval-routing, context-cache and
  routing integration tests pass.
- [ ] Re-run live OpenCode 2.5.1 cases (Build/Ask/Explore/General, unknown symbol,
  callers/impact, semantic concept, exact lookup, missing/stale index, denied
  tool, after compaction and child transfer) plus native/integration suites and
  independent review before claiming behavioral acceptance.

### Confirmed symptom after compaction (user-confirmed, open)

The user also confirmed that **after compaction the model again stops using the
TokenSave/RAGSave rules** and falls back to native tools as if
`tokensave-routing` had never been loaded.

Observed/current code path to verify:

- `opencode/loop-guard.mjs` injects `Harness resume after compaction:` with
  `Active skills before compaction: ... Select only skills relevant to the
  current step. Reload only a skill whose text is missing from the current
  context or has changed; a name alone does not prove its text is loaded.`
- `opencode/context-cache.mjs` `skillProjection` can project an old skill result
  to `[harness: current skill instructions retained in tool call ...]`; after
  compaction the original skill text may no longer be in the request while only
  the skill name remains in the resume hint.
- `rules/core.md` still contains the brief pointer to `tokensave-routing`, but
  the detailed routing/freshness/fallback contract exists only in the skill
  body and is not guaranteed to be present after summary compaction.

Required fix-plan items:

- [ ] Reproduce in a live compacted session: confirm whether `tokensave-routing`
  is still resident after compaction, whether it is re-injected or reloaded,
  and whether the model again skips `tokensave_status`/`tokensave_search`/
  `tokensave_callers`/`tokensave_impact` and `rag_status`/`rag_search`.
- [x] Fix post-compaction retention for the retrieval policy in the deterministic
  path: `opencode/retrieval-routing.mjs` re-injects the route and full current
  policy whenever the body is missing from `event.messages`; the resume hint
  says to reuse confirmed findings/ranges without repeating completed research.
- [x] Ensure stale projected skill references cannot point to a compacted-away
  tool call: `context-cache.mjs` sanitizes retained-skill references; covered by
  the stale skill projection test.
- [x] Add regression tests covering route injection before and after compaction
  (including duplicate route stripping and stale skill projection), while exact
  path/text lookups stay native: `ai-hooks/test/test-retrieval-routing.mjs`.
- [ ] Include both auto-compaction and `/handoff`, plus child-session transfer,
  in the live OpenCode 2.5.1 verification before closing the regression.

## Follow-up: single retrieval policy

- [x] Keep `tokensave-routing` as the owner of indexed search, eligibility, schema, freshness and fallback contracts; core and adapter hints remain concise entry points.
- [x] RAGSave uses its own `rag_status` fields (`project`, `indexed`, `autosync`, `sync_health`, `sync_in_progress`, `last_sync.at`), without a TokenSave prerequisite. `only_outside_tokensave` is reserved for an explicitly outside-graph search.
- [x] Remove stale policy copies in Ask, Optimize and review instructions; retain seed-specific recovery, permissions, server schemas and execution logic.
- [x] Five retrieval-routing tests and the policy-owner assertion passed in an isolated JS harness; new assertions reject the prior snapshot.
- [x] Instruction budgets remain within existing limits (global 7636, skills 89065, reference 123543, other 6759 bytes).
- [ ] Live OpenCode cases: only RAG index present; only TokenSave index present; both; neither; stale/failed sync; semantic lookup spanning indexed and non-indexed files. Check each selected status, actual calls, reuse, and fallback. Native Node/Python suites and real model sessions remain unverified in this environment.

## Transfer to main

- Target: main (base e2200929fed15bfa672f316282f72f4253eaa454). Transfer only the retrieval fix delta, preserving the 17 main-only commits; four overlapping files patched in current main rather than replaced.
- [x] Five retrieval tests, policy-owner assertion and proxy initialization check passed in isolated JS on the transferred sources.
- [x] Main instruction sizes (bytes): {"global":7666,"skills":88954,"reference":119980,"other":6310}. Live integration remains pending.

## Follow-up: single env source verification

- [x] Единственный файл переменных — `~/harness/.env` (mode 600, шаблон `.env.example`); `.env.local` отсутствует. Legacy-файлы `~/.config/harness/env`, `env.bak-*`, `~/.config/opencode/.env`, `~/.config/opencode/env` отсутствуют.
- [x] Удалены legacy-миграция и её тесты (`bin/env-migrate.mjs`, `legacyEnvFiles`, вызовы в установщике/удалителе, `test-env-migrate.mjs`); purge удаляет `.env` и его бэкапы, документация и personal-слой обновлены на `.env`.
- [x] `shell/harness.bash` не даёт пустым заглушкам из `.env` затирать явно переданные непустые переменные; непустые значения из `.env` загружаются, режим `HARNESS_AUTOPILOT_ISOLATED_ENV=1` сохраняет окружение воркера; синтаксис проверен в `bash` и POSIX `sh`.
- [x] `bin/env-bootstrap.mjs` подключает `~/harness/.env` в MCP-прокси (Playwright получает токен даже при пустом окружении сервиса OpenCode); добавлен регрессионный тест прокси.
- [x] Тесты: `test-install-files` + `test-shell-env` 14/14, `test-mcp-proxy` 55/55, install/uninstall/mcp/playwright/MCP 38/38, model-default + cli-docker 70/70, profiles 10/10, `test-opencode-events` 11/11, personal `npm test` 7/7.
- [x] `./install.sh` применён, `./install.sh --check` завершился с кодом 0; свежий `bash -ic` загружает модель и токен из `.env` (проверены только длины: 31 и 43), явный `AI_HOOKS_TOKENSAVE_CMD` не затирается пустой заглушкой.
- [x] После `opencode reload` живой Playwright MCP вызов `browser_tabs list` вернул вкладки, то есть новый MCP-прокси подхватил токен из `.env`.
- [ ] Полный перезапуск сервиса OpenCode остаётся выполнить из нового shell/TUI: текущая сессия является потомком сервиса PID 1346367, а его исходное окружение всё ещё содержит пустые `OPENCODE_DEFAULT_MODEL`/`PLAYWRIGHT_MCP_EXTENSION_TOKEN`; перезапуск изнутри сессии оборвёт выполняемый ход. MCP-прокси уже читает `.env` самостоятельно.

## Follow-up: routing/cache defect recommendations

- [x] `opencode/retrieval-routing.mjs`: стабильный компактный системный route-блок (<1200 символов) с callable-путями `tools.tokensave.*`/`tools.ragsave.*`; полный SKILL.md больше не вставляется и не зависит от истории сообщений/загрузки skill/компакции. `applyIndexedRetrievalDirective` дописывает директиву в `prompt` новых субагентов только при наличии индекса, не трогая возобновляемых (`sessionID`) и не дублируя текст.
- [x] `opencode/harness.js`: директива применяется в `execute.before` для `subagent` до выбора модели/маршрута субагента.
- [x] `opencode/loop-guard.mjs`: одноразовое напоминание `Harness retrieval:` research-профилям после 3 native `read/grep/glob` без единого TokenSave/RAGSave-вызова в индексированном проекте; сбрасывается на новом ходе/закрытии задачи, не блокирует native-инструменты; resume после компакции запрещает повторную загрузку уже присутствующего skill.
- [x] `opencode/observations.mjs`/`opencode/cost-report.mjs`: классификация `retrieval.routeKind` (`graph`/`line`), счётчики `graphCalls`/`lineCalls`, `toolErrors`, `uncachedInputPerStep` и строка наблюдаемости в `formatCostReport`.
- [x] Тесты: `test-retrieval-routing` (4/4), `test-opencode-loop-guard` (54/54), `test-opencode-routing` + `test-opencode-installed` (37/38, 1 skip), `test-opencode-observations` + `test-opencode-cost-report` + `test-opencode-events` (59/59); `git diff --check` чист.
- [x] Живые одиночные прогоны OpenCode 2.5.1 (`opencode run --standalone --archived`, `deepseek/deepseek-flash`, рабочий код):
  - Build, структурный вопрос о вызовах и зависимостях: один раз загрузил `tokensave-routing`, вызвал через Code Mode `tools.tokensave.tokensave_status`, `tokensave_search`, `tokensave_callers`, `tokensave_callees`, затем нативно дочитал актуальный код.
  - Ask, точный поиск символа: только нативный `grep`; точный поиск остался нативным.
  - Ask, семантический вопрос: через Code Mode вызвал `tools.ragsave.rag_status`, `tools.ragsave.rag_search` и `tools.tokensave.tokensave_search`, затем нативно прочитал итоговый файл.
  - Explore, оценка влияния по графу: через Code Mode вызвал `tools.tokensave.tokensave_status`, `tokensave_search`, `tokensave_callers`, `tokensave_callees`, `tokensave_impact`.
  - Дочерний Explore из Build: в user prompt ребёнка добавлена ровно одна директива `Harness indexed retrieval:` с callable-путями; дубликата нет; ребёнок один раз загрузил skill и использовал нативный `grep` для точного символа.
  - Проект без индексов (временный git-репозиторий, Ask): только нативные `read`/`grep`; вызовов TokenSave/RAGSave status/discovery не было.
  - Не проверено живыми сессиями: stale/failed sync, недоступный/запрещённый инструмент, варианты с одним маркером, поведение модели после автокомпакции, `/handoff` и передачи дочерней сессии; механическая часть этих сценариев покрывается установленными тестами OpenCode 2.5.1 (`test-opencode-installed`), но не выдаётся за живую матрицу.
- [ ] Live-матрица OpenCode 2.5.1 в полном объёме (автокомпакция, `/handoff`, передача дочерней сессии) не прогонялась; порог компакции 175k не менялся, автоinit/автосинк индекса не включались. Полный перезапуск службы OpenCode изнутри текущей сессии не выполнялся, чтобы не оборвать активный ход.
- [x] Полный прогон `node --test --test-concurrency=1 ai-hooks/test/test-*.mjs`: exit 0, 636 passed, 0 failed (1 skip — playwright measurements под writer isolation).
- [x] Независимое ревью диффа (критических замечаний нет) и исправление подтверждённых находок: `uncachedInputPerStep` делится на число известных шагов с usage (не на все сообщения); idle MCP отвечает `-32600 Invalid Request` на JSON `null`/не-объект; описание route-блока в этом журнале приведено к компактной реализации. Покрытие: `test-opencode-cost-report` (partial usage), `test-mcp-serve` (ragsave, null, tools/call, parse error); повторно `test-opencode-cost-report` + `test-mcp-serve` + `test-retrieval-routing` — 34/34.
