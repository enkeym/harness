---
name: test-coverage
description: "Coverage analysis for an explicit request or MR: behaviour inventory, missing cases and focused checks. For ordinary implementation and one named symbol use test-conventions."
---

# Test coverage

Every changed behaviour ends with a test that fails without it, or with a
stated reason it has none. How a test is written (structure, mocks, Playwright
config, runs) is `test-conventions` — load it first; this skill decides what to
write. Base branch and test runner: resolve by
[../shared/project-facts.md](../shared/project-facts.md).

## Scope

- Run focused checks for changed behaviour autonomously. The full coverage
  procedure is for an explicit coverage request or MR preparation.
- Before an MR, or asked to test the change as a whole: the full procedure on
  `git diff <base>...HEAD`, base resolved. Commit the new tests when commits
  are allowed; restricted by memory → leave them in the working tree and list
  them under `Не закоммичено`.
- A path or symbol named by the user narrows the scope to it.
- Decide by the object of the request, not its wording:
  | Object | Action |
  | --- | --- |
  | A diff, a branch, or nothing named | This procedure |
  | One named symbol or file | That test by `test-conventions`, run its file; no inventory, coverage or full suite |
  | No production code to guard (a sample, a scratch script, demo code) | Not a test — write what was asked |
  | Existing tests, nothing to write | Run the relevant tests and report |
  Object unclear → use the current change as scope; ask only if no scope can be inferred.

## Procedure

1. **Inventory.** From the diff, list behaviours, not files: an exported
   function or method, an endpoint (method + route + guard), a component state,
   a hook result, a DTO rule, a migration, a query with new filters. Changed
   behaviour, not just a changed signature → reuse the Impact step in
   [review-standards](../review-standards/SKILL.md#procedure) and its verified
   graph and implicit-link evidence: a caller or an implicit consumer whose
   behaviour changed is in the inventory too. A caller
   the diff only adapted to a new signature is not — the changed function's
   own rows cover it.
2. **Case matrix** per behaviour — only the rows that apply:
   | Row | Covers |
   | --- | --- |
   | normal | the documented result |
   | boundary | empty, zero, one, max, last page, exact limit |
   | invalid input | DTO rejection, schema error, wrong type, unknown enum |
   | not found | null lookup, deleted entity |
   | access | anonymous → 401, other owner → 403/404, role allowed |
   | failure | dependency throws, request fails, timeout |
   | state (UI) | loading, empty, error, disabled while submitting |
   | side effect | event emitted, row written, cache invalidated — or not on failure |
   | regression | the bug a `fix` commit names, reproduced first |
3. **Match.** Search existing specs for each row (native grep of the symbol,
   route or text inside relevant test files). If related tests are uncertain,
   use the optional test tools in structural impact routing. Covered
   → mark it, don't duplicate. Partly covered → extend that `describe`.
4. **Pick the level** — the lowest that proves the row: pure logic → unit;
   DI, guards, pipes, DB query → Nest e2e with `supertest`; component state →
   Testing Library; a flow across pages → Playwright spec. One row, one level.
5. **Write** the missing rows by `test-conventions`, beside the neighbours' specs.
6. **Regression check.** For a bug fix, verify the test reproduces the original
   failure when practical. Do not mutate every implementation merely to prove
   assertions; use meaningful public behaviour and failure cases.
7. **Coverage of changed lines** with the resolved runner — Jest:
   `--coverage --changedSince=<base>`; Vitest: `run --coverage --changed <base>`;
   through the package's test script when it sets config or env. No runner in
   the package → say so, skip the step. An uncovered changed branch →
   back to step 2 or a reason in the report. Coverage percent is not the goal.
8. **Run** the touched spec files. Follow the shared verification rules for a full suite.
   Red on existing tests → report, never bend the expectation (`test-conventions`).

## Not tested

- Types, interfaces, re-exports, constants, config, generated code, styles.
- Library behaviour: `class-validator` rejecting an email, router matching.
- Private helpers already exercised through a tested public path.
- Code the diff only moved, renamed or adapted to a new signature with no
  behaviour change (existing specs still pass = covered).

## Production code

- Untestable without a supporting change → use existing public boundaries first;
  make the minimal change within task scope autonomously and explain it in the result.
- A row that exposes a real bug → leave the test red, report it under
  `Найдено`, don't fix inside the test task unless asked. A red suite is not
  committed (`git-flow`): stop before the commit and hand the choice to the user.

## Output

```
Тесты: <scope — ветка/дифф/путь>

| Поведение | Случаи | Тест | Статус |
| --- | --- | --- | --- |
| <symbol или METHOD /route> | <строки матрицы> | <path:describe> | новый / дописан / уже был / без теста: <причина> |

Red-check: <n из n падают без реализации>
Покрытие изменённых строк: <непокрытые места с причиной | нет>
Найдено: <баги, которые вскрыли тесты | нет>
Прогон: <команда> → <passed/failed>
Не закоммичено: <новые тесты в рабочем дереве | нет>
```

Empty section = `нет`.
