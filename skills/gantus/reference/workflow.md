# Gantus workflow reference

Details for [branch/card creation and GitLab operations](../SKILL.md). The test
suite uses local fixtures and never sends writes to a live board.

## Configuration

Values come from the process environment. Add only the named `GANTUS_*`
assignments below through the environment setup you already use — append them
to `~/harness/.env.local` or export them in the shell — without replacing that
shared file or overwriting unrelated variables. `../.env.example` lists the
names with empty values as a template; it is not sourced. Never commit a real
cookie. The CLI and MCP server read the process environment and never the
file itself.

| Variable | Meaning |
|---|---|
| `GANTUS_BASE_URL` | Closed Gantus origin. HTTPS, or plain HTTP for `localhost`, `127.0.0.1` or `[::1]`, or one literal RFC1918 IPv4 origin exactly matched by `GANTUS_ALLOW_HTTP_ORIGIN`. No path, query, fragment or credentials. |
| `GANTUS_ALLOW_HTTP_ORIGIN` | Optional exact HTTP origin — scheme, literal RFC1918 IPv4 and exact port — for that one private host. Not a global HTTP bypass: another host, port, public address or hostname stays rejected. Use only on a trusted network segment; the session cookie and writes are sent without TLS. |
| `GANTUS_TEAM_ID` | Exact id of the single configured board. |
| `GANTUS_SESSION_COOKIE` | Owner-provided authorized session cookie, one `name=value` pair. Never captured from a browser and never replaced by a Bearer key. On 401 ask the owner to refresh it. |
| `GANTUS_USER_ID` | Expected numeric `/api/auth/me.id`; a different account stops before board data. |
| `GANTUS_GIT_REMOTE` | Exact `git remote get-url origin` for the integrated repository. Scopes preflight, branch linking and all MR operations to that project. |
| `GANTUS_REVIEW_COLUMN_ID` | Optional exact id of the one review column on the configured board. Set together with the source list; absent means `sync` updates text and QA but skips the move. |
| `GANTUS_REVIEW_FROM_COLUMN_IDS` | Comma-separated unique ids of the source columns from which `sync` may move a card. Required when the review column is set. A later column is not rolled back. |
| `GANTUS_TESTING_COLUMN_ID` | Optional exact id of the one testing column for `review-merge` and its `move-to-testing` recovery; absent falls back to the single board column whose observed status is `testing`. The source is always the review column, so no separate source list exists. `post-merge` only reads the board and reports the actual card column. |

Validation happens before any request. Missing or invalid values return a
configuration error (CLI exit 2). HTTP redirects are not followed, proxies
are disabled, and the cookie travels only in the request header. The HTTP
opt-in permits that exact origin but never encrypts traffic, so trust the
whole network path.

Read column IDs from `GET /api/kanban/boards/:teamId` before changing the
environment. For example, `sync` targets the review column 144 from source
columns 142 and 143 on board 827; `review-merge` merges the reviewed MR and then
considers the move from 144 to testing (145). The board response and validated
configuration are authoritative.

## OpenCode MCP

