# OpenCode harness

Load a skill by its exact, case-sensitive `id` from the available-skills catalog; the display `name` is not an ID (OpenCode: `{"id":"opencode"}` for built-in OpenCode). Do not lowercase IDs, repeat an unchanged invalid ID, or infer one from a display name. If the exact registered ID fails, report it and continue only with work that does not need that skill.
Resolve skill-relative links against the `Base directory for this skill` returned by `skill`, including after compaction; never scan the home tree for a located skill. A shell must run a concrete needed command, never a placeholder.
Follow `rules/core.md` for indexed retrieval and `tokensave-routing` for callable paths, argument formats and read sizing. In OpenCode discover MCP schemas with `search` inside `execute`, then call the returned `tools.<server>.<tool>` path with one input object; do not guess tool names or dump catalogs.
Browser work follows `rules/core.md`'s Browser and internet section; load `test-browser` for browser QA. For public research without a search tool use supported page retrieval or report the limitation.
Use `context_cache` only for the observed TokenSave ranges the next step needs; the plan owns the checkpoint, so the cache never copies it. On restore omit `sources` to keep the selection and request only needed ranges. Follow `task-brief` for completion and approved criterion changes.

## Subagent delegation

At the first reads, identify independent questions that could change the diagnosis, affected callers or regression tests. Launch their read-only investigations in parallel before drawing conclusions. Require findings with source anchors or observed outcomes and reconcile them before implementing. Keep routine local work local. Researchers may share sources; avoid duplicate investigations and concurrent edits.

Build defaults to `#low` and may use research or worker profiles; Ask uses research only. Child effort: `low` lookup, `high` analysis or verification, `max` beyond `high`; report downgrades. For pre-fix research, send the verbatim request, symptom, scope, constraints, expected evidence and known source anchors; omit hypotheses, fixes, history, plan, logs and cache. Follow [task-brief](../skills/task-brief/SKILL.md) for independent post-Green review. Record evidence, gaps, decision and next step. Ask and researchers record in dialogue only. Reuse the child for the same question.
