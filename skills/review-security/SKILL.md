---
name: review-security
description: "Review actual security boundaries and exploitable paths: secrets, access, validation, injection, exposure and infrastructure; delegated or standalone, not ordinary reading."
---

# Security review

Start with the highest-impact reachable exposure or bypass, not stylistic
hardening. Reuse pinned scope, Impact evidence and checks; extend only
unresolved trust boundaries via [structural impact](../tokensave-routing/SKILL.md#structural-impact)
or native fallback. Delegated coordinator owns scope, tests, triage and report.

## Procedure

1. Scan added/new text for credentials: private-key markers, token prefixes,
   high-entropy literals, credential URLs, config secrets, sensitive fixtures.
   Verify without exposing values. Confirmed secrets block publication; published
   ones need rotation. Continue safe review.
2. Trace changed data/control from untrusted input through every affected entry
   (including unchanged callers, DTO/mapper/query consumers) to the guard,
   operation and output. Verify missing controls, not just existing ones.
   Prioritize auth/ownership, cross-tenant access, sessions, payments,
   secrets/config, injection, upload, outbound requests and CI. Inspect full
   handlers/controls and callers at high-risk boundaries; use structural call
   paths or unsafe-pattern search when available. A scanner hit is not proof; a
   missing hit is not safety.
3. Try reachable denied/alternate-role, alternate entry, valid-session foreign
   object, removed protection, invalid input, replay or failure cases at the
   boundary. Compare effective permissions/tests; distinguish a reachable bypass
   from a compensating check. Trace actual write/exposure restriction downstream.
   Record in [shared evidence format](../shared/review-pass.md#evidence-minimum):
   `вход/условие → операция/потребитель → наблюдаемый эффект` or protection
   `path:line`, trigger, control/missing, impact and gap. Use harmless isolated
   checks; never production or real credentials; no real requests.
4. Report by [severity](../shared/review-pass.md#finding-severity); confirmed
   vulnerabilities/secrets block publication. Short pass checks secrets, config
   and boundaries only. Authorized fixes follow standards triage.

## Checklist

**Secrets and config**
- No literal secret in code, tests, fixtures, seeds, logs, errors, docker layers,
  CI output or comments. A "test" key that is real is real.
- No machine-specific path, host, id or tunable policy value (priority, role,
  limit): config via project layer, validated at startup; new variable in
  `.env.example` by name. `code-rules.md`.
- A reachable fallback that weakens protection when a variable is missing —
  auth/verification skipped, debug on, CORS open, built-in key → Critical; an
  unproven one is a gap, not a finding.
- `.env*`, dumps, keys, `*.pem`, local DBs in `.gitignore`.
- Tokens never in URLs, query strings or client bundle (`NEXT_PUBLIC_`,
  `VITE_` = public). Sensitive cookies `httpOnly`, `secure`, `sameSite`.
**Input**
- Every external input validated at the project boundary (DTO `whitelist`
  pipe/route schema; client schema); numbers/ids parsed, enums checked,
  lengths/array sizes bounded.
- No mass assignment: body never spread into entity/update; fields picked.
- Files: content-based type against allowlist, not name/client type; size/count
  bounded while streaming; name replaced; outside web root; never executed,
  included or served inline as active content — download disposition and
  `nosniff`. Archives: entry paths/unpacked size checked. Parsers: external
  entities/macros off.
**Auth and access**
- Every non-public route guarded; `@Public()` deliberate and named.
- Ownership, not just login: fetch by `id` **and** owner, or explicit check.
  Admin/role from config or DB, never a string compared in code.
- Chat bots: webhook secret verified; admin commands compare sender id against
  config; side-effect commands refused from groups/inline; callback data
  validated.
- Sessions/tokens: expiry, refresh rotated, logout invalidates.
- Cookie-authenticated state change → CSRF protection the project's way.
- Login, reset, one-time codes, sign-up, expensive endpoints → rate limit/lockout.
- Secret-bearing signatures, tokens, hashes compared in constant time.
**Injection**
- SQL/ORM: parameters or QueryBuilder bindings; raw queries parameterised;
  sort/column names from input via allowlist.
- Shell: no `exec`/`spawn` with input string; args as array.
- Path: `path.join` against fixed root + inside-root check.
- HTML: no `dangerouslySetInnerHTML`/`innerHTML` with user data.
- Regex from input, `eval`, `new Function`, `vm`: trace untrusted input and
  execution/resource impact; presence is not an exploitable finding.
- Deep merge or dynamic input keys → key allowlist or null-prototype object.
- Untrusted data deserialised only by a code-safe format.
- Redirect target from input → relative path or allowlist.
**Outbound and integrations**
- URL from input: verify destination controls, including redirects/resolution,
  for reachable SSRF. Timeouts, bounded retries, TLS verification on.
- Webhooks/payment callbacks: signature/source verified; amount/currency from
  server-side order; idempotency by key; status changes only from confirmed
  event, never redirect.
- Outgoing data is the minimum needed.
**Exposure**
- Entities mapped to responses; `passwordHash`, tokens, internal ids/flags
  excluded by construction.
- Client errors carry no stack, query, path or internal message.
- Logs carry no tokens, passwords, payment or full request bodies.
- Lists paginated with bounded size; CORS not `*` with credentials.
**Dependencies and infrastructure**
- `package.json`/lockfile changed → `npm audit --omit=dev`; new dependency named
  with why.
- Docker: non-root, minimal base, no secrets in layers/`ARG`s, minimal ports.
- CI/deploy: secrets from runner store, never echoed; deploy jobs bound to
  protected branches.

## Output

Use the invoking report; standalone: verdict, findings by severity, checked
categories and unverified boundaries. Unproven hardening is Info; do not guess
on cryptographic/protocol specifics.
