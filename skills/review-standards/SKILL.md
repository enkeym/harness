---
name: review-standards
description: "Review changed contracts, regressions, architecture, duplication and project standards; pre-edit Impact for behavior changes; quality check for review/commit/git-flow or standalone review, not ordinary reading."
---

# Standards review

Use the project's applicable rules, stack skill and
[code-rules](../shared/code-rules.md). Formatting and import order belong to
the project's tools unless an explicit rule or actual defect is involved.
In delegated review use the assigned scope/domain; the coordinator owns
checks and report. Short/commit review follows [shared review-pass](../shared/review-pass.md).
For pre-edit or task-brief Impact use only step 4.

## Procedure

1. Reuse scope, diff, project rules and observed checks; resolve missing
   [project facts](../shared/project-facts.md) once.
2. Start with the highest-consequence changed invariant and the user's
   requirement: broken behavior, data/state loss, contract and integration
   failures before style. Look for actual reachable counterexamples, not
   just a missing test or changed line. Rank by consequence, reachability and
   uncertainty; investigate material risks before minor ones.
3. Reuse and design: for new/changed logic, search beyond the diff for the
   same responsibility, operation and domain contract. If exact native search
   cannot settle reuse, use available structural similarity and semantic
   retrieval per [routing](../tokensave-routing/SKILL.md#structural-impact).
   Compare behavior and callers, not names alone;
   check installed dependencies and shared types/constants/config. A second
   state owner, validation path or equivalent implementation is a finding;
   keep distinct contracts separate.
4. Impact: trace changed behavior from real entries/events through state
   owners, transitions and side effects to direct, indirect and implicit
   consumers; follow until the invariant stops propagating. With a usable
   TokenSave graph follow [structural impact](../tokensave-routing/SKILL.md#structural-impact);
   otherwise use scoped native search. Check existing
   [implicit links](../shared/impact-map.md) and verify candidate edges in
   current source. For pre-edit, resolve uncertainties that could change the
   fix, record affected/unaffected paths, testable counterexamples and gaps;
   update existing map links only when edits are authorized. Reuse evidence for unchanged
   inputs; refresh only invalidated boundaries. Empty graph/green tests are
   not proof of no impact.
5. Apply the [counterexample pass](#read-only-counterexample-pass) to each
   materially changed contract; inspect targeted history when removed
   protection may regress an earlier fix. Use the checklist below for remaining
   quality risks. Do not repeat Impact as a separate review.
6. Triage by [severity](../shared/review-pass.md#finding-severity).
   Review-only reports without edits. Authorized certain in-scope fixes may
   be applied; material choices or wider scope require authorization. Dependencies follow code-rules.
   Run applicable non-duplicated checks through the invoking workflow; failed
   required checks block commit.

## Read-only counterexample pass

Try to falsify the requirement on actual reachable paths, including alternate
entry, failure/recovery, repeat, boundary, concurrency, ordering or permission
cases relevant to the contract. Trace to observable effects and downstream
consumers. For writers/synchronizers verify add/change/remove and read-back,
defaults and repeated application. For guarantees compare instructions,
effective configuration/guards and assertions; allowed actions do not prove
denial. Distinguish technical enforcement from model guidance.
Read existing tests: could wrong behavior pass every check? Would an assertion
reject the counterexample or a partial fix? A green suite or receipt does not prove a missing case. Use
matching observed results, or request the exact focused check from the
coordinator; unexecuted cases stay unverified. Report source, trigger,
expected/actual effects and evidence. Revisit only affected paths after fixes.

## Checklist

- Architecture: preserve layer boundaries and single owners; look for copied
  logic, redundant abstractions, hardcoded values, config bypass, incompatible
  types, swallowed errors, changed async order and missing boundary handling.
- Efficiency: scaled/hot-path repeated work, N+1, serial independent awaits,
  unbounded loading; not speculative micro-optimizations.
- Verify deprecated APIs against installed version and project conventions.
- Tests: changed behavior needs an assertion that rejects the old/wrong
  behavior. For a missing meaningful contract test (Important), name the
  unprotected invariant and counterexample, not just missing coverage. Changed public
  commands/config/endpoints/hooks need corresponding docs.
- Apply core, code and project rules; check debug output, dead code,
  unrelated changes and prohibited additions. Preserve user deletions.
  Do not report formatting, taste, or unrelated legacy issues as regressions.

## Output

Use the invoking workflow's report; standalone: spec, verdict, findings
ordered by severity with path:line and evidence, checked contracts and gaps.
Do not invent a finding to fill an empty category.
