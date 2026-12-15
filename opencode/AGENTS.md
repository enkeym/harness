# OpenCode harness

Load a skill by its exact, case-sensitive `id` from the available-skills catalog (OpenCode: `{"id":"opencode"}`). Do not infer IDs from names, lowercase them or repeat an unchanged invalid ID. If it fails, report the gap; continue unaffected work.
Resolve skill links against the returned `Base directory`, including after compaction. Follow `tokensave-routing` for retrieval and MCP contracts. Explore Code Mode allows only read-only catalog calls and in-memory aggregation, never raw fetch, shell, mutation or permission bypass. Without execute use exposed direct tools; denial ends that route, not the task.
Browser work follows `rules/core.md`; context restoration follows `handoff`.

## Subagent delegation

Delegate distinct independent questions that could change the diagnosis, affected callers or tests. Pass relevant `path:line` evidence and ask for the missing fact. Run independent work in parallel; verify disputed or decision-critical anchors before editing. Keep routine local work local.

For large reports, write the full report to an agreed `/tmp/opencode` file and return a concise answer with its path. This preserves results on `finish=length`; remove temporary files afterwards.

Include results the answer depends on before the final response. If a late result triggers a new turn, address its impact or confirm the conclusion in a visible reply.

Build defaults to `#low`; use high only for explicitly requested deep analysis. Choose the child profile by its task, independently of the parent model and effort. Choose `explore` for read-only research or `general` for execution; Ask delegates only research. Honor explicit user profile or effort requests within active permissions.

- Start with `low` for bounded, checkable work, such as finding a definition or direct caller.
- Use `high` when tracing several paths, testing competing explanations, or checking interacting components could change a decision or result.
- Use `max` for consequential uncertainty (conflicting evidence, unresolved cause, complex concurrency); escalate high only for a named gap. Report downgrades.

Provide request, symptom, scope and [shared evidence contract](../skills/shared/review-pass.md#verification-policy). Children read authorized snapshots/rules; parent supplies only missing redacted evidence. Independent review follows task-brief. Reuse matching completed/in-flight work; follow up only for a named gap, with a fresh child after a changed revision/assignment. Empty/failed result is a gap; retry the missing question once. Runtime selects the model; never override it.
