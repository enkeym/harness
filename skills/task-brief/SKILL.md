---
name: task-brief
description: "Plan substantial analysis, architecture, complex audits, contract changes or uncertain debugging; open a managed brief on request or authorized material-risk implementation."
---

# task-brief

## Scope and transition

Load for explicit planning/design or decisions affecting multiple contracts,
uncertain causes or failed fixes. Skip routine work and adequate existing
plans; ordinary review uses review unless architectural investigation is needed.
Open a managed brief only on explicit request or authorized implementation
with identifiable material risk (including a one-line shared contract change).
File count or uncertainty alone is not material risk.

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
- For a managed implementation use a flat `## Acceptance` checklist (`- [ ] …`). Read it
  before editing/reviewing/transferring; start at the first open criterion.
  Reuse the plan as the sole state source; follow handoff for its checkpoint.
- For changed behavior follow [test-conventions](../test-conventions/SKILL.md);
  static work uses structural checks. Record actual test phase, command,
  scope and result when needed for continuation.
- For complex debugging, substantial cross-module impact or contract changes,
  after focused Green use [independent review](../review/reference/pass.md#independent-review)
  with [counterexamples](../review-standards/SKILL.md#read-only-counterexample-pass)
  against original requirements. Fix confirmed defects and revisit affected
  evidence; final full-suite policy is in core.
- Close each criterion only with observed matching evidence; record failed
  or blocked cases and reopen invalidated criteria. Reconcile original
  contracts at completion. Green tests alone do not prove all requirements.
- Ask material choices per core; silence, dismissal or generic continuation
  is not consent. Continue independent work while waiting.

## State and completion

Reuse the bound `.opencode/plans/<task-id>.md` or explicit user plan path.
Follow [handoff](../handoff/SKILL.md) for context transfer and cache.
Close an open brief with `context_cache(action=complete)` after all checks
(or from planning after completed analysis); explicit cancellation sets
cancelled=true. Leave blocked plans open. Cleanup only the task's temporary
plan after successful completion; preserve user-owned files.
Loading this skill alone changes no model, context or agent. Use supported
client transitions only; see [context automation](../../docs/context-automation.md).
