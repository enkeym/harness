# /review — open MRs, merge and draft notes

GitLab API for MR mode: list, pick, scope, merge, drafts. Use
`node ~/.config/harness/repo/bin/gitlab-api.mjs --hostname <host>`;
host and encoded project: [../../git-flow/reference/mr.md](../../git-flow/reference/mr.md).
The endpoint replaces `<api>` with `projects/<encoded-project>`.
Store responses in a private temporary JSON file inside a `mktemp -d`
directory outside the working tree, and check the client's exit status before
parsing with jq; do not mask failed requests in a pipe.
Paginate list endpoints when all MRs/comments are requested.

## Unavailable

An unsupported remote or a list call that fails → one line why
(`MR не смотрю: <причина>`), the `Открытые MR` item is not offered; `mr`
stops there, `!<iid>` asks for its source branch.

## List and pick

```bash
node ~/.config/harness/repo/bin/gitlab-api.mjs --hostname <host> user
node ~/.config/harness/repo/bin/gitlab-api.mjs --hostname <host> 'projects/<encoded-project>/merge_requests?state=opened&order_by=updated_at&per_page=50&page=1'
```

- An explicit `!<iid>` or URL may point to the user's own MR: review it on the
  pinned MR diff, never redirect it to the local branch.
  A generic queue lists the colleagues' MRs; do not drop an explicitly named
  own MR.
- Option label `!<iid> <title, ≤40 chars>`, description
  `<source> → <target>, <author>`, plus `черновик` when `draft`.
- None left → `Открытых MR коллег нет`, stop. Otherwise use the requested MR
  or queue; ask for a selection only if it cannot be inferred. Ask through the
  client's interactive question tool whenever it offers one — one question,
  `!<iid>` labels and a single selection. A numbered list in
  chat alone is not a question: it is the
  fallback only without such a tool, and then say so and accept bare numbers.
- Pin and review only that MR using [MR scope](mr-scope.md). Do not start
  the next MR until the user asks again.

## Scope of one MR

1. GET `projects/<encoded-project>/merge_requests/<iid>` → `diff_refs` (`base_sha`,
   `start_sha`, `head_sha`), `source_branch`, `target_branch`, `web_url`, and the
   numeric `source_project_id`, `target_project_id`. Also GET `user` for the
   numeric `id` passed as `--gitlab-user-id`, and `projects/<encoded-project>`
   for the numeric `project.id` passed as `--project-id`.
2. Require the MR's numeric `source_project_id` and `target_project_id` to equal
   the numeric `project.id` of the configured origin, resolved once through the
   client. A fork, a foreign project, a missing or non-numeric id, or an
   unresolved origin project skips `review-lookup`: report `соответствие задаче
   не проверено` with that reason and continue the standard code review. Never
   guess a link.
3. Follow [selected MR task lookup](mr-scope.md) before fetch, discussions, diff or
   pass; do not repeat it here. No proven task means no Spec ✅ and no board write.
4. `git fetch origin <source> <target>`; a fork MR (source not on origin) →
   `git fetch origin refs/merge-requests/<iid>/head`. Check
   `git rev-parse -q --verify <head_sha>^{commit}` and the same for `base_sha`.
5. Scope = `git diff <base_sha> <head_sha>` — the diff GitLab shows, so the
   line anchors land. Files as `git show <head_sha>:<path>`. Header mode
   `MR !<iid> <title>`; ticket commits do not apply.

## Merge a clean MR

A merge is offered only after a complete pass with no findings at any severity,
a confirmed task-level ✅ when a card applies, no unresolved resolvable
discussion and no uncovered required manual check. Findings, `changes
requested`, `соответствие задаче не проверено`, a partial batch, an unread file,
a stale approval or CI state, or any unknown field → no merge; report the
reason and stop. Missing independent reviewer coverage blocks merge even if the
coordinator filled the gap with direct inspection.

