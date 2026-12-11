# Harness development

Shared skills, rules and MCP support the OpenCode client.
Client lifecycle hooks warm/sync existing RAG indexes. Search routing is guidance, not a blocking hook.
OpenCode `instructions` provide skill routing; agents still read applicable skills.
Installation: install.sh [--check] → bin/opencode-install.mjs; MCP registry: mcp/servers.json.
Keep instructions concise and load skill details only when relevant.
Run focused tests for runtime changes; run the full runtime suite only when explicitly required, per the [verification policy](skills/shared/review-pass.md#verification-policy).
Keep personal settings in the separate `~/personal` repository; do not add them back to harness.
For every authorized change via ChatGPT/mobile/GitHub or without installed
runtime, and for material Harness changes or explicit verification requests,
update one dated [verification record](docs/verification/README.md) before
committing: goal, context, changes, static evidence, PENDING live criteria,
scenarios and reusable verification prompt. Read only the relevant record;
no per-source-directory journal, managed-plan replacement or unrelated loading.
