---
name: css-styles
description: Load before adding, changing or reviewing UI styling in stylesheets, templates, component props, utility classes or themes. Skip nonvisual work.
---

# UI styling

- In each affected app, inspect its theme, UI kit, similar screens, and how parent layout, cascade and inheritance affect the target.
- Match the existing styling method. Reuse components, variants, utilities and mixins from the app or its installed UI library. Use existing theme tokens for themed values; flag missing tokens.
- Keep the delta local. Omit declarations supplied by parents or defaults; add variables, wrappers or overrides only when needed now.
- For mobile layouts, adapt in the same change. Reuse breakpoints and check wrapping, overflow, readability and touch controls in affected states at narrow and wide widths.
- Without a theme, use neutral defaults for local work. Ask once if an unspecified choice would set the app-wide visual direction.
