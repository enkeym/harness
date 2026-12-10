---
name: skill-authoring
description: "Audit or change agent instructions or their delivery."
---

# skill-authoring

- Trace active delivery and find the existing owner of each requirement.
- Write short imperative bullets, one decision each; omit rationale and routine implementation choices.
- Replace, merge or remove before adding. One authoritative rule per responsibility; no repeated checks, obsolete exceptions or explanatory padding.
- Add a directive only for a decision not covered by existing rules. Preserve necessary tool contracts, permissions and behavior.
- Reduce instruction bytes across globals, skills and references; never relocate bloat. Run `node --test ai-hooks/test/test-skill-catalog.mjs`. Size budgets are ceilings; shorten before adding. Never increase budgets without explicit user approval.
- Keep shared behavior in skills, client details in integration; new skills use [template](reference/template.md).
- Verify semantic preservation, conflicts, source names, references, installed links and active catalog; run the client installer check and verify triggering/non-triggering tasks. Report unavailable checks.
