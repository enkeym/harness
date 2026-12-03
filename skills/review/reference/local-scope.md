# /review — local scope

| Arguments | Scope |
|---|---|
| empty | steps 1–4 on `HEAD` |
| a path | steps 1–4, limited to that path |
| `<branch>` | steps 2–4 on local `<branch>`, else `origin/<branch>`; both exist and differ → the one containing the other, diverged → ask; not checked out and with a colleague's open MR → [GitLab scope](gitlab.md#scope-of-one-mr) |
| `mr`, `!<iid>`, or MR URL | [GitLab scope](gitlab.md#list-and-pick) |
| `audit <area>` | [Audit](#audit) |

Detached `HEAD` with no branch argument → step 1 on `HEAD`. An explicit
branch argument uses that branch. Free words after the target give priority
to that focus; they do not narrow the pass.

1. **Uncommitted.** A dirty current branch, whether named explicitly or
   implicit → `git diff HEAD` (staged and unstaged together) plus every
   untracked file read whole; commits are outside the scope. This includes
   the soft-reset flow, where the branch's changes sit staged on its base.
   - A merge in progress (`git rev-parse -q --verify MERGE_HEAD` succeeds) →
     skip `git diff HEAD`, no menu. Scope: the ticket commits of step 2
     on `HEAD` (no key → none), plus conflict resolution — files changed on
     both sides since `git merge-base HEAD MERGE_HEAD`, each read as
     `git diff HEAD -- <path>` and `git diff MERGE_HEAD -- <path>`.
     Resolution lines are what matches neither side: a new line or one
     side's change dropped.
2. **Ticket commits.** Clean tree → key from the branch name first
   (`feature/ABC-123-login` → `ABC-123`; project format, else
   `[A-Z][A-Z0-9]+-[0-9]+`), then the top commit's subject. Walk
   `git log --first-parent --format='%h %p %s' -100 <ref>` until the first
   commit carrying another key. `-100` is a safety stop; the bottom is the
   oldest commit with the key. Keyless commits above the bottom belong to
   the run.
   - No merge commit in the run → `git diff <bottom>^ <ref>`.
   - A merge in the run → `git show <sha>` per non-merge commit plus
     `git diff <sha>^1 <sha>` and `git diff <sha>^2 <sha>` for conflict
     resolution. Judge the hunks against the file at `<ref>` and drop what
     a later commit fixed.
3. **Base branch** — `<ref>` is `main`, `master`, `dev`, `develop` or the
   base from project memory → one scope question. With a key, offer
   `Коммиты <KEY> (<n>: <oldest>..<newest>)` (Recommended, вся задача),
   `Последний коммит <sha> <subject>` (только верхний слой),
   `Аудит` (текущий код без диффа), `Открытые MR (<n>)` (чужая работа).
   No key → step 4.
4. **Nothing** — clean tree, no commit with the key → one scope question:

```
<Ключа задачи нет>. До какого коммита смотреть? В «Other» — sha, число коммитов или ветка.
- Последний коммит <sha> <subject> (Recommended) — самый узкий обзор
- Коммиты от <base> (<n>) — вся работа на ветке
- Аудит — текущий код без диффа
- Открытые MR (<n>) — чужие MR
```

- Use the client's interactive question tool within its option limits. Only
  without it, show a numbered list, say so, and accept numbers.
- `Открытые MR` only after a successful [list](gitlab.md#list-and-pick) with
  `<n>` ≥ 1. `Коммиты от <base>` only off a base branch with `<n>` ≥ 1, then
  first as Recommended. Resolve the base through
  [project facts](../../shared/project-facts.md) over local refs and use
  `git diff <base>...<ref>`.
- «Other»: a sha → `git diff <sha>^ <ref>` (inclusive); a number N → last
  N commits; branch → the `<branch>` row. A root commit has no `^`:
  `git diff $(git hash-object -t tree /dev/null) <ref>`. A merge inside →
  per-commit rule of step 2.
- Header before the pass: mode (`незакоммиченные` / `мерж <sha>` /
  `коммиты <KEY>` / `последние <n>` / `от <base>` / `аудит <area>`), files
  and `+/-` totals, reviewed commits as `--oneline` or `коммиты не смотрел`.
  This is the scope record. Do not repeat `git branch -vv`, the log walk or MR
  listing. Correct it on a failing range (`fatal: bad revision`). On a dirty
  current branch, name the unreviewed commits and do not widen the pass.
- Other ref → `git show <ref>:<path>` and `git grep -n <name> <ref>` with
  a literal sha or branch, never `$var`. Use the graph only if current and
  it represents the target contents.
- With `gantus` in the active skill catalog, an ordinary local review never
  fetches a card automatically; only an explicit request uses `get --key <STR>`
  with the reviewed repository as the unchanged cwd.

## Audit

The area's files at `HEAD`, no diff. `Аудит` without an area → a second
question: three of the repo's top-level areas and `Всё приложение`, others
through «Other». `review-security` in full, step 5 on every entry point;
the `review-standards` checklist without the regression pass. Whole app →
auth, payments, upload, webhooks, outbound calls, config first; report per module.
