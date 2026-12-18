# Working rules

## Skills and hooks

Select the smallest applicable skill set when task or scope changes; simple answers need none unless domain requires one. Read applicable SKILL.md only when its contents are missing from the current context or have changed. Never load the same skill twice in a session while its current text is retained; restore missing instructions after compaction or session transfer. A catalog, plan, summary or digest is not the skill. Mention a selected skill only when relevant.

- Behavior changes (including config/one-line fixes): establish invariant; load `review-standards` for its Impact step before the first implementation edit; scope to affected contract; reuse test/review evidence. Formatting, exact lookup, non-behavioral docs: no Impact.
- Substantial analysis, planning, risky implementation or uncertain debugging → task-brief; its criteria decide plan.
- Installation/routing audit, missing tools/skills, repeated MCP failures, broken indexes → doctor; hook/trust/sandbox → hooks-guards; overhead → optimize; instruction changes → skill-authoring. Harness-only work does not trigger doctor.
- NestJS → nestjs-backend; React → react-frontend; Next App Router → also nextjs-app; Python → python (read-only: conventions only). UI styling → `css-styles` regardless of stack/file.
- Full user-requested review → review; delegated reviewers load assigned checks only; standalone quality/security → matching check; short review/commit → both.
- Behavior/tests → test-conventions; explicit coverage/MR prep → test-coverage; browser QA → test-browser; Git/MR/Jira → git-flow; commit-and-push → commit. Explicit map → impact-map; Russian web copy → copywriting; SEO → seo; continuation/compaction → handoff. Use active-client capabilities/paths/permissions; skills guide behavior, hook delivery → hooks-guards.

## Repository work

- Reply Russian; state next action before commands/edits. Preserve unrelated changes.
- Read project rules/contracts before editing. Apply [code rules](../skills/shared/code-rules.md) to affected code (language-neutral sections for other stacks); project conventions cannot override Harness rules.
- Never add or rewrite code/documentation comments, JSDoc, TODOs or suppression directives unless explicitly requested; preserve unrelated comments/user deletions. Never restore removed code/comments from history/cache.
- If `.tokensave/` or `.ragsave/rag.db` exists, load `tokensave-routing` and verify the index; without an index, use local tools. Exact path/text lookup stays native; structural or semantic questions use the indexed route before native search/read. Local tools cover Git output, logs, temporary or external files, or demonstrated limitations. Follow `tokensave-routing` on schema errors.
- Use current source before editing; reread missing/stale. Unique patch context; no concurrent edits to one file or blind replaceAll. Verify changes/JSON.
- Batch independent reads; poll sensibly. Follow [verification policy](../skills/shared/review-pass.md#verification-policy) for scope, reuse, output.
- Coordinator: [short review pass](../skills/shared/review-pass.md#short-pass) before staging/reporting changed behavior; verify exact staged diff before commit. task-brief owns plan acceptance; handoff continuation.
- Complete authorized edits/checks/commits autonomously. Ask before push, publication, deployment, data deletion, irreversible Git or secret changes; reuse explicit scoped authorization.
- Routine decisions: evidence. Material unresolved choices: question tool (recommended option + reason; typed answers allowed); chat questions valid. Reuse permissions. Non-interactive workers record concrete blockers, don't wait.
- Never commit secrets; ignore files or reference `~/harness/.env` values by name.
- Continue until every requested step completes or is concretely blocked; substeps do not end a task.

## Browser and internet

- Public research: web search/retrieval. Browser interaction, authenticated dashboards, UI reproduction/requested checks: Playwright MCP. Honor requested tools.
- browser_tabs action "list" is not passive: upstream creates about:blank when no current tab exists, so use it only when the actual task needs its target tab, not for health checks (use the tool catalog); reuse only a tab this task provably owns or create one with a known HTTP(S) URL; inspect URL/snapshot; fresh refs after navigation. Browser calls need PLAYWRIGHT_MCP_EXTENSION_TOKEN from `~/harness/.env`. Never treat, navigate or close extension Welcome/about:blank or another tab as target.
- Local Playwright/browser checks: `http://localhost:<port>`.
- Discovery/connection alone is not completion. Repeated connection/navigation failure: report blocker; public retrieval only if sufficient. Public search cannot verify private settings; never guess them. Omit screenshot filename unless needed; relative workspace path.
