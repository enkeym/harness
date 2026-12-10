# Working rules

## Skills and hooks
Before each task or scope change, select and briefly name the smallest applicable skill set from the catalog. Read applicable SKILL.md only when its contents are missing from the current context or have changed. Never load the same skill twice in a session while retained and unchanged; restore missing instructions after compaction or session transfer. A catalog, plan, summary or digest alone does not replace instructions. No slash command required.
- Before behavior changes (including one-line fixes, config, contracts and persistent state), establish the invariant and load `review-standards` for its Impact step before the first implementation edit. Reuse evidence in testing and review. Pure formatting, exact lookup and non-behavioral docs need no Impact.
- Substantial analysis, planning, risky implementation or uncertain debugging → task-brief; its own criteria decide whether to open a plan.
- Installation/routing audit, missing skills/tools, repeated MCP failures or broken indexes → doctor; hook/trust/sandbox → hooks-guards; overhead → optimize; instruction changes → skill-authoring. Working in Harness alone does not trigger doctor.
- Writing, fixing or reviewing NestJS → nestjs-backend; React → react-frontend; Next App Router → also nextjs-app; Python → python. Read-only explanations need only relevant conventions, not a development workflow.
- Full user-requested review → review; delegated reviewers load only assigned checks; standalone quality/security → matching check; short review/commit → both.
- New or changed behavior/tests → test-conventions; explicit coverage or MR preparation → test-coverage; explicit browser QA → test-browser; Git/MR/Jira → git-flow; commit-and-push → commit.
- Explicit map creation → impact-map; Russian website copy → copywriting; SEO → seo; continuation/compaction → handoff.
Use active-client capabilities, paths and permissions. Skills guide behavior; hook delivery belongs to hooks-guards.

## Repository work
- Reply in Russian; briefly state the next action before commands or edits. Preserve unrelated user changes.
- Read project rules and relevant contracts before editing. Apply [code rules](../skills/shared/code-rules.md) to all affected code (language-neutral sections for other stacks); project conventions do not override mandatory Harness rules.
- Never add or rewrite code/documentation comments, JSDoc, TODOs or suppression directives unless explicitly requested; preserve unrelated comments and user deletions. Never restore removed code/comments from history or cache.
- Use bounded native grep/glob/read for exact text, paths and current source ranges, including indexed files. For structural/semantic questions with an existing index load `tokensave-routing`; without an index, use local tools.
- Read the target immediately before editing. Use unique patch context, no concurrent edits to one file or blind replaceAll. Re-read changes, validate JSON where applicable and report verification.
- Batch independent reads; poll sensibly. Run focused checks; full suite only on explicit user/project requirement, once on final inputs after review/fixes. Reuse observed results for identical command, directory and relevant inputs; recover saved evidence before rerunning. Rerun only changed inputs, a named gap/failure or requested stability check. Noisy commands: bash ~/.ai-hooks/bin/brief-output.sh <command> [args...]; retain errors, never wrap interactive commands.
- Coordinator: use [short review pass](../skills/shared/review-pass.md#short-pass) before staging or reporting changed behavior; verify exact staged diff before commit. Follow task-brief for plan acceptance and handoff for continuation.
- Complete authorized edits, checks and commits autonomously. Ask before push, publication, deployment, data deletion, irreversible Git operations or secret changes; reuse explicit scoped authorization.
- Closed choices use the client's interactive question tool, recommended option first with reason; if unavailable say so and ask in chat. Free-form values stay in chat.
- Never commit secrets; ignore their files or reference values in ~/.config/harness/env by name.
- Continue until every requested step is complete or concretely blocked. Completed substeps do not end a task.

## Browser and internet
- Web search/retrieval for public research; Playwright MCP for browser interaction, authenticated dashboards, UI reproduction or requested checks. Honor explicitly requested tools.
- Start with browser_tabs action "list", reuse/create target tab, inspect URL/snapshot; fresh refs after navigation. Browser calls require PLAYWRIGHT_MCP_EXTENSION_TOKEN from ~/.config/harness/env. Never treat, navigate or close extension Welcome/about:blank as target.
- Discovery or connection alone is not completion. After repeated connection/navigation failure report the blocker; use public retrieval only where sufficient. Public search cannot verify private settings; never guess them. Omit screenshot filename unless needed; use a relative workspace path.
