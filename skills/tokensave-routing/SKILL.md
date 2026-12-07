---
name: tokensave-routing
description: "Choose tokensave/ragsave searches and small line-range reads for code navigation in a project with an initialized index (`.tokensave/` or `.ragsave/rag.db`); handle broken indexes or tools. Load only in that case and when the task needs code navigation. Without an index, skip this skill and use local tools; not for routine edits or one known file."
---

# Search and read only what is needed

Check for an index marker before any MCP call. If the project root has neither
`.tokensave/` nor `.ragsave/rag.db`, this skill does not apply: use the client's
local search and read tools without MCP discovery or `tokensave_status`, and do
not report a failed call that was never made.

For indexed files, MCP search/read is required; a shell read is not an
alternative just because the path is already known. Git diffs and other
revisions, command output/logs and files outside the index use local tools.
Discover the tool schema before calling it through the active client's MCP
interface. Use its discovered callable name and arguments; do not assume that
server display labels and client callable names are interchangeable.
Before calling, check required fields and JSON types against that exact schema;
examples and retained plans do not override it. `tokensave_context` uses `task`,
whereas `tokensave_search` uses `query`; `path_include` and `path_exclude` are
arrays of strings, including for one path. Do not silently invent aliases.

## Exact callable paths

Names in this skill such as `tokensave_read` and `rag_search` are logical names,
not callable paths. Use the qualified name exactly:

| Logical name | OpenCode `execute` | OpenCode direct tool |
| --- | --- | --- |
| `tokensave_status` | `tools.tokensave.tokensave_status` | `tokensave_tokensave_status` |
| `tokensave_search` | `tools.tokensave.tokensave_search` | `tokensave_tokensave_search` |
| `tokensave_read` | `tools.tokensave.tokensave_read` | `tokensave_tokensave_read` |
| `rag_status` | `tools.ragsave.rag_status` | `ragsave_rag_status` |
| `rag_search` | `tools.ragsave.rag_search` | `ragsave_rag_search` |

The segment after `tools` is the MCP server name from `mcp/servers.json`
(`tokensave`, `ragsave`); it is never the tool name alone. `tools.rag_search`,
`tools.tokensave_read` and `tools.tokensave.status` do not exist. If a path is
missing from this table, run `search({ namespace })` in `execute` and copy the
returned `path` verbatim; never build a path by joining `tools.` with a bare
tool name. A failed path reported as `Unknown tool` is an argument error, not a
missing index: fix the path, do not fall back to shell reads.

On an argument/schema error, refresh only the affected tool's schema and make
one corrected retry. If it still fails, preserve the error and diagnose that
boundary with doctor; do not repeat the same payload, restart the plan or ask
for a new dialogue as a substitute for diagnosis.

| Question | Tool |
| --- | --- |
| Known symbol or exact code text | TokenSave `tokensave_search`, scoped with `path_include`; text uses `literal: true` |
| File by name | TokenSave `tokensave_files` when exposed; otherwise scoped search or `tokensave_read` on a known path |
| Source around a search hit | TokenSave `tokensave_read` with `file`, `mode: "lines"`, `lines: "A-B"` |
| Unfamiliar structure | TokenSave `tokensave_context`, scoped, `include_code: false`, small `max_nodes` |
| Callers and dependencies | TokenSave `tokensave_callers`, `tokensave_callees`, `tokensave_impact` |
| Concept, docs, config, CI | RAGSave `rag_search`, small `limit`; `only_outside_tokensave: true` for non-code |
| Changes | The active client's patch/edit tool; tokensave replacement tools when their schema fits |

- Start with a few search hits and read about 30–80 lines around the relevant
  one. Expand only when the needed context crosses that range. Do not scan a
  file in successive slices just to reconstruct its full contents.
