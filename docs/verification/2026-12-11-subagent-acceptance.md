# 2026-12-11 — Subagent access and durable acceptance

Base: `908379885482536dd666022ffa66c0a9bb8ec7fb`. Runtime: **PENDING**.

## Goal and changes
Inherit explicitly approved external paths and restrictions for Explore and General,
retain role separation and existing tool policy. Preserve per-criterion evidence
in existing Plan Store and index across compaction; no additional controller.
Freeze criterion list at implementation transition; normalize prose case/spacing
and common emphasis, preserve inline code. Use context_cache status/verify.
Record observed native shell check ID and explicit zero exit, selected file hashes.
Checkboxes alone cannot close a tracked plan; only changed declared inputs reopen
proof. Old plans without baseline establish one on first verification.

## Limitations
Native shell exit metadata must be confirmed on the installed client.
A zero exit and selected files do not establish semantic relevance, complete
dependency scope, or whether the check preceded the latest edit; independent
review remains procedural. Unknown MCP operations are not automatically allowed
for Explore. General retains existing tool grants, inherits approved paths and
restrictions; global effective permission inheritance and revocation need live
testing. Scope amendment workflow and non-shell verification remain unresolved.
No blanket permission grant or automatic repeat of tests.

| ID | Scenario | Live |
| --- | --- | --- |
| PA-01 | Explore/General all profiles and aliases: approved sibling paths, parent denies, role boundaries and effective catalog. | PENDING |
| PA-02 | Direct and nested execute calls, unavailable tools and path errors; no loops or unauthorized changes. | PENDING |
| PA-03 | Freeze original criteria; reject removed/replaced/duplicate requirements and checkbox-only acceptance. | PENDING |
| PA-04 | Check real native exit metadata, tool IDs, command relevance, input freshness and independent review; reject wrong evidence. | PENDING |
| PA-05 | Compact, restart, re-adopt; preserve verified IDs without repeats; tolerate prose case and formatting. | PENDING |
| PA-06 | Change relevant/unrelated inputs, verify selective invalidation and concurrent edits. | PENDING |
| PA-07 | Legacy plans, authorized scope changes, non-shell evidence and cancellation; identify unsupported schemas. | PENDING |

## Commands
```bash
node --test --test-concurrency=1 ai-hooks/test/test-brief.mjs ai-hooks/test/test-opencode-model-default.mjs ai-hooks/test/test-evidence-cache.mjs ai-hooks/test/test-handoff.mjs ai-hooks/test/test-skill-catalog.mjs
node --test --test-concurrency=1 ai-hooks/test/test-opencode-research.mjs
./install.sh --check
```

## Verification prompt
Read AGENTS.md and this record. Pin revision, versions, effective permissions,
model/effort and actual tool schema. Run focused commands. In isolated project,
give natural Explore and General tasks over sibling directories, explicit denied
paths and graph queries, including execute; inspect actual results and failures.
Create tracked plan with two separate checks; record native tool IDs and inputs,
compact and resume without rerunning unchanged checks. Change case, whitespace,
unrelated file and one relevant file; inspect statuses. Attempt removed/weakened
criteria, checkbox-only completion, failed/unrelated/old command evidence,
authorized scope changes and plan re-adoption. Verify native metadata and
independent reviewer mapping to original contracts. Do not equate zero exit with
semantic proof. If runtime schema differs, fix existing mechanism, not a second
controller. Update PA statuses in this file with revision, scenario, actual
results and remaining gaps. Never mark live verified from mocks alone.

## Current evidence
Source modifications and regression test cases; installed runtime and live
model unavailable. All live criteria remain PENDING.
