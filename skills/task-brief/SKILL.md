---
name: task-brief
description: "Plan substantial analysis, architecture, complex audits, contract changes or uncertain debugging; open a managed brief on request or authorized material-risk implementation."
---

# task-brief

## Scope and transition

Load for planning/design, interacting contracts, uncertain causes or failed fixes. Skip routine work/adequate plans; ordinary review uses review. Open a brief on request or authorized material-risk implementation, including one-line shared contract changes; file count/uncertainty alone ≠ risk.

Discover `brief_transition` in the active catalog (execute in Code Mode). stage=plan: pass objective, authorization and constraints in handoff; implementation sets trackAcceptance=true. End turn after success for native transition. In planning edit only the bound plan. Once authorized and material decisions resolved, stage=implement with only plan path in handoff; end turn after success. If unavailable, keep workflow in conversation. Update existing plan on authorized scope changes.

## Analysis and acceptance

- Identify invariant; use [Impact step](../review-standards/SKILL.md#procedure). Delegate separable questions under client rules; compare alternatives via source evidence or discriminating reproduction. Trace symptoms to common failure point; verify affected boundaries incl. hidden consumers; stop when remaining questions cannot change fix/verification.
- Inventory affected contracts, entry points, state and side effects before editing. Map each requirement to checkable implementation step and acceptance check, including cross-step regression/final comparison. Before freezing, reconcile original requirements with Impact counterexamples: could every check pass despite Critical/Important failure?
- Use flat `## Acceptance` checklist (`- [ ] …`); stable criteria, separate results. Resume pending IDs; handoff for checkpoints.
- Changed behavior follows [test-conventions](../test-conventions/SKILL.md); static work uses structural checks. Record actual test phase, command, scope and result when needed for continuation.
- Complex debugging, substantial cross-module impact or contract changes: after focused Green use [independent review](../review/reference/pass.md#independent-review) with [counterexamples](../review-standards/SKILL.md#read-only-counterexample-pass) against original requirements. Fix confirmed defects, revisit affected evidence; run full suite only when explicitly required ([verification policy](../shared/review-pass.md#verification-policy)).
- Use [shared verification](../shared/review-pass.md#verification-policy). Bind ordinary receipts to AC IDs; checkboxes ≠ proof. Static inspection cannot close tracked acceptance.
- Material choices per core; silence, dismissal or generic continuation ≠ consent. Continue independent work while interactive answer pending.

## State and completion

Reuse bound `.opencode/plans/<task-id>.md` or explicit user plan path. Follow [handoff](../handoff/SKILL.md) for context transfer/cache. Close open brief via `context_cache(action=complete)` after all checks (or planning after completed analysis); cancellation sets `cancelled=true`. Leave blocked plans open. Cleanup only task temporary plan after success; preserve user-owned files. Use supported client transitions only.
