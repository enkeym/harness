# Agent Harness

I use Agent Harness to automate development tasks in OpenCode. It helps a coding agent find the right files, track requirements and show a reviewer which checks passed. The optional [Tasker](tasker/README.md) service connects a Gantus board to GitLab merge requests.

**Node.js · Python · MCP · OpenCode · Docker**

## From a task to a review

Suppose a task asks for a change to a setting that appears in several services. A text search finds the setting name, but callers may use a different name and the deployment guide may describe it in plain language.

| Step | How the harness helps |
| --- | --- |
| Find the implementation | TokenSave follows symbols, callers and dependencies. [RAGSave](ragsave/) searches code and documentation by meaning. |
| Check the scope | [Skills](skills/) guide the agent through the relevant workflow. The [integration map](docs/links/INDEX.md) records relationships that a call graph can miss. |
| Verify the change | The agent connects acceptance criteria to check results and identifies gaps for the reviewer. |
| Automate repeat work | Tasker runs OpenCode in Docker with a separate environment for each profile. It can pick up tasks and work with merge requests. |

## Install

Use Linux, WSL or macOS with OpenCode, `tokensave` and Node.js 22.13+, 23.4+ or 24+. Review the [installer](install.sh) and [MCP registry](mcp/servers.json) before changing your client configuration.

```sh
git clone https://github.com/enkeym/harness.git ~/harness
cd ~/harness
./install.sh
./install.sh --check
```

The installer registers MCP servers and connects the skills, instructions and hooks. It backs up replaced files and preserves unrelated MCP servers, skills and provider settings. OpenCode controls permissions, approvals and sandboxing. A custom `OPENCODE_CONFIG_DIR` is supported.

- Keep local credentials in `~/harness/.env`. See [the template](.env.example) for variable names.
- Run `./install.sh --venv` to prepare the Python environment for semantic search. Background hooks refresh existing indexes.
- For autonomous runs, follow the [Tasker setup guide](tasker/README.md). Use trusted projects and credentials scoped to the target project.

## Development

Check the MCP registry and run the focused tests for the integration map:

```sh
node bin/mcp-sync.mjs --check
node --test ai-hooks/test/test-impact-map.mjs ai-hooks/test/test-seed-impact-map.mjs
```

The full hooks suite is available with `node --test --test-concurrency=1 ai-hooks/test/test-*.mjs`. See [the optimization guide](skills/optimize/SKILL.md) for tracing tool usage and context costs.

## Uninstall

`./install.sh --uninstall` removes the integrations and keeps `.env`. Adding `--purge` also deletes `.env` and its backups.
