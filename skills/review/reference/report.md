# /review — report and menu

Contents: Report · MR comments · Finding · Summary · Menu.

## Report

Two parts and nothing around them: the report in plain chat markdown, then
the menu. No preamble on what was run — that goes to the summary.
Show the findings before opening the menu. Use the same colored severity
headings in a pre-menu report, the final answer and any revised report;
never flatten findings into a single list without severity labels.

~~~
**Ревью: <режим из строки-заголовка>**

🔴 **Critical**

<блоки находок>

🟠 **Important**

<блоки находок>

🟡 **Minor**

<список>

🔵 **Info**

<список, одна строка на находку>

**Итог**

<сводка>
~~~

A severity with no findings — its title dropped. Use [shared severity](../../shared/review-pass.md#finding-severity); do not promote lint/style or unverified suspicions. Show the real impact first.

## Task compliance

For MR mode with a confirmed card, this block precedes severities and the
standards/security findings:

~~~
**Соответствие задаче: ✅ | ❌ | не проверено**

| Требование | Доказательство на pinned diff/тесте | Статус |
|---|---|---|
| <критерий или граничный сценарий> | `<sha>:<path>:<line>` или `<тест>` | выполнено/не выполнено/не проверено |
~~~

- Cover every mandatory requirement and boundary case; a condition's needed
  files are evidence even when the quality pass would skip them.
- A missing mandatory result is ❌ even when the current tests are green. A
  confirmed extra is listed separately and never replaces a missed criterion.
- A manual criterion not actually run stays `не проверено`.
- No card or no confirmed key/access → `Соответствие задаче не проверено:
  <причина>`; never print a task-level ✅. A merge offer requires a confirmed
  task-level ✅ when a card applies; ❌ or `не проверено` blocks it. A later
  card `name`/`desc` edit invalidates that ✅; the merge gate rechecks the
  same card on a fresh board snapshot before the irreversible write.

## MR comments

One per finding, Minor included, in number order — the body of a draft note
(*Drafts* of [gitlab.md](gitlab.md)). Delivery is always draft-only, including
«отправь» and follow-up requests; only the user publishes manually in GitLab.
In chat only when drafts cannot be
sent, and then nothing else — no header, severities, verdict or checked
lines; one fence per comment, copied whole into GitLab or Telegram. The
anchor line above the fence; four backticks keep inner ` ``` ` blocks inside:

~~~
**<N>.** `<path>:<line>`
````markdown
<1–3 предложения: проблема и последствие, без оценок автора>
Как воспроизвести: <шаги одной строкой>
```suggestion:-<строк выше>+<строк ниже>
<готовая замена>
```
````

**<N>.** `<path>:<line>`
````markdown
<…>
````
~~~

- The fence holds exactly the comment text, plain lines, no `>` prefix.
- Neutral, about the change, not the person; no mention of AI, a model or a
  tool — it goes out under the user's name. `Как воспроизвести` only when the
  manual check fits one line.
- `suggestion` only when the replacement sits on diff lines; GitHub remote →
  plain ` ```suggestion `. Otherwise a plain code block; a multi-file fix or a
  design choice → no code block.
- Markup both Telegram and GitLab render: `**bold**`, inline code, ` ``` `
  fences with a language, plain `-`/`1.` lists, emoji. No `#` headings, `>`
  quotes, `---`, tables, markdown links, `*`/`_` italics — Telegram shows them
  raw. Identifiers, paths, anything with `_` or `*` in backticks: bare
  `__init__` turns italic.

## Finding

One block per finding, Critical and Important:

~~~
**<N>. <суть в 3–6 словах>**
`<path>:<line>`

**Проблема.** <что не так и почему: вход или состояние → что сломается, кого
затронет>. <Правило проекта или соседний код, на который опираешься>.

**Как проверить вручную:**
1. <подготовка: что запустить, какие данные, под какой ролью>
2. <действие: запрос с методом, путём и телом / путь в UI / команда>
3. <ожидается X, на деле Y — где видно: ответ, лог, строка в БД, консоль>

**Сейчас:**
```<lang>
<≤8 строк из диффа>
```

**Исправление:**
```<lang>
<исправленный фрагмент, те же строки>
```
~~~

- Manual check: steps run as written on a local or dev stand, never prod; a
  harmless security payload (`<b>x</b>`, a second test user's id). A defect no
  action shows (race, type hole, dead branch) → a static check: the
  `path:line` and what to compare, or a command and its expected output.
  "Убедитесь, что …" without the how is not a step.
- Label a proposed manual reproduction as not run unless actually observed.
- The fix covers every line it changes; multi-file or a design choice → the
  key part plus one line on the rest.
- The MR comment is not repeated here.
- Never paste a secret's value into the report, a draft or an MR comment; name
  the file, the variable and the exposure, and keep the value out.
- Minor: one list item each, no code blocks, the path in backticks —
  `- <N>. <path>:<line> — проблема — проверка`.

## Summary

~~~
- **Итог:** approved | changes requested | частично — батч <k> из <n> | не досмотрено — Critical <n>, Important <n>, Minor <n>, Info <n>
- **Проверено без замечаний:** <категории>
- **Стиль проекта:** <файл стиля> | файла стиля нет
- **Покрытие:** прочитано <n> из <m> файлов описи | не читал: <файлы>
- **Комментарии в MR:** <n> открытых, не повторял; исправлены: <id> | не исправлены: <id> | MR нет
- **Не проверено:** <что и почему — тесты не запускались, нужен контекст задачи>
~~~

Empty section = "нет". Nothing found → the summary, then no menu and no drafts
for a local review; an MR review continues with the merge menu below. An unread
file on the coverage line or missing required review evidence → never
`approved` and no merge offer. Name any gap in independent coverage under
`Не проверено`. A partial batch is `частично`, names the next group in place
of the menu, and gets no fix, drafts or merge action.

## Menu

Ask once after the summary, recommended option first. Use the client's
interactive question tool whenever it offers one, within its schema; a numbered
chat list alone is not a question and is the fallback only without such a tool.

For local scope, the branch is the user's when every reviewed commit is
authored by `git config user.email`. For uncommitted changes use the commits
of `git log HEAD..@{u}` (the soft-reset flow); no commits or no upstream →
the user's. An explicit existing-code review uses the current project; preserve the same ownership and checkout restrictions. Anything else is a colleague's.

The user's branch:

```
Исправить находки?
- Исправить все (Recommended) — закроет весь отчёт в этой ветке
- Исправить выбранные — только отмеченные номера
- Не исправлять — отчёт остаётся справкой
```

A colleague's:

```
Что делаем с находками?
- Только ревью — черновики в MR (Recommended) — ветка не наша, код не трогаем
- Не исправлять — отчёт остаётся справкой
```

- Fixes on a colleague's branch need an explicit checkout consent first;
  without it there are no fix options.

- Target is another ref → no fix options, no menu: a colleague's branch goes
  straight to Only review. [MR mode](mr-scope.md) has no findings/fix menu; findings
  offer drafts, and only a clean MR gets the merge menu:

```
MR !<iid> готов к merge?
- Merge (Recommended) — MR чистый, задача подтверждена
- Оставить без действий — ничего не пишем в GitLab
```

- The merge menu appears only after the full report and every gate of
  [gitlab.md](gitlab.md#merge-a-clean-mr) is satisfied. `Merge` authorizes
  exactly that pinned MR, which the coordinator merges through one
  `review-merge`; `Оставить без действий` → one line, no recap. A queue
  asks for each MR separately, after its own report.
- Only review → *Drafts* of [gitlab.md](gitlab.md) into the MR of
  *Current branch with an open MR*; no MR fits → the MR comments in chat,
  one line why.
- Не исправлять → one line, no recap.
- Fix selected → question tool offering the findings by number and by severity
  group, `multiple` allowed; typed numbers only without such a tool. Do not
  require a multiple-selection control.
- Chosen fixes: exactly the fix shown, nothing more; never `git add` — in the
  soft-reset flow the colleague's change stays staged and the fix unstaged,
  so VS Code shows them apart. Then the project typecheck script from
  [../../shared/project-facts.md](../../shared/project-facts.md), linter without fix
  flags, tests of the touched module, real output. No commit or push —
  `/commit` is the user's call.
