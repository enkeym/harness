# /review — local scope

Explicit intent wins over worktree status. Interpret natural language and
arguments equivalently; focus words prioritize risks without narrowing scope.

| Arguments | Scope |
|---|---|
| empty | uncommitted if dirty; otherwise current branch against resolved base |
| path | default scope restricted to path |
| branch / current branch / whole current branch | committed delta from base plus separate local layers |
| branch from <base> | same, explicit base |
| named branch | committed delta against resolved base; if checked out include local layers and label them |
| staged / unstaged / uncommitted | requested local layers only |
| mr / !<iid> / MR URL | [MR scope](mr-scope.md) |
| audit <area> | [Audit](#audit) |

1. Resolve the target once. The checked-out branch targets local HEAD. For another named branch use
   the local or origin ref; if both exist choose the one containing the
   other, diverged → ask. A
   colleague's open MR on another branch may be offered, not silently
   substituted. Detached HEAD: dirty → default local scope, clean → offer
   pinned commit/range or audit; no inferred branch. For branch review resolve base by
   [project facts](../../shared/project-facts.md) for the actual target
   (not unrelated HEAD), explicit base first; use existing refs only (local
   base, else origin/<base>). Name the actual ref; missing ref → name it and stop.
   If an implicit base is ambiguous, target is itself a base branch or no
   distinct implicit base can be established, ask one scope question:
   ticket commits, last commit, explicit range/base, audit, available open MR.
   Never substitute an uncommitted-only pass for an explicit branch request.
   If the selected delta is empty, say so; for an implicit clean request
   offer last commit or audit instead of implying code coverage.
2. For branch mode pin base, merge-base and target SHAs; use
   `git diff <merge-base> <target>` and list commits in that range once.
   Include local layers only for the checked-out target at HEAD; local-only
   modes pin HEAD and requested snapshots without resolving a base. Layers:
   `git diff --cached`, `git diff` and
   `git ls-files --others --exclude-standard` as separate layers. Uncommitted
   mode uses those three, staged only the first, unstaged only the second
   (untracked only when requested or uncommitted/branch scope). Read untracked
   source whole in bounded ranges. Preserve index and worktree distinctions;
   a later edit may mask a staged or committed defect. Report findings at
   the layer where they exist; do not duplicate or claim fixed worktree
   findings still exist there. Soft-reset staged changes remain in scope.
3. Merge in progress: do not approve an unresolved snapshot. For implicit
   local scope preserve ticket commits (if any) and inspect conflict
   resolution against both HEAD and MERGE_HEAD on paths changed on both
   sides since their merge-base; new/dropped lines are resolution candidates.
   For explicit branch scope retain the pinned committed delta and report
   merge resolution as a distinct layer/gap; never silently narrow.
4. For a requested ticket/commit range: ticket key from branch or top
   subject; walk first-parent history (bounded 100) to first other key,
   include keyless commits above oldest matching key. No merge →
   `git diff <oldest>^ <target>`; merge → inspect non-merge commits and
   both merge parents for resolution, judge against final target. Explicit
   SHA includes that commit, N means last N; root uses empty tree.
   Offer only scopes supported by observed refs/history. Open MR option only
   after successful nonempty list. Use interactive question when available;
   otherwise say it is unavailable and ask in chat.
5. Header before dispatch: exact mode, base/target, inventory and +/-
   totals by included layer, reviewed commits or explicitly no commits.
   Name excluded layers. Pin source by `git show <sha>:<path>` and
   `git grep -n <name> <sha>` for historical refs; do not read worktree in
   their place. Use graph only when it represents target contents. If local
   inputs change, refresh affected evidence, not the entire scope.
   Ordinary local review does not fetch Gantus; explicit request only uses
   `get --key <STR>` with unchanged repository cwd.

## Audit

Area files at HEAD, no diff. Without area ask one question (top-level areas
or whole app). Apply Standards to existing contracts and Security to
entry points; prioritize auth, payments, upload, webhooks, outbound calls
and config. No invented regression baseline. Report per module.
