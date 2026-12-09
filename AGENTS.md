# Harness development

Shared skills, rules and MCP support the OpenCode client.
Client lifecycle hooks warm/sync existing RAG indexes. Search routing is guidance, not a blocking hook.
OpenCode `instructions` provide skill routing; agents still read applicable skills.
Installation: install.sh [--check] → bin/opencode-install.mjs; MCP registry: mcp/servers.json.
Keep instructions concise and load skill details only when relevant.
Run focused tests for runtime changes; run the full runtime suite only when explicitly required, per `rules/core.md`.
Keep user changes in vscode/ intact.
For material Harness behavior changes or an explicit verification request, follow
[docs/verification/README.md](docs/verification/README.md). Read and update only the
relevant dated record (create one if missing). Do not use the journal as an active
managed plan or load it into unrelated application coding sessions.