- Use `format: "text"` where supported. Before adding a read to a batch, check
  whether the complete range is already in context and the file is unchanged.
  If so, reuse those lines. If you need to verify the range, pass its
  `if_digest` only while you still have the complete result. Read a whole
  small file when its full contract is needed; avoid large `full`, `map`,
  `signatures` or whole-symbol bodies.
- For TokenSave ranges use `mode: "lines", lines: "A-B"`; unsupported
  `offset`/`limit` arguments do not bound a read. Never truncate a
  serialized tool response with `.slice()`: narrow the query before calling it
  and return complete selected content, preserving its header and real line
  numbers. Batch reads only if their combined output is likely to fit. When
  the tool returns a `full_result` marker, use its artifact reader for the
  missing fragment before reissuing the same source read. Reread the source
  if it changed or the saved result cannot supply the needed lines.
- For each indexed read, including in a batch, use the exact path relative to
  the selected project, confirmed in the worktree the index serves.
  Reuse paths from current source or a current Git inventory (`git ls-files`).
  Paths in historical `git show` or `git diff` output belong to the revisions
  shown. Use `git show <rev>:<path>` for historical content. For a worktree
  read, resolve historical paths, filenames, symbols and abbreviated paths
  with `tokensave_files` or scoped search.
  Resolve skill links from the Base directory returned by `skill`; use the
  client's read tool for external skill references. `cannot canonicalize ...
  No such file or directory` means the supplied path could not be resolved.
  Check the base or locate the real path; changing read mode does not fix it.
- Exact-text lookup: a small `limit` and `exact_total: false` when counting
  every match is unnecessary. Increase limits only to answer a specific gap.
- Extra commands may be discoverable through `tokensave_more`; obtain their
  schema first. Do not assume `signature`, `affected`, `similar` or symbol
  editing commands are already exposed.
- Reuse `seen_node_ids` as `exclude_node_ids` for repeated context calls.
- For the project already served by this MCP server, omit `graph_root` and
  `graph_branch`, even if its absolute path is known.
  Use `graph_root` only for another initialized project; `graph_branch`
  requires it. If an error says `graph_root selects the same project already
  served`, retry once without both selectors; this is an argument error,
  not a missing index or permission to fall back to shell reads.
- At the first project lookup, confirm the served `project_root` with
  `tokensave_status`; reuse that result until the server or target changes.
  If the requested path belongs to another project, select its verified,
  initialized root through `graph_root`. Do not guess the root or interpret
  empty results from the wrong project as missing code or a broken index.
- No index, unavailable/broken MCP, a file explicitly reported unscanned or
  excluded by the project's index configuration →
  state the failing call or coverage evidence and affected paths once, then
  use `rg` and bounded shell reads for that scope. An empty query alone does
  not authorize shell-reading an indexed file: try `tokensave_read` on its
  known path, or locate it through scoped search/`files` when exposed.
  Missing one optional tool does not disable the others. Config paths outside
  the index use local tools. A handoff or simple task does not waive routing;
  built-in read/grep/glob and shell scripts obey the same fallback conditions.
  Refresh existing indexes autonomously when stale or after changing coverage.
  Initial indexing is the user's choice; do not run `init` automatically.
- No hits → broaden the query once and use RAG for synonyms; do not repeat
  the same empty call. Use `rg` only under the evidenced fallback conditions
  above. RAG proximity is not proof of an exact match.
- Start RAG with 3–5 fragments and a path scope when known; expand only for
  missing evidence. Reuse fragments already read. A fresh index still may lag
  behind an edit: verify exact code in the working tree before changing it.
- Load extra tool areas only for a concrete operation, never `all` for a
  routine lookup. Keep a stable tool/instruction prefix where possible;
  discover schemas once and avoid reloading unchanged rules mid-task.
- Harness compacts tool descriptions at the MCP boundary; this does not
  replace mandatory indexed search/read. Tool results remain complete.
  Do not print whole discovery entries just to obtain one schema: select
  the requested tool once, and reuse already retrieved source ranges.