Selecting the MR in `mr` mode, including a queue pick, is not authorization.
After the full report, ask through the client's interactive question tool:
`Merge` (Recommended) and `Оставить без действий`. An explicit «merge !<iid>»
for that exact MR is also authorization. Reuse permission only for the same
pinned MR; a queue binds each MR and its consent separately. Never merge
because findings were approved, drafts were authorized, or the review is clean.

1. The authoritative MR URL, pinned card `id` and `name`/`desc` SHA-256 come
   from the completed pass; do not run another `review-lookup`. `review-merge`
   re-reads one fresh board snapshot before the irreversible write and requires
   the same key, card `id` and fingerprints. A changed requirement, replaced
   card or reassigned key blocks; no task data goes into chat, the MR or a
   draft. The card can be edited after the pass even when the diff is unchanged.
2. Run exactly one `node <gantus-base>/scripts/gantus.mjs review-merge` with
   `--mr-url` (the reviewed MR URL), `--project-id` (the origin `project.id`),
   `--key`, the pinned `--card-id`, `--source-branch`, `--target-branch`,
   `--base-sha`, `--start-sha`, `--head-sha`, `--name-sha256`, `--desc-sha256`
   and `--gitlab-user-id`. It is the only merge actor: internal board, ACL,
   GitLab identity, discussion, MR-state and single-PUT guards are in
   [Gantus workflow](../../gantus/reference/workflow.md#review-merge-and-testing-move).
   It reads every discussion page; an open resolvable thread blocks, and so do
   a malformed note, empty `notes` or contradictory `resolvable`/`resolved`.
   A missing, invalid or mismatched GitLab identity blocks with no PUT. Never
   approve or request changes to make it mergeable.
3. The command sends one `PUT .../merge_requests/<iid>/merge` with exactly
   `{"sha":"<reviewed head_sha>","should_remove_source_branch":false}` through
   the strict single-attempt transport. Never add `auto_merge`,
   `merge_when_pipeline_succeeds`, `squash`, `force_remove_source_branch`,
   labels or branch deletion, and never repeat the write yourself. `sha` is a
   compare-and-swap for the source HEAD only, not for `target_branch` or its
   base; a concurrent target move is not excluded, so the fresh GET and
   response check are mandatory. GitLab server guards remain final; this is not
   a cross-service CAS.
4. Outcome handling is owned by the command: `400`, `401`, `403`, `405`, `409`
   or `422` → no merge and no board move; `409` is a definite rejection whose
   cause is not asserted without a parsed response. A 2xx is accepted only when
   it proves the same MR as merged with the reviewed head and merger; an
   incomplete receipt is settled by one authoritative GET. An ambiguous
   transport — timeout, network failure or `5xx` — is never replayed: at most
   one read-only GET may prove the merge, and a proven merge returns
   `merged:true` with `testMove:{moved:false,reason:"ambiguous-merge"}` and zero
   board writes. If it stays unconfirmed, report it and use only read-only
   `post-merge`; never re-run `review-merge` or send a second PUT. Squash and
   fast-forward keep the source head, so `merge_commit_sha` is not required.
5. Merge scope is only a linked clean MR whose pinned lookup produced the task
   ✅ for this same MR and project. A missing card, other project, contradictory
   card or absent configuration → stay read-only and report the merge as not
   attempted; never fall back to a receipt, local `HEAD`, title or plain-MR
   merge.
6. Only after a confirmed merge does `review-merge` consider the exact pinned
   card for review→testing (or report `already`/`column-changed` without a
   write) after re-checking key/id, requirements, source and target ids and ACL
   on a fresh snapshot. Load `gantus` by exact id first if needed. Report
   `merged:true` separately from `testMove`; a board/ACL/route/read-back error
   becomes `testMove:{moved:false,reason:"failed"|"unconfirmed"}`, never
   invalidates the merge and never triggers a second merge. Recovery needs
   fresh explicit consent: read-only `post-merge`, then `move-to-testing` with
   the saved pins (`--mr-url`, `--project-id`, source/target,
   `--expected-sha`, `--gitlab-user-id`, `--key`, `--card-id`,
   `--name-sha256`, `--desc-sha256`; full syntax in
   [Gantus workflow](../../gantus/reference/workflow.md)). If pins were lost,
   do not guess them. `move-to-testing` moves only a merged MR proven to be
   merged by the same authenticated GitLab user.
7. A clean path has no comments and no drafts: do not create a positive,
   summary, approval or "merged" note and do not call `draft_notes`. The chat
   report and merge menu are the whole output.

## Drafts

Present the report before any external write. Create drafts only when the
user explicitly requested or approved their delivery; `/review` alone is
read-only. If authorization is missing, offer drafts after the report and
wait. Reuse authorization already given.

Delivery always means private draft notes. «Отправь», «отправь в MR»,
«размести», «оставь комментарии», «да» after a draft offer, or approval of
findings never authorize publication. This restriction applies to the main
session and follow-up requests, even an explicit request to publish: leave
drafts and tell the user to submit manually in GitLab.
Never call `draft_notes/bulk_publish`, `draft_notes/<id>/publish`, create
public notes/discussions, submit/approve/request changes through API or CLI,
or click «Submit review»/«Publish» in a browser. No publication fallback,
retry or alternate tool is allowed. Chat verdicts remain report text only.

One request per finding, in number order; body = the MR comment of
[report.md](report.md). Write a JSON body file with `note` and, where valid,
a `position` object containing position_type, base_sha, start_sha, head_sha,
old_path, new_path and new_line. Keep actual newlines in JSON strings.
Write that file inside the `mktemp -d` directory, never in the repository, and
delete it when the run ends. A secret's value never enters a draft or a note
body — name the file, the variable and the exposure instead.

```bash
node ~/.config/harness/repo/bin/gitlab-api.mjs --hostname <host> --method POST --input <note.json> projects/<encoded-project>/merge_requests/<iid>/draft_notes
```

- Position only on an added line: `new_line` from a `+` row of
  `git diff -U0 <base_sha> <head_sha> -- <path>`, never counted by eye; no
  `old_line`. Any other line → no `position[...]` fields, first line
  `` `<path>:<line>` `` — GitLab stores that as a general draft note with no
  line anchor, which the user can still submit.
- `400` on a positioned note → resend those without position, same first line.
- Any other code (`401`, `403`, `000` …) → that note's MR comment in chat
  with its code.
- Then `GET <api>/merge_requests/<iid>/draft_notes`: this run's drafts match
  the `201` lines, or the missing ones go to chat.
- Done → `MR !<iid>: <n> черновиков → <web_url>. Не опубликованы; проверь и отправь ревью вручную в GitLab`.
  Drafts stay visible only to the user until their manual submit.
- Submit failed → read-only inspection of drafts and discussions; report
  confirmed published, remaining and uncertain notes in chat. Never publish,
  retry submit or recreate possibly published notes. Leave remaining drafts
  untouched; the user resolves submission manually in GitLab.

## Several MRs

The main session reviews the selected queue one MR at a time. Prepare fetches
and pinned scopes before each pass; do not fetch or switch branches mid-review.
Report each completed MR separately, preserving authorization. Use native
compaction with pinned scopes, completed items, unread files and findings. Do
not require a new user session because an MR is large. Use handoff only when
the user requests it.

## Existing comments

GET `projects/<encoded-project>/merge_requests/<iid>/discussions?per_page=100&page=1`.
Parse only a successful response; paginate before claiming no existing comments.

- A finding an open comment already names → no finding, no draft; the summary
  counts it.
- An open comment on a line the reviewed code changed since → fixed or still
  there, one line each in the summary.
- Nothing open, or the call fails → one line, the pass goes on.

## Current branch with an open MR

GET `projects/<encoded-project>/merge_requests?source_branch=<encoded-branch>&state=opened`. Drafts
only when the reviewed code is its `diff_refs.head_sha` — the reviewed ref is
that sha, or in the uncommitted scope `git diff --quiet <head_sha>` succeeds;
otherwise the anchors miss the MR's lines.
