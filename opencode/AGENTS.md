# OpenCode harness

Load a skill by its exact, case-sensitive `id` from the available-skills catalog; the display `name` is not an ID (OpenCode: `{"id":"opencode"}` for built-in OpenCode). Do not lowercase IDs, repeat an unchanged invalid ID, or infer one from a display name. If the exact registered ID fails, report it and continue only with work that does not need that skill.
Resolve skill links against the returned `Base directory`, including after compaction. Follow `tokensave-routing` for retrieval and MCP contracts. Explore Code Mode permits only read-only catalog calls and in-memory aggregation; never raw fetch, shell, mutation or permission bypass. Without execute use exposed direct tools; denial ends that route, not the task.
Browser work follows `rules/core.md`; context restoration follows `handoff`.

## Subagent delegation

Delegate independent questions that could change the diagnosis, affected callers or tests. Give each child a distinct question and pass verified findings as `path:line` references with the fact each establishes. Ask the child to read only what can resolve its question. Run independent investigations in parallel when practical. In the parent, verify disputed or decision-critical anchors before editing. Keep routine local work local.

Include results the answer depends on before sending a final response. If a late result triggers a new turn, address its impact or confirm the previous conclusion in a visible reply.

Build defaults to `#low`; use high only for explicitly requested deep analysis. Choose the child profile by its task, independently of the parent model and effort. Choose an `explore` profile for read-only research or a `general` profile for execution; Ask delegates only research. Honor an explicit user profile or effort request within the active agent's permissions.

- Start with `low` for bounded, checkable work, such as finding a definition or direct caller.
- Use `high` when tracing several paths, testing competing explanations, or checking interacting components could change a decision or result.
- Use `max` directly for consequential, difficult uncertainty; escalate unresolved high-effort work when justified. Report downgrades.

Include the relevant request, symptom, scope and expected evidence. Let children read task-scoped temporary diffs, pinned snapshots and installed rules directly; for other inaccessible files the parent supplies only the necessary redacted evidence. Follow [task-brief](../skills/task-brief/SKILL.md) for independent post-Green review; reviewers verify the relevant evidence independently. Before dispatch, reuse completed or in-flight independent work for the same question, profile and pinned inputs; follow up with that child only for a named gap. Changed revision or assignment requires a fresh child. Report empty or failed child results as gaps; retry the missing question once, never count completion alone as evidence. Runtime selects the default model or parent session model; never supply a model override.
