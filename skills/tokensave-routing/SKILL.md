---
name: tokensave-routing
description: "Route indexed structural and semantic retrieval, dependency impact and regression analysis through TokenSave/RAGSave. Load for graph or semantic questions with an existing `.tokensave/` or `.ragsave/rag.db` index; not for ordinary exact search or line reads. Handle unavailable or stale indexes."
---

# Search and read only what is needed

Check for the relevant index marker before any TokenSave/RAGSave call. If the project root has neither
`.tokensave/` nor `.ragsave/rag.db`, this skill does not apply: use the client's
local search and read tools without MCP discovery or `tokensave_status`, and do
not report a failed call that was never made.

Use bounded native grep/glob/read for exact text, paths and current source,
even for indexed files. Use TokenSave for structural questions and RAGSave
for semantic retrieval. Git diffs, other revisions and logs use local tools.
Do not perform a second equivalent lookup solely to use MCP.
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
missing from this table, discover the exact callable and schema using the
active interface. With `execute` permission, use `search({ namespace })` and
copy the returned `path` verbatim. Explore without `execute` uses exposed
read-only direct MCP tools and their schemas. If experimental Code Mode is
exposed, use it for discovery, permitted read-only calls and in-memory
aggregation only; never raw fetch, shell or mutation. If a necessary tool is
not exposed or permission is denied, do not retry that route. Trace the risk
using scoped native search; request only missing evidence from the coordinator.
An `Unknown tool` error is not proof of a missing index: distinguish an
incorrect name from an unavailable tool or denied permission.

On an argument/schema error, refresh only the affected tool's schema and make
one corrected retry with a changed valid payload. Permission denied and absent
catalog entries are not schema errors and must not trigger that retry. If it still fails, preserve the error and diagnose that
boundary with doctor within the current profile's permissions. Then use the
bounded fallback for the unresolved question; do not repeat the same payload,
restart the plan or request a new dialogue as a substitute for diagnosis.

| Question | Tool |
| --- | --- |
| Exact text, regex, path or known line range | Native grep/glob/read, scoped and bounded |
| Symbol identity, definition or complete body | TokenSave `tokensave_search` or `tokensave_body` when structure is needed |
| Source around a structural hit | Bounded native read or `tokensave_read` with `file`, `mode: "lines"`, `lines: "A-B"` if its range/digest is useful |
| Unfamiliar structure | TokenSave `tokensave_context`, scoped, `include_code: false`, small `max_nodes` |
| Callers and dependencies | TokenSave `tokensave_callers`, `tokensave_callees`, `tokensave_impact` |
| Unknown concept or semantic match in code/docs/config | RAGSave `rag_search`, small `limit`; `only_outside_tokensave: true` for non-code |
| Changes | The active client's patch/edit tool; tokensave replacement tools when their schema fits |

## Structural impact

For the Impact step in `review-standards`, identify the changed symbol or
contract from current source. Group symbols by changed behavior and reuse
existing verified graph results before issuing more calls. With a current
TokenSave graph, query
`tokensave_callers` and `tokensave_impact` for each affected symbol or shared
contract (reuse overlapping results). Use `tokensave_callees` when dependencies,
side effects or execution order can change. Verify the relevant source paths
and follow indirect consumers until the changed invariant no longer propagates.
For new or non-symbol changes, start at the existing entry point or consumer;
if no graph node exists, use scoped source search. Check implicit links even
when graph results are empty. Use native source evidence for runtime links
and unresolved dispatch. A graph for a different revision or stale worktree
cannot confirm current callers; never use it as evidence of absent impact.

Select optional tools only for a named evidence gap, after discovering their
actual schema and availability:

| Risk | Targeted structural tool |
| --- | --- |
| Cross-module or multi-hop behavior | `call_chain` |
| Ambiguous dispatch or same-name methods | `ambiguous_calls` |
| Signature, inheritance or interface change | `signature`, `type_hierarchy` |
| Missing related tests or uncertain coverage | `test_map`, `test_risk`, `test_coverage` |
| Potential duplicated implementation | `similar` |
| Named unsafe-pattern or security risk | `unsafe_patterns` |

Use only the tool needed to resolve the gap; discover optional areas through
`tokensave_more` when available. Verify results in source and actual tests;
an absent graph edge or test-map entry is not proof of absence. If the graph
or a specific operation is unavailable, record the concrete limitation and
use scoped native search to trace the same risk. RAG-only indexes do not
provide a TokenSave call graph. Reuse findings while the relevant source,
contracts and graph inputs are unchanged; do not repeat the whole pass after
a local edit, but recheck changed boundaries and newly affected consumers.

## Bounded retrieval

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
- For each TokenSave read, including in a batch, use the exact path relative to
  the selected project, confirmed in the worktree the index serves.
  Reuse paths from current source or a current Git inventory (`git ls-files`).
  Paths in historical `git show` or `git diff` output belong to the revisions
  shown. Use `git show <rev>:<path>` for historical content. For a worktree
  read, resolve historical paths, filenames, symbols and abbreviated paths
  with scoped local search or `tokensave_files` when exposed.
  Resolve skill links from the Base directory returned by `skill`; use the
  client's read tool for external skill references. `cannot canonicalize ...
  No such file or directory` means the supplied path could not be resolved.
  Check the base or locate the real path; changing read mode does not fix it.
- When using TokenSave search: a small `limit` and `exact_total: false` when counting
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
- Before the first TokenSave query, confirm the served `project_root` with
  `tokensave_status`; reuse that result while server, target and relevant
  index/worktree inputs remain unchanged. After edits, verify changed source
  directly and refresh/recheck graph evidence only where affected. If refresh
  is unavailable, trace the same boundary with bounded native search.
  If the requested path belongs to another project, select its verified,
  initialized root through `graph_root`. Do not guess the root or interpret
  empty results from the wrong project as missing code or a broken index.
- For a RAG-only query, verify the RAG index with `rag_status`; do not call
  TokenSave solely because `.ragsave/rag.db` exists.
- For graph or semantic queries, state the failed call or coverage limitation
  once and use scoped native search when MCP cannot answer the question.
  Missing one optional tool does not disable the others. Refresh existing
  indexes when stale or after changing coverage using an authorized existing
  mechanism; read-only reviewers report missing freshness to the coordinator
  instead of running sync or writing index data themselves. Initial indexing
  is the user's choice; do not run `init` automatically.
- No hits → verify the exact spelling/path with native search, broaden the
  query once if needed, and use RAG for synonyms only when relevant. Do not
  repeat the same empty call. RAG proximity is not proof of an exact match.
- Start RAG with 3–5 fragments and a path scope when known; expand only for
  missing evidence. Reuse fragments already read. A fresh index still may lag
  behind an edit: verify exact code in the working tree before changing it.
- Load extra tool areas only for a concrete operation, never `all` for a
  routine lookup. Keep a stable tool/instruction prefix where possible;
  discover schemas once and avoid reloading unchanged rules mid-task.
- Harness compacts tool descriptions at the MCP boundary; this does not
  replace the structural impact procedure. Recover bounded result artifacts
  when the missing portion is necessary; a truncated result is not coverage.
  Do not print whole discovery entries just to obtain one schema: select
  the requested tool once, and reuse already retrieved source ranges.
