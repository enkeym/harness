# Agent Harness

I built Agent Harness for OpenCode to answer three questions during a change: where is this behavior defined, what else depends on it, and which checks prove it works? For recurring board tasks, [Tasker](#tasker-autopilot) can run the workflow in Docker.

**Node.js · Python · MCP · OpenCode · Docker**

## From a task to a review

Suppose a task asks for a change to a setting that appears in several services. A text search finds the setting name, but callers may use a different name and the deployment guide may describe it in plain language.

| Step | How the harness helps |
| --- | --- |
| Find the implementation | TokenSave follows symbols, callers and dependencies. [RAGSave](ragsave/) searches code and documentation by meaning. |
| Check the scope | [Skills](skills/) guide the agent through the relevant workflow. The [integration map](docs/links/INDEX.md) records relationships that a call graph can miss. |
| Verify the change | The agent connects acceptance criteria to check results and identifies gaps for the reviewer. |

[RAGSave](ragsave/README.md) combines full-text search with local embeddings. It can find a requirement in a guide or a configuration file even when the words differ from the symbol names in the code. Background hooks refresh existing indexes.

## Tasker autopilot

[Tasker](tasker/README.md) connects a Gantus board to a GitLab project. Each profile has its own Docker Compose environment and persistent home directory. You can run several profiles on one host.

1. **Pick up work.** By default, Tasker looks for cards assigned to you in the `todo` column. Narrow the queue to specific task keys or set priorities.
2. **Work in isolation.** A separate container receives the task requirements. The controller keeps its GitLab and Gantus credentials out of the worker environment.
3. **Review and publish.** Check session status and logs, pause work or retry a blocked task. Automatic publication requires independent external confirmation. Run `tasker doctor NAME` to check availability for a profile.

See the [setup guide](tasker/README.md) for credentials and resource requirements, and the [CLI reference](tasker/COMMANDS.md) for queue controls and recovery.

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
- For semantic search, install Python 3 with `venv` and SQLite extension support, then run `./install.sh --venv`. See [installation options](docs/installation.md) for CPU and GPU setup.

## Development

Check the MCP registry and run the focused tests for the integration map:

```sh
node bin/mcp-sync.mjs --check
node --test ai-hooks/test/test-impact-map.mjs ai-hooks/test/test-seed-impact-map.mjs
```

The full hooks suite is available with `node --test --test-concurrency=1 ai-hooks/test/test-*.mjs`. See [the optimization guide](skills/optimize/SKILL.md) for tracing tool usage and context costs.

## Uninstall

`./install.sh --uninstall` removes the integrations and keeps `.env`. Adding `--purge` also deletes `.env` and its backups.
