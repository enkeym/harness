# Harness development

Shared skills, rules and MCP support the OpenCode client.
Client lifecycle hooks warm/sync existing RAG indexes. Search routing is guidance, not a blocking hook.
SessionStart/UserPromptSubmit inject shared skill routing; agents still read applicable skills.
Installation: install.sh [--check] → bin/opencode-install.mjs; MCP registry: mcp/servers.json.
Keep instructions concise and load skill details only when relevant.
Run node --test --test-concurrency=8 ai-hooks/test/test-*.mjs after runtime changes; use --test-concurrency=1 as the reference when isolating a failure.
Keep user changes in vscode/ intact.
