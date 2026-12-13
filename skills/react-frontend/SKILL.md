---
name: react-frontend
description: Load before writing, fixing or reviewing React components, pages, hooks, data, state, forms or accessibility. Skip read-only explanations.
---

# React frontend conventions

Apply [code rules](../shared/code-rules.md) and project conventions.

## Components
- One named export for each function component in its own matching file. Declare `XProps` beside it with the project's `type` or `interface`; type `children` explicitly.
- Markup in components; loading, transforms and effects in `useX` hooks.
- Compute derived values; use `useEffect` only for external sync.
- Check installed React: 19+ → `ref` props and `<Ctx value>`; no new `forwardRef`. 19.2+ → `useEffectEvent` for nonreactive reads without silencing lint. 19.3+ → `use(browser())` for client-only subtrees, no mounted state or window guards; Fragment refs for sibling focus/listeners, no wrapper.
- React Compiler (`reactCompiler` or Babel plugin) → no new performance `useMemo`/`useCallback`/`memo`; keep existing ones unless cleaning them up.

## Data and state
- Reuse the project's API client, data hook or store. Keep state local unless several trees need it.

## Forms
- Reuse the form library and schema. Show field errors inline; disable submit while pending.
- Validated form without a form library → propose one per the reuse order; don't hand-roll field state.

## Accessibility and UX
- Use `button`/`a`/`input`, label icon buttons with `aria-label`, and keep focus visible.
- User-facing strings where the project keeps them (i18n or constants).

## Types
- Use shared server interfaces for API responses where available.
