---
name: review
description: "User-invoked /review and /review mr: coordinate independent read-only subagents for code quality, regressions and security; report findings, then offer authorized fixes, GitLab draft notes or a gated merge of one clean pinned MR."
---

# /review

The main session coordinates the review on the user's selected model. An
explicit review request authorizes read-only reviewers for its chosen scope.
No edits or files written inside the project during the review. Report before
any fix or delivery. Subagents neither choose the scope nor write to the
project, GitLab or Gantus.

Resolve links from the installed skill base returned by `skill`, including
after continuation. Read only the reference or section needed for the current
step, once per session while retained. Read long references by section range;
after compaction restore only missing guidance needed for the next step.
Never search `/` or the home tree.
Use bounded native source reads and follow `tokensave-routing` for indexed structural or semantic questions.

1. **Start** with `git status --short -uall` and `git branch --show-current`.
   No checkout, stash, switch, pull or remote update. The pinned MR path is
   the only fetch. No default diff against a base branch without a scope
   choice. A missing ref → name it and stop.
2. **Choose scope once.** Empty, path, branch or `audit <area>` →
   [local scope](reference/local-scope.md). `mr`, `!<iid>`, an MR URL or an MR
   selected from the local scope menu → [MR scope](reference/mr-scope.md).
   Pin and review exactly one MR, then report it. Start another only on a
   fresh user request, even if they named several. For a selected MR the
   main session owns Gantus lookup, task compliance and existing discussions.
3. **Run the [independent pass](reference/pass.md).** The main session fixes
   the revision, inventory and responsibility for each group before spawning
   read-only reviewers by size and risk. Apply `review-standards` and
   `review-security` to the selected scope. Collect evidence and coverage,
   verify and deduplicate findings, and account for gaps before the verdict.
4. **Report** using [report and menu](reference/report.md), read before the
   first finding. The main session alone gives the verdict and handles the
   closing menu; no merge or fix option on a partial batch.

**MR delivery is draft-only.** «Отправь», «размести», «оставь комментарии»
and approval of findings authorize [drafts](reference/gitlab.md#drafts) only.
A standalone `/review` keeps its draft-only delivery in follow-ups; it never
writes MR notes, publishes drafts or submits a review via API, CLI or browser.
The user publishes manually in GitLab. An explicit publish or MR update of
the branch goes through `git-flow` with its read-only Gantus preflight and
post-confirmation sync; that workflow is never a review fallback.

Only a complete clean pinned MR can reach the gated
[merge menu](reference/gitlab.md#merge-a-clean-mr). Selecting the MR
is not merge authorization. After explicit consent for that exact MR, only
the main session may run `review-merge` and its review→testing move. Findings,
incomplete coverage, a changed task or unclear state block merge. Ambiguous
outcomes use only read-only `post-merge`; recovery requires a separate explicit
`move-to-testing` request. Do not write Gantus descriptions or comments.
