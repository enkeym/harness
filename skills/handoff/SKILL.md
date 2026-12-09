---
name: handoff
description: "Prepare or restore a compact handoff and continuation plan. Invoke as /handoff; also load for automatic context compaction and continuation."
---

# handoff

Record the objective, constraints, decisions, completed changes, test results and next concrete step in the managed task plan. Include branch, affected paths and log locations, not copied source or full logs. Record applicable skills and instruction paths so the receiving agent can load them. Carry existing authorization, latest user steering and unresolved questions forward. Include a short remaining plan and pending processes or uncertain writes; never replay them blindly. When no plan file exists, keep the same essentials as a compact checkpoint: open result, exact check, blocker reason and short evidence for closed results.

The task plan file (`.opencode/plans/<task-id>.md`) is the single canonical source of the objective, decisions, checkpoint and remaining steps. Handoff, summary and context cache reference its path instead of copying its content. Keep the checkpoint in the plan: phase, current unfinished step, authorization, verified contracts with paths/symbols, missing facts and next edit or check. Update it after a completed step or changed decision; do not regenerate the whole plan.

Carry only unfinished steps into the remaining plan; never repeat completed phases as next steps, never copy the executed part of the checklist, and do not tell the receiver to re-read the whole plan or reload already-loaded skills to rediscover progress. Retain the short evidence for closed results that the final reconciliation still needs.

If checks remain, point to the plan and the next unfinished check. Record a completed full suite with its command, working directory, result or log, and checked revision or scope. If no plan is available, carry the open checks, blockers and this evidence in the summary when needed for continuation. Recover that result before deciding what still needs to run.

Handoff is a transfer, not a completion step. A finished or blocked task is not transferred: do not create or refresh its checkpoint, and do not offer a handoff at the end of completed work. A long session whose work is done ends with the result, not with a handoff.

For manual invocation, the harness plugin compacts the current session using native compaction and reuses the evidence cache. If there is no open plan, progress stays in the native summary and no plan is created. An explicit user plan path remains user-owned and is not pruned. Manual Handoff never closes an open criterion. For native compaction, use the plan path and cache reference when provided in the summary request. Use supported client compaction only; keep history and the configured model.

OpenCode `/handoff` keeps the same session, model and variant. It sends a continuation only for an open plan: read the supplied path and continue the next authorized action. Keep completed and blocked tasks stopped. Client controls and thresholds are documented in [context automation](../../docs/context-automation.md).

An adequate authorized implementation plan resumes in implementation. Treat the plan checkpoint as authoritative. Recover missing applicable instructions, verify the working tree and read the current edit target and only its necessary dependencies; do not reread the entire plan or rebuild project context. Reuse recorded decisions and contracts unless changed requirements or contradictory evidence invalidate them. Name a specific missing fact before expanding retrieval. If the same step survives another compaction without progress, narrow it to the smallest coherent edit and check, or report its concrete blocker; do not repeat the same preparation cycle or make an unrelated edit merely to show activity. Progress can be a verified decision or resolved blocker during analysis, not only a code change.

When `context_cache` is available, save only needed already-observed ranges before compaction; the tool stores evidence, not a checkpoint. During native compaction, retain its reference without tools. On resume, restore selected ranges first; never load the entire evidence cache. The tool validates source hashes; stale evidence requires a fresh bounded source read. Call `action=complete` only to close an open managed brief after the whole task and checks finish.

When a separate summary is still required, rebuild it from current state in at most 3000 characters; replace the previous snapshot instead of appending. Keep only decisions, affected contracts and verification the remaining work needs. Use exact paths/symbols, absolute dates and the next executable action. Read the named ranges on resume; load applicable skills whose instructions are missing; do not reload all project files or rerun unchanged successful checks. For native compaction, preserve the same essentials and point to the plan when available.
