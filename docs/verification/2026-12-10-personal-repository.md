# 2026-12-10 — personal settings repository

Base: `bf95f2b2d9afb8473654113a81b73b7999955985`. Move personal dotfiles, VS Code settings and OpenCode providers/model seed out of harness into the private `~/personal` repository; harness keeps shared runtime only.

| Criterion | Live |
| --- | --- |
| `~/personal` installer links git/cli/costs/VS Code and is idempotent | PASS |
| Provider merge preserves comments and unrelated providers; foreign files and links are not overwritten; dangling links migrate | PASS |
| Model seed keeps current choices; env is never overwritten and stays 600 | PASS |
| Harness installer creates no `cli.json` or model state and preserves external `providers` | PASS |
| Live links point at `~/personal`; personal and harness `--check` pass without writes | PASS |
| Harness contains no personal dotfiles, provider fragment or env template | PASS |
| Personal repository pushed to private GitHub | PASS — `enkeym/personal`, private |
| VS Code reads linked settings/snippets after restart | PENDING |

Checks run:

```bash
cd ~/personal && node --test test/install.test.mjs
cd ~/personal && ./install.sh --check && ./install.sh && ./install.sh --check
cd /home/enkeym/harness && node --test --test-concurrency=1 \
  ai-hooks/test/test-opencode-install.mjs \
  ai-hooks/test/test-opencode-routing.mjs \
  ai-hooks/test/test-opencode-mcp.mjs \
  ai-hooks/test/test-opencode-model-default.mjs
cd /home/enkeym/harness && ./install.sh --check
```

Results: personal tests 7/7; live personal install is idempotent and both `--check` runs exit 0 without writing; harness focused tests 37/37; harness `install.sh --check` exits 0. Live symlinks verified for `~/.gitconfig`, `~/.gitignore_global`, `~/.gitconfig.local`, `~/.config/opencode/cli.json`, `~/.config/harness/opencode-costs.json`; Windows symlinks verified for `settings.json`, `keybindings.json` and `snippets`, including fresh recreation of `settings.json` and the `snippets` directory by the installer after removing them. The Windows profile match also uses `%USERNAME%` and fails explicitly if several profiles remain ambiguous. `readBundledConfig().providers` is `undefined`; the live `opencode.jsonc` still contains the merged DeepSeek/OpenAI providers outside the harness tree. No secret values were found in the personal repository; `npm audit --omit=dev` reports 0 vulnerabilities; `~/.config/harness/env` remains untracked and mode 600.

Reusable verification prompt: run the commands above on a clean checkout with an installed personal repository, then restart VS Code and confirm settings, keybindings and snippets load from `~/personal`. Confirm the personal GitHub repository is private and contains no env file.
