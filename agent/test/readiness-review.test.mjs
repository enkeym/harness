import test from "node:test"
import assert from "node:assert/strict"
import fsSync from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  acceptanceReviewDigest,
  createCriteria,
  createEvidenceSnapshot,
  planBinding,
  proveIndependentReview,
  readReadyEvidence,
  snapshotFileFor,
  verifyEvidenceSnapshot,
  verifyReadyBinding
} from "../../opencode/autopilot-evidence.mjs"

const ROOT = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), "autopilot-review-root-")))
test.after(() => fsSync.rmSync(ROOT, { recursive: true, force: true }))
const HEAD = "a".repeat(40)
const START = "b".repeat(40)
const COMMIT_MS = 1_000_000
const COORDINATOR = "ses_coord"
const REVIEWER = "ses_review"

const session = (id, parentID, agent = "explore") => ({
  id,
  parentID,
  agent,
  location: { directory: ROOT }
})
const tool = (id, name, input, { at = COMMIT_MS + 100, output = "", exit = 0 } = {}) => ({
  type: "tool",
  id,
  name,
  state: {
    status: "completed",
    input,
    metadata: { exit },
    content: output === "" ? [] : [{ type: "text", text: output }]
  },
  time: { created: at, completed: at + 1 }
})
const reviewArtifact = (overrides = {}) => JSON.stringify({
  version: 1,
  sha: HEAD,
  observedHead: HEAD,
  clean: true,
  verdict: "approved",
  reviewerSessionID: REVIEWER,
  reviewerAgent: "explore",
  shaToolID: "call_sha",
  readToolID: "call_read",
  at: COMMIT_MS + 300,
  ...overrides
})
const reviewMessages = (overrides = {}, options = {}) => [{
  content: [
    ...(options.shell === false ? [] : [tool("call_sha", "shell", {
      command: options.shaCommand ?? "git -C " + ROOT + " rev-parse HEAD"
    }, { output: HEAD + "\n", at: COMMIT_MS + 50 })]),
    ...(options.read === false ? [] : [
      tool("call_read", "read", { path: ROOT + "/src/a.mjs" }, { at: options.readAt ?? COMMIT_MS + 100 })
    ]),
    tool("call_review", "autopilot_review", { sha: HEAD, verdict: "approved" }, {
      output: reviewArtifact(overrides),
      at: COMMIT_MS + 200
    })
  ]
}]
const contextFor = ({ sessions, messages }) => ({
  session: {
    get: async ({ sessionID }) => sessions[sessionID] ?? null,
    list: async ({ parentID }) => ({
      data: Object.values(sessions).filter(item => item.parentID === parentID),
      cursor: {}
    }),
    context: async ({ sessionID }) => messages[sessionID] ?? []
  }
})
const proof = (sessions, messages, changedFiles = ["src/a.mjs"]) =>
  proveIndependentReview({
    context: contextFor({ sessions, messages }),
    coordinatorID: COORDINATOR,
    root: ROOT,
    head: HEAD,
    changedFiles,
    commitTime: COMMIT_MS
  })
const reviewed = (overrides = {}, options = {}) => ({
  sessions: {
    [COORDINATOR]: session(COORDINATOR, null, "build"),
    [REVIEWER]: session(REVIEWER, COORDINATOR)
  },
  messages: { [REVIEWER]: reviewMessages(overrides, options) }
})

test("a read-only child review at the final commit is accepted", async () => {
  const fixture = reviewed()
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, true)
  assert.equal(result.review.sessionID, REVIEWER)
  assert.equal(result.review.agent, "explore")
  assert.equal(result.review.sha, HEAD)
  assert.equal(result.review.toolID, "call_review")
  assert.equal(result.review.shaToolID, "call_sha")
  assert.equal(result.review.readToolID, "call_read")
  assert.deepEqual(result.review.ancestry, [REVIEWER, COORDINATOR])
})

test("the review tool can attest the checkout HEAD without granting a shell to Explore", async () => {
  const fixture = reviewed({ version: 2, shaToolID: undefined }, { shell: false })
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, true)
  assert.equal(result.review.observedHead, HEAD)
  assert.equal(result.review.toolID, "call_review")
})

