# OpenCode harness

Load a skill by its exact, case-sensitive `id` from the available-skills catalog; the display `name` is not an ID (OpenCode: `{"id":"opencode"}` for built-in OpenCode). Do not lowercase IDs, repeat an unchanged invalid ID, or infer one from a display name. If the exact registered ID fails, report it and continue only with work that does not need that skill.
Resolve skill links against the returned `Base directory`, including after compaction. Follow `rules/core.md` for hybrid retrieval and `tokensave-routing` for MCP callable paths and schemas. Use Code Mode discovery only when `execute` is exposed; Explore otherwise uses exposed direct tools. In experimental Explore Code Mode, use only permitted read-only catalog operations and in-memory aggregation; never use raw fetch, shell, mutation or permission bypass. A denied or unavailable operation is terminal for that route, not for the task; switch to an available read-only route without retrying the denial.
Browser work follows `rules/core.md`; load `test-browser` for browser QA. Use `context_cache` only for observed ranges the next step needs; only an open managed brief needs explicit completion.

## Subagent delegation

Delegate independent questions that could change the diagnosis, affected callers or tests. Give each child a distinct question and pass verified findings as `path:line` references with the fact each establishes. Ask the child to read only what can resolve its question. Run independent investigations in parallel when practical. In the parent, verify disputed or decision-critical anchors before editing. Keep routine local work local.

Include results the answer depends on before sending a final response. If a late result triggers a new turn, address its impact or confirm the previous conclusion in a visible reply.

Build defaults to `#low`. Choose the child profile by its task, independently of the parent model and effort. Choose an `explore` profile for read-only research or a `general` profile for execution; Ask delegates only research. Honor an explicit user profile or effort request within the active agent's permissions.

- Start with `low` for bounded, checkable work, such as finding a definition or direct caller.
- Use `high` when tracing several paths, testing competing explanations, or checking interacting components could change a decision or result.
- Use `max` when `high` is insufficient and a wrong conclusion or change would have significant consequences. Report downgrades.

Include the relevant request, symptom, scope and expected evidence. If a question depends on files outside the project, inspect them in the parent and pass only the relevant redacted facts. Follow [task-brief](../skills/task-brief/SKILL.md) for independent post-Green review; reviewers verify the relevant evidence independently. Reuse the child for follow-up on the same question.
