---
name: commit
description: "Commits the current changes and pushes the branch — message written from the diff in the user's own style. User-invoked as /commit."
---

# /commit

`/commit` = commit **and push** this branch. Write the commit yourself.

Load `git-flow` once, reusing it if already loaded.

1. One line: branch (`git branch --show-current`) and `git status --short`.
   Nothing to commit → say so, stop.
2. Follow the [short pass](../shared/review-pass.md#short-pass) before staging
   and verify the exact staged diff before committing. Use `git commit -F -`
   for a multi-line message.
3. Push as `git-flow` says. **No merge request, no Jira block** — those come
   only on an explicit request.

Arguments after `/commit`: a quoted message is the header verbatim;
instructions like "без push" are followed. Never change git signing settings.
