import test from "node:test"
import assert from "node:assert/strict"
import { buildCardObservation, cardHeaderFingerprint, requirementsFingerprint } from "../project.mjs"

const job = { id: "one", key: "STR-1" }
const baseline = { name: "Pay", desc: "old", priority: "P3", checklist: [], attachments: [] }
function fixture(overrides = {}, details = {}) {
  const card = { ...baseline, id: job.id, taskKey: job.key, columnId: "work", assignee: "employee", creatorUserId: null, ...overrides }
  let reads = 0
  const ops = {
    snapshot: () => ({ identity: { id: 1, employeeId: "employee" }, work: { id: "work" }, board: { cards: [card] } }),
    task: () => { reads++; return { ...baseline, name: card.name, desc: card.desc, priority: card.priority, ...details } }
  }
  return { ops, reads: () => reads }
}
const known = { header: cardHeaderFingerprint(baseline), requirements: requirementsFingerprint(baseline) }

test("unchanged or priority-only polling transfers no details", () => {
  for (const priority of ["P3", "P0"]) {
    const f = fixture({ priority })
    const actual = buildCardObservation({}, job, known, f.ops)
    assert.deepEqual(actual, { eligible: true, priority, header: known.header, detailsChecked: false })
    assert.equal(f.reads(), 0)
  }
})
test("same-length edits trigger a full requirement snapshot", () => {
  const f = fixture({ desc: "new" })
  const actual = buildCardObservation({}, job, known, f.ops)
  assert.equal(actual.task.desc, "new")
  assert.equal(actual.detailsChecked, true)
  assert.equal(f.reads(), 1)
})
test("periodic refresh detects checklist-only changes and omits unchanged arrays", () => {
  const unchanged = fixture()
  assert.equal(buildCardObservation({}, job, { ...known, refreshDetails: true }, unchanged.ops).task, undefined)
  const updated = fixture({}, { checklist: [{ id: "1", text: "new requirement", position: 0 }] })
  assert.equal(buildCardObservation({}, job, { ...known, refreshDetails: true }, updated.ops).task.checklist[0].text, "new requirement")
})
test("an ineligible card needs no detail read", () => {
  const f = fixture({ assignee: "other" })
  assert.equal(buildCardObservation({}, job, { ...known, refreshDetails: true }, f.ops).eligible, false)
  assert.equal(f.reads(), 0)
})
test("network failure does not become an ineligible card", () => {
  assert.throws(() => buildCardObservation({}, job, known, { snapshot: () => { throw Error("offline") } }), /offline/)
})
