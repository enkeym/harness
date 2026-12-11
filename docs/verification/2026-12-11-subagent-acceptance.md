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

## Follow-up — unified lifecycle (2026-12-11)

Base: 285af7d. Goal: one evidence contract for ordinary Build/Ask, managed
brief, independent review and children; preserve current Gantus/report format.
No implicit plan for routine work or questions. The coordinator records native
evidence in existing plugin storage; plans project the same receipts by
normalized criterion, not duplicate them. Matching unchanged evidence survives
transition to planning/implementation, compaction and re-adoption in the same
session. Children return tool references and read recorded IDs; they do not
write coordinator receipts. Compaction preserves a pointer even without source
ranges; selection clearing leaves proofs intact. Check hashes at explicit
status/completion, once per distinct input per call, not every model context
update. Native command receipts check explicit exit, interval, cwd, current
source fingerprints and observation ID. Source inspection requires exact
observed lines; tracked acceptance remains OBSERVED, not behavior proof.
Static-only tracked plans need a native structural check. Failed checks are
FAILED. Legacy receipts lacking reliable observation intervals need revalidation.
Review/Gantus retain inventory and output, using shared verification policy.
Semantic coverage, exact dependency selection and independent review still
require coordinator reconciliation; zero exit does not guarantee relevance.
Unsupported native shapes, pinned snapshots outside the project, nested
execute outcomes without native evidence, authorized scope amendment and full
effective permission inheritance remain pending. Newly injected parent
approvals are removed on the next child prompt when revoked; older approvals
without provenance and mid-turn revocation require runtime verification.

| ID | Scenario | Live |
| --- | --- | --- |
| LC-01 | Ordinary question/no-op never creates a brief; small fix and review use shared evidence without implicit plan or extra full suite. | PENDING |
| LC-02 | Expanded request transitions to brief; matching prior evidence retained without rerun; new/changed criteria remain pending. | PENDING |
| LC-03 | Child references accepted only in same session family/location; child cannot write coordinator receipts; explicit denies preserved and revoked approvals disappear on continuation. | PENDING |
| LC-04 | Compaction/manual handoff with/without plan and cached ranges; re-adopt; no repeated hashes per model step or repeated tests on unchanged inputs. | PENDING |
| LC-05 | Real native shell/read metadata; reject stale/foreign/missing/wrapper-only observations; failed check and bare inspection cannot close behavioral acceptance. | PENDING |
| LC-06 | Concurrent registration, new user task, source clearing, cancellation, session deletion/location changes; no lost receipts or cross-project reuse. | PENDING |
| LC-07 | Existing full review/Gantus task coverage and report remain unchanged; findings/gaps and actual checks reconciled using shared evidence. | PENDING |

### Verification prompt
Read this record and AGENTS.md. Run existing PA commands on published revision;
pin client/catalog, permissions, model/effort and project revision. Ask a routine
question, make a small fix without plan, then expand request until managed brief
is justified. Record actual check IDs before transition; verify identical
criteria reuse receipts and new criteria stay pending. Exercise compaction
with/without ranges, manual handoff, re-adoption, Explore/General results,
permission revocation, failed/stale checks, case-only changes, unrelated/related
inputs and parallel registrations. Verify actual native timestamps and exit
metadata. Review the same change through /review and Gantus with existing
report format; reconcile scope and findings against actual native evidence.
Keep raw logs local. Do not force plans or repeat unchanged checks. Record
exact scenario/results for each PA/LC ID. Unsupported cases stay PENDING
or BLOCKED. Fix proven defects in existing mechanisms, no new controllers.
No installed OpenCode or live model available in connector-only environment.

### Static follow-up results

11 isolated checks of extracted production JavaScript passed with mocked
filesystem, hash and Markdown AST: no state on ordinary status, recording a
native command, reuse on transition to managed criteria, no history reread
during status, child read-only projection, compaction pointer, failure
status, stale command rejection, selective invalidation, inspection not
closing tracked acceptance and cross-project rejection. These are not the
native Node/OpenCode integration suite. Instruction budgets (bytes) pass:
global 7478/7830, skills 89368/89743, reference 123497/123624,
other 6925/7126. Network DNS prevents a local git checkout here; no installed
runtime observed. All PA and LC live criteria remain PENDING. In particular,
matching evidence must still be checked for semantic relevance, complete
dependency scope and independent review. No claim of zero regressions.
