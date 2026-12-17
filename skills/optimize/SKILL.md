---
name: optimize
description: "Observe agent costs, context and tool sequences before proposing optimization. Load when asked to reduce token or execution cost or improve agent efficiency."
---

# optimize

Observe first; optimize only from evidence. Follow the [observation protocol](../shared/optimization-observations.md): compact local record across invocations, validated accounting, evidence readiness. Inspect always-loaded instructions, skill descriptions and representative tool output. Indexed project: follow `tokensave-routing`; otherwise local search/bounded reads. Avoid full-file output/repeated context. Discover optional metrics tools first; use cost data only with observed client's supported parser/version. Identify another audited client separately. State only measured values; never invent token/currency totals.

Representative task: record command-log bytes/lines, repeated reads, failed calls and completion. Compare similar workloads; source bytes ≠ billed tokens. Noisy commands: brief-output.sh and full_log metadata. Measure source before/after instruction edits. Never reuse another client's parsers/pricing. Add usage accounting only from a validated supported active-client source; unknown usage/cost stays unknown.

Observe model/provider/variant, ordered calls, retrieval/fallback, retries, batching, repeated reads, compaction/handoff, outcome and checks. Compare completed similar tasks across runs incl. planning/review/summary overhead. No paid benchmarks just for comparison. Aggregate histogram ≠ sequence/routing compliance. Missing child exports, redacted execute bodies or unknown prices are gaps, not zero. Reconcile per-request usage with native totals before summing; never add session totals to constituents or parent-inclusive totals to child totals. Validate price when cost=0 and usage≠0.

Before comparable evidence: report observations/gaps/next measurement only; defer plans/savings claims. Once ready: tie proposal to evidence, expected benefit, quality risk, comparable workload and rollback; stay authorized. Remove duplicates only after measuring; lazy details without dropping required rules.

Compare equivalent workloads by mechanism: scoped retrieval, bounded logs, batching, evidence reuse, lazy skill/tool loading, compact handoff, RAG sync. Hooks: supported diagnostics only; configured files prove neither trust nor execution. Fixed synthetic workload: compare full_log bytes to emitted bytes; report as output reduction, never billed-token/monetary savings. Cache/model efficiency only from supported native usage; no unsupported flags/transcript formats/fixed thresholds. Keep compaction model defaults unless measured task data justifies change.

If installed, `tokensave cost today --by-agent --export json` summarizes the ledger. Verify real active-client usage/session before conclusions: zero counters or `<synthetic>` model do not measure this session. TokenSave retrieval savings are estimates, separate from provider bills.
