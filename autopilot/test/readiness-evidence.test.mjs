import test from "node:test"
import assert from "node:assert/strict"
import { acceptanceEvidenceError } from "../../opencode/autopilot.mjs"

const command = { kind: "command", outcome: "passed" }
const browser = { kind: "browser", outcome: "passed" }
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

test("the ordinary route requires the selected criterion, even with another successful command", () => {
  const valid = [receipt("01", "Lint passes", command)]

  assert.match(acceptanceEvidenceError(null, valid, "ev-02"), /EV-02/i)
  assert.equal(acceptanceEvidenceError(null, valid, "ev-01"), null)
  assert.equal(acceptanceEvidenceError(null, [receipt("02", "The label fits at 375 px", browser)], "ev-02"), null)
})

test("the tracked route cannot be reduced to the one ordinary criterion", () => {
  const tracked = plan([
    { id: "AC-01", text: "The result is 12 m" },
    { id: "AC-02", text: "The label fits at 375 px" }
  ])
  const valid = [receipt("01", "The result is 12 m", command)]

  assert.match(acceptanceEvidenceError(tracked, valid, "EV-01"), /AC-02/)
  assert.equal(acceptanceEvidenceError(tracked, [...valid, receipt("02", "The label fits at 375 px", browser)]), null)
})
