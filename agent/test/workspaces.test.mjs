import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, execFileSync } from "node:child_process"
import { once } from "node:events"
import { openState } from "../state.mjs"
import { git, checkout } from "../project.mjs"
import { prepare, jobLock, lockBusy, atomicJSON, readJSON, validateWorkspace } from "../runtime.mjs"
import { createBareRepository, withAuthenticatedRemote } from "./git-remote.mjs"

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

test("an isolated checkout cannot supply controller Git configuration", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-isolated-git-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const c = { root, remote: "git@gitlab.test:team/project.git", writerSocket: "/unused" }
  const job = { id: "one", branch: "feature/STR-1" }
  const dir = checkout(c, job)
  fs.mkdirSync(dir, { recursive: true })
  git(dir, "init", "-b", job.branch)
  git(dir, "remote", "add", "origin", c.remote)
  assert.equal(validateWorkspace(c, job), dir)

  git(dir, "config", "core.fsmonitor", "../controller-monitor")

  assert.throws(() => validateWorkspace(c, job), /unsupported checkout Git configuration/)
})

test("preparing a Docker checkout leaves the setup script for the isolated writer", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-writer-setup-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const setupScript = path.join(root, "setup")
  const marker = path.join(root, "setup-ran")
  fs.writeFileSync(setupScript, `#!/bin/sh\n: > "${marker}"\n`, { mode: 0o700 })
  const c = { root, setupScript, remote: "git@gitlab.test:team/project.git", writerSocket: "/unused" }
  const state = openState(root)
  t.after(() => state.close())
  const job = { id: "one", key: "STR-1", phase: "building", cycle: 1, branch: "feature/STR-1" }
  const dir = checkout(c, job)
  fs.mkdirSync(dir, { recursive: true })
  git(dir, "init", "-b", job.branch)
  git(dir, "remote", "add", "origin", c.remote)
  git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-m", "base")
  state.add({ ...job, startHead: git(dir, "rev-parse", "HEAD") })

  prepare(c, state, state.get(job.id))

  assert.equal(fs.existsSync(marker), false)
})

test("a Docker checkout fetches the base branch with the profile GitLab token", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-docker-auth-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bare = createBareRepository(root)
  const token = "profile-api-token"
  const inherited = Object.fromEntries(["GITLAB_TOKEN", "GLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "GITLAB_USERNAME", "GANTUS_GIT_REMOTE", "GITLAB_HOST", "GIT_ASKPASS"].map(key => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  for (const key of Object.keys(inherited)) delete process.env[key]
  process.env.GIT_ASKPASS = "/bin/false"
  process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1,localhost"

  const c = { root: path.join(root, "state"), writerSocket: "/unused", base: "dev", prefix: "feature" }
  const state = openState(c.root)
  t.after(() => state.close())
  state.add({ id: "one", key: "STR-1", phase: "building", generation: 1, cycle: 1 })

  await withAuthenticatedRemote(t, bare, token, async remote => {
    c.remote = remote
    process.env.GANTUS_GIT_REMOTE = remote
    assert.throws(() => prepare(c, state, state.get("one")), /authentication|failed/)

    process.env.GITLAB_TOKEN = token
    const job = prepare(c, state, state.get("one"))
    assert.equal(job.branch, "feature/STR-1")
    assert.equal(git(checkout(c, job), "branch", "--show-current"), "feature/STR-1")
    assert.equal(git(checkout(c, job), "rev-parse", "origin/dev"), job.startHead)
  })
})
