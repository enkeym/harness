# Code rules — TypeScript, both stacks

Read by `nestjs-backend` and `react-frontend` before the first edit, by
`python` for its language-neutral sections and by `review-standards` as its
checklist: the stack skill adds structure, the review adds only what a diff
can show. Project rules decide conventions; neighbouring code does not excuse
duplication, hardcoding or comments forbidden by core.md. Project facts belong
in project docs, never in this file.

## Types

- No `any`: the exact type, or `unknown` narrowed at the boundary. Same ban on
  its disguises — `as any`, `@ts-ignore`, unexplained `@ts-expect-error`, an
  untyped callback param, `!` over a real `undefined`.
- Derive, never copy: `Pick`/`Omit`, the project's extension form (`&` or
  `extends`), `PartialType`/`PickType`/`OmitType`, `ReturnType`, `z.infer`.
  Two hand-listed identical shapes = one missing derivation.
- Input = the project's validated form (DTO class or schema); response and
  service contract = an explicit type in the
  project's form (`type`, `interface`, response DTO); an entity never leaves whole.
- One representation per value set: an existing `enum`/`as const` is used by
  member, not by literal; a literal union or `as const` twin next to an enum
  is a duplicate.

## Reuse before writing new

Before new logic (including inline blocks), functions, hooks, components,
types or constants, in this order; read a candidate and its callers to verify
the contract rather than stopping at a name match:

1. **The project.** Scoped native search by the likely name and verb
   (`format`, `parse`, `debounce`, `useFetch`); use indexed semantic or structural
   search only when exact search cannot settle reuse. Found something close → call it, or parameterise it;
   never a sibling copy.
2. **Installed packages.** `dependencies` of the touched package and the
   workspace root: a dependency that already does it (`date-fns`, `lodash-es`,
   `zod`, `clsx`, the UI kit, the query client) is used, not re-implemented.
   Check its API in `node_modules/<pkg>` for the installed version.
3. **A library.** Nothing in 1–2, and the need is generic and well-trodden
   (dates and time zones, deep merge/clone, debounce/throttle, validation,
   number/currency formatting, retries, file-type detection, sanitising) →
   propose one in one line before writing: name, latest version
   (`npm view <pkg> version`), why it beats hand-rolling. Prefer maintained,
   typed, tree-shakable. Install a necessary dependency autonomously only within authorized scope and project constraints; do not silently expand a review fix.
4. **Write it.** Domain logic, a few lines, or the library would be the only
   use of a large dependency → write it beside the neighbours, in their form.

- A meaningful bare number/string (timeout, limit, page size, retries, status
  code, route, storage key, header, message, regex) has a name with its unit
  (`TIMEOUT_MS`); search first — the value usually exists as a constant, enum,
  config or token. `0`, `1`, `-1`, `''` in index/empty roles are not magic.
- Used twice → one constant; a related family → `enum`/`as const` in the
  project's form.
- Config only through the project's config layer: never `process.env` in
  module code, never a default that is a secret; a new variable → `.env.example`
  in the same change (name only, no secret); explain it in external docs.
- A value that differs between environments (host, URL, port, credentials,
  external account or resource id, a switch, a per-environment limit) is
  config, never a constant. A required variable has no fallback in code: a
  missing one fails at startup instead of pointing at another environment.

## Styles

- Only project tokens: colors, spacing, fonts, radii, shadows, z-index,
  breakpoints, transitions. A raw `px`/`hex`/`rgba`/`rem` is the signal a token
  is needed; none exists → report, don't invent.
- One styling method — the neighbours' (CSS modules, styled, utility classes);
  no inline style objects next to modules.

## Naming and shape

- The neighbour decides: suffixes (`XService`, `useX`, `XProps`, `XDto`), enum
  casing, import style, file and folder naming.
- One concept, one name (`userId` vs `ownerId`, `fetch` vs `load` = defect).
- Booleans as predicates, handlers as events — the project's form.

## KISS, SOLID, DRY

- Explicit over implicit: no hidden magic, no side effect a reader cannot see
  from the call site.
- One responsibility per module, class, component, hook.
- Repeated data-only JSX renders from one constant with map; no duplicate markup.
- Share equivalent logic at its second use; update both callers within module
  boundaries. Parameterize existing components/services where appropriate.
  Keep distinct contracts separate; explain the difference briefly.
- The simplest thing that meets the task; "could be more generic" with no
  second caller yet is not a reason.

## Errors and edges

- `try/catch` only with a meaningful catch; nothing swallowed or re-thrown as
  a bare string; the project's exception types.
- Null lookup, empty list, loading/error states, failed request — handled, not
  only the happy path.
