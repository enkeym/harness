---
description: Review without editing — local changes, named branch or GitLab MR
---

Load `review` by exact id. No argument reviews local changes, or the current branch if clean. A branch
name reviews its committed delta from the inferred base; mr, !<iid> or MR URL
selects an MR. Honor explicit scope described in natural language.

$ARGUMENTS
