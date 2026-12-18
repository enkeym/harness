# /review — report and menu

Contents: Report · MR comments · Finding · Summary · Menu.

## Report

Two parts only: the report in plain chat markdown, then the menu. No preamble
on what was run — it belongs to the summary. Show findings before the menu. Use
the same colored severity headings in pre-menu, final and revised reports; never
flatten findings into one unlabeled list.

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

Drop a severity with no findings. Use [shared severity](../../shared/review-pass.md#finding-severity);
do not promote lint/style or unverified suspicions. Show real impact first.

## Task compliance

For MR mode with a confirmed card, this block precedes severities and
standards/security findings:

~~~
**Соответствие задаче: ✅ | ❌ | не проверено**

| Требование | Доказательство на pinned diff/тесте | Статус |
|---|---|---|
| <критерий или граничный сценарий> | `<sha>:<path>:<line>` или `<тест>` | выполнено/не выполнено/не проверено |
~~~

- Cover every mandatory requirement and boundary case; needed files are
  evidence even when quality review skips them.
- Missing mandatory result → ❌ even with green tests. A confirmed extra is
  listed separately and never replaces a missed criterion.
- An unrun manual criterion stays `не проверено`.
- No card or no confirmed key/access → `Соответствие задаче не проверено:
  <причина>`; never print task-level ✅. A merge offer requires confirmed task ✅
  when a card applies; ❌ or `не проверено` blocks it. Editing card `name`/`desc`
  invalidates that ✅; the merge gate rechecks the card on a fresh board snapshot
  before the irreversible write.

## MR comments

One per finding, Minor included, in number order — the body of a draft note
(*Drafts* of [gitlab.md](gitlab.md)). Delivery is always draft-only, including
«отправь» and follow-ups; only the user publishes manually. In chat only when
drafts cannot be sent, and then nothing else — no header, severities, verdict or
checked lines; one fence per comment, copied whole into GitLab or Telegram. The
anchor line goes above the fence; four backticks keep inner ` ``` ` blocks:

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

- Fence holds exactly comment text, plain lines, no `>` prefix.
- Neutral about the change, not the person; no mention of AI, model or tool —
  it goes under the user's name. `Как воспроизвести` only when the check fits
  one line.
- `suggestion` only when replacement sits on diff lines; GitHub remote → plain
  ` ```suggestion `. Otherwise a plain code block; multi-file fix or design
  choice → no code block.
- Markup both Telegram and GitLab render: `**bold**`, inline code, ` ``` `
  fences with a language, plain `-`/`1.` lists, emoji. No `#` headings, `>`
  quotes, `---`, tables, markdown links, `*`/`_` italics (Telegram shows raw).
  Identifiers/paths with `_`/`*` in backticks: bare `__init__` turns italic.

## Finding

One block per Critical/Important finding:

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

- Manual check: steps run as written on a local/dev stand, never prod; harmless
  security payload (`<b>x</b>`, a second test user's id). A defect no action
  shows (race, type hole, dead branch) → static check: `path:line` and what to
  compare, or command and expected output. "Убедитесь, что …" without how is
  not a step.
- Label proposed manual reproduction as not run unless observed.
- Fix covers every line it changes; multi-file/design choice → key part plus one
  line on the rest.
- Do not repeat the MR comment here.
- Never paste a secret value into report/draft/MR comment; name file, variable
  and exposure, keep the value out.
- Minor: one list item each, no code blocks, path in backticks —
  `- <N>. <path>:<line> — проблема — проверка`.

## Summary

~~~
- **Итог:** approved | changes requested | частично — батч <k> из <n> | не досмотрено — Critical <n>, Important <n>, Minor <n>, Info <n>
- **Проверено:** <существенные сценарии: подтверждено/опровергнуто/пробел; категории без замечаний>
- **Стиль проекта:** <файл стиля> | файла стиля нет
- **Покрытие:** прочитано <n> из <m> файлов описи | не читал: <файлы>
- **Комментарии в MR:** <n> открытых, не повторял; исправлены: <id> | не исправлены: <id> | MR нет
- **Не проверено:** <пробелы и почему — тесты не запускались, нужен контекст задачи>
~~~

Empty section = "нет". Nothing found → summary, then no menu/drafts for local
review; MR review continues with the merge menu below. An unread coverage file or
missing required review evidence → never `approved` and no merge offer. Summary
shows checked material scenarios and results, not just categories/counts;
Minor/Info or clean do not replace a risk result. Name any missing evidence or
independent coverage gap under `Не проверено`. A partial batch is `частично`,
names the next group in place of the menu, and gets no fix, drafts or merge.
Remaining menu rules: ask once, recommended first, using the client's
interactive question tool when offered (numbered chat list only as fallback).
Local branch belongs to the user when every reviewed commit matches
`git config user.email`; uncommitted changes follow `git log HEAD..@{u}`
(soft-reset), none/no upstream → user's. Existing-code review uses current
project; anything else is a colleague's. Colleague's branch needs explicit
checkout consent for fixes; another ref → no fix options/menu, straight to Only
review. [MR mode](mr-scope.md) has no findings/fix menu; findings offer drafts,
and only a clean MR gets the merge menu:

```
MR !<iid> готов к merge?
- Merge (Recommended) — MR чистый, задача подтверждена
- Оставить без действий — ничего не пишем в GitLab
```

The merge menu appears only after the full report and every gate of
[gitlab.md](gitlab.md#merge-a-clean-mr). `Merge` authorizes exactly that pinned
MR, merged by the coordinator through one `review-merge`; `Оставить без
действий` → one line, no recap. A queue asks per MR after its report. Fix
selected → question tool offering findings by number/severity group, `multiple`
allowed; typed numbers only without such tool. Chosen fixes: exactly the shown
fix; never `git add` (soft-reset keeps colleague's change staged and fix
unstaged, apart in VS Code). Then project typecheck script from
[../../shared/project-facts.md](../../shared/project-facts.md), linter without
fix flags, tests of touched module, real output. No commit or push — `/commit`
is the user's call.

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

- Only review → *Drafts* of [gitlab.md](gitlab.md) into the MR of *Current
  branch with an open MR*; no MR fits → MR comments in chat, one line why.
- Не исправлять → one line, no recap.
