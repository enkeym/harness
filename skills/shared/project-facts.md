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

The default branch (`origin/HEAD`) is not the base: many repos develop on
`dev` and release to `main`. Take the candidate with the fewest commits
between its merge-base and `HEAD`:

```bash
for b in dev develop main master; do
  git rev-parse -q --verify "origin/$b" >/dev/null || continue
  echo "$b $(git rev-list --count "$(git merge-base "origin/$b" HEAD)"..HEAD)"
done | sort -k2 -n
```

- Tie → `dev`/`develop` over `main`/`master`.
- No candidate exists → `git symbolic-ref --short refs/remotes/origin/HEAD`.
- The branch was forked from a feature branch (the user says so, or the log
  shows it) → that branch.

## When a source is silent

- A fact nothing resolves and the step depends on it (ticket in an MR title,
  target branch of an MR) → ask in one line; never fill it from a skill example.
- Examples inside skills use placeholders (`<TICKET>`, `<scope>`); a concrete
  value there is a defect to report, not a default to copy.
