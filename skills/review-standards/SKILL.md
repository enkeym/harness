---
name: review-standards
description: "Review changed contracts, regressions, architecture, duplication and project standards; pre-edit Impact for behavior changes; quality check for review/commit/git-flow or standalone review, not ordinary reading."
---

# Standards review

Apply project rules, stack skill and [code-rules](../shared/code-rules.md).
Formatting/import order belongs to project tools unless a rule or defect is
involved. Delegated review uses assigned scope/domain; coordinator owns
checks/report. Short/commit review follows [shared review-pass](../shared/review-pass.md).
Pre-edit or task-brief Impact uses only step 2.

## Procedure

1. Reuse scope, diff, rules and checks; resolve missing
   [project facts](../shared/project-facts.md) once.
2. Impact: rank reachable risks by consequence/uncertainty; trace changed
   behavior from entries/events through state owners, transitions and side
   effects to direct, indirect and implicit consumers until the invariant stops.
   Use [structural impact](../tokensave-routing/SKILL.md#structural-impact) for a
   usable TokenSave graph, else scoped native search. Check existing
   [implicit links](../shared/impact-map.md); verify edges in source. Pre-edit:
   resolve uncertainties that could change the fix; record affected/unaffected
   paths, counterexamples and gaps; update map links only when authorized. Reuse
   evidence for unchanged inputs; refresh invalidated boundaries. Empty
   graph/green tests do not prove no impact. For applicable cases record: old
   state → partial failure/repeat/concurrency → persistence and read-back,
   rollback/atomicity; regression compare prior guarantee with new behavior on an
   unchanged consumer including defaults/errors; load estimate request
   count/volume/bounds before and after at a reachable size. Do not require a
   benchmark for provable growth or invent delays.
3. Apply [counterexample pass](#read-only-counterexample-pass) to each
   materially changed contract; inspect targeted history when removed protection
   may regress an earlier fix. Use the checklist for remaining quality risks; do
   not repeat Impact separately.
4. Search beyond the diff for new/changed logic with the same responsibility,
   operation and contract. Use [routing](../tokensave-routing/SKILL.md) for
   indexed reuse search, plus structural/semantic retrieval if needed. Compare
   behavior/callers, not names; check dependencies and shared
   types/constants/config. A second state owner, validation path or equivalent
   implementation is a finding; keep distinct contracts separate.
5. Triage by [severity](../shared/review-pass.md#finding-severity). Review-only
   reports without edits. Authorized in-scope fixes may apply; material
   choices/wider scope need authorization. Dependencies follow code-rules. Run
   non-duplicated checks via the invoking workflow; failed required checks block
   commit.

## Read-only counterexample pass

Falsify the requirement on reachable paths: alternate entry, failure/recovery,
repeat, boundary, concurrency, ordering/permission cases. Trace observable
effects and downstream consumers. Writers/synchronizers: verify
add/change/remove, read-back, defaults and repeat. Guarantees: compare
instructions, effective config/guards and assertions; allowed actions do not
prove denial; distinguish technical enforcement from model guidance. Read tests:
could wrong behavior pass every check, or reject a counterexample/partial fix?
Green suite/receipt does not prove a missing case. Use matching observed results
or request the exact focused check; unexecuted cases stay unverified. Report in
the [shared evidence format](../shared/review-pass.md#evidence-minimum) with
source, trigger, expected/actual effects and gap. Revisit affected paths after
fixes.

## Checklist

- Architecture: preserve boundaries/single owners; find copied logic, redundant
  abstractions, hardcoded machine paths/ids/policy values, config bypass,
  incompatible types, swallowed errors, changed async order, missing boundaries.
- Efficiency: scaled/hot-path repeated work, N+1, serial independent awaits,
  unbounded loading—not speculative micro-optimizations.
- Verify deprecated APIs against installed version/project conventions.
- Tests: changed behavior needs an assertion rejecting old/wrong behavior. For a
  missing meaningful contract test (Important), name the unprotected invariant
  and counterexample, not just coverage. Changed public
  commands/config/endpoints/hooks need docs.
- Apply core/code/project rules; check debug output, dead code, unrelated changes
  and prohibited additions. Preserve user deletions. Do not report formatting,
  taste or unrelated legacy issues as regressions.

## Output

Use the invoking report; standalone: verdict, findings by severity with
path:line, evidence, checked contracts and gaps. No invented findings.
