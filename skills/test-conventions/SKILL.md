---
name: test-conventions
description: "Test conventions for TypeScript projects — Jest/Vitest, NestJS TestingModule, supertest, Testing Library, Playwright: assertions, structure, mocking boundaries, focused runs. Load before writing or fixing a test, one test on a named symbol included; running an existing suite or reporting its result does not load it."
---

# TypeScript test conventions

Cross-stack rules with the stack specifics inline; `nestjs-backend` and
`react-frontend` point here and add nothing of their own. The runner, test
library and test-name language are the project's: a stack line below holds
only where the project uses that tool. pytest: *What to test*, *Running* and
*Never* hold, the rest is in `python`. Which tests a diff or branch still
needs: `test-coverage`.

## What to test
- Cover normal results, errors and interactions promised by the contract.
  Derive regression cases from reachable entry points, consumers and state
  transitions. When event order matters, control it deterministically and
  assert observable state both between transitions and after completion.
- For new or changed behaviour, follow Red → Green → Refactor. Run the
  reproducer against the old behaviour and observe the expected failure.
  Make the smallest fix, then rerun the same test unchanged and the nearest
  existing tests. Refactor if needed and rerun the affected checks. An
  already-green test is compatibility coverage, not a reproduction; an import
  error, missing fixture or typo is a setup fault, not Red.
- Check-only work with no behaviour change runs the named target check on the
  current code; do not invent a Red or edit runtime just to produce one.
- A test that cannot fail (mock returns exactly what is asserted) is not a
  test. Check it goes red against a broken implementation.

## Structure
- File beside the code: `x.service.spec.ts`, `X.test.tsx`. `describe` per
  symbol; the test name reads as an assertion in the project's language:
  `it('returns 404 when user is missing')`.
- Arrange / Act / Assert separated by blank lines; shared setup in `beforeEach`.
- Factories (`makeUser(overrides)`) over long literals; fixtures in
  `__fixtures__` or `test/`, whichever the project uses.

## Mocks
- Mock boundaries only: network, DB, filesystem, time (the runner's fake
  timers or an injected clock), external SDKs. Never internal project modules.
- Never assert calls recorded in `beforeAll` or another test: Vitest 5 clears
  call history between tests by default (`clearMocks`), Jest per its config.
- NestJS with `@nestjs/testing`:
  `Test.createTestingModule({ providers: [Service, { provide: Repo, useValue: mock }] })`;
  e2e = real `INestApplication` with `main.ts` pipes/filters + `supertest`.
- React with Testing Library: mock the API client and timers, not the
  component's own hooks; query by role and text; `userEvent` over `fireEvent`.

## Playwright e2e
- Read the package's `playwright.config.*` first
  ([../shared/project-facts.md](../shared/project-facts.md)): specs go into its
  `testDir`, shared setup beside the existing fixtures. A specialised suite
  (visual regression) gets its own config file.
- Run via the package script that wraps Playwright when one exists — the config
  or script may bring up its own dev server and env flags; bare `npx playwright
  test` only when no script does.
- Keep the config's `workers` / `fullyParallel` as they are; serial is usually
  deliberate (one shared server or canvas).
- Retries only on CI. A spec needing a local retry is broken, not slow.
- Read the trace before editing a failed test.
- Wait with web-first assertions and `page.waitForResponse`; never
  `waitForTimeout`.
- Locators by role, text, `getByTestId` — no CSS chains tied to layout.
- Visual regression: snapshots committed; `--update-snapshots` only for an
  intended visual change, reviewed as part of the diff.
- Playwright MCP tools (`browser_*`) are not a test runner — never use them
  to run or check specs.

## Running
- While writing: only the touched file with the package's runner (Jest:
  `path -t 'name'`, Vitest: `run path`, Playwright: `path -g 'name'
  --project=<one>`). Broaden only when project rules, failures or impact require it.
  Run necessary checks autonomously. Reuse the result for the same command,
  directory and unchanged inputs; rerun only for changed inputs, a specific
  gap in the previous evidence, or an explicit stability check.
- Clean output: no `console.error`, no `act` warnings, no open handles.
- Flakiness fixed with determinism (fake timers, explicit `await`), never retries.

## Never
- Bend an expectation to current wrong behaviour — leave it red, report, and
  don't commit the red suite (`git-flow`).
- Expand production scope merely to make testing easier. Use existing public
  boundaries; make a minimal supporting change autonomously when the task needs it.
- Test the library (`class-validator` validates an email) — only your logic on top.
