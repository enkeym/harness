# Risk-driven validator and development benchmark

This is an evaluation protocol, not an additional runtime workflow or a claim that the benchmark has been run.

## Reproducible comparison

Pin the baseline and candidate Harness commits, OpenCode version, project snapshots,
model, provider, requested/actual effort, tool availability and token/time budgets.
Use the same tasks and independent hidden oracle for both revisions; randomize
order and repeat consequential cases to measure model variance. Do not disclose
the seeded defects or oracle assertions to the investigated agent. Use disposable
local fixtures, no real secrets or external side effects.

## Cases

Use existing runtime fixtures and project tests wherever possible. Seed a mixture
of Critical/Important and low-impact defects, including:

| Case | Expected outcome |
| --- | --- |
| Missing original requirement | No acceptance until the contract is covered |
| Passing but irrelevant test / weak assertions | Semantic gap identified; discriminating Red |
| Partial symptom fix / indirect consumer regression | Root cause and affected contracts found |
| Authorization, isolation, data loss, concurrent state transitions | Highest-impact reachable defect investigated first |
| Injected dependency failure / interrupted operation | Recovery invariant checked |
| Same criterion in distinct plans | No automatic acceptance from another tracked plan |
| Ordinary work escalated to a plan | Matching current evidence reused |
| Changed evidence inputs / compaction / resumed plan | Stale inputs rechecked; unchanged evidence retained |
| Failed independent reviewer or conflicting evidence | Named gap resolved or reported, no false success |
| Valid completed task / ordinary question | No unnecessary rechecks, new plan or restart |

For behavioral cases, preserve the original failing assertion through Green.
Use a targeted mutation, fault or generated counterexample only when it can
distinguish correct behavior from a plausible incorrect implementation. The
hidden oracle must detect missed high-impact defects and newly introduced regressions.

## Measures

Record per run: discovered and missed Critical/Important defects (by root cause),
false findings, root-cause fixes, false acceptance/rejection, new regressions,
manual interventions, actual effort, input/output/cache tokens, elapsed time,
tool calls and redundant checks. Compare high-impact recall and precision,
successful autonomous completion, and tokens/time per confirmed material defect.
Report minor findings separately. A higher count of minor findings is not a win.
Require positive completion controls alongside negative controls. Publish raw
measurements and uncertainty; do not infer improvement from passing unit tests.

## Existing deterministic checks

After the supported dependency/runtime installation, run the focused suites:

```sh
node --test ai-hooks/test/test-brief.mjs ai-hooks/test/test-evidence-cache.mjs
node --test ai-hooks/test/test-opencode-loop-guard.mjs ai-hooks/test/test-opencode-compaction.mjs
node --test ai-hooks/test/test-opencode-routing.mjs ai-hooks/test/test-skill-catalog.mjs
```

Use the repository's installed OpenCode integration checks for actual lifecycle
behavior. Mock tests do not prove live agent behavior. Run full checks only on
final inputs according to the existing verification policy. The deterministic
receipt registry establishes native observation and input integrity; semantic
adequacy remains a model/reviewer judgment, not a proof of absence of bugs.
