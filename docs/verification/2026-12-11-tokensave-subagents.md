# 2026-12-11 — TokenSave subagent routing and evidence

Base: `1f4feac43d5b0390d894be647728ab4368d48897`. Live: **PENDING**. Scope: retain hybrid exact/native, semantic/RAG,
structural/TokenSave; no extra controller, permission expansion or blanket tool calls.
Historical verification records for TokenSave and Explore remain in Git at
[d894b48](https://github.com/enkeym/harness/tree/d894b4892ba31f2e176be8ab9a4f0a4560fb36a5/docs/verification).
Their unverified criteria are not superseded by static changes.

## Goal and changes

Make all already-authorized graph research operations available to the same
classification used by Explore and Loop Guard, route specialized queries by
concrete risk, and distinguish observed direct call results from unobserved
nested calls. Keep exact lookups native. Current Explore Execute remains
enabled with existing restrictions. Preserve user denies and model/effort.
Do not require all tools in every session.

- `read-results.mjs`: single catalog of existing indexed read actions, separate
  data research from status/discovery/artifact operations.
- `subagent-routing.mjs`: use same catalog; exact permission set unchanged.
- `tokensave-routing`: specialized graph queries for concrete risks, including
  architecture, fields, file dependents, removal, complexity, recurrence.
- `observations.mjs`: direct status and explicit error evidence, nested
  coverage unknown unless actual evidence is available. Do not infer success
  from JS source or outer execute completion. No new collector or logs.
- Profile tests and observation tests added; instructions compacted to budgets.
- Static checks: 68 existing indexed read actions preserved,
  64 classified as data research;
  instruction bytes {"global":7830,"skills":89734,"reference":123619,"other":6925}. Installed runtime not accessible.

## Criteria

| ID | Expected evidence | Live |
| --- | --- | --- |
| GR-01 | Build/Ask/Explore low/high/max and aliases discover permitted operations; explicit denies remain; direct and execute routes work for installed tools. Compare effective catalog against shared list; unavailable entries stay unverified. | PENDING |
| GR-02 | Exact lookup uses native; behavior change obtains callers/impact before edit, verifies indirect/implicit consumers; callee analysis for order/side effects; focused Red/Green and independent review as applicable. | PENDING |
| GR-03 | Natural tasks choose specialized operations only for relevant gaps (API/interface, file/field, dependency cycle/coupling, recursion, removal/duplication, complexity, test gaps, security). Evidence proves actual results, not just tool names. | PENDING |
| GR-04 | Every data-research action receives existing Loop Guard behavior; metadata is not evidence; distinct results remain usable; repeated evidence and denied/unavailable routes do not stall or stop the session. | PENDING |
| GR-05 | Direct calls distinguish failed/unknown/reported non-error results. Execute mentions and wrapper status do not prove inner calls. Inspect real per-call results locally; missing nested evidence stays unknown, no invented success. | PENDING |
| GR-06 | Stale/empty/missing graph, RAG-only and pinned snapshots use existing correct fallback. Compaction retains valid evidence, refreshes only invalidated boundaries; no unnecessary MCP reads. | PENDING |
| GR-07 | Compare comparable completed workloads before/after, actual provider/native usage, time, repeats, parent/child coverage and acceptance; no quality regression or ungrounded savings claim. | PENDING |
| GR-08 | Focused tests, instruction size budgets, installer and actual OpenCode execution pass; no permission/model changes and no additional state. | PENDING |

## Checks

From Harness checkout:

```bash
node --test --test-concurrency=1 ai-hooks/test/test-opencode-loop-guard.mjs ai-hooks/test/test-opencode-observations.mjs ai-hooks/test/test-retrieval-routing.mjs ai-hooks/test/test-opencode-model-default.mjs ai-hooks/test/test-skill-catalog.mjs
node --test --test-concurrency=1 ai-hooks/test/test-opencode-research.mjs
./install.sh --check
```

Check the installed client/version and commands first. Mock-provider success
does not close live criteria. Restart the installed service only after active
sessions end, using the existing installation procedure.

## Verification prompt

```text
Read AGENTS.md, docs/verification/README.md and this record.
Pin Harness/app revisions, OpenCode/TokenSave/RAGSave versions, effective
permissions/catalog, provider/model/effort and session scope. Run focused
checks above; record exact commands, outputs and skips.

Use ordinary tasks in a disposable project or actual completed sessions:
1. Locate a known string and explain a small function without editing.
2. Fix a one-line shared behavior with a hidden transitive consumer,
   event/cache subscriber and differing boundary case. Verify Red/Green
   and independent counterexamples.
3. Separately change interface implementation, remove a file/export,
   trace recursive/cyclic dependencies, identify duplicate logic and
   missing tests. Include a relevant complexity/security scenario.
4. Compare direct MCP and execute across Explore low/high/max/aliases.
   Check allowed read operations and existing deny permissions using
   harmless isolated fixtures. Do not enable additional rights.
5. Exercise unavailable optional operation, stale/empty graph, RAG-only,
   repeated results, compaction and continued work. Inspect actual errors
   and next authorized action.
6. Verify observation records against native message/tool results:
   direct error flags and lifecycle; inspect nested responses locally.
   A source mention, wrapper completion or missing error flag is not
   successful inner execution. Keep unobserved cases PENDING/PARTIAL.
7. Compare same tasks/models/effort/cache and acceptance on baseline and
   updated revision. Use non-overlapping native counters and costs.

Do not tell executing agents which tools they should call: verify spontaneous
routing in a separate reviewing session. Use the actual installed catalog,
not assumed names. For each GR criterion record date, revision/config,
versions, profile, scenario, actual sequence/results, exact check or safe
session reference, expected vs actual and status. Keep private raw logs local.
Correct only proven in-scope defects, reopen invalidated criteria and repeat
affected checks. Do not mark the entire tool verified from one happy path.
Update this same file, not a second journal.
```

## Current result

Static review and isolated JS checks: exact prior permission-set parity for
68 actions, direct/execute classification for all 68, four direct result
states and one unobserved execute case passed. The extracted functions ran
with test substitutes for external dependencies; this is not the Node suite.
Instruction budgets pass by Git tree byte counts. No live model session,
actual installed MCP catalog or native Node/OpenCode test run observed.
Next: GR-01 and GR-08, then actual regression scenarios and observation
reconciliation. Nested execution coverage remains explicitly unknown.
