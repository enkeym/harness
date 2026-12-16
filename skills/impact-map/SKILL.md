---
name: impact-map
description: "Create or seed a project's implicit-links map (docs/links/, карта неявных связей), including /impact-map. Works without indexes; validate with check-impact-map.mjs. An existing map is checked, or missing candidates are reported with --reseed."
---

# /impact-map

Seed the map once; after that it grows one line per impact pass, never by
another scan — `--reseed` is the one exception, and it only prints. Where the
map lives, the index-plus-domain shape, `paths:` frontmatter, the line format
and what qualifies as a link: [../shared/impact-map.md](../shared/impact-map.md)
— this skill adds only the first run. Project = the path after `/impact-map`,
excluding `--reseed`; empty → cwd. An ordinary-language request to create
the map invokes the same workflow; use the project named in that request.

## Steps

1. Search for an existing map under another name across AGENTS.md/docs/ADRs;
   follow `tokensave-routing` (local search without an index).
   Found → stop and name the file: a second place for the same links is worse
   than none.
2. `node ~/.ai-hooks/bin/init-impact-map.mjs <project>`, adding `--reseed` if
   requested. Its line decides:
   - `карты нет` → stop; `--reseed` never creates a map.
   - `уже есть` → step 5 only; with `--reseed` → steps 3 and 6.
   - `плоская` → stop. Splitting a flat map is an edit with the user, not a scan.
   - `создана` → steps 3–5.
3. Run `node ~/.ai-hooks/bin/seed-impact-map.mjs <project>` through the active
   client's command tool. If it supports background execution, use a short
   initial wait and poll with its supported process controls. While it runs, list
   the domains from the feature folders on both sides of the tree (`src/<domain>`,
   `client/src/features/<domain>`) and draft one `paths:` list per domain.
   The output is the whole candidate list, one `path:symbol` per line
   (`path` alone from `git grep` without a graph), grouped by shared literal;
   `одна сторона` marks a single line. Reuse results instead of broad rescans.

   | Section | One line is | Its other side |
   | --- | --- | --- |
   | События и очереди | emitter or handler with the event string | the lines of the same group; `${prefix}_x` templates by prefix |
   | Ключи хранилищ | reader or writer with the key or its constant | the lines of the same group |
   | Флаги и переключатели | one read of `process.env.X` / `import.meta.env.X` / a config getter | the lines of the same group; the header lists the names from `.env.example` |
   | Расписание и внешние входы | `@Cron`/`@Interval`/webhook handler | none needed — the trigger → its handler is the link |
   | Контракты и доки | a doc, config or SQL line with a code literal (native search without a graph) | the code group of that literal — not a side, but it changes with the contract |
   | Порядок миграций | folder, count, last file | migrations naming another migration's table: search by table name |

   - `не влезло в ответ: <query> в <file>` → `tokensave_search` with
     `literal: true`, `path_include: [<file>]`, `limit: 500`, that file only.
   - Cross-boundary contracts (response keys, query params, form field names
     read on both sides outside a shared type) the script cannot see:
     `tokensave_search`/`rag_search` (local without an index) by the field
     name, both trees.
   - Skip empty candidate groups; an unused `.env.example` name is not a link.
4. Create the domain files with the available patch/edit tool — one per
   domain a diff would start in, both sides of the boundary in the same file,
   `paths:` frontmatter first, then a section per kind, sides as exact
   `path:symbol`, the consequence in the same line. Include verified invariants
   the candidate scan cannot infer. A candidate belongs to the
   domain of the side a change starts from; a one-sided candidate is not a link unless it is an external trigger; do not guess missing sides. Then one index line per
   domain file, no trigger words.
5. `node ~/.ai-hooks/bin/check-impact-map.mjs <project>`. Fix broken links in a
   new seed. For an existing map, report checker errors, including missing
   `INDEX.md`, without replacing its files.
6. `--reseed` only: match every candidate against the map by `path:symbol`
   and by the literal; print the ones the map lacks, paired, in the map's line
   format, under the domain file each belongs to. Write nothing — the impact
   passes have already judged what is in the map, and a rewrite would undo
   those calls; the user picks which lines go in.

## Output

```
карта: docs/links — <создана | уже была>
- <домен> — <n строк> — <виды связей> — paths: <глобы>
проверка: <строка чекера>
```

`--reseed`:

```
карта: docs/links — уже была, кандидатов вне карты: <n>
<файл домена>:
- <строка в формате карты>
```

No domains = `связей, которых граф не видит, не нашёл — карта пустая,
пополняется в impact-проходе`. Never pad it: an empty map that is honest
beats a section of guesses.
