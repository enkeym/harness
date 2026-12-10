---
name: tokensave-routing
description: "Indexed structural/semantic retrieval and regression impact via TokenSave/RAGSave; not exact lookup."
---

# Retrieval

Check index markers in the selected snapshot before MCP: read `.tokensave/` for
graph or `.ragsave/rag.db` for semantic retrieval at the project root. Glob/grep
can miss ignored directories; do not open the database files. Temporary diffs
and unindexed Git snapshots use native read, not MCP path traversal or another
revision's graph. No relevant marker → native search/read without
discovery/status.
Use native bounded grep/glob/read for exact text, paths, known ranges and
current source; Git tools for historical revisions/diffs. Do not duplicate a lookup merely to use MCP.

## Exact callable paths

| Logical name | OpenCode execute | OpenCode direct |
| --- | --- | --- |
| tokensave_status | tools.tokensave.tokensave_status | tokensave_tokensave_status |
| tokensave_search | tools.tokensave.tokensave_search | tokensave_tokensave_search |
| tokensave_read | tools.tokensave.tokensave_read | tokensave_tokensave_read |
| rag_status | tools.ragsave.rag_status | ragsave_rag_status |
| rag_search | tools.ragsave.rag_search | ragsave_rag_search |

Discover actual schemas and qualified paths via the active interface
(execute: search({ namespace }); otherwise exposed direct tools). Never
invent aliases; server namespace comes from mcp/servers.json. tokensave_context uses task; tokensave_search uses query; path_include/path_exclude are string arrays.
Load optional areas via tokensave_more only for a concrete missing operation,
never all. Reuse schemas; return only needed discovery entries.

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
  Denied/absent tools or paths outside the graph → change to an authorized native route or request missing evidence; never retry the same route or substitute an unrelated MCP tool. Unknown tool does not
  prove missing index. Preserve actual error, use doctor for repeated failures
  within permissions; resolve risk by native fallback. Missing optional tool
  does not disable others. Report concrete limitation once; never restart the
  plan as substitute for diagnosis.

## Tool selection

| Question | Tool |
| --- | --- |
| Symbol identity/body | tokensave_search / tokensave_body |
| Source around hit | Bounded native read or tokensave_read when its range/digest helps |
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

Select an available optional tool for a named gap:

| Risk | Tool |
| --- | --- |
| Multi-hop behavior | call_chain |
| Ambiguous dispatch | ambiguous_calls |
| Interface/inheritance | signature, type_hierarchy |
| Test gaps | test_map, test_risk, test_coverage |
| Duplicate implementation | similar |
| Unsafe pattern/security | unsafe_patterns |

Verify hits in source/tests. Reuse unchanged graph evidence; refresh affected
boundaries after edits, or trace them natively if refresh unavailable.

## Bounded retrieval

- Start small: 30–80 relevant lines; expand for missing context only.
  Whole small file when its contract requires it, not serial slices of large
  files. Prefer format: "text", small limit, exact_total: false when count
  unnecessary; reuse seen_node_ids as exclude_node_ids.
- TokenSave read: file, mode: "lines", lines: "A-B"; offset/limit do not
  bound it. Use exact project-relative paths verified in current source or
  git ls-files/tokensave_files; historical paths belong to their revision.
  Missing canonical path → verify base/path, not read mode. Skill links
  resolve from returned Base directory via client read.
- Reuse complete unchanged ranges; if_digest only when their full content
  is retained. Recover full_result with its named reader and exact marker path; never use an artifact reader for an ordinary file or directory.
  Do not slice serialized responses or truncate evidence: narrow requests
  and batch within limits; preserve real headers/line numbers.
- No hits → verify spelling/path natively, broaden once if needed, RAG for
  synonyms where relevant. Semantic proximity is not exact proof.
  Scope RAG by path, expand for named gaps only. Verify current source before
  editing; indexes may lag. Compact tool descriptions do not replace evidence.
