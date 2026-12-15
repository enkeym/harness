# Indexed retrieval routing regression — 2026-12-15

Status: focused checks passed; live OpenCode validation pending.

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
- [ ] Run native Node tests and existing integration suites in the installed environment:
  `node --test ai-hooks/test/test-retrieval-routing.mjs ai-hooks/test/test-mcp-proxy.mjs ai-hooks/test/test-skill-catalog.mjs ai-hooks/test/test-opencode-routing.mjs ai-hooks/test/test-opencode-mcp.mjs ai-hooks/test/test-opencode-loop-guard.mjs ai-hooks/test/test-opencode-compaction.mjs`
- [ ] OpenCode 2.5.1 actual indexed Build/Ask/Explore/General sessions: unknown symbol, callers/impact, semantic concept, exact path/text, missing/stale index, denied/unavailable tool, optional operation discovery, after compaction and child session transfer.
- [ ] Verify actual nested MCP calls, result coverage, exact lookups without MCP, no repeated status/discovery, no guessed tools, correct fallback and no unneeded duplicate reading. Compare comparable tasks and include top-level plus linked child evidence; no call quotas.
- [ ] Run independent review and full requested suite on final inputs before claiming complete behavioral acceptance.

Live tests unavailable in the editing environment (Git clone DNS failure; GitHub API source access only). A mock pass is not live behavioral proof.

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