test("readiness fails closed without an independent reviewer session", async () => {
  const sessions = { [COORDINATOR]: session(COORDINATOR, null, "build") }
  const result = await proof(sessions, {})

  assert.equal(result.ok, false)
  assert.match(result.reason, /reviewer/i)
})

test("a review artifact wrapped by Code Mode is still parsed", async () => {
  const fixture = reviewed()
  const part = fixture.messages[REVIEWER][0].content[2]
  part.state.content = [{
    type: "text",
    text: "<tool-repair>\nautopilot_review is a Code Mode tool.\n</tool-repair>\n" + reviewArtifact()
  }]
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, true)
  assert.equal(result.review.toolID, "call_review")
})

test("a worker role cannot stand in for the read-only reviewer", async () => {
  const fixture = reviewed()
  fixture.sessions[REVIEWER] = session(REVIEWER, COORDINATOR, "general")

  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, false)
  assert.match(result.reason, /explore/)
})

test("a review on another commit is not accepted", async () => {
  const fixture = reviewed({
    sha: "c".repeat(40),
    observedHead: "c".repeat(40)
  })
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, false)
  assert.match(result.reason, /final clean commit/)
})

test("a review without a native read is not accepted", async () => {
  const fixture = reviewed({}, { read: false })
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, false)
  assert.match(result.reason, /read/i)
})

test("an echoed SHA is not a native git proof", async () => {
  const fixture = reviewed({}, { shaCommand: "echo " + HEAD })
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, false)
  assert.match(result.reason, /rev-parse/)
})

test("a read before the final commit cannot support the review", async () => {
  const fixture = reviewed({}, { readAt: COMMIT_MS - 1 })
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, false)
  assert.match(result.reason, /read/i)
})

test("a changes-requested review blocks readiness", async () => {
  const fixture = reviewed({
    verdict: "changes_requested"
  })
  fixture.messages[REVIEWER][0].content[2].state.input.verdict = "changes_requested"
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, false)
  assert.match(result.reason, /requested changes/)
})

test("a review artifact from another session is rejected", async () => {
  const fixture = reviewed({ reviewerSessionID: "ses_other" })
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, false)
  assert.match(result.reason, /reviewer/i)
})

test("a reviewer outside the coordinator ancestry is rejected", async () => {
  const fixture = reviewed()
  fixture.sessions[REVIEWER] = session(REVIEWER, "ses_other")
  const result = await proof(fixture.sessions, fixture.messages)

  assert.equal(result.ok, false)
  assert.match(result.reason, /coordinator/i)
})

const plan = {
  id: "plan-1",
  completedAt: COMMIT_MS - 10,
  trackAcceptance: true,
  stage: "implementation",
  acceptance: { criteria: [{ id: "AC-01", text: "Tests pass", key: "tests pass" }] }
}
const statuses = [{
  id: "AC-01",
  text: "Tests pass",
  status: "VERIFIED",
  evidence: {
    sessionID: COORDINATOR,
    toolID: "call_test",
    kind: "command",
    outcome: "passed",
    claim: "node --test"
  }
}]
const receipts = {
  "EV-1": {
    id: "AC-01",
    text: "Tests pass",
    toolID: "call_test",
    sessionID: COORDINATOR,
    kind: "command",
    outcome: "passed",
    claim: "node --test",
    inputs: [["src/a.mjs", "file-hash"]]
  }
}
const snapshotInput = review => ({
  id: "job-1",
  key: "STR-1",
  cycle: 2,
  sessionID: COORDINATOR,
  root: ROOT,
  branch: "feature/STR-1",
  head: HEAD,
  startHead: START,
  noChange: false,
  verifiedAt: COMMIT_MS + 500,
  turn: { messageID: "msg_ready", toolID: "call_ready" },
  plan,
  statuses,
  receipts,
  review,
  changedFiles: ["src/a.mjs"]
})
const expectedFor = review => ({
  id: "job-1",
  key: "STR-1",
  cycle: 2,
  sessionID: COORDINATOR,
  root: ROOT,
  branch: "feature/STR-1",
  head: HEAD,
  startHead: START,
  noChange: false,
  verifiedAt: COMMIT_MS + 500,
  plan: planBinding(plan),
  criteria: createCriteria(statuses, receipts),
  review,
  changedFiles: ["src/a.mjs"]
})
const reviewedSnapshot = async () => {
  const fixture = reviewed()
  const result = await proof(fixture.sessions, fixture.messages)
  assert.equal(result.ok, true)
  return createEvidenceSnapshot(snapshotInput(result.review))
}

