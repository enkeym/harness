---
name: skill-authoring
description: "Audit or change agent instructions or their delivery."
---

# skill-authoring

- Trace active delivery and find the existing owner of each requirement.
- Write concrete imperative behavior, constraints and acceptance; leave routine implementation choices to the model.
- Replace, merge or remove before adding. One authoritative rule per responsibility; no repeated checks, obsolete exceptions or explanatory padding.
- Add a directive only for a decision not covered by existing rules. Preserve necessary tool contracts, permissions and behavior.
- Minimize total active instructions, including references; do not move duplication elsewhere. Compare before/after size and justify unavoidable growth.
- Keep shared behavior in skills, client details in integration; new skills use [template](reference/template.md).
- Verify semantic preservation, conflicts, source names, references, installed links and active catalog; run the client installer check and verify triggering/non-triggering tasks. Report unavailable checks.
