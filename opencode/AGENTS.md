# OpenCode harness

Load a skill by its exact, case-sensitive `id` from the available-skills catalog; the display `name` is not an ID (OpenCode: `{"id":"opencode"}` for built-in OpenCode). Do not lowercase IDs, repeat an unchanged invalid ID, or infer one from a display name. If the exact registered ID fails, report it and continue only with work that does not need that skill.
Resolve skill links against the returned `Base directory`, including after compaction. Follow `rules/core.md` for indexed retrieval and `tokensave-routing` for callable paths, arguments and read sizing; in OpenCode discover MCP schemas with `search` in `execute`, then call `tools.<server>.<tool>` without guessing names.
Browser work follows `rules/core.md`; load `test-browser` for browser QA. Use `context_cache` only for observed ranges the next step needs; only an open managed brief needs explicit completion.

## Subagent delegation

Delegate independent questions that could change the diagnosis, affected callers or tests. Give each child a distinct question and pass verified findings as `path:line` references with the fact each establishes. Ask the child to read only what can resolve its question. Run independent investigations in parallel when practical. In the parent, verify disputed or decision-critical anchors before editing. Keep routine local work local.

Include results the answer depends on before sending a final response. If a late result triggers a new turn, address its impact or confirm the previous conclusion in a visible reply.

Build defaults to `#low`; Ask delegates only research. Use child effort `low` for lookup, `high` for analysis or verification, and `max` when `high` is insufficient; report downgrades. Include the relevant request, symptom, scope and expected evidence. If a question depends on files outside the project, inspect them in the parent and pass only the relevant redacted facts. Follow [task-brief](../skills/task-brief/SKILL.md) for independent post-Green review; reviewers verify the relevant evidence independently. Reuse the child for follow-up on the same question.
