---
name: review-security
description: "Review actual security boundaries and exploitable paths: secrets, access, validation, injection, exposure and infrastructure; delegated or standalone, not ordinary reading."
---

# Security review

Start with the highest-impact reachable exposure or bypass, not stylistic
hardening. Reuse the pinned scope, Impact evidence and checks; extend only
unresolved trust boundaries through [structural impact](../tokensave-routing/SKILL.md#structural-impact)
or native fallback. In delegated review the coordinator owns scope, tests,
triage and report.

## Procedure

1. Always scan added text/new files for credentials: private-key markers,
   common token prefixes, high-entropy literals, credential URLs, config
   secrets and sensitive fixture data. Verify candidates without exposing
   values. Confirmed secrets block publication; previously published secrets
   require rotation. Continue safe review.
2. Trace changed data/control from untrusted input through every affected
   entry (including unchanged callers, DTO/mapper/query consumers) to the
   actual guard, sensitive operation and observable output. Verify missing
   controls, not just existing controls. Prioritize auth/ownership,
   cross-tenant access, sessions, payments, secrets/config, injection, upload,
   outbound requests and CI. Inspect the complete relevant handler/control and callers for
   high-risk boundaries; use structural call paths or unsafe-pattern search
   when relevant and available. A scanner hit is not proof; a missing hit is
   not safety.
3. Try a reachable denied/alternate-role, invalid input, replay or failure
   scenario appropriate to the boundary. Compare effective permissions and
   tests, not just declarations. Apply remaining relevant checklist categories.
   Record trigger, control or missing control, impact, source and verification
   gap. Use harmless isolated checks; never production or credentials.
4. Report by [severity](../shared/review-pass.md#finding-severity); confirmed
   vulnerabilities and secrets block publication. Short pass checks secrets
   and affected boundaries only; no full repeat. Authorized fixes follow
   standards triage.

## Checklist

**Secrets and config**
- No literal secret in code, tests, fixtures, seeds, logs, errors, docker
  layers, CI output, comments. A "test" key that is real is real.
- Config through the project's config layer, validated at startup; new
  variable → `.env.example` with name only, no secret; explain in external docs.
  Environment values in constants: `code-rules.md`.
- A fallback that weakens protection when a variable is missing — auth or
  verification skipped, debug on, CORS open, a built-in key → Critical.
- `.env*`, dumps, keys, `*.pem`, local DBs in `.gitignore`.
- Tokens never in URLs, query strings, or the client bundle (`NEXT_PUBLIC_`,
  `VITE_` = public). Sensitive cookies `httpOnly`, `secure`, `sameSite`.

**Input**
- Every external input validated at the boundary the project's way (DTO behind a
  `whitelist` pipe or a route schema; client schema); numbers/ids parsed,
  enums checked, lengths and array sizes bounded.
- No mass assignment: body never spread into an entity/update; fields picked.
- Files: type from content, not the name or the client's content type,
  against an allowlist; size and count bounded while streaming; name
  replaced; stored outside the web root; never executed, included or served
  inline as active content — download disposition and `nosniff`. Archives:
  entry paths and unpacked size checked. Document parsers: external entities
  and macros off.

**Auth and access**
- Every non-public route guarded; `@Public()` is deliberate and named.
- Ownership, not just login: fetch by `id` **and** owner, or explicit check.
  Admin/role from config or DB, never a string compared in code.
- Chat bots: webhook secret verified; admin commands compare the sender id
  against config; side-effect commands refused from groups/inline; callback
  data validated.
- Sessions/tokens: expiry, refresh rotated, logout invalidates.
- Cookie-authenticated state change → CSRF protection the project's way.
- Login, reset, one-time codes, sign-up, expensive endpoints → rate limit or
  lockout.
- Secret-bearing signatures, tokens and hashes compared in constant time.

**Injection**
- SQL/ORM: parameters or QueryBuilder bindings; raw queries only parameterised;
  sort/column names from input via allowlist.
- Shell: no `exec`/`spawn` with a string from input; args as array.
- Path: `path.join` against a fixed root + inside-root check.
- HTML: no `dangerouslySetInnerHTML`/`innerHTML` with user data.
- Regex from input, `eval`, `new Function`, `vm`: trace untrusted input and
  execution/resource impact; mere presence is not an exploitable finding.
- Deep merge or dynamic key assignment from input → key allowlist or a
  null-prototype object.
- Untrusted data deserialised only by a format that cannot run code.
- Redirect target from input → relative path or allowlist.

**Outbound and integrations**
- URL from input: verify destination controls, including redirects/resolution,
  for reachable SSRF. Timeouts, bounded retries, TLS verification on.
- Webhooks/payment provider callbacks: signature or source verified;
  amount/currency from the server-side order; idempotency by key; status
  changes only from a confirmed event, never from the redirect.
- Outgoing data is the minimum needed.

**Exposure**
- Entities mapped to responses; `passwordHash`, tokens, internal ids/flags
  excluded by construction.
- Client errors carry no stack, query, path, internal message.
- Logs carry no tokens, passwords, payment or full request bodies.
- Lists paginated with bounded size; CORS not `*` with credentials.

**Dependencies and infrastructure**
- `package.json`/lockfile changed → `npm audit --omit=dev`; new dependency
  named with why.
- Docker: non-root, minimal base, no secrets in layers/`ARG`s, minimal ports.
- CI/deploy: secrets from the runner store, never echoed; deploy jobs bound to
  protected branches.

## Output

Use the invoking report; standalone: verdict, findings in severity order,
checked categories and unverified boundaries. Unproven hardening is Info;
do not guess on cryptographic/protocol specifics.
