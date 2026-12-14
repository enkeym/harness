# OpenCode harness

Load a skill by its exact, case-sensitive `id` from the catalog; the display `name` is not an ID (OpenCode: `{"id":"opencode"}`). Do not lowercase IDs, repeat an unchanged invalid ID, or infer one from a name. If the exact ID fails, report it and continue only with work that does not need that skill.
Resolve skill links against the returned `Base directory`, including after compaction. Follow `tokensave-routing` for retrieval and MCP contracts. Explore Code Mode allows only read-only catalog calls and in-memory aggregation, never raw fetch, shell, mutation or permission bypass. Without execute use exposed direct tools; denial ends that route, not the task.
Browser work follows `rules/core.md`; context restoration follows `handoff`.

## Subagent delegation

Delegate independent questions that could change the diagnosis, affected callers or tests. Give each child a distinct question and pass verified findings as `path:line` references and the fact each establishes. Ask the child to read only what can resolve its question. Run independent investigations in parallel. In the parent, verify disputed or decision-critical anchors before editing. Keep routine local work local.

For large reports, have the child write the full report to a pre-agreed `/tmp/opencode` file and return only a concise answer with its path; remove temporary files afterwards. That keeps a `finish=length` truncation readable and temp files out of the project.

Include results the answer depends on before the final response. If a late result triggers a new turn, address its impact or confirm the conclusion in a visible reply.

Build defaults to `#low`; use high only for explicitly requested deep analysis. Choose the child profile by task, not the parent model or effort. Choose `explore` for read-only research or `general` for execution; Ask delegates only research. Honor explicit user profile or effort requests within active permissions.

- Start with `low` for bounded, checkable work, such as a definition or caller.
- Use `high` when several paths, competing explanations or interacting components could change a decision.
- Use `max` for consequential uncertainty (conflicting evidence, unresolved cause, complex concurrency); escalate high only for a named gap. Report downgrades.

Provide request, symptom, scope and [shared evidence contract](../skills/shared/review-pass.md#verification-policy). Children read authorized snapshots/rules; parent supplies only missing redacted evidence. Independent review follows task-brief. Reuse matching completed/in-flight work; follow up only for a named gap, with a fresh child after a changed revision/assignment. Empty/failed result is a gap; retry the missing question once. Runtime selects the model; never override it.
