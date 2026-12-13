import test from "node:test"
import assert from "node:assert/strict"
import { acceptanceEvidenceError } from "../../opencode/autopilot.mjs"

const command = { kind: "command", outcome: "passed" }
const inspection = { kind: "inspection", outcome: "passed" }
const plan = criteria => ({
  trackAcceptance: true,
  acceptance: { criteria }
})
const evidence = (id, text, kind) => ({ id, text, evidence: kind })
const receipt = (id, text, kind) => ({ id: "EV-" + id, text, evidence: kind })

test("a completed plan cannot replace command evidence with source inspection", () => {
  const tracked = plan([
    { id: "AC-01", text: "Command check passes" },
    { id: "AC-02", text: "Source was read" }
  ])
  const valid = [
    receipt("01", "Command check passes", command),
    receipt("02", "Source was read", inspection)
  ]

  assert.match(acceptanceEvidenceError(tracked, valid), /AC-02/)
})

test("a completed plan requires a passed command for every tracked criterion", () => {
  const tracked = plan([{ id: "AC-01", text: "Command check passes" }])
  assert.equal(acceptanceEvidenceError(tracked, [receipt("01", "Command check passes", command)]), null)
  assert.match(acceptanceEvidenceError(tracked, [
    receipt("01", "Command check passes", { kind: "command", outcome: "failed" })
  ]), /AC-01/)
  assert.match(acceptanceEvidenceError(tracked, []), /AC-01/)
})

test("ordinary work still needs one current successful command", () => {
  assert.equal(acceptanceEvidenceError(null, [evidence("AC-01", "Any check", command)]), null)
  assert.match(acceptanceEvidenceError(null, [evidence("AC-01", "Any check", inspection)]), /verification command/)
})

test("a tracked plan without frozen criteria is rejected", () => {
  assert.match(acceptanceEvidenceError(plan([]), []), /criteria are missing/)
})
