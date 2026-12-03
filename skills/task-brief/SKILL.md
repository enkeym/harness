---
name: task-brief
description: "Load before diagnosing or fixing a defect with an unclear cause, failed fix, uncertain impact, or failing behavior shared by multiple entry points or consumers, even for one-file fixes. Also load before architecture, substantive planning or analysis, multi-component or contract-changing work, and complex audits. Skip routine local edits, factual answers and execution of an adequate existing plan."
---

# task-brief

Load before substantive investigation or implementation when the task needs architectural decisions, module boundaries or contracts, coordinated changes across components, a complex audit, or debugging with uncertain causes, competing hypotheses or an unsuccessful approach. Failing behavior shared by multiple entry points or consumers triggers this skill even when the fix fits in one file. Explicit requests for a brief, plan, task analysis or design comparison also trigger this skill, even without implementation.

Skip routine local changes with a known solution, factual explanations, mechanical commands and execution of an adequate existing plan. An ordinary review uses the review workflow; add this skill when it needs an investigation plan or architectural decisions. Reassess when new evidence invalidates the plan, requirements change materially, or diagnosis stalls; continue from recorded decisions instead of restarting the brief on every turn.

Loading this skill for investigation, design or analysis does not start a brief. Start a managed brief only when the user explicitly requests one. Discover `brief_transition` in the active client's catalog (in Code Mode, via `execute`), call `stage=plan` with the objective and constraints, then end the turn. In the receiving planning phase, update the bound plan in place. After authorization and resolution of material choices, call `stage=implement` with the plan path and end the turn. If implementation is already authorized, update the existing plan for authorized scope changes and continue without a transfer. Analysis-only requests finish in planning.

Load only the domain and stack skills the work needs. Use `tokensave-routing` in an indexed project, otherwise scoped local search and reads. Reuse project decisions and compare the strongest design alternatives with evidence. Ask only about unresolved choices that materially affect the result; existing authorization is enough.

Before tracing every branch yourself, identify separable unknowns that could change the diagnosis, affected contracts or tests. Follow the client's delegation rules when assigning them. Keep the initial investigation local if none qualify. The post-Green pass has its own trigger.

For uncertain behavior, start at the observed violation and establish the expected invariant from a requirement, caller or public contract. Trace the causal path using the Impact step in [review-standards](../review-standards/SKILL.md) without invoking `/review`. Distinguish plausible causes with a source observation or a focused reproduction that would give a different result for each. Choose a shared fix only after tracing the symptoms to the same point where the invariant fails and verifying the affected boundaries. In an audit, record any counterexample the existing tests miss and verify that boundary directly.

Before choosing a fix, verify the findings in source and reconcile contradictions with a discriminating check. Connect the shared failure point to each affected entry and consumer, the contracts that hold, and the scenarios that distinguish the fix from a local patch. In an open brief, record that evidence, material assumptions and the next step in the plan. Stop investigating when no open question can change the fix or verification. Reopen only for a named missing fact, changed requirement or contradictory evidence.

With an open brief, read the plan before editing, reviewing or transferring. List the required outcomes and how to verify them, continue the first unfinished step and record actual results. Reuse valid check results while their inputs are unchanged. Reopen an outcome when evidence conflicts or the user changes its scope.

For new or changed behavior, follow Red → Green → Refactor in [test-conventions](../test-conventions/SKILL.md). Identify the expected and actual failure before editing production code. With an open brief, keep the test command, scope and observed phase in its checkpoint while continuation needs them. Static work uses targeted structural checks.

For complex debugging, substantial cross-module impact or contract changes,
after focused Green use the [Independent review section](../review/reference/pass.md#independent-review).
Assign the [counterexample pass](../review-standards/SKILL.md#read-only-counterexample-pass)
for each group against the original requirements. Reconcile coverage, fix
confirmed violations and repeat only affected checks. If the user or project
rules explicitly require a full suite, wait for all reviews and resulting
fixes before running it once on the final inputs.

Before reporting completion, compare the result with the user's requirements and report remaining blockers. Close a finished analysis-only brief from planning, or close an explicitly cancelled brief, using the same completion action as for implementation.

Use the existing plan as the durable record of the objective, decisions, checks and remaining steps. Keep the current unfinished step and its evidence at the top. Update the relevant notes when a step finishes or a decision changes. Handoff, summary and context cache reference the plan path. On resume, read only what you need for the next step.

When `context_cache` is available, save only already-observed TokenSave ranges needed for the next step. Omit `sources` to retain the selection or pass an empty array to clear it. After compaction, restore only the needed ranges; changed files require scoped MCP reads. Call `action=complete` only for an open managed brief after the whole task and checks finish; leave unfinished or blocked plans intact.

Loading this skill does not itself switch models, clear context or launch another agent. Use only supported client integration and an explicitly configured routing policy for such transitions. When same-session compaction is configured, use handoff to keep the plan path, constraints and evidence; recover applicable instructions and verify the working tree after compaction. Do not treat a summary as proof that skill contents are loaded.

Keep planning in the conversation outside a managed brief. Reuse the bound `.opencode/plans/<task-id>.md` or explicit user path through scope changes. Cleanup comes only after checks and client completion succeed, and applies only to this task's temporary plan. Preserve user-owned files. Resolve material choices through the client's interactive question tool; dismissal or a generic “continue” does not choose an answer. Record decisions and continue independent work while waiting.

For a mid-dialogue transfer, pass a compact Handoff with verified facts, authorization, latest steering and the existing plan path. Include remaining steps in the implementation transfer only if they could not be saved. The integration preserves the session, model and variant; never emulate it with shell workers. See [context automation](../../docs/context-automation.md).
