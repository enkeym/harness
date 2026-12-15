---
name: task-brief
description: "Plan substantial analysis, architecture, complex audits, contract changes or uncertain debugging; open a managed brief on request or authorized material-risk implementation."
---

# task-brief

## Scope and transition

Load for planning/design, interacting contracts, uncertain causes or failed fixes.
Skip routine work and adequate plans; ordinary review uses review.
Open a brief on request or authorized material-risk implementation, including
one-line shared contract changes. File count or uncertainty alone is not risk.

Discover `brief_transition` in the active catalog (execute in Code Mode).
For stage=plan pass objective, authorization and constraints in handoff;
trackAcceptance=true for implementation. After success end this turn for the
native transition. In planning edit only the bound plan. Once authorized and
material decisions resolved, stage=implement with only the plan path in
handoff; end the turn after success. If unavailable, keep the same workflow
in conversation. Update the existing plan on authorized scope changes.

## Analysis and acceptance

- Identify expected invariant and use the [Impact step](../review-standards/SKILL.md#procedure).
  Delegate separable questions under client rules; compare viable alternatives
  using source evidence or a discriminating reproduction. Trace symptoms to
  the common failure point and verify affected boundaries, including hidden
  consumers. Stop once remaining questions cannot change fix or verification.
- Inventory affected contracts, entry points, state and side effects before
  editing. Map each requirement to a checkable implementation step and
  acceptance check; include cross-step regression and final comparison.
  Before freezing, reconcile original requirements and use Impact counterexamples:
  could every check pass despite a Critical/Important contract failure?
- Use a flat `## Acceptance` checklist (`- [ ] …`); keep criteria stable,
  results separate. Resume pending IDs; follow handoff for checkpoint.
- For changed behavior follow [test-conventions](../test-conventions/SKILL.md);
  static work uses structural checks. Record actual test phase, command,
  scope and result when needed for continuation.
- For complex debugging, substantial cross-module impact or contract changes,
  after focused Green use [independent review](../review/reference/pass.md#independent-review)
  with [counterexamples](../review-standards/SKILL.md#read-only-counterexample-pass)
  against original requirements. Fix confirmed defects and revisit affected
  evidence; run the full suite only when explicitly required
  ([verification policy](../shared/review-pass.md#verification-policy)).
- Use [shared verification](../shared/review-pass.md#verification-policy).
  Bind relevant ordinary receipts to AC IDs via shared verification; checkboxes
  are not proof. Static inspection alone cannot close tracked acceptance.
- Resolve material choices per core; silence, dismissal or generic continuation
  is not consent. Continue independent work while an interactive answer is pending.

## State and completion

Reuse the bound `.opencode/plans/<task-id>.md` or explicit user plan path.
Follow [handoff](../handoff/SKILL.md) for context transfer and cache.
Close an open brief with `context_cache(action=complete)` after all checks
(or from planning after completed analysis); explicit cancellation sets
cancelled=true. Leave blocked plans open. Cleanup only the task's temporary
plan after successful completion; preserve user-owned files.
Use supported client transitions only.
