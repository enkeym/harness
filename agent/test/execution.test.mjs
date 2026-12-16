import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { beginExecution, pendingExecution, readExecutionRecord } from "../execution.mjs"

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-execution-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const lockfile = path.join(root, "job.lock")
  const cycle = path.join(root, "cycle-1")
  fs.mkdirSync(cycle)
  return { root, lockfile, turn: path.join(cycle, "turn.json") }
}

test("a confirmed settled turn does not keep the checkout fenced", t => {
  const { lockfile, turn } = fixture(t)
  fs.writeFileSync(turn, JSON.stringify({
    version: 2, phase: "build", outcome: "returned", stopConfirmed: true
  }))

  assert.equal(pendingExecution(lockfile), false)
})

for (const [name, record] of [
  ["an unconfirmed stop", { version: 2, outcome: "stop_unconfirmed", stopConfirmed: false }],
  ["a running turn", { version: 2, outcome: "running", stopConfirmed: true }],
  ["a legacy returned turn", { phase: "build", outcome: "returned" }]
]) {
  test(name + " remains fenced", t => {
    const { lockfile, turn } = fixture(t)
    fs.writeFileSync(turn, JSON.stringify(record))

    assert.equal(pendingExecution(lockfile), true)
  })
}

test("an execution record remains authoritative and a cycle without a turn is inert", t => {
  const { root, lockfile, turn } = fixture(t)
  assert.equal(pendingExecution(lockfile), false)

  fs.writeFileSync(path.join(root, "execution.json"), "{}")
  assert.equal(pendingExecution(lockfile), true)

  fs.unlinkSync(path.join(root, "execution.json"))
  fs.writeFileSync(turn, "{incomplete")
  assert.equal(pendingExecution(lockfile), true)
})

test("execution records distinguish absence from corruption", t => {
  const { root, lockfile } = fixture(t)
  assert.equal(readExecutionRecord(lockfile), null)
  fs.writeFileSync(path.join(root, "execution.json"), "{incomplete")
  assert.throws(() => readExecutionRecord(lockfile), /corrupt.*manual reconciliation/)
  fs.writeFileSync(path.join(root, "execution.json"), "{}")
  assert.throws(() => readExecutionRecord(lockfile), /invalid.*manual reconciliation/)
})

test("a durable confirmation for the same execution permits a new turn after a crash", t => {
  const { root, lockfile, turn } = fixture(t)
  const identity = { root, id: "job", cycle: 1, phase: "build" }
  const execution = beginExecution(lockfile, identity)
  const confirmation = { version: 2, ...identity, turn: execution.turn, outcome: "returned", stopConfirmed: true }

  fs.writeFileSync(turn, JSON.stringify({ ...confirmation, turn: "different-turn" }))
  assert.equal(pendingExecution(lockfile), true)
  fs.writeFileSync(turn, JSON.stringify(confirmation))

  assert.equal(pendingExecution(lockfile), false)
  const next = beginExecution(lockfile, identity)
  assert.notEqual(next.turn, execution.turn)
  assert.equal(pendingExecution(lockfile), true)
  next.release()
})
