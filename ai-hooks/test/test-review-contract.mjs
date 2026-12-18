import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

const root = path.resolve(import.meta.dirname, "../..")
const read = rel => fs.readFileSync(path.join(root, rel), "utf8")

function section(text, heading) {
  const lines = text.split("\n")
  const start = lines.findIndex(line => line.trim() === heading)
  assert.ok(start >= 0, `missing section ${heading}`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(line => /^#{1,6}\s/.test(line))
  return (end < 0 ? rest : rest.slice(0, end)).join("\n")
}

function missingPatterns(text, patterns) {
  return patterns
    .filter(([, pattern]) => !pattern.test(text))
    .map(([name]) => name)
}

function orderIssue(text, before, after) {
  const first = text.indexOf(before)
  const second = text.indexOf(after)
  if (first < 0) return `missing ${before}`
  if (second < 0) return `missing ${after}`
  return first < second ? null : `${before} must precede ${after}`
}

const files = {
  review: read("skills/review/SKILL.md"),
  pass: read("skills/review/reference/pass.md"),
  report: read("skills/review/reference/report.md"),
  shared: read("skills/shared/review-pass.md"),
  standards: read("skills/review-standards/SKILL.md"),
  security: read("skills/review-security/SKILL.md"),
  commit: read("skills/commit/SKILL.md"),
  gitFlow: read("skills/git-flow/SKILL.md"),
  mr: read("skills/git-flow/reference/mr.md")
}

test("review delivery chain keeps review, domains, short pass and commit linked", () => {
  assert.deepEqual(missingPatterns(files.review, [
    ["independent pass link", /\[independent pass\]\(reference\/pass\.md\)/],
    ["report link", /\[report and menu\]\(reference\/report\.md\)/],
    ["single scope", /Pin and review exactly one MR/]
  ]), [])
  assert.deepEqual(missingPatterns(files.commit, [
    ["short pass target", /\]\(\.\.\/shared\/review-pass\.md#short-pass\)/]
  ]), [])
  assert.deepEqual(missingPatterns(files.gitFlow, [
    ["short pass target", /\]\(\.\.\/shared\/review-pass\.md#short-pass\)/]
  ]), [])
  assert.deepEqual(missingPatterns(files.mr, [
    ["internal review retained", /Run the internal review pass/],
    ["review notes unpublished", /review notes\s+are never published/]
  ]), [])
  assert.deepEqual(missingPatterns(files.shared, [
    ["standards domain", /\[standards\]\(\.\.\/review-standards\/SKILL\.md\)/],
    ["security domain", /\[security\]\(\.\.\/review-security\/SKILL\.md\)/],
    ["no second pass", /not a second pass/]
  ]), [])
  assert.deepEqual(missingPatterns(files.standards, [
    ["shared pass link", /\[shared review-pass\]\(\.\.\/shared\/review-pass\.md\)/]
  ]), [])
  assert.deepEqual(missingPatterns(files.security, [
    ["severity link", /\[severity\]\(\.\.\/shared\/review-pass\.md#finding-severity\)/],
    ["evidence link", /\[shared evidence format\]\(\.\.\/shared\/review-pass\.md#evidence-minimum\)/]
  ]), [])
})

test("shared short pass keeps risk-first evidence, layer separation and blocking", () => {
  assert.deepEqual(missingPatterns(files.shared, [
    ["explicit full review", /Full `\/review` requires an\s+explicit\s+request/],
    ["verification scope", /For material work\/review use one evidence contract/],
    ["ordinary answers exception", /Ordinary answers need\s+no plan\/check/],
    ["requested stability checks", /requested stability\s+checks/],
    ["non-behavioral docs-only skip", /non-behavioral\s+docs-only\s+delta:\s+skip\s+steps 2–3/],
    ["staged revert reviewed", /staged\s+hunk\s+reverted\s+in\s+the\s+worktree\s+still\s+needs\s+review/],
    ["full review own coverage", /evidence minimum and\s+required risk\s+coverage/],
    ["full review lockfiles/build/snapshots", /lockfiles,\s+build\s+output,\s+snapshots/],
    ["secret scan", /Scan added text\s+for credentials/],
    ["secret blocks commit", /confirmed secret\s+blocks commit and\s+publication/],
    ["evidence minimum", /Before\s+minor issues, cover each materially changed contract's applicable\s+risks/],
    ["evidence shape", /вход\/условие → операция\/потребитель → наблюдаемый эффект/],
    ["protection or gap", /protection\s+`path:line`, else the exact gap and missing check/],
    ["three outcomes", /confirmed, refuted or\s+insufficient data/],
    ["no early stop", /Do not stop after\s+the first\s+finding/],
    ["one cause one finding", /Merge symptoms of one cause, keep distinct\s+consequences separate/],
    ["load severity", /Material degradation under proven load is Important; a severe reachable\s+failure\s+is Critical/],
    ["blocking separated", /Keep mandatory rules and blocking separate\s+from demonstrated harm/],
    ["destructive writes delegate", /destructive writes,\s+scaled load degradation/],
    ["substantial unresolved risk blocks", /unresolved mandatory check\s+for a substantial risk\s+blocks readiness, an\s+arbitrary hypothesis does not/],
    ["worktree not index", /worktree\s+checks do not prove\s+index/],
    ["commit exact index", /commit exactly that index/]
  ]), [])
  assert.deepEqual(missingPatterns(section(files.shared, "## Short pass"), [
    ["staged separate command", /git diff --cached/],
    ["worktree separate command", /git diff -- <paths>/],
    ["untracked separate command", /git ls-files --others --exclude-standard/],
    ["short-pass counterexample before minor", /counterexample\s+result\s+for\s+each\s+materially\s+changed\s+contract\s+before\s+minor\s+issues/]
  ]), [])
  assert.equal(orderIssue(files.shared, "## Evidence minimum", "## Short pass"), null)
})

test("standards puts Impact, counterexample, persistence, regression and load before duplicate search", () => {
  const procedure = section(files.standards, "## Procedure")
  assert.deepEqual(missingPatterns(procedure, [
    ["applicable cases qualifier", /For applicable cases record:/],
    ["record durability", /old\s+state → partial\s+failure\/repeat\/concurrency → persistence\s+and read-back,\s+rollback\/atomicity/],
    ["regression defaults", /unchanged consumer including defaults\/errors/],
    ["load comparison", /load estimate request\s+count\/volume\/bounds before\s+and\s+after\s+at a reachable size/],
    ["no invented benchmark", /Do not require a\s+benchmark for provable growth or\s+invent\s+delays/]
  ]), [])
  assert.equal(orderIssue(procedure, "Impact:", "Search beyond the diff"), null)
  assert.equal(orderIssue(procedure, "Impact:", "Apply [counterexample pass]"), null)
  assert.equal(orderIssue(procedure, "Apply [counterexample pass]", "Search beyond the diff"), null)
  const counter = section(files.standards, "## Read-only counterexample pass")
  assert.deepEqual(missingPatterns(counter, [
    ["shared evidence", /shared evidence format/],
    ["green not proof", /Green suite\/receipt does not prove a missing case/],
    ["unexecuted unverified", /unexecuted cases stay\s+unverified/]
  ]), [])
  assert.deepEqual(missingPatterns(section(files.standards, "## Checklist"), [
    ["meaningful contract test", /missing meaningful contract test \(Important\)/]
  ]), [])
})

test("security requires boundary evidence, reachable bypass comparison and fallback severity", () => {
  const procedure = section(files.security, "## Procedure")
  assert.deepEqual(missingPatterns(procedure, [
    ["secrets without values", /Verify without exposing values/],
    ["removed protection", /removed protection/],
    ["alternate entry", /alternate entry/],
    ["valid-session foreign object", /valid-session foreign\s+object/],
    ["downstream restriction", /Trace actual write\/exposure restriction downstream/],
    ["reachable bypass vs compensating", /distinguish a reachable bypass\s+from a compensating check/],
    ["evidence shape", /вход\/условие → операция\/потребитель → наблюдаемый эффект/],
    ["safe checks", /harmless isolated\s+checks; never production or real credentials; no real requests/]
  ]), [])
  assert.deepEqual(missingPatterns(files.security, [
    ["reachable fallback critical", /reachable fallback that weakens protection[^;]*→ Critical/],
    ["unproven fallback gap", /an\s+unproven one is a gap, not a finding/]
  ]), [])
})

test("full review requires a risk result even for clean or Minor and requests only the missing slice", () => {
  assert.deepEqual(missingPatterns(section(files.pass, "### Assign"), [
    ["unchanged consumer owner and result", /unchanged\s+consumer path has one primary owner and a required result/],
    ["clean and minor result", /clean\s+result, Minor\/Info and blockers/]
  ]), [])
  assert.deepEqual(missingPatterns(section(files.pass, "### Brief"), [
    ["assigned risk result", /each assigned risk's result \(confirmed,\s+refuted or gap\)/],
    ["even clean or minor", /when clean or Minor\/Info/],
    ["evidence minimum", /evidence minimum/]
  ]), [])
  assert.deepEqual(missingPatterns(section(files.pass, "### Reconcile"), [
    ["incomplete without risk evidence", /No findings, Minor\/Info or\s+"read everything" without evidence for each applicable risk is incomplete/],
    ["missing slice same revision", /request only the missing slice from the same reviewer on the same pinned\s+revision/],
    ["blocker incomplete coverage", /On a concrete blocker, explicitly record incomplete coverage/],
    ["no approval on gaps", /no\s+approval on missing required\s+coverage/]
  ]), [])
  const summary = section(files.report, "## Summary")
  assert.deepEqual(missingPatterns(summary, [
    ["scenario results", /существенные сценарии: подтверждено\/опровергнуто\/пробел/],
    ["minor does not replace result", /Minor\/Info or clean do not replace a risk\s+result/],
    ["gaps block approval", /never\s+`approved` and\s+no merge offer/],
    ["gaps named", /Name\s+any\s+missing\s+evidence\s+or\s+independent\s+coverage\s+gap\s+under\s+`Не проверено`/]
  ]), [])
  assert.deepEqual(missingPatterns(files.report, [
    ["task compliance", /## Task compliance/],
    ["draft only delivery", /Delivery is always draft-only/],
    ["merge menu gated", /merge menu appears only after the full report and every gate/],
    ["gaps block merge", /missing required review evidence → never\s+`approved` and\s+no merge offer|no approval on missing required\s+coverage/],
    ["partial batch blocks fix, drafts and merge", /partial\s+batch\s+is\s+`частично`,\s+names\s+the\s+next\s+group\s+in\s+place\s+of\s+the\s+menu,\s+and\s+gets\s+no\s+fix,\s+drafts\s+or\s+merge/]
  ]), [])
})

test("contract validators reject missing and misordered requirements", () => {
  assert.deepEqual(missingPatterns("short pass", [
    ["evidence", /evidence minimum/],
    ["gap", /exact gap/]
  ]), ["evidence", "gap"])
  assert.match(orderIssue("search beyond diff then Impact", "Impact", "search beyond diff"), /must precede/)
  assert.equal(orderIssue("Impact then search beyond diff", "Impact", "search beyond diff"), null)
  assert.match(orderIssue("Impact only", "Impact", "search beyond diff"), /missing search beyond diff/)
  const withoutEvidence = files.shared.replace("Before minor issues", "Minor issues first")
  assert.notEqual(withoutEvidence, files.shared)
  assert.ok(missingPatterns(withoutEvidence, [["evidence start", /Before\s+minor issues/]]).includes("evidence start"))
  const shortTarget = [["short pass target", /\]\(\.\.\/shared\/review-pass\.md#short-pass\)/]]
  assert.deepEqual(missingPatterns("[short pass](../shared/review-pass.md)", shortTarget), ["short pass target"])
  assert.deepEqual(missingPatterns("[short pass](../shared/review-pass.md#short-pass)", shortTarget), [])
  assert.match(orderIssue("Search beyond the diff then Apply [counterexample pass]", "Apply [counterexample pass]", "Search beyond the diff"), /must precede/)
  const weakFallback = [["reachable fallback critical", /reachable fallback that weakens protection[^;]*→ Critical/]]
  assert.deepEqual(missingPatterns("reachable fallback that weakens protection → Important", weakFallback), ["reachable fallback critical"])
  const partialRule = /partial\s+batch\s+is\s+`частично`,\s+names\s+the\s+next\s+group\s+in\s+place\s+of\s+the\s+menu,\s+and\s+gets\s+no\s+fix,\s+drafts\s+or\s+merge/
  const partialWithFix = "partial batch is `частично`, names the next group in place of the menu, and gets no fix, drafts or merge"
    .replace("gets no fix", "allows fix")
  assert.deepEqual(missingPatterns(partialWithFix, [["partial batch blocks fix, drafts and merge", partialRule]]), ["partial batch blocks fix, drafts and merge"])
})