The project entry in `.opencode/opencode.json` starts `gantus-mcp` from
`PATH` with the workspace as its working directory. The server source, tests
and installation instructions are in the separate
[gantus-mcp repository](https://github.com/enkeym/gantus-mcp).

Give the OpenCode service the four required Gantus variables above and
`GANTUS_ALLOW_HTTP_ORIGIN` only if applicable. The stdio process inherits
them; no values need to be written in project configuration. Use
`opencode mcp list` from the workspace to verify the connection. Node and
`curl` must be available to the process.

For a different OpenCode project, copy the local `mcp.servers.gantus` entry and
use the installed `gantus` skill as the source for team rules. This checkout
links the whole skill into `.opencode/skills/gantus` so its CLI and references
resolve from the same directory.

MCP attach and download accept a filename in the workspace root. Uploads
require an ordinary file without symbolic or hard links; downloads refuse
existing files. If a tool reports `ambiguous: true`, verify the outcome before
doing anything that might repeat the write.

## Commands

Run `node <base>/scripts/gantus.mjs` with one of these commands from the target
repository; `<base>` is the resolved `gantus` skill directory and the working
directory stays the repository under work:

```
get --key STR-12
columns
list-cards [--column COLUMN_ID]
preflight [--key STR-12]
review-lookup --branch feature/STR-12
create --name TEXT --desc TEXT --start YYYY-MM-DD --end YYYY-MM-DD --priority P0|P1|P2|P3 [--category task|bug]
start --key STR-12
edit --key STR-12 [--name TEXT] [--desc TEXT] [--priority P0|P1|P2|P3]
comment --key STR-12 --body TEXT
comments --key STR-12
activity --key STR-12
attach --key STR-12 --file PATH
attachments --key STR-12
download-attachment --key STR-12 --id ATTACHMENT_ID --out PATH
remove-attachment --key STR-12 --id ATTACHMENT_ID --confirm yes
checklist --key STR-12
checklist-add --key STR-12 --text TEXT
checklist-update --key STR-12 --id ITEM_ID [--text TEXT] [--done true|false]
move --key STR-12 (--column COLUMN_ID | --to review)
sync --key STR-12 --mr RECEIPT_FILE_OR_JSON --desc TEXT --qa TEXT --gitlab-user-id ID --expected-desc TEXT --expected-card-id ID [--expected-mr-desc TEXT] [--replaced-desc TEXT]
review-merge --mr-url URL --project-id PROJECT_ID --key STR-12 --card-id ID --source-branch BRANCH --target-branch BRANCH --base-sha SHA --start-sha SHA --head-sha SHA --name-sha256 SHA256 --desc-sha256 SHA256 --gitlab-user-id ID
post-merge --mr-url URL --project-id PROJECT_ID --key STR-12 --card-id ID --source-branch BRANCH --expected-target-branch BRANCH --expected-sha SHA --gitlab-user-id ID
move-to-testing --mr-url URL --project-id PROJECT_ID --key STR-12 --card-id ID --source-branch BRANCH --expected-target-branch BRANCH --expected-sha SHA --name-sha256 SHA256 --desc-sha256 SHA256 --gitlab-user-id ID
review-ready --key STR-12 --mr RECEIPT_FILE_OR_JSON
rename-branch --key STR-12 --branch EXACT_BRANCH_NAME
```

Use `--flag=value` for text starting with `--`. For `sync` text inputs the
matching `--flag-file <path>` also preserves the bytes. A file must be regular,
at most 1 MiB, and cannot be combined with the direct flag.

Success prints one JSON object with the requested fields, without raw API
responses, bootstrap payloads, account details or error bodies. Errors go to
stderr with a non-zero status.

## Wire contract and lookup

After `GET /api/auth/me` verifies `id`, use `employeeId` and `role` for the
existing ACL. Join the board's cards to `GET /api/data/bootstrap` tasks by `id`,
within the board's `deptId` and `teamName`. Use `task.taskKey` or
`${department.tag}-${task.taskNumber}` from the matching department. Resolve
exactly one matching key; cards without joined tasks are only used for column
ordering. Derive write guards and bodies from a fresh board/bootstrap snapshot.

`GET /api/data/tasks/:id/comments` returns a bare array; QA dedupe compares
`body` and `authorId` with `/api/auth/me.id`. A malformed comments payload blocks
writes that depend on it.

## Create

One `POST /api/data/tasks` with `Content-Type: application/json` and exactly:

```
name, desc, dept = board.deptId, team = board.teamName, planned: true,
status: "todo", priority: P0..P3, start, end, category: "task" | "bug",
assignee = identity.employeeId
```

Choose `--category` using the [card rules](../SKILL.md#cards). The CLI defaults
to `task` for older callers and rejects other values before the network.
`desc` and both dates are required. The verified account must have an
`employeeId`; it is always the assignee. Create sends one POST and no column
PATCH. A 2xx without a safe `taskKey` and `id`, a 5xx or a timeout is ambiguous:
report it and never repeat the POST. `status:"todo"` does not prove the actual
board column.

## Start

`start --key STR-12` is the explicit transition from todo to work. One board
snapshot resolves the exact card and its edit ACL, the single column whose
machine status is `todo` and the single column whose status is `inprogress`;
zero or several status columns block before any write, as does a missing card.
`editProtected`, creator and assignee rules are the normal edit guard; no new
permission is invented. A card already in the inprogress column is
`{moved:false,reason:"already"}` with no write. A card in review, testing, done,
paused, blocked or any other column is `source-not-allowed` and is never rolled
back. Only a card in the todo column is PATCHed once with the target column id
and the full target order; the successful response is
`{moved:true,taskKey,fromColumnId,columnId}`. A branch-only card stays in todo
until this command is explicitly requested.

## Edit and comment

`edit` sends one `PATCH /api/data/tasks/:id` containing only the explicitly
requested fields from `name`, `desc`, `priority`. It never sends status,
assignee, dates or category. `editProtected` is enforced: admin, the task
creator or the assignee may write; an open task is not restricted beyond that.

`comment` sends one `POST /api/data/tasks/:id/comments` with `{body}`. It is
allowed only when the task passes the same edit guard and the department's
`teamComments[task.team]` is true. Files added with `attach` appear in the card's
Attachments section; images embedded in comments use a separate web operation.

## Board and card reads

- `columns` returns the configured board's column IDs, names and machine
  statuses. Use its IDs with `move --column` and `list-cards --column`.
- `list-cards` returns exact keys, names, column IDs and priorities of cards
  with keys on this board. `--column` limits results to one board column.
- `comments --key` returns comment text when the card's team has comments
  enabled. `activity --key` returns recorded action codes and timestamps.

## Attachments

- `attach --key STR-12 --file PATH` uploads one explicitly selected regular
  file to the card via `POST /api/attachments/:taskId` (`multipart/form-data`,
  field `files`). Confirm success from the returned `attachmentId`, name and
  size. If the CLI cannot confirm the write, use `attachments` to reconcile
  before any further upload; do not repeat the ambiguous POST.
- Use a file up to 150 MiB in a format accepted by the board: JPG/JPEG, PNG,
  WebP, MP4, WebM, MOV, DOC, DOCX, XLS, XLSX, MBTiles, KMZ, KML, SQTILEDB, LDK,
  PGD or GRZL. PDF and Markdown are not on the allowlist. If the requested file
  is unsupported, ask which accepted format to use before uploading another
  file. The web client advertises 30 days of retention; the list shows the
  server's expiry for each file.
- `attachments --key STR-12` lists IDs, names, sizes, kinds and expiry times.
  Use an ID from this exact card with `download-attachment --out PATH`. The
  output path must be new; only a complete download is saved there.
- Run `remove-attachment --key STR-12 --id ATTACHMENT_ID --confirm yes` only
  after the user explicitly confirms deletion of that attachment. Upload and
  removal use the card edit ACL. After removal, report success only once the
  attachment ID is absent from the card.

## Checklist

Use the [shared scenario format](../../shared/task-qa-text.md).
Read the current checklist by confirmed card key. Reuse equivalent scenarios
regardless of wording or status. Add each missing scenario once as an unchecked
item with MCP `checklist_add` or CLI `checklist-add`. Preserve existing items
and their completion state; only the tester marks outcomes. The agent never
sends `done` when preparing QA, even after its own successful checks.
Read back the checklist before reporting it ready; report any missing items.

`checklist --key STR-12` returns item IDs, text, completion and position.
`checklist-add --key STR-12 --text TEXT` adds a new item. Use its confirmed
ID or an ID from the same card with `checklist-update` for an explicit text
edit. The tool's `--done` option is for manual QA. Updates that
already match the requested state send no write. Adding and updating use the
card edit ACL. If a write cannot be confirmed, check the current state with
`checklist --key STR-12` and do not repeat the ambiguous write.

Use the web interface for checklist deletion or reordering, subtasks, changing
dates or assignees, and deleting cards.

## Move

`PATCH /api/kanban/cards/:id` with `{columnId, orderedIds}`. One snapshot read
provides the card, its ACL, the target column and the full target order; the
same snapshot forms the request. The target must be a column of the configured
board. `--to review` requires exactly one column with machine status `review`;
zero or several block the move. `orderedIds` contains the target column's ids
in `order` ascending with numeric id tie-break, current card excluded, then the
moving card once at the end. If the card is already in the target column,
nothing is written. No source-column reorder is sent and a card from another
board is never moved.

## Preflight and applicability

### Read-only MR entry

The caller has selected an explicit MR create/update or one MR review and confirmed `gantus` in the active skill catalog. With the verified Harness install link, run `node ~/.config/harness/repo/skills/gantus/scripts/gantus.mjs` in the target repository as the unchanged cwd; use `preflight` for publication or `review-lookup --branch <source_branch>` for review. Otherwise load `gantus` by exact id to resolve `<gantus-base>/scripts/gantus.mjs`. Explicit Gantus requests load the skill before commands. For ordinary MR operations load the skill only when the result applies (including a link gate); reuse that result and never repeat the lookup just to load instructions. Callers handle inapplicable or failed results according to their workflow.

`preflight` is read-only and runs before publication writes. It derives one
strict key from the current named branch, never from a title. A supplied
`--key` must equal that key; on a keyless branch it is a mismatch. Results:

- `{configured:false}` — none of `GANTUS_BASE_URL`, `GANTUS_TEAM_ID`,
  `GANTUS_SESSION_COOKIE` or `GANTUS_USER_ID` is set. `GANTUS_GIT_REMOTE`
  alone does not activate the integration. A plain MR continues without
  Gantus.
- exit 2 with a `config` error — the integration is invalid or incomplete for
  the current repository: a partial base configuration or an invalid value.
  This is an active configuration error, not absence.
- `{configured:true, applicable:false, reason}` — the base configuration is
  valid but this request is outside its scope: `remote-not-configured` or
  `remote-mismatch`. No board request is made and remote URLs are never echoed.
- `{configured:true, applicable:true, ready:false, reason:"no-key",
  needsLink:true, branch}` — the current `origin` matches the configured remote
   but the named branch has no strict key. This is an explicit link gate.
   Use the [branch-only workflow](#independent-fixes-outside-the-branch) and
   repeat preflight, or ask one targeted question and stop. Preflight itself
   makes no board request.
- `{configured:true, applicable:true, ready:true, taskKey, card, review}` —
  the current `origin` equals `GANTUS_GIT_REMOTE`, the branch has exactly one
  strict key, one card exists and is assigned to the current employee, comments
  are enabled, and a configured review target exists.

For publication routing, see [GitLab](../SKILL.md#gitlab). Preserve the returned card `id`, `desc`, assignee and review plan. Never echo actual or configured remote URLs, which may contain credentials.
Several keys or cards, a mismatched key, a foreign assignee, disabled comments
or an unknown configured review target block publication. A card in a later
column permits publication and reports a skipped move. A former creator is not sufficient:
recheck the authenticated `employeeId` against the current `assignee` before dependent writes.

## Review lookup

Follow the selected MR procedure under [GitLab](../SKILL.md#gitlab). The
read-only lookup uses the exact key from the confirmed `source_branch`, never
the title or local `HEAD`. It needs no local branch, assignee, comments or
review column. Missing or ambiguous keys/cards, unavailable access and
inapplicable config leave the code review valid but report
`соответствие задаче не проверено`.

## Sync description, QA and review

`sync` is the single post-MR reconciliation for an explicit publish request. It
runs only after the caller's own confirmed GitLab create or update POST/PUT,
local review and required checks. The caller reads the card first, composes one
safe final body with mandatory requirements, confirmed extras and preserved
manual context, and uses that exact body for the MR and `--desc`. A missing
mandatory result blocks publication; review fixes are rechecked against the
final diff; an independent fix stays out. No secrets, personal data or review
notes are copied.

If preflight omitted `desc`, read the confirmed card once. Use `--desc=value`, `--qa=value` or the matching `--*-file <path>` when text starts with `--` or contains significant terminal whitespace. Preserve distinct manual blocks; only an identified old generated block may be replaced using `--replaced-desc`.

Receipt: reuse the MR write response; add `operation: "create" | "update"`,
`author.id` and `description`. Pass the current GitLab user id from the existing
client's `user` result as `--gitlab-user-id`, the pinned `--expected-card-id`, and the card `desc` read before
publication as `--expected-desc`. No duplicate POST/PUT or post-confirmation GET to recreate the receipt; the required pre-PUT verification read is separate. For an update also pass the existing MR
description read before the PUT as `--expected-mr-desc`. `sync` validates at
the boundary, before any write:

- open, non-draft MR, operation create/update, and `author.id` (numeric or
  numeric string) equals the current GitLab user; a Draft or a foreign author
  stops the flow;
- exactly one existing MR for the branch was read: no fork/source-target
  ambiguity, and `source_branch` equals the current branch and has exactly one
  strict key equal to `--key`;
- `web_url` matches the project and `iid` from `GANTUS_GIT_REMOTE`;
- `description` equals `--desc`;
- the card belongs to the current account, its current `assignee` equals the
  authenticated employee, comments are enabled, and the local project remote
  matches.

A failed check sends no write. The final body must retain every distinct
manual block from both the card read (`--expected-desc`) and the existing MR
read (`--expected-mr-desc`); blocks shared by both are the generated portion
and appear once. A missing manual block, a repeated block or a conflicting
body blocks the write instead of replacing the latest manual edit. For a
create there is no existing MR side and the card remains the source. An absent
description compares as empty. Equal values are a no-op: no PATCH, comment or
move. This is not a compare-and-swap guarantee; a concurrent edit between the
read and write is still possible.

QA is one readable comment:

```
Проверка MR !<iid> (<source_branch>)

<qa>
```

Use `<qa>` to point the tester to the card checklist, or state that the change
adds no manual scenarios. Never claim a manual run or copy scenarios into
the comment. After confirmed `sync`, re-read the same card and assignee, then
apply the [checklist workflow](#checklist) to the missing scenarios. If a
checklist write fails, report it separately from the confirmed sync.
Before posting, `sync` reads the task comments resource. It reuses a comment
only when the author is the current account and the body exactly matches the
same MR, branch and QA apart from terminal line endings; internal blank lines,
spaces and other text stay significant. A missing or invalid author is ambiguous
and blocks; an exact body from another author is a conflict and is never reused.
A changed QA adds one new comment.

No documented machine status selects the target. It is the exact
`GANTUS_REVIEW_COLUMN_ID` (144 on the current board);
`GANTUS_REVIEW_FROM_COLUMN_IDS` lists the only source columns (142 and 143).
Missing both skips the move with `not-configured`. An unknown target or partial
configuration is an error. Already in the target is `already` with no write. A
card in any other column is `source-not-allowed` and is not rolled back from a
later stage.

After the text and QA writes, the move uses a fresh board snapshot and finds
only the same card by `id`. The fresh `desc` must equal the published body, the
current assignee must still be the authenticated employee, and the column must
equal the column read before the writes. A replaced or missing card, changed
description, other assignee or changed column blocks the move. Only then is
the existing ordered move reused; exactly one transition into the configured
review column is sent.

Success is one JSON object:
`{synced, taskKey, mr:{iid,operation}, description:{updated}, qa:{commented,
deduplicated}, reviewMove:{moved,reason,columnId?}}`. A write error reports the
completed steps, the unconfirmed step and the dependent work not started; an
ambiguous POST/PATCH is never retried. GitLab, Gantus edit/comment/move and local
review outcomes stay separate.

Resume after an unconfirmed write by reading first: the MR by `iid` (or the
existing MR list for that branch), the card by `id`, its comments and the board.
Compare the observed body, author, description, assignee and column with the
attempted values, then run only the missing step with a fresh `sync` receipt.
Never replay a blind POST/PATCH and never claim a no-op comment or move from an
equal description alone.

## Review merge and testing move

`review-merge` is the one executable path that merges a reviewed clean MR
through `bin/gitlab-api.mjs` and then considers the single board transition
review → testing. `post-merge` is its read-only reconcile: it never sends the
merge PUT, never patches the card, and only re-verifies an already merged MR by
`iid` and reports the actual card column and status.

Both commands take the authoritative MR URL (`--mr-url`) from the review
report, not a local receipt, local `HEAD` or branch, plus the numeric
`--project-id` pinned from the origin project during review. The URL must be
HTTPS (a loopback fixture reaches it through the fake client) and must contain
no credentials, query or fragment, and must resolve to the project of
`GANTUS_GIT_REMOTE` and that `iid`. `--source-branch` must contain exactly one strict key equal to
`--key`; the target equal the MR target. `post-merge` names them
`--source-branch` and `--expected-target-branch`, and `--expected-sha` is the
reviewed `head_sha`.

Before any merge request `review-merge` proves, in this order:

- board identity and route: the card resolves from `--key` alone and its `id`
  equals `--card-id`; its `name` and `desc` SHA-256 equal `--name-sha256` and
  `--desc-sha256`, so a late requirement edit blocks the merge; `editProtected`
  allows the authenticated user; the resolved review column and testing target
  exist and differ (their ids are pinned internally, not passed in); the card
  is in review or already in testing.
- discussions: every page of `GET .../discussions` (100 per page, bounded at 50
  pages) is read. An open resolvable thread blocks. Standalone non-resolvable
  notes are not threads; the reviewer reads them and an actionable comment
  blocks the clean verdict in the report. A malformed note or discussion —
  including an empty `notes` array or a missing/contradictory
  `resolvable`/`resolved` flag — is never complete and blocks.
- the same route, key, `id`, fingerprints and ACL are re-checked on one fresh
  board snapshot after all discussion pages, immediately before the final MR
  GET and PUT, so drift during page reads blocks the merge.
- MR state from a fresh `GET .../merge_requests/:iid`: `iid`, equal numeric
  project/source/target ids equal to `--project-id` (a fork or a re-resolved
  project blocks), `web_url`, source and target branches match the pins;
  `state:"opened"`, `draft:false`, `detailed_merge_status:"mergeable"`,
  `blocking_discussions_resolved:true`, `has_conflicts:false`,
  `force_remove_source_branch:false`; every present source-head field
  (`diff_refs.head_sha`, `sha`) equals the reviewed pin — one stale or
  mismatched field blocks even when the other matches.

Only then is one `PUT .../merge` sent with
`{sha:<head_sha>,should_remove_source_branch:false}` through the strict
single-attempt transport: a second outbound write is never attempted. A
definitive 4xx rejection (400/401/405/409/422) is reported as failed and not
retried. A 2xx body is accepted only when it already proves
`state:"merged"`, `draft:false`, a parseable `merged_at`, the reviewed source
head, and, when present, `merge_user.id` equal to `--gitlab-user-id`; a
complete-looking 2xx with an incomplete or malformed receipt is settled by one
authoritative `GET` of the same `iid`, and only a proven merge then uses the
normal board move. A genuinely ambiguous transport — timeout, network failure
or 5xx — is different: the PUT is never repeated, at most one read-only `GET`
of the same `iid` is allowed, and **no board write ever follows** even when that
GET proves the merge. The result is then `merged:true` with
`testMove:{moved:false,reason:"ambiguous-merge"}`; recovery needs fresh explicit
consent. If the GET does not prove the merge, the GitLab outcome is reported as
unconfirmed and only the separate read-only `post-merge` may check it. A
legitimate fast-forward or squash merge keeps the source head, so
`merge_commit_sha` is not required. An open, draft, foreign, re-revised or
otherwise unproven MR is never moved.

`post-merge` repeats the identity, branch, project, `web_url` and reviewed-head
checks on the authoritative GET, requires `state:"merged"`, and never sends the
merge PUT or any card PATCH. It returns the confirmed MR plus the actual card
`columnId`, column name and status. Use it after an ambiguous merge outcome or
a restart; recovery only re-reads `GET .../merge_requests/:iid` for that `iid`.
Moving a card after a confirmed merge is a separate action that requires fresh
explicit consent; it is never automatic and `post-merge` does not perform it.

`move-to-testing` is that separate explicit recovery. It takes the same
`--mr-url`, `--project-id`, `--source-branch`, `--expected-target-branch`,
`--expected-sha`, `--gitlab-user-id`, `--key` and `--card-id` pins as
`post-merge`, plus the card `--name-sha256` and `--desc-sha256`. It proves the
same board route, unique key, card id, unchanged requirements and edit ACL, the
authenticated GitLab user, and the merged MR with every pin, including a
`merge_user.id` equal to `--gitlab-user-id`; a missing, invalid or foreign
merger blocks. All of that is read-only. Only then does it send the one review → testing PATCH and one
read-back. It never sends a GitLab write and never re-merges. A card already in
testing is a no-op with no PATCH; drift, ACL loss, an invalid user or an
unproven MR blocks before the PATCH. A definite PATCH rejection is reported as
failed; a timeout, 5xx or unconfirmed read-back is reported as unknown and is
not automatically repeated.

The board move belongs to `review-merge` and runs only after the merge is
confirmed. `--card-id` must match the card resolved from the key; a missing,
replaced or duplicate card blocks and is never guessed from a title or local
`HEAD`. The current ACL is the only authority: `editProtected` permits admin,
the current creator or the current assignee, so a reviewer's colleague is
allowed only when that existing ACL allows it. `assignee` and `teamComments` are not
gates here because this step only moves a card; nothing is commented or rewritten.

The testing target is the exact `GANTUS_TESTING_COLUMN_ID`, otherwise the one
board column whose observed machine status is `testing`; zero or several, or a
configured id whose observed status contradicts `testing`, block. The allowed
source is only the review column (configured `GANTUS_REVIEW_COLUMN_ID` or the
one `review` status column); there is no separate testing-source list. A card
already in testing is `{moved:false,reason:"already"}` with no write. A card
whose current column differs from review is `column-changed`; both return
without a write, so a later, paused, blocked or unrelated column is never rolled
back.

Only the expected card in review is moved. The source and target ids, key, card
`id`, requirement fingerprints and ACL are the ones computed before the merge
PUT; after the confirmed merge one fresh board snapshot must still contain the
same unique key and id, the same unchanged requirements, the same source and
target ids and a passing edit ACL. Another target, a duplicate key, a changed
description or a column that moved on all block without a PATCH. Exactly one
card PATCH with `{columnId,orderedIds}` is sent, then one read confirms the new
column and the same card key. An unconfirmed or ambiguous move is reported and
never retried.
Success is
`{merged:true,taskKey,mr:{iid,sha},testMove:{moved,reason?,columnId?}}`;
`merged:true` is returned independently of `testMove`. A Gantus failure is
separate from the successful GitLab merge: report the merge as done and the
move as `{moved:false,reason:"failed"|"unconfirmed"}`, never re-merge and never
send another PATCH automatically; recovery is read-only `post-merge` followed,
only with fresh explicit consent, by `move-to-testing`. An ambiguous merge
outcome uses
`{moved:false,reason:"ambiguous-merge"}`, never reaches the board move and
sends no board writes; the earlier read-only board GETs may already have run.

## Review-ready

This is the legacy create-only path; new create and update flows use `sync`,
and both are never run for one MR. The caller runs this only after its own
confirmed GitLab MR **create** POST. Reuse that POST stdout without another MR
request and pass a minimal receipt with `iid`, `web_url`, `source_branch`,
`state` and `draft`; store nothing else.
Use only for an older installed CLI without `sync`; new installations never fall back to it. Never run it together with step 8 of MR delivery. It is never for PUT/update, draft, dry run or failure. `review-ready` validates all of them before the Gantus network:

- the receipt exists and is a create result supplied by the caller, not an
  update, dry run or draft;
- `state` is `opened` and `draft` is exactly false;
- `source_branch` equals the current local branch and contains exactly one
  strict `STR-<digits>` key, which equals `--key`;
- `web_url` equals the project derived from `GANTUS_GIT_REMOTE` for that `iid`;
- `GANTUS_GIT_REMOTE` equals `origin` exactly.

Then it reads the current board and moves the card to the single review column
under the normal edit guard. A Gantus error is reported separately from the
successful MR and nothing is retried. Preparing MR text, reviewing someone
else's MR and updating an existing MR never trigger this command.

## Branch rename

The user supplies the exact branch name; never derive it from a title, slug or
example. Before any change:

- `git check-ref-format --branch` passes; option-like names and `@{-N}` are
  rejected;
- the target branch does not exist and differs from the current branch;
- HEAD is attached, the current branch is not a canonical base branch and is
  not the branch pointed to by `refs/remotes/origin/HEAD`;
- the branch has no configured upstream and no local remote-tracking ref with
  the same name;
- the target name contains exactly one strict STR key equal to `--key`, and
  that task exists on the configured board.

Rename uses `git branch -m -- OLD NEW`, so a concurrent checkout cannot rename
another branch. After the network checks and immediately before the rename,
the current branch name, base/default branch, published evidence and target
collision are checked again; a change there aborts without renaming. It then
verifies that HEAD and the full `git status --porcelain` state are unchanged.
No force, push, checkout or reset. Published detection is local: it cannot
prove that a stale or unfetched remote ref does not exist.

## Independent fixes outside the branch

An explicit request to create working branches for completed local changes is
a standalone branch-only flow: it may create linked cards and fill QA, but it
never pushes, opens or updates an MR or advances a card. A request for an
ordinary branch with an exact user-supplied name is not this flow and creates
no card by itself.

1. Classify the whole local diff into independent work units by goal and
   acceptance criteria, not by file. Several independent work units stay
   separate and never share one new card, key or branch. Keep staged, unstaged and untracked state;
   never reset, stash, clean, checkout with overwrite or force. Do not capture
   another task's hunks.
2. A branch that already has the correct task or key keeps it. A distinguishable
   independent fix on base or without a key reuses an existing confirmed key
   only when the goal and criteria match; otherwise create exactly one card per
   unit using the [card type rules](../SKILL.md#cards). After a confirmed create,
   reuse the returned key even if branch creation fails; never create a duplicate.
3. A fix already committed on base or on a foreign branch is not moved by
   guessing. Inspect the commits, author and diff, isolate only the proven
   change, and move it only after an unambiguous check; otherwise ask one
   targeted question. When the changes are already on the target branch, do not
   create an empty MR, reset or cherry-pick an empty commit.
4. Create `<prefix>/<key>` from the resolved base and prepare the
   [checklist](#checklist). On an authorized card edit, use the
   [shared format](../../shared/task-qa-text.md) for related work.
   Resume by reading the confirmed card and checklist first.

Ask a targeted question for mixed hunks, unclear base, dates, name collision or
ownership. Never include the independent fix in the original MR or rewrite base
history.

## Disable and remove

To disable MCP in this workspace, set `mcp.servers.gantus.disabled` to `true`
in `.opencode/opencode.json`. The CLI remains available.

To remove the integration, delete the project MCP entry and the
`.opencode/skills/gantus` link. Uninstall the npm package if no other
workspace uses it. To remove the harness CLI integration as well, delete
`skills/gantus/` and its installed skill link, then delete the optional
Gantus paragraphs in `skills/git-flow/reference/mr.md` and `skills/review/SKILL.md`.

## Open live boundary

Local fixtures check request payloads and guards. Use a test board to verify
live writes, ACL, response shape and resulting placement.
