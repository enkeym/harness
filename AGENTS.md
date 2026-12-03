# Harness development

Shared skills, rules and MCP support the OpenCode client.
Client lifecycle hooks warm/sync existing RAG indexes. Search routing is guidance, not a blocking hook.
OpenCode `instructions` provide skill routing; agents still read applicable skills.
Installation: install.sh [--check] → bin/opencode-install.mjs; MCP registry: mcp/servers.json.
Keep instructions concise and load skill details only when relevant.
Run focused tests for runtime changes. If the full runtime suite is explicitly required, run `node --test --test-concurrency=1 ai-hooks/test/test-*.mjs` according to the shared verification rules in `rules/core.md`.
Keep user changes in vscode/ intact.
