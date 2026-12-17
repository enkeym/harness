---
name: review-standards
description: "Review changed contracts, regressions, architecture, duplication and project standards; pre-edit Impact for behavior changes; quality check for review/commit/git-flow or standalone review, not ordinary reading."
---

# Standards review

Apply project rules, stack skill and [code-rules](../shared/code-rules.md). Formatting/import order belongs to project tools unless a rule or actual defect is involved. Delegated review uses assigned scope/domain; coordinator owns checks/report. Short/commit review follows [shared review-pass](../shared/review-pass.md). Pre-edit or task-brief Impact uses only step 4.

## Procedure

1. Reuse scope, diff, project rules and observed checks; resolve missing [project facts](../shared/project-facts.md) once.
2. Prioritize Critical/Important contracts before style; seek reachable counterexamples, not just missing tests/changed lines.
3. For new/changed logic search beyond diff for the same responsibility, operation and domain contract. Use [routing](../tokensave-routing/SKILL.md) for indexed reuse search, plus structural similarity/semantic retrieval if needed. Compare behavior/callers, not names; check installed dependencies and shared types/constants/config. A second state owner, validation path or equivalent implementation is a finding; keep distinct contracts separate.
4. Impact: rank reachable risks by consequence/uncertainty; trace changed behavior from real entries/events through state owners, transitions and side effects to direct, indirect and implicit consumers until the invariant stops propagating. For a usable TokenSave graph use [structural impact](../tokensave-routing/SKILL.md#structural-impact); else scoped native search. Check existing [implicit links](../shared/impact-map.md); verify candidate edges in current source. For pre-edit resolve uncertainties that could change the fix and record affected/unaffected paths, testable counterexamples and gaps; update existing map links only when edits are authorized. Reuse evidence for unchanged inputs; refresh only invalidated boundaries. Empty graph/green tests do not prove no impact.
5. Apply [counterexample pass](#read-only-counterexample-pass) to each materially changed contract; inspect targeted history when removed protection may regress an earlier fix. Use the checklist for remaining quality risks; do not repeat Impact as separate review.
6. Triage by [severity](../shared/review-pass.md#finding-severity). Review-only reports without edits. Authorized certain in-scope fixes may apply; material choices/wider scope require authorization. Dependencies follow code-rules. Run applicable non-duplicated checks through the invoking workflow; failed required checks block commit.

## Read-only counterexample pass

Try to falsify the requirement on actual reachable paths: alternate entry, failure/recovery, repeat, boundary, concurrency, ordering or permission cases relevant to the contract. Trace to observable effects and downstream consumers. Writers/synchronizers: verify add/change/remove, read-back, defaults and repeated application. Guarantees: compare instructions, effective configuration/guards and assertions; allowed actions do not prove denial; distinguish technical enforcement from model guidance. Read existing tests: could wrong behavior pass every check, or an assertion reject the counterexample/partial fix? Green suite/receipt does not prove a missing case. Use matching observed results or request the exact focused check from the coordinator; unexecuted cases stay unverified. Report source, trigger, expected/actual effects and evidence. Revisit only affected paths after fixes.

## Checklist

- Architecture: preserve layer boundaries/single owners; find copied logic, redundant abstractions, hardcoded machine paths/ids/policy values, config bypass, incompatible types, swallowed errors, changed async order and missing boundary handling.
- Efficiency: scaled/hot-path repeated work, N+1, serial independent awaits, unbounded loading—not speculative micro-optimizations.
- Verify deprecated APIs against installed version/project conventions.
- Tests: changed behavior needs an assertion rejecting old/wrong behavior. For a missing meaningful contract test (Important), name the unprotected invariant and counterexample, not just missing coverage. Changed public commands/config/endpoints/hooks need corresponding docs.
- Apply core/code/project rules; check debug output, dead code, unrelated changes and prohibited additions. Preserve user deletions. Do not report formatting, taste or unrelated legacy issues as regressions.

## Output

Use the invoking workflow report; standalone: spec, verdict, findings ordered by severity with path:line and evidence, checked contracts and gaps. Do not invent a finding to fill an empty category.