test("snapshot keeps a legacy receipt after equivalent Markdown changes but rejects a different literal", () => {
  const legacy = { ...receipts["EV-1"], text: "Tests match shared/**", key: "tests match shared/" }
  const [result] = createCriteria(
    [{ ...statuses[0], text: "**Tests** match shared/\\*\\*" }],
    { "EV-1": legacy }
  )
  assert.deepEqual(result.inputs, [["src/a.mjs", "file-hash"]])
  const [changed] = createCriteria(
    [{ ...statuses[0], text: "Tests match shared/*" }],
    { "EV-1": legacy }
  )
  assert.equal(changed.inputs, null)
})

test("snapshot selects the exact receipt when another plan has the same criterion and tool", () => {
  const current = { ...receipts["EV-1"], id: "EV-current", planID: "current" }
  const other = { ...current, id: "EV-other", planID: "other", inputs: [["src/other.mjs", "other-hash"]] }
  const [status] = statuses
  const selected = { ...status, evidence: { ...status.evidence, receiptID: current.id } }
  const registered = { [current.id]: current, [other.id]: other }
  assert.deepEqual(createCriteria([selected], registered)[0].inputs, current.inputs)
  assert.equal(createCriteria([selected], { [other.id]: other })[0].inputs, null)
})

test("closing the plan keeps the review bound to the same frozen criteria and receipts", () => {
  const task = { id: "job-1", cycle: 2, taskRevision: 0 }
  const recorded = Object.values(receipts)
  const review = acceptanceReviewDigest(task, { ...plan, completedAt: null }, recorded)

  assert.equal(acceptanceReviewDigest(task, plan, recorded), review)
  assert.notEqual(acceptanceReviewDigest({ ...task, taskRevision: 1 }, plan, recorded), review)
  assert.notEqual(acceptanceReviewDigest(task, plan, [{ ...recorded[0], toolID: "different" }]), review)
})

test("the evidence snapshot binds job, cycle, session, turn, SHA, criteria and review", async () => {
  const snapshot = await reviewedSnapshot()
  assert.equal(snapshot.digest, snapshot.digest.toLowerCase())
  assert.equal(snapshot.turn.messageID, "msg_ready")
  assert.equal(snapshot.head, HEAD)
  assert.equal(snapshot.plan.criteria[0].text, "Tests pass")
  assert.deepEqual(snapshot.criteria[0].inputs, [["src/a.mjs", "file-hash"]])
  assert.equal(snapshot.review.toolID, "call_review")
  assert.equal(verifyEvidenceSnapshot({ snapshot, expected: expectedFor(snapshot.review) }).ok, true)
})

test("a different readiness turn is rejected", async () => {
  const snapshot = await reviewedSnapshot()
  const result = verifyEvidenceSnapshot({
    snapshot,
    expected: { ...expectedFor(snapshot.review), turn: { messageID: "msg_other", toolID: "call_other" } }
  })

  assert.equal(result.ok, false)
  assert.match(result.reason, /turn/i)
})

test("criteria backed by the same native command retain their own input fingerprints", () => {
  const second = { ...statuses[0], id: "AC-02", text: "Units are metres" }
  const secondInputs = [["src/units.mjs", "units-hash"]]
  const registered = {
    ...receipts,
    "EV-2": { ...receipts["EV-1"], text: second.text, inputs: secondInputs }
  }

  const criteria = createCriteria([...statuses, second], registered)

  assert.deepEqual(criteria.map(item => item.inputs), [receipts["EV-1"].inputs, secondInputs])
})

test("a replaced or tampered snapshot is rejected", async () => {
  const snapshot = await reviewedSnapshot()
  const expected = expectedFor(snapshot.review)
  const tampered = { ...snapshot, head: "d".repeat(40) }

  const digest = verifyEvidenceSnapshot({ snapshot: tampered, expected })
  assert.equal(digest.ok, false)
  assert.match(digest.reason, /digest/i)

  const replaced = { ...snapshot }
  const changed = verifyEvidenceSnapshot({
    snapshot: replaced,
    expected: { ...expected, head: "d".repeat(40) }
  })
  assert.equal(changed.ok, false)
  assert.match(changed.reason, /head/i)
})

