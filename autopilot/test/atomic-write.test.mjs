import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { atomicJSON } from "../runtime.mjs"
import { writeJSONExclusive } from "../../opencode/autopilot.mjs"

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-atomic-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test("atomicJSON leaves no temporary file after a successful replace", t => {
  const root = fixture(t)
  const file = path.join(root, "state.json")
  atomicJSON(file, { ok: true })
  assert.deepEqual(fs.readdirSync(root), ["state.json"])
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ok: true })
})

test("atomicJSON removes its temporary file when the target is a directory", t => {
  const root = fixture(t)
  const target = path.join(root, "state.json")
  fs.mkdirSync(target)
  assert.throws(() => atomicJSON(target, { ok: true }))
  assert.deepEqual(fs.readdirSync(root), ["state.json"])
})

test("concurrent first binding has exactly one winner", async t => {
  const root = fixture(t)
  const file = path.join(root, "session.json")
  const results = await Promise.all(Array.from({ length: 16 }, (_, index) =>
    writeJSONExclusive(file, { index })))
  assert.equal(results.filter(Boolean).length, 1)
  const saved = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.ok(Number.isInteger(saved.index) && saved.index >= 0 && saved.index < 16)
  assert.deepEqual(fs.readdirSync(root), ["session.json"])
})
