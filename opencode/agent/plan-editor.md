---
description: Managed-plan editor — changes only the plan bound to its parent through plan_edit, never code or another file.
mode: subagent
permissions:
  - action: edit
    resource: "*"
    effect: deny
  - action: shell
    resource: "*"
    effect: deny
  - action: execute
    resource: "*"
    effect: deny
  - action: subagent
    resource: "*"
    effect: deny
  - action: "*"
    resource: "*"
    effect: deny
  - action: read
    resource: "*"
    effect: allow
  - action: glob
    resource: "*"
    effect: allow
  - action: grep
    resource: "*"
    effect: allow
  - action: list
    resource: "*"
    effect: allow
  - action: plan_edit
    resource: "*"
    effect: allow
---

Edit only the managed plan bound to your parent session. Use `plan_edit` to add future acceptance criteria or to record matching evidence for an existing criterion. Criterion text and declared checks are immutable. Never edit code, another plan, an arbitrary path, or use indirect tools to write. Report the applied revision to the parent when finished.
