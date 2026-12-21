import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { hash } from "../state.mjs"
import { controllerReadinessConfirmation as runtimeConfirmation } from "../runtime.mjs"
import { controllerReadinessConfirmation as verifierConfirmation } from "../readiness-verifier.mjs"

const REMOTE = "git@gitlab.test:team/project.git"
const TURN = "cc951950-4665-491a-980a-152acab5be2b"

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-runtime-confirmation-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, "readiness-confirmations")
  fs.mkdirSync(directory, { mode: 0o700 })
  fs.chmodSync(directory, 0o700)
  const turn = { backend: "docker", root, id: "card-1", cycle: 1, containerId: "b".repeat(64), turn: TURN }
  const snapshot = {
    key: "PRJ-1",
    head: "a".repeat(40),
    criteria: [{ id: "AC-01", text: "Command", inputs: [], evidence: { kind: "command", outcome: "passed" } }],
    acceptanceTask: { requirements: "req-1" }
  }
  const request = { controllerRoot: root, remote: REMOTE, base: "main", turn, snapshot }
  const write = value => {
    const file = path.join(directory, (value.turn?.turn ?? turn.turn) + ".json")
    fs.writeFileSync(file, JSON.stringify({ version: 1, requestDigest: hash(value) }), { mode: 0o600 })
    fs.chmodSync(file, 0o600)
    return file
  }
  return { root, directory, request, write, c: { root, remote: REMOTE, base: "main" } }
}

test("runtime confirmation rejects a request without a snapshot", t => {
  const f = fixture(t)
  const malformed = { controllerRoot: f.root, remote: REMOTE, base: "main", turn: f.request.turn }
  f.write(malformed)

  assert.equal(verifierConfirmation(f.c, malformed), false)
  assert.equal(runtimeConfirmation(f.c, malformed), false)
})

test("runtime confirmation rejects a non-object snapshot", t => {
  const f = fixture(t)
  const malformed = { ...f.request, snapshot: "writer-supplied" }
  f.write(malformed)

  assert.equal(verifierConfirmation(f.c, malformed), false)
  assert.equal(runtimeConfirmation(f.c, malformed), false)
})

test("runtime confirmation accepts only the exact private independent record", t => {
  const f = fixture(t)
  const file = f.write(f.request)

  assert.equal(verifierConfirmation(f.c, f.request), true)
  assert.equal(runtimeConfirmation(f.c, f.request), true)

  fs.chmodSync(file, 0o644)
  assert.equal(verifierConfirmation(f.c, f.request), false)
  assert.equal(runtimeConfirmation(f.c, f.request), false)
  fs.chmodSync(file, 0o600)

  const changed = clone(f.request)
  changed.snapshot.head = "c".repeat(40)
  assert.equal(verifierConfirmation(f.c, changed), false)
  assert.equal(runtimeConfirmation(f.c, changed), false)
})

const clone = value => structuredClone(value)
