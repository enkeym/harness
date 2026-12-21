import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { DatabaseSync } from "node:sqlite"
import { openState, newFeedback, fingerprintFeedback, capacity } from "../state.mjs"

test("durable queue has no card cap, rejects duplicate IDs and keys", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-"))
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
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"tasker-fence-"))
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-hold-"))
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

test("legacy ownership rows migrate without a mark and use the first available observation", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-legacy-hold-"))
  let state
  t.after(() => { state?.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const raw = new DatabaseSync(path.join(root, "jobs.sqlite"))
  raw.exec("CREATE TABLE ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('auto','manual','paused')), card_id TEXT, updated_at INTEGER NOT NULL)")
  raw.prepare("INSERT INTO ownership VALUES('STR-1','manual','one',5)").run()
  raw.close()
  state = openState(root)
  assert.equal(state.ownership("STR-1").firstSeenAt, null)
  assert.equal(state.holdAutomatic("STR-1", "one", undefined, 5, 9_000), false)
  assert.equal(state.ownership("STR-1").firstSeenAt, 9_000)
  assert.equal(state.holdAutomatic("STR-1", "one", undefined, 5, 12_000), false)
  assert.equal(state.ownership("STR-1").firstSeenAt, 9_000)
})

test("opening a migrated database does not wait for another writer", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-migrated-reader-"))
  let blocker
  t.after(() => {
    if (blocker) {
      try { blocker.exec("ROLLBACK") } catch {}
      blocker.close()
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  const raw = new DatabaseSync(path.join(root, "jobs.sqlite"))
  raw.exec("PRAGMA journal_mode=WAL; CREATE TABLE ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('auto','manual','paused')), card_id TEXT, updated_at INTEGER NOT NULL)")
  raw.close()
  const migrated = openState(root)
  migrated.close()

  blocker = new DatabaseSync(path.join(root, "jobs.sqlite"))
  blocker.exec("BEGIN IMMEDIATE")
  const started = Date.now()
  const state = openState(root)
  try {
    assert.ok(Date.now() - started < 1000, "openState waited for the writer lock")
    assert.deepEqual(state.ownerships(), [])
  } finally {
    state.close()
    blocker.exec("ROLLBACK")
    blocker.close()
    blocker = null
  }
})

test("concurrent opens migrate a legacy ownership table without duplicate-column races", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-legacy-race-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const raw = new DatabaseSync(path.join(root, "jobs.sqlite"))
  raw.exec("PRAGMA journal_mode=WAL; CREATE TABLE jobs (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL); CREATE TABLE meta (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('auto','manual','paused')), card_id TEXT, updated_at INTEGER NOT NULL)")
  raw.close()
  const count = 16
  const gate = new SharedArrayBuffer(8)
  const sync = new Int32Array(gate)
  const stateUrl = new URL("../state.mjs", import.meta.url).href
  const workers = Array.from({ length: count }, () => new Worker(`
    const { parentPort, workerData } = require("node:worker_threads")
    import(workerData.stateUrl).then(({ openState }) => {
      const sync = new Int32Array(workerData.gate)
      Atomics.add(sync, 0, 1)
      Atomics.notify(sync, 0)
      while (Atomics.load(sync, 1) === 0) Atomics.wait(sync, 1, 0)
      try {
        const state = openState(workerData.root)
        state.close()
        parentPort.postMessage(null)
      } catch (error) {
        parentPort.postMessage(String(error?.message ?? error))
      }
    })
  `, { eval: true, workerData: { gate, root, stateUrl } }))
  const results = workers.map(worker => new Promise((resolve, reject) => {
    worker.once("message", resolve)
    worker.once("error", reject)
  }))
  try {
    const deadline = Date.now() + 5000
    while (Atomics.load(sync, 0) < count) {
      assert.ok(Date.now() < deadline, "Workers did not reach the open barrier")
      Atomics.wait(sync, 0, Atomics.load(sync, 0), 10)
    }
    Atomics.store(sync, 1, 1)
    Atomics.notify(sync, 1, count)
    assert.deepEqual((await Promise.all(results)).filter(Boolean), [])
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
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
