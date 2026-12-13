import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { openState, newFeedback, fingerprintFeedback, capacity } from "../state.mjs"

test("durable queue has no card cap, rejects duplicate IDs and keys", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  let state = openState(root)
  for (let i=0; i<20; i++) assert.equal(state.add({ id: String(i), key: "STR-"+i, phase: "queued" }), true)
  assert.equal(state.add({ id: "1", key: "STR-99", phase: "queued" }), false)
  assert.equal(state.add({ id: "99", key: "STR-1", phase: "queued" }), false)
  const job = state.get("1")
  state.save(job, { phase: "building", branch: "feature/STR-1" })
  assert.throws(() => state.save(job, { phase: "queued" }), /Concurrent/)
  state.close()
  state = openState(root)
  assert.equal(state.all().length, 20)
  assert.equal(state.get("1").phase, "building")
  assert.equal(state.get("1").branch, "feature/STR-1")
  assert.throws(() => state.save(state.get("1"), { id: "2" }), /immutable/)
  state.close()
})

test("ownership fences slow discovery and review observations across connections", t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"autopilot-fence-"))
  const a=openState(root), b=openState(root)
  t.after(()=>{a.close();b.close();fs.rmSync(root,{recursive:true,force:true})})
  const card={id:"1",key:"STR-1",phase:"queued",cycle:1}
  b.setMode(card.key,"manual")
  assert.equal(a.addAutomatic(card,null),false)
  b.setMode(card.key,"auto")
  assert.equal(a.addAutomatic(card,null),false)
  const version=b.ownership(card.key).updatedAt
  assert.equal(a.addAutomatic(card,version),true)
  const first=a.save(a.get(card.id),{phase:"awaiting_review"})
  b.setMode(card.key,"manual",card.id,"auto",1)
  assert.equal(a.saveAutomatic(first,{phase:"queued",cycle:2},version),null)
  b.setMode(card.key,"auto",card.id,"manual",1)
  assert.equal(a.saveAutomatic(first,{phase:"queued",cycle:2},version),null)
  const latest=b.ownership(card.key).updatedAt
  assert.ok(latest>version)
  assert.equal(a.saveAutomatic(first,{phase:"queued",cycle:2},latest).cycle,2)
  assert.throws(()=>b.setMode(card.key,"manual",card.id,"auto",1),/Session cycle changed/)
  assert.equal(b.mode(card.key,card.id),"auto")
  assert.equal(a.saveAutomatic(first,{phase:"done"},latest),null)
})

test("automatic manual hold rejects stale job revisions and replacement bindings", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-hold-"))
  const reader = openState(root), writer = openState(root)
  t.after(() => { reader.close(); writer.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const job = { id: "one", key: "STR-1", phase: "queued", cycle: 1, sourceColumn: "todo" }
  writer.add(job)
  const observed = reader.get(job.id)
  const current = writer.save(observed, { workerAttempt: "attempt" })

  assert.equal(reader.holdAutomatic(job.key, job.id, observed, null), false)
  assert.equal(reader.holdAutomatic("STR-2", job.id, undefined, null), false)
  assert.equal(reader.holdAutomatic(job.key, "replacement", current, null), false)
  writer.save(current, { phase: "claiming" })
  assert.equal(reader.holdAutomatic(job.key, job.id, current, null), false)
  assert.equal(reader.ownership(job.key), null)
  assert.equal(reader.get(job.id).phase, "claiming")
})

test("feedback dedup survives repeated polls, handles edits and equal comments", () => {
  const first = { source: "gantus", id: "a", author: "2", body: "error" }
  const other = { source: "gantus", id: "b", author: "2", body: "error" }
  const seen = fingerprintFeedback([first]).map(item => item.event)
  assert.equal(newFeedback([first], seen).length, 0)
  assert.equal(newFeedback([other, first], seen).length, 1)
  assert.equal(newFeedback([{ ...first, body: "new error" }], seen).length, 1)
  const fallback = { source: "gantus", author: "2", body: "error" }
  assert.equal(newFeedback([fallback, fallback], fingerprintFeedback([fallback]).map(item => item.event)).length, 1)
  const ci = { source: "ci", id: 8, version: "abc", body: "failed" }
  assert.equal(newFeedback([ci], fingerprintFeedback([ci]).map(item => item.event)).length, 0)
  assert.equal(newFeedback([{ ...ci, version: "def" }], fingerprintFeedback([ci]).map(item => item.event)).length, 1)
})

test("resource pressure pauses admission rather than dropping tasks", () => {
  const args = { active: 0, freeBytes: 40, cpus: 16, availableDisk: 60, bytesPerJob: 2, diskPerJob: 3 }
  assert.equal(capacity(args), 16)
  assert.equal(capacity({ ...args, active: 10 }), 6)
  assert.equal(capacity({ ...args, active: 10, freeBytes: 4 }), 0)
  assert.equal(capacity({ ...args, availableDisk: 1 }), 0)
})
