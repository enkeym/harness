# Project facts — resolved, never assumed

Read by `git-flow`, `review-standards`, `test-coverage`, `test-conventions` and
`test-browser` before the first step that needs a fact below. Order of
authority: explicit user instructions and project AGENTS.md first, then
other project rules and repository facts, then a skill default.
Resolve once per session; state each fact used in one line
(`База: dev (форк 1 коммит назад)`) so a wrong one is caught before it is
acted on.

## Resolution

| Fact | Source, in order |
| --- | --- |
| Base branch | Memory/rules file; else the nearest fork point below |
| Ticket | Branch name (`bugfix/ABC-123` → `ABC-123`); none → no ticket, never invented |
| Branch prefix | The user's existing branches: `git branch -a --format='%(refname:short)'` |
| Commit style | `git log --author="$(git config user.name)" --no-merges --format=%s -15`; the dominant form, including scope names |
| Remote host and path | `git remote get-url origin` |
| Commit allowed | Project rules; otherwise an authorized local commit needs no extra confirmation |
| Push allowed | User authorization and project restrictions; `/commit` includes push |
| MR delivery | Explicit user MR request and project restrictions; authorized → GitLab API; restricted → text in chat |
| Browser QA allowed | Memory/rules file; silent → only on `/test-browser` |
| Test runner, scripts | `package.json` of the touched package (`scripts`, `devDependencies`): `jest` / `vitest` / `@playwright/test` |
| Playwright setup | The package's `playwright.config.*`: `testDir`, `webServer`, `workers`, projects |
| Style file | Project AGENTS.md for the repo and touched package, plus explicitly referenced rules; `rules/`, `.cursor/rules/`, `.cursorrules`, `CONTRIBUTING.md`; relevant `docs/` on style or architecture. Read applicable sources once, do not assume `@path` imports are automatic |
| Language of MR/Jira text | Memory/rules file; silent → the language of recent MR titles, else Russian |

## Base branch

Resolve for the actual target (HEAD only when it is the target). Explicit
user/project base wins; otherwise use observed fork history. The default
branch is not necessarily the base. Consider existing dev/develop/main/master
and the remote default, or another branch supported by fork evidence.
Exclude the target branch itself (including its tracking ref). Use existing
local/remote refs; prefer the containing tip if both versions exist, and
do not assume a diverged ref is authoritative.

For each candidate compare `git merge-base <base> <target>` and
`git rev-list --count <merge-base>..<target>`. Prefer the closest fork
(fewest target commits), not the branch with the most total commits or
a fixed dev/main preference. Ignore unrelated histories. Equivalent
merge-bases give the same review delta; prefer the known project
integration branch, else dev/develop in a tie. If competing histories
give different plausible deltas and history/rules cannot settle them,
ask once. State chosen base and fork before review. No automatic fetch.

## When a source is silent

- A fact nothing resolves and the step depends on it (ticket in an MR title,
  target branch of an MR) → ask in one line; never fill it from a skill example.
- Examples inside skills use placeholders (`<TICKET>`, `<scope>`); a concrete
  value there is a defect to report, not a default to copy.
