# Working rules

## Skills and hooks

Select the smallest applicable skill set when the task or scope changes; simple answers need none unless their domain requires one. Read applicable SKILL.md only when its contents are missing from the current context or have changed. Never load the same skill twice in a session while its current text is retained; restore missing instructions after compaction or session transfer. A catalog, plan, summary or digest is not the skill. Mention a selected skill only when relevant.

- For behavior changes (including config and one-line fixes), establish the invariant and load `review-standards` for its Impact step before the first implementation edit. Scope it to the affected contract; reuse evidence for tests and review. Formatting, exact lookup and non-behavioral docs need no Impact.
- Substantial analysis, planning, risky implementation or uncertain debugging → task-brief; its own criteria decide whether to open a plan.
- Installation/routing audit, missing skills/tools, repeated MCP failures or broken indexes → doctor; hook/trust/sandbox → hooks-guards; overhead → optimize; instruction changes → skill-authoring. Working in Harness alone does not trigger doctor.
- Writing, fixing or reviewing NestJS → nestjs-backend; React → react-frontend; Next App Router → also nextjs-app; Python → python. Read-only explanations need only relevant conventions, not a development workflow.
- Adding, changing or reviewing UI styling → `css-styles`, regardless of stack or file type.
- Full user-requested review → review; delegated reviewers load only assigned checks; standalone quality/security → matching check; short review/commit → both.
- New or changed behavior/tests → test-conventions; explicit coverage or MR preparation → test-coverage; explicit browser QA → test-browser; Git/MR/Jira → git-flow; commit-and-push → commit.
- Explicit map creation → impact-map; Russian website copy → copywriting; SEO → seo; continuation/compaction → handoff.
  Use active-client capabilities, paths and permissions. Skills guide behavior; hook delivery belongs to hooks-guards.

## Repository work

- Reply in Russian; briefly state the next action before commands or edits. Preserve unrelated user changes.
- Read project rules and relevant contracts before editing. Apply [code rules](../skills/shared/code-rules.md) to all affected code (language-neutral sections for other stacks); project conventions do not override mandatory Harness rules.
- Never add or rewrite code/documentation comments, JSDoc, TODOs or suppression directives unless explicitly requested; preserve unrelated comments and user deletions. Never restore removed code/comments from history or cache.
- If `.tokensave/` or `.ragsave/rag.db` exists, load `tokensave-routing` and verify the index; without an index, use local tools. Use MCP for indexed project files, including known paths, docs and continuation; local tools only for Git output, logs, external files or a demonstrated limitation. Follow `tokensave-routing` on schema errors.
- Use current source before editing; reread if missing or stale. Use unique patch context, no concurrent edits to one file or blind replaceAll. Verify changes and applicable JSON.
- Batch independent reads; poll sensibly. Follow [verification policy](../skills/shared/review-pass.md#verification-policy) for check scope, reuse and output.
- Coordinator: use [short review pass](../skills/shared/review-pass.md#short-pass) before staging or reporting changed behavior; verify exact staged diff before commit. Follow task-brief for plan acceptance and handoff for continuation.
- Complete authorized edits, checks and commits autonomously. Ask before push, publication, deployment, data deletion, irreversible Git operations or secret changes; reuse explicit scoped authorization.
- Resolve routine decisions from evidence. For material unresolved choices prefer the question tool (recommend an option with reason; allow typed answers); chat questions are valid. Reuse granted permissions. Non-interactive workers record concrete blockers instead of waiting.
- Never commit secrets; ignore their files or reference values in ~/harness/.env by name.
- Continue until every requested step is complete or concretely blocked. Completed substeps do not end a task.

## Browser and internet

- Web search/retrieval for public research; Playwright MCP for browser interaction, authenticated dashboards, UI reproduction or requested checks. Honor explicitly requested tools.
- Start with browser_tabs action "list", reuse/create target tab, inspect URL/snapshot; fresh refs after navigation. Browser calls require PLAYWRIGHT_MCP_EXTENSION_TOKEN from ~/harness/.env. Never treat, navigate or close extension Welcome/about:blank as target.
- Local Playwright/browser checks: open `http://localhost:<port>`.
- Discovery or connection alone is not completion. After repeated connection/navigation failure report the blocker; use public retrieval only where sufficient. Public search cannot verify private settings; never guess them. Omit screenshot filename unless needed; use a relative workspace path.
