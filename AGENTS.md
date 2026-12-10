# Harness development

Shared skills, rules and MCP support the OpenCode client.
Client lifecycle hooks warm/sync existing RAG indexes. Search routing is guidance, not a blocking hook.
OpenCode `instructions` provide skill routing; agents still read applicable skills.
Installation: install.sh [--check] → bin/opencode-install.mjs; MCP registry: mcp/servers.json.
Keep instructions concise and load skill details only when relevant.
Run focused tests for runtime changes; run the full runtime suite only when explicitly required, per the [verification policy](skills/shared/review-pass.md#verification-policy).
Keep personal settings in the separate `~/personal` repository; do not add them back to harness.
For every authorized implementation change made through ChatGPT/mobile/GitHub
or another environment without the installed runtime, create or update the dated
verification record in this repository before committing. For material Harness
changes and explicit verification requests from other clients, use the same rule.
Follow [docs/verification/README.md](docs/verification/README.md). Include the goal,
minimal context, actual changes, static evidence, PENDING runtime criteria,
concrete scenarios and a reusable verification prompt. Read only the relevant
record; do not make a journal for each touched source directory or use it as an
active managed plan. Do not load it into unrelated application coding sessions.
