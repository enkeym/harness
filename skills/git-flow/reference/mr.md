# Merge request and Jira text

Procedure, format and delivery for an MR the user asked for. Trigger and
commit rules: [../SKILL.md](../SKILL.md).

## Procedure

1. Classify and prohibit: resolve the base branch; project memory or rules
   banning delivery → no API, the chat block is the whole result. An ordinary
   review, commit, push or MR-text request never writes Gantus. An explicit
   publish or update request runs this route; a plain MR in another repository
   does not depend on Gantus and never calls its board.
2. Read-only intake before any push or MR write. If `gantus` is in the active skill catalog, follow the [read-only MR entry](../../gantus/reference/workflow.md#read-only-mr-entry) to run `preflight` once; otherwise skip optional board work and block explicit Gantus requests. It derives the strict key from the current named `source_branch`, never from the title or local `HEAD`; a supplied confirmed `--key` must equal it. `configured:false` or `applicable:false` for another repository
   or remote means the board does not apply: a plain MR continues ordinary
   GitLab delivery without a board call, while an explicit Gantus request stops
   instead of degrading. A matching configured repo without a branch key
   returns `needsLink` with `ready:false` and `reason:"no-key"`: stop plain
   publication and run the scoped branch-only route (reuse or create exactly one
   linked card, name the branch `<prefix>/<key>`, repeat preflight), or ask one
   targeted question and stop. A non-zero exit, invalid or incomplete active
   configuration, a fatal preflight reason or a mismatched explicit key blocks
   publication; never invent `--key`. Read the GitLab `user` once for the
   numeric user id, resolve the numeric `project.id` from the origin, and list
   open MRs for `source_branch` with `projects/<encoded-project>/merge_requests?source_branch=<encoded-branch>&state=opened`. Several matches, fork or project mismatch, a
   `source_project_id` or `target_project_id` that differs from the numeric
   `project.id`, another `target_branch`, Draft, or a foreign `author.id`
   blocks before any write. Zero matches → create; exactly one → update. Pin `description` (`--expected-mr-desc`), author, state, draft, branch and project IDs from this read for step 7. No
   push yet.
3. Requirements and internal review: inventory
   `git log --no-merges --format='%h %s' <base>..HEAD` and
   `git diff <base>...HEAD --stat`; sort behaviour and mechanical hunks, group
   behaviour into user-visible entities, locate them in the UI, draft in the
   format below, then run its fact, coverage and word checks. If Gantus applies, reuse the preflight card (read only if `desc` is missing) and prepare the [shared body and sync inputs](../../gantus/reference/workflow.md#sync-description-qa-and-review) before publication. Compare every mandatory requirement with the final diff, including boundary
   cases; a missing mandatory result blocks publication. Confirmed extras are
   reflected separately, an independent fix stays out, review fixes are
   rechecked against the final diff. Run the internal review pass; never publish
   review notes. Do not start a separate reviewer unless the user requests it.
4. Mandatory checks: load `test-conventions`; run focused tests and required
   typecheck/lint/build checks after the last fix per the [verification policy](../../shared/review-pass.md#verification-policy). Fix in-scope failures; failed or blocked required checks block
   publication.
   If a required check exposes a bug and its fix changes the diff, return to
   step 3: recheck every requirement, rerun the internal review and rebuild
   the body, then repeat the affected checks. Push only the exact `HEAD` SHA and
   content that passed them. `test-coverage` is loaded only for an explicit
   coverage request.
5. Commit fixes using the normal standards and security checks. Revalidate the
   branch, `HEAD` SHA, project scope and staged paths immediately before the
   push; no unrelated change enters the commit.
6. Push once after the last commit and successful checks. An explicit MR
   request authorizes this push. The pushed SHA and content must equal the
   reviewed and checked one; any later change invalidates both and returns to
   step 3.
7. MR write: use the candidate read in step 2, the final body from step 3 and
   exactly one POST/PUT as described in *Opening the MR in GitLab*. For an
   applicable Gantus update, re-read the exact `!iid` immediately before the
   PUT and stop on description or metadata drift, or a failed GET, without the
   PUT and without sync; a push already made is reported separately. Check the
   returned `iid`, URL, state, target and author; an ambiguous response is
   never retried.
8. Gantus sync only after the caller's own confirmed POST/PUT, then report what
   actually completed. Jira text stays a chat block with no API.

## Format

Summary `<TICKET> <Type>: <суть всей ветки>`, type from the branch prefix:
`feature/`→`Feature:`, `fix|bugfix|hotfix/`→`Bugfix:`, `refactor/`→`Refactor:`,
`chore/`→`Chore:`. No ticket in the branch → omit the ticket and Closes line
unless project rules require one. One headline for the whole
branch — raise the level instead of joining two with "и". Placeholders below
stay placeholders:

```
<TICKET> Feature: Экспорт и импорт данных в <разделе>

1. <Раздел> → рабочая область — добавлена кнопка «Экспорт» с выбором формата.
2. <Раздел> → «Импорт» — файл загружается с исходными именами записей.
3. Внутренние изменения без влияния на интерфейс: общий код экспорта, тесты.

Проверить:
1. <Раздел> → «Экспорт» → выбрать формат → файл скачан в этом формате.
2. Загрузить этот файл через «Импорт» в другой <объект> → исходные имена.

Closes <TICKET>
```

- Plain words, as told to a tester; past tense, no "я". No headings, bold,
  nested bullets or test-gap lines — check results stay in the delivery report.
- One item per entity, `<Где> — <что изменилось>` in one or two sentences;
  the internal item last, dropped when empty. Commits of another ticket →
  "Также доработки <OTHER-TICKET>: …".
- Place in the UI's own labels, `<Страница> → <Раздел> → <Элемент>`; role when
  access is restricted: "для администратора".
- Effect, not implementation: "имена импортированных записей сохраняются как в
  файле", not "убрана серверная нумерация". Refactor or tests with a visible
  effect → the effect; none → the internal item.
- `Проверить`: `<Где> → <действие> → <результат>`, one item per changed
  behaviour, on one place that shows it. A changed constant → what it drives,
  not its module; a changed shared function → one item per new behaviour,
  none for callers that only follow its signature, even when asked for detail.
- Toast and error texts only when the change is about them.
- Banned: "Данное изменение", "В рамках задачи", "Реализована функциональность",
  "Таким образом", marketing wording.

## Opening the MR in GitLab

Use the shared client `node ~/.config/harness/repo/bin/gitlab-api.mjs`.
It selects one transport for the explicit `--hostname` and keeps it for the
whole call: a non-empty GITLAB_TOKEN, GLAB_TOKEN or GITLAB_ACCESS_TOKEN (first
set wins) sends the request through curl without starting glab; without a token
it uses the existing glab session. It never switches transport after an error,
never retries an ambiguous POST or PUT, never starts a login, and never reads
credential stores or prints tokens. A missing glab and a missing token are
reported together; a filesystem, network or HTTP failure is not an expired
session. The client enforces timeouts, rejects non-2xx responses and validates
HTTP/JSON, returning nonzero on failure. Never pipe an unchecked curl request
into jq.

`git remote get-url origin` (`https://<host>/<group>/<repo>.git` or
`git@<host>:<group>/<repo>.git`) → `<api>` =
`https://<host>/api/v4/projects/<group>%2F<repo>`, every `/` of the path
encoded, written out in full.

Follow steps 1–6 in [Procedure](#procedure) once; do not repeat intake, review, checks or push here.

7. MR write. For an update when the Gantus integration applies, re-read the
   exact `!iid` immediately before the PUT and require the same `description`
   as the pinned `--expected-mr-desc`, and the same `author.id`, `state`,
   `draft`, `source_branch`, `target_branch`, `source_project_id` and
   `target_project_id` as the step 2 read. A changed description, any other
   drift or a failed GET stops without the PUT and without sync; a push already
   made is reported separately. This check is not compare-and-swap. An ordinary
   MR outside the Gantus scope keeps its existing route without this gate.
   Write one JSON body file with `source_branch`, `target_branch`,
   title and the final description. Call
   `node ~/.config/harness/repo/bin/gitlab-api.mjs --hostname <host>
   --method POST --input <body.json> projects/<encoded-project>/merge_requests`;
   an update uses `--method PUT --input <body.json>
   projects/<encoded-project>/merge_requests/<iid>` with only title and
   description. Check exit status, `iid`, `web_url`, `state`, `target_branch`,
   `author.id` and the returned description. No labels, assignee, milestone,
   squash flags. The user's explicit MR request authorizes this delivery; do
   not rely on a hook confirmation. Success →
   `MR !<iid> создан: <url>` (or `обновлён`), after the test results. A failed
   call → one line distinguishing authorization, permissions, network or local
   config access; retain the prepared body and report its path. Continue
   authorized local work. Do not hand the user a login or secret-reading step.
   Scenario: the step 2 read captured manual context, then the user appends a
   note to the MR before the PUT. The pre-PUT read sees a different description
   and stops: no PUT, no sync, no comment changes; the appended note stays.
8. Gantus sync only after the caller's own confirmed create or update, and only if applicable. Reuse the loaded skill's resolved base and follow [sync description, QA and review](../../gantus/reference/workflow.md#sync-description-qa-and-review):
   `node <gantus-base>/scripts/gantus.mjs sync --key <STR> --mr <json> --desc <body> --qa <text> --gitlab-user-id <id> --expected-desc <read-desc> --expected-card-id <id> [--expected-mr-desc <read-mr-desc>] [--replaced-desc <old-generated>]`.
   Keep the target repository as the unchanged cwd. Reuse the same body and confirmed POST/PUT receipt with operation, author and description; no duplicate POST/PUT and no post-confirmation GET to recreate it. The pre-PUT verification read is mandatory. Report each outcome separately; never retry an ambiguous write. Review notes are never published.
   `sync` moves the card to review, never to testing. Testing is a later `review-merge` step, with separate consent and recovery per [Gantus workflow](../../gantus/reference/workflow.md#review-merge-and-testing-move).

The legacy [review-ready](../../gantus/reference/workflow.md#review-ready) route is only for an older installed CLI without sync.

## Branch-only work

An ordinary branch with an exact name creates no card. For explicitly requested working branches for completed changes, load `gantus` by exact id and follow [branch-only work](../../gantus/reference/workflow.md#independent-fixes-outside-the-branch) and [card type rules](../../gantus/SKILL.md#cards); no push, MR or board advancement.
