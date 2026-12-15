# Indexed retrieval routing regression — 2026-12-15

Status: focused checks passed (134/134) and a fresh live OpenCode 2.5.1 indexed session used TokenSave; full live matrix and live post-compaction verification remain pending.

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

- `opencode/retrieval-routing.mjs` now inspects `.tokensave/tokensave.db` and `.ragsave/rag.db` and appends the current routing policy to `event.system` on each context hook turn, including the full `tokensave-routing` body whenever it is missing from the current messages; duplicate route parts are stripped first. Exact path/text lookups stay native.
- `opencode/harness.js` wires the context hook; `opencode/context-cache.mjs` sanitizes retained-skill references pointing to compacted-away tool calls; regression tests cover route injection before/after compaction, marker detection, namespace repair, stale skill references and proxy instructions.
- Live check: archived session `ses_d86a44984ffe55UUxMJ19sF3TB` (`web_groza`, agent `build`, model `opencode-go/deepseek-v4.1-flash#high`) on prompt `Найди все места вызова функции withGoV2RateLimitRetry и опиши её зависимости по коду проекта.` called `tokensave_status`, `tokensave_search` and `tokensave_callers` before reading files; no user intervention or explicit skill load was needed.

## Confirmed live regression (user-confirmed; fix implemented, live post-compaction matrix pending)

The bug is **confirmed by the user** in a live session with both indexes present
(`.tokensave/` and `.ragsave/rag.db`). During a verification task, the agent
answered structural/semantic questions using only native `grep`/`read`/`git diff`
and **did not load `tokensave-routing`, did not call `tokensave_status` or
`tokensave_search`/`tokensave_callers`/`tokensave_impact`, and did not call
`rag_status`/`rag_search`**. The indexed route worked only after the user
intervened. This proves that the current fix (descriptions, `initialize.instructions`
and document hints) does not ensure the model selects indexed retrieval, so the
original regression is not resolved.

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
- [ ] Fix post-compaction retention for the retrieval policy: either explicitly
  re-inject the current `tokensave-routing` instructions (or a self-contained
  routing contract) in the resume context, or make the resume/skill projection
  guarantee that a missing skill body is reloaded before structural/semantic
  work. Do not rely on a skill name alone.
- [ ] Ensure stale projected skill references cannot point to a compacted-away
  tool call, and that compacted history still exposes exact lookup vs indexed
  retrieval rules without duplicating large policy text.
- [ ] Add regression tests covering compaction followed by unknown-symbol,
  callers/Impact and semantic questions: indexed tools must be selected again
  after compaction, while exact path/text lookups remain native.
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
