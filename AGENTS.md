# Harness development

Shared skills, rules and MCP support the OpenCode client.
Client lifecycle hooks warm/sync existing RAG indexes. Search routing is guidance, not a blocking hook.
OpenCode `instructions` provide skill routing; agents still read applicable skills.
Installation: install.sh [--check] → bin/opencode-install.mjs; MCP registry: mcp/servers.json.
Keep instructions concise and load skill details only when relevant.
Run focused tests for runtime changes; run the full runtime suite only when explicitly required, per the [verification policy](skills/shared/review-pass.md#verification-policy).
Keep personal settings in the separate `~/personal` repository; do not add them back to harness.
