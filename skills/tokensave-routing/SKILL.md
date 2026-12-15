---
name: tokensave-routing
description: "Symbol discovery, dependencies/Impact and semantic retrieval via TokenSave/RAGSave; not exact lookup."
---

# Retrieval

Check only the relevant marker via native directory read (`.tokensave/` graph,
`.ragsave/` containing `rag.db` semantic); glob/grep may miss ignored paths.
Never read DB contents. No marker → native tools without discovery/status.
Temporary diffs and unindexed snapshots use native read/Git, not another
revision's index. Follow core for exact lookup; prefer indexed retrieval for
unresolved structural or semantic questions. Never duplicate a lookup for MCP.

## Callable paths

Use the active catalog's exact tool name and schema. In Code Mode, call
`tools.tokensave.<tokensave_* name>` or `tools.ragsave.<rag_* name>`;
e.g. `tools.tokensave.tokensave_callers`, `tools.ragsave.rag_search`.
Direct tools use the server prefix (e.g. `tokensave_tokensave_callers`).
Discover a named missing operation using the catalog's search and namespace;
reuse known schemas. Do not guess aliases or list the entire catalog.
Namespace source: mcp/servers.json. tokensave_context uses task;
tokensave_search uses query; path_include/path_exclude are string arrays.
Use tokensave_more only for a named missing operation.

## Index and failures

- Before first graph query call tokensave_status({}) and verify project_root.
  Omit graph_root/graph_branch for served project; use a verified initialized
  graph_root for another project (graph_branch requires graph_root).
  Same-project selector error → correct once without both. Verify revision and
  worktree; compare last_sync_at to HEAD commit time if uncertain. stale_commits
  alone is insufficient.
- Before first semantic query call rag_status; verify project, indexed and
  freshness via autosync, sync_health, sync_in_progress and last_sync.at.
  No graph or tokensave_status required. Unconfirmed freshness is not proof
  of absence; verify current source and use native fallback for gaps.
- Reuse each status while its server, target and relevant inputs are unchanged.
  Refresh only through authorized mechanisms; read-only reviewers never
  sync/write. No automatic init.
- Schema error → refresh affected schema once, retry corrected payload once.
  Unknown callable → discover exact path once; absent, denied or out of scope
  → authorized native route or request missing evidence. No repeated route.
  Unknown tool does not prove missing index; other available tools stay usable.
  Preserve error; use doctor for repeated failures. Report once, do not restart.

## Tool selection

| Question | Tool |
| --- | --- |
| Unknown symbol/definition | tokensave_search / tokensave_body |
| Source around hit | Bounded native read or tokensave_read when its range/digest helps |
| Unfamiliar structure | tokensave_context (include_code: false, small max_nodes) |
| Callers/dependencies | tokensave_callers / tokensave_callees / tokensave_impact |
| Concept in code/docs/config | rag_search (3–5 fragments; only_outside_tokensave: true only for outside-graph coverage) |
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
  Scope RAG by path, expand for named gaps only. Compact tool descriptions do
  not replace evidence.
