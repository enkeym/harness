# OpenCode harness

Load a skill by its exact, case-sensitive `id` from the available-skills catalog; the display `name` is not an ID (OpenCode: `{"id":"opencode"}` for built-in OpenCode). Do not lowercase IDs, repeat an unchanged invalid ID, or infer one from a display name. If the exact registered ID fails, report it and continue only with work that does not need that skill.
Resolve skill-relative links against the `Base directory for this skill` returned by `skill`, including after compaction; never scan the home tree for a located skill. A shell must run a concrete needed command, never a placeholder.
Follow `rules/core.md` for indexed retrieval and `tokensave-routing` for callable paths, argument formats and read sizing. In OpenCode discover MCP schemas with `search` inside `execute`, then call the returned `tools.<server>.<tool>` path with one input object; do not guess tool names or dump catalogs.
Browser work follows `rules/core.md`'s Browser and internet section; load `test-browser` for browser QA. For public research without a search tool use supported page retrieval or report the limitation.
Use `context_cache` only for the observed TokenSave ranges the next step needs; the plan owns the checkpoint, so the cache never copies it. On restore omit `sources` to keep the selection and request only needed ranges. Follow `task-brief` for completion and approved criterion changes.

## Subagent delegation

Delegate independent questions that could change the diagnosis, affected callers or tests. Reuse relevant findings from the current task; run new investigations in parallel when practical. Reconcile findings with source anchors before editing. Keep routine local work local.

Build defaults to `#low`; Ask delegates only research. Use child effort `low` for lookup, `high` for analysis or verification, and `max` when `high` is insufficient; report downgrades. Send the original request, symptom, scope, expected evidence and known source anchors. If a question depends on files outside the project, inspect them in the parent and pass only the relevant redacted facts. Follow [task-brief](../skills/task-brief/SKILL.md) for independent post-Green review. Reuse the child for follow-up on the same question.
