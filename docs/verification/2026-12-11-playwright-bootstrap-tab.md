# 2026-12-11 — Playwright bootstrap tab reuse

Base: `f1c97df34379320a1403881b9cfaabd30348fb8e`. Stop the first agent navigation from leaving an extra `about:blank` tab in Playwright extension mode.

| Criterion | Live |
| --- | --- |
| First `browser_navigate` reuses the bootstrap tab; exactly one target tab remains | PASS — real Chrome |
| First `browser_tabs` with `action: "new"` and an HTTP(S) URL navigates the bootstrap tab; no extra tab | PASS — real Chrome |
| Later `new` with URL still creates an additional tab | PASS — proxy test |
| `list`, rejected `new`, `select`, explicit `new` and unknown-target navigations keep the state correct | PASS — proxy tests |
| A failed first navigation does not arm the shortcut; the next URL still reuses the bootstrap tab | PASS — proxy test |
| Backend restart re-arms the shortcut after a successful navigation; parallel proxy processes keep separate state | PASS — proxy tests |
| Schema and `mcp/servers.md` describe the reuse instead of recommending a first new tab | PASS — schema test and docs |
| An already running OpenCode session picks up the symlinked proxy change | PENDING — restart the session/backend |

Checks run:

```bash
cd /home/enkeym/harness && node --test ai-hooks/test/test-mcp-proxy.mjs
cd /home/enkeym/harness && node --test \
  ai-hooks/test/test-playwright-env.mjs \
  ai-hooks/test/test-mcp-serve.mjs \
  ai-hooks/test/test-opencode-mcp.mjs
# Red checks, each restored unchanged afterwards:
# 1. translation disabled -> first-new-tab and rejected-new-tab tests failed
# 2. restart reset removed -> restart test failed
# 3. dispatch-time arming restored -> failed-navigation test failed
set -a; . ~/.config/harness/env; set +a
node /tmp/opencode/verify-playwright2.mjs
node /tmp/opencode/verify-playwright3.mjs
```

Results: focused suite 54/54; adjacent Playwright environment, MCP serve and catalog tests 10/10. Each Red check failed its targeted tests while the corresponding protection was removed. The shortcut applies only to HTTP(S) URLs and arms only after a successful response. With the pinned `@playwright/mcp@0.0.83 --extension` and the installed Chrome extension, a first `browser_navigate` left one tab, `[Harness target](http://127.0.0.1:47832/target)`, and no `about:blank`; a first `browser_tabs action "new"` with that URL executed `page.goto(...)`, left the same single target tab, and the local server received `GET /target`. No new rules, hooks, validators or permissions were added.

Reusable verification prompt: start the proxy with `--playwright-compat --catalog mcp/playwright-tools.json` and the pinned extension backend, with `PLAYWRIGHT_MCP_EXTENSION_TOKEN` loaded. On a fresh backend, open a local HTTP target once with `browser_navigate` and once with `browser_tabs {action:"new", url}`; after each, `browser_tabs {action:"list"}` must show exactly one tab containing the target and no `about:blank` or `chrome-extension://` tab. Then call `browser_tabs {action:"new", url}` again and confirm it creates a second tab.
