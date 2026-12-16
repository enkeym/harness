---
name: tokensave-routing
description: "Choose TokenSave/RAGSave search and bounded reads for indexed files (`.tokensave/` or `.ragsave/rag.db`); without an index use local tools."
---

# Retrieval

Check root markers by read (`.tokensave/` graph, `.ragsave/rag.db` semantic);
glob/grep may miss ignored paths. Never open databases. No marker → native
search/read without discovery/status. Use TokenSave/RAGSave search and bounded
reads for indexed files, including known paths, docs and continuation; shell
is not an alternative. Local tools only for Git output, logs, external files
or a demonstrated limitation. Temporary diffs and unindexed snapshots use
native read/Git. Never duplicate an equivalent lookup.

## Exact callable paths

| Logical name | OpenCode execute | OpenCode direct |
| --- | --- | --- |
| tokensave_status | tools.tokensave.tokensave_status | tokensave_tokensave_status |
| tokensave_search | tools.tokensave.tokensave_search | tokensave_tokensave_search |
| tokensave_read | tools.tokensave.tokensave_read | tokensave_tokensave_read |
| rag_status | tools.ragsave.rag_status | ragsave_rag_status |
| rag_search | tools.ragsave.rag_search | ragsave_rag_search |

Discover exact schemas/paths (execute: search({ namespace }); otherwise direct
tools); no guessed aliases. Namespace: mcp/servers.json. tokensave_context uses
task; tokensave_search uses query; path_include/path_exclude are string arrays.
Load tokensave_more only for a named missing operation, never all; reuse schemas
and return only needed entries.

## Index and failures

- Before first graph query call tokensave_status({}) and verify project_root.
  Reuse status while server, target and relevant index inputs are unchanged.
  Omit graph_root/graph_branch for served project; use a verified initialized
  graph_root for another project (graph_branch requires graph_root).
  Same-project selector error → correct once without both.
- For RAG-only queries call rag_status, not tokensave_status. RAG is not a
  graph. If freshness is uncertain compare last_sync_at to HEAD commit time;
  stale_commits alone is insufficient. Verify graph represents target revision
  and worktree. Refresh only through authorized existing mechanisms; read-only
  reviewers report stale index, never sync/write. No automatic init.
- Schema error → refresh affected schema once, retry corrected payload once.
  Denied/absent tools or out-of-graph paths → authorized native route or
  request missing evidence. No repeated route or unrelated MCP substitute.
  Unknown tool does not prove missing index. Preserve error; use doctor for
  repeated failures within permissions. Missing optional tool does not disable
  others. Report limitation once, never restart the plan for diagnosis.

## Tool selection

| Question | Tool |
| --- | --- |
| Text/code/path/range | tokensave_search (literal: true) / tokensave_read |
| File name | tokensave_files or scoped search/tokensave_read |
| Unfamiliar structure | tokensave_context (include_code: false, small max_nodes) |
| Callers/dependencies | tokensave_callers / tokensave_callees / tokensave_impact |
| Concept in code/docs/config | rag_search (3–5 fragments; only_outside_tokensave: true for non-code) |
| Edit | Active patch/edit tool; schema-compatible TokenSave edits when useful |

## Structural impact

Group by changed behavior. With current graph query tokensave_callers and
tokensave_impact for each affected symbol/shared contract; reuse overlap.
Use tokensave_callees for changed dependencies, side effects or ordering.
Start new/non-symbol changes at existing entries/consumers; missing graph
node → native search. Verify source and follow indirect consumers until the
invariant stops propagating; include implicit links and runtime dispatch.
Stale/empty graph is not proof of no impact.

Choose available tools for named risks (also in delegated Explore):

| Risk | Tool |
| --- | --- |
| Multi-hop/recursive calls | call_chain, recursion |
| Ambiguous dispatch | ambiguous_calls, callers_for |
| API/interface changes | signature, type_hierarchy, implementations, module_api |
| File/field changes | file_dependents, imports, field_sites |
| Architectural boundaries | dependencies, dependency_depth, coupling, circular, dsm |
| Test gaps | test_map, test_risk, test_coverage |
| Removal/duplication | dead_code, unused_imports, similar, redundancy |
| Complex logic | complexity, hotspots |
| Security | unsafe_patterns |

For other risks discover matching read-only operations via tokensave_more.
Verify hits in source/tests; reuse unchanged evidence, refresh affected
boundaries after edits or trace natively. Never call tools just to cover the catalog.

## Bounded retrieval

- Start small: 30–80 relevant lines; expand for missing context only.
  Whole small file only for its contract, not serial slices of large files.
  Prefer format: "text", small limit, exact_total: false unless count needed;
  reuse seen_node_ids as exclude_node_ids.
- TokenSave read: file, mode: "lines", lines: "A-B"; offset/limit do not
  bound it. Use exact project-relative paths verified in current source or
  git ls-files/tokensave_files; historical paths belong to their revision.
  Missing canonical path → verify base/path, not mode. Resolve skill links
  from returned Base directory via client read.
- Reuse complete unchanged ranges; if_digest only when their full content
  is retained. Recover full_result with its named reader and exact marker path; never use an artifact reader for an ordinary file or directory.
  Do not slice serialized responses or truncate evidence: narrow requests
  and batch within limits; preserve real headers/line numbers.
- No hits → verify spelling/path natively, broaden once if needed, RAG for
  synonyms where relevant. Semantic proximity is not exact proof.
  Scope RAG by path, expand for named gaps only. Verify current source before
  editing; indexes may lag. Compact tool descriptions do not replace evidence.
