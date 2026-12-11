import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, execFileSync } from "node:child_process"
import { once } from "node:events"
import { openState } from "../state.mjs"
import { git, checkout } from "../project.mjs"
import { prepare, jobLock, lockBusy, atomicJSON, readJSON } from "../runtime.mjs"

test("two cards use independent checkouts and restart preserves the existing checkout", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-workspaces-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const remote = path.join(root, "remote")
  fs.mkdirSync(remote)
  git(remote, "init", "-b", "main")
  git(remote, "config", "user.name", "Fixture")
  git(remote, "config", "user.email", "fixture@example.com")
  fs.writeFileSync(path.join(remote, "index.txt"), "base")
  git(remote, "add", "index.txt")
  git(remote, "commit", "-m", "base")
  const c = { root: path.join(root, "state"), remote, base: "main", prefix: "feature" }
  const state = openState(c.root)
  t.after(() => state.close())
  for (const id of ["1","2"]) state.add({ id, key: "STR-"+id, phase: "building", generation: 1, cycle: 1 })
  const one = prepare(c, state, state.get("1"))
  const two = prepare(c, state, state.get("2"))
  assert.notEqual(checkout(c, one), checkout(c, two))
  assert.equal(git(checkout(c, one), "branch", "--show-current"), "feature/STR-1")
  assert.equal(git(checkout(c, two), "branch", "--show-current"), "feature/STR-2")
  fs.writeFileSync(path.join(checkout(c, one), "index.txt"), "changed")
  assert.equal(fs.readFileSync(path.join(checkout(c, two), "index.txt"), "utf8"), "base")
  assert.equal(prepare(c, state, state.get("1")).branch, one.branch)
  assert.equal(fs.readFileSync(path.join(checkout(c, one), "index.txt"), "utf8"), "changed")
})

test("kernel lock prevents a second worker and releases when holder exits", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-lock-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const lock = jobLock({ root }, { id: "123" })
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  const child = spawn("flock", ["-x", lock, "sh", "-c", "echo locked; sleep 1"], { stdio: ["ignore", "pipe", "ignore"] })
  const close = once(child, "close")
  await once(child.stdout, "data")
  assert.equal(lockBusy(lock), true)
  assert.equal((await close)[0], 0)
  assert.equal(lockBusy(lock), false)
  const marker = path.join(root, "state.json")
  atomicJSON(marker, { id: "123" })
  assert.deepEqual(readJSON(marker), { id: "123" })
})
