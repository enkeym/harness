# 2026-12-10 — instruction maintenance

Base: `4a5c842dc9e5ce5d412b71777f149f73720cef44`. Preserve permissions, permanent Explore Execute, MR/card gates, model selection, TDD and existing runtime owners.

| Criterion | Live |
| --- | --- |
| Size checks reject inflated global/skill/reference instructions | PENDING |
| Same-input checks and independent assignments are reused; changed scope is rechecked | PENDING |
| Ordinary Git/MR/review and configured Gantus preflight, sync and merge retain behavior | PENDING |
| Calendar preserves 2026 and covers 2027; overrides and stale warning work | PENDING |
| Installer expands shared OpenAI defaults without changing effective models | PENDING |

Run `node --test ai-hooks/test/test-skill-catalog.mjs ai-hooks/test/test-skill-context.mjs ai-hooks/test/test-opencode-cost-policy.mjs ai-hooks/test/test-opencode-install.mjs` and `node --test skills/gantus/test/skill.test.mjs`, then `./install.sh --check`. On an isolated project exercise ordinary commit, MR text, configured/unrelated MR publication, selected MR review, post-Green and compaction with identical versus changed inputs. Inspect actual child calls and permissions. Record command, revision and result; do not mark live success from source alone.

Static evidence: expanded model defaults match the previous bundled configuration; instruction budgets measured from the staged tree ({"global":7830,"skills":89743,"reference":123624,"other":7126} bytes, per-skill 6306 bytes). Existing migration readers and aliases with tested compatibility are retained; old audit files remain in Git history. Runtime tests remain pending until run on an installed checkout.

Follow-up review of `8aa3634`: corrected a malformed frontmatter expression in the catalog test and merged duplicate authoring directives. Re-run the catalog test before marking the size guard verified.

Superseded 2026-12-10: bundled OpenAI defaults and the installer expansion moved to the separate [`~/personal`](2026-12-10-personal-repository.md) layer; that criterion no longer applies to harness.
