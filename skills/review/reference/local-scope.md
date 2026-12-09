# /review — local scope

- No target: review local uncommitted changes (staged, unstaged, untracked),
  including soft-reset. Clean tree → announce that there are no local changes
  and continue with the current branch using the named-branch procedure below.
  Detached HEAD, ambiguous base or empty branch delta → ask once for the
  intended branch or commit range; never invent a baseline.
- Named branch: review its committed delta from the base resolved by
  [project facts](../../shared/project-facts.md#base-branch), regardless
  of dirty worktree. Current branch uses local HEAD; other branches use
  local or origin ref, choosing the containing tip when both exist;
  diverged → ask. Local changes are not part of named-branch review.
- Natural language can specify a module/path, commit range or whole existing
  code without a diff. Honor that explicit scope using the same review pass;
  for existing code inspect actual contracts/entry points, not an invented
  regression baseline. Focus words prioritize risks, not scope.
- MR requests use [MR scope](mr-scope.md). Do not substitute an open MR
  for a named branch.

Pin target once. Local review uses `git diff --cached`, `git diff` and
`git ls-files --others --exclude-standard` separately; read untracked source
in bounded ranges. Preserve index/worktree versions: a later edit may mask
a staged defect. Report at the affected layer, deduplicate root causes.
During a merge inspect resolution against HEAD and MERGE_HEAD on paths
changed on both sides since their merge-base; new/dropped lines are
resolution candidates. Unresolved merge → no approval.

Branch review pins base, merge-base and target SHAs; use
`git diff <merge-base> <target>` and list included commits once.
Use `git show <sha>:<path>` and `git grep -n <name> <sha>` for pinned
sources, never substitute worktree/index. Graph must represent that snapshot.
Missing ref, genuinely ambiguous base or empty branch delta → report it;
ask only if a different scope is needed. No checkout or fetch.

Before dispatch state scope, target, base when applicable, inventory and
+/- totals, included commits or no commits, and excluded local layers.
Refresh only invalidated evidence. Local review does not fetch Gantus
unless explicitly requested (`get --key <STR>`, unchanged cwd).