test("stale or replaced acceptance evidence is rejected before publish", async () => {
  const snapshot = await reviewedSnapshot()
  const expected = expectedFor(snapshot.review)

  const pending = verifyEvidenceSnapshot({
    snapshot,
    expected: {
      ...expected,
      criteria: createCriteria([{ ...statuses[0], status: "PENDING", evidence: undefined }], receipts)
    }
  })
  assert.equal(pending.ok, false)
  assert.match(pending.reason, /acceptance evidence/i)

  const changed = verifyEvidenceSnapshot({
    snapshot,
    expected: {
      ...expected,
      criteria: createCriteria(statuses, {
        "EV-1": { ...receipts["EV-1"], inputs: [["src/a.mjs", "other-hash"]] }
      })
    }
  })
  assert.equal(changed.ok, false)
  assert.match(changed.reason, /acceptance evidence/i)
})

test("changed plan criteria and changed review are rejected", async () => {
  const snapshot = await reviewedSnapshot()
  const expected = expectedFor(snapshot.review)

  const planChanged = verifyEvidenceSnapshot({
    snapshot,
    expected: {
      ...expected,
      plan: planBinding({
        ...plan,
        acceptance: { criteria: [{ id: "AC-01", text: "Other check", key: "other check" }] }
      })
    }
  })
  assert.equal(planChanged.ok, false)
  assert.match(planChanged.reason, /plan/i)

  const reviewChanged = verifyEvidenceSnapshot({
    snapshot,
    expected: { ...expected, review: { ...snapshot.review, toolID: "call_other" } }
  })
  assert.equal(reviewChanged.ok, false)
  assert.match(reviewChanged.reason, /review/i)
})

test("ready.json and its snapshot must bind the same job, cycle and SHA", async () => {
  const snapshot = await reviewedSnapshot()
  const readyFile = path.join(os.tmpdir(), "ready.json")
  const ready = {
    version: 1,
    id: "job-1",
    cycle: 2,
    sessionID: COORDINATOR,
    root: ROOT,
    branch: "feature/STR-1",
    head: HEAD,
    noChange: false,
    verifiedAt: snapshot.verifiedAt,
    evidence: {
      version: 1,
      file: path.basename(snapshotFileFor(readyFile)),
      digest: snapshot.digest
    }
  }

  assert.equal(verifyReadyBinding({ ready, snapshot, readyFile }).ok, true)
  assert.equal(verifyReadyBinding({ ready: { ...ready, head: START }, snapshot, readyFile }).ok, false)
  assert.equal(verifyReadyBinding({
    ready: { ...ready, evidence: { ...ready.evidence, digest: "x" } },
    snapshot,
    readyFile
  }).ok, false)
})

test("the evidence file is rereadable and replacement is detected", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "autopilot-ready-evidence-"))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const readyFile = path.join(directory, "ready.json")
  const snapshot = await reviewedSnapshot()
  const ready = {
    version: 1,
    id: "job-1",
    cycle: 2,
    sessionID: COORDINATOR,
    root: ROOT,
    branch: "feature/STR-1",
    head: HEAD,
    noChange: false,
    verifiedAt: snapshot.verifiedAt,
    evidence: {
      version: 1,
      file: path.basename(snapshotFileFor(readyFile)),
      digest: snapshot.digest
    }
  }
  await fs.writeFile(readyFile, JSON.stringify(ready))
  await fs.writeFile(snapshotFileFor(readyFile), JSON.stringify(snapshot))
  await fs.chmod(readyFile, 0o600)
  await fs.chmod(snapshotFileFor(readyFile), 0o600)

  const read = await readReadyEvidence({ readyFile })
  assert.equal(read.ok, true)
  assert.equal(read.snapshot.head, HEAD)

  await fs.writeFile(snapshotFileFor(readyFile), JSON.stringify({ ...snapshot, head: START }))
  const replaced = await readReadyEvidence({ readyFile })
  assert.equal(replaced.ok, false)
  assert.match(replaced.reason, /digest/i)
})
