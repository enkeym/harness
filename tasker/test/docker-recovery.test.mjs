import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { openState, hash } from "../state.mjs"
import { checkout } from "../project.mjs"
import { cycleDir } from "../sessions.mjs"
import { atomicJSON } from "../runtime.mjs"
import { dockerOptions, launchServe } from "./docker-controller-fixture.mjs"

const dockerTestImage = process.env.TASKER_TEST_CONTROLLER_IMAGE
const skipImage = dockerTestImage ? false : "set TASKER_TEST_CONTROLLER_IMAGE to a built tasker/docker/Dockerfile image"

async function waitFor(fn, timeout = 15000) {
  const end = Date.now() + timeout
  while (!fn() && Date.now() < end) await sleep(50)
  assert.ok(fn(), "Expected condition not reached")
}

function fixture(t, profile = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-docker-recovery-"))
  const cidDir = fs.mkdtempSync(path.join(home, "containers-"))
  const cleanups = []
  let state
  t.after(async () => {
    while (cleanups.length) await cleanups.pop()()
    if (state) await state.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  const remote = "git@gitlab.test:team/project.git", origin = "https://gantus.test", team = "board"
  const root = path.join(home, ".local/state/harness/tasker", hash([origin, team, remote])), c = { root }
  const file = path.join(home, "test.json"), bin = path.join(home, "bin"), locks = path.join(home, "runtime-locks")
  fs.mkdirSync(bin, { recursive: true })
  fs.mkdirSync(locks)
  for (const name of ["board.lock", "repository.lock"]) fs.writeFileSync(path.join(locks, name), "")
  fs.writeFileSync(file, JSON.stringify({
    enabled: true, backend: "docker", remote, baseBranch: "main", branchPrefix: "feature", envFile: "test.env",
    pollSeconds: 1, memoryPerJobMiB: Number.MAX_SAFE_INTEGER, ...profile
  }), { mode: 0o600 })
  fs.writeFileSync(path.join(home, "test.env"), "GANTUS_BASE_URL=" + origin +
    "\nGANTUS_TEAM_ID=" + team + "\nGANTUS_USER_ID=42\nGANTUS_SESSION_COOKIE=session=x" +
    "\nGANTUS_REVIEW_COLUMN_ID=review\nGANTUS_REVIEW_FROM_COLUMN_IDS=work\nGITLAB_TOKEN=test-token\n", { mode: 0o600 })
  state = openState(root)
  state.add({ id: "one", key: "STR-1", phase: "building", cycle: 2, branch: "feature/STR-1" })
  const job = state.get("one"), dir = checkout(c, job)
  fs.mkdirSync(dir, { recursive: true })
  const git = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git(dir, "init", "-b", job.branch)
  for (const cycle of [1, 2]) {
    fs.mkdirSync(cycleDir(c, job, cycle), { recursive: true })
    atomicJSON(path.join(cycleDir(c, job, cycle), "session.json"), { cycle, root: dir, sessionID: "ses_cycle" + cycle })
  }
  return { c, home, root, locks, bin, file, dir, state, job, git, cidDir, onCleanup: fn => cleanups.push(fn) }
}

function lockedRun({ home, locks, root, file }, operation, ...args) {
  return spawnSync("docker", [
    "run", "--rm", ...dockerOptions(home, locks), "--entrypoint", "flock", dockerTestImage,
    "/run/tasker/locks/repository.lock", "flock", "/run/tasker/locks/board.lock", "flock",
    path.join(root, "service.lock"), "node", "/opt/harness/tasker/controller.mjs", operation, file, ...args
  ], { encoding: "utf8", timeout: 30000 })
}

function serviceCurl({ job, task }) {
  return "#!/usr/bin/env node\n" + `
const assert = require("node:assert/strict"), fs = require("node:fs")
const { execFileSync } = require("node:child_process")
const args = process.argv.slice(2), url = new URL(args.at(-1))
const route = decodeURIComponent(url.pathname), method = args[args.indexOf("--request") + 1]
const headers = fs.readFileSync(0, "utf8"), fixture = process.env.HOME + "/services.json"
const data = JSON.parse(fs.readFileSync(fixture, "utf8"))
const id = ${JSON.stringify(job.id)}, key = ${JSON.stringify(job.key)}, branch = ${JSON.stringify(job.branch)}
const task = ${JSON.stringify(task)}
const sha = () => execFileSync("git", ["--git-dir=" + process.env.HOME + "/remote.git", "rev-parse", "refs/heads/" + branch], { encoding: "utf8" }).trim()
let result
if (url.host === "gitlab.test") {
  assert.equal(headers, "PRIVATE-TOKEN: test-token\\n")
  const project = "/api/v4/projects/team/project"
  if (route === "/api/v4/user" && method === "GET") result = { id: 7 }
  else if (route === project + "/repository/branches/" + branch && method === "GET") result = { name: branch, commit: { id: sha() } }
  else if (route === project + "/merge_requests" && method === "GET") result = data.mr ? [data.mr] : []
  else if (route === project + "/merge_requests/3" && method === "GET") result = data.mr
  else if (route === project + "/merge_requests/3/discussions" && method === "GET") result = []
} else {
  assert.equal(url.host, "gantus.test")
  assert.match(headers, /^Cookie: session=x\\n/)
  if (route === "/api/auth/me" && method === "GET") result = { id: 42, employeeId: "fixture" }
  else if (route === "/api/data/bootstrap" && method === "GET") result = {
    departments: [{ id: "dep", teamComments: { Team: true } }],
    tasks: [{ ...task, id, taskKey: key, dept: "dep", team: "Team", assignee: "fixture" }]
  }
  else if (route === "/api/kanban/boards/board" && method === "GET") result = {
    board: { id: "board", deptId: "dep", teamId: "board", teamName: "Team" },
    columns: [["todo", "todo"], ["work", "inprogress"], ["review", "review"]].map(([id, status]) => ({ id, status, boardId: "board" })),
    cards: [{ id, columnId: data.column }]
  }
  else if (route === "/api/data/tasks/" + id && method === "GET") result = { ...task, id, taskKey: key, dept: "dep", team: "Team", assignee: "fixture" }
  else if (method === "GET" && ["/api/data/tasks/" + id + "/checklist", "/api/attachments/" + id].includes(route)) result = []
  else if (route === "/api/data/tasks/" + id + "/comments" && method === "GET") result = data.comments
}
assert.notEqual(result, undefined, method + " " + route)
process.stdout.write(JSON.stringify(result) + "\\n200")
`
}

test("Docker controller returns after review and survives stop/restart with pause/resume", {
  skip: skipImage
}, async t => {
  const f = fixture(t)
  const { c, home, bin, locks, dir, state, job, git } = f
  const bare = path.join(home, "remote.git")
  git(home, "init", "--bare", bare)
  git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "verified")
  const head = git(dir, "rev-parse", "HEAD")
  git(dir, "push", bare, job.branch)
  const task = { name: "Verified task", desc: "A verified change", priority: null, checklist: [], attachments: [] }
  fs.writeFileSync(path.join(bin, "curl"), serviceCurl({ job, task }), { mode: 0o700 })
  const services = path.join(home, "services.json")
  atomicJSON(services, {
    column: "work", comments: [], events: [],
    mr: {
      iid: 3, source_branch: job.branch, target_branch: "main", state: "opened",
      source_project_id: 1, target_project_id: 1, sha: head, author: { id: 7 }
    }
  })
  state.save(job, {
    phase: "awaiting_review", generation: 1, mr: 3, publishedHead: head, lastColumn: "review",
    task, seen: [], feedback: []
  })

  const first = await launchServe(f, "serve-1")
  await waitFor(() => state.get(job.id).phase === "queued")
  const returned = state.get(job.id)
  assert.equal(returned.cycle, 3)
  assert.equal(returned.generation, 1)
  assert.equal(returned.branch, job.branch)
  assert.equal(returned.mr, 3)
  assert.equal(returned.sourceColumn, "work")
  assert.equal(returned.returnColumn, "review")
  assert.deepEqual(returned.previousPublication, { branch: job.branch, mr: 3, publishedHead: head, generation: 1 })
  assert.ok(returned.feedback.some(item => item.source === "return"))
  assert.deepEqual(JSON.parse(fs.readFileSync(services, "utf8")).events, [])

  await first.stop()
  const stopped = state.get(job.id)
  assert.equal(stopped.phase, "queued")
  assert.equal(stopped.cycle, 3)
  assert.equal(stopped.previousPublication.branch, job.branch)
  assert.equal(stopped.previousPublication.mr, 3)
  assert.equal(state.mode("STR-1", job.id), "auto")
  const paused = lockedRun(f, "pause", "STR-1")
  assert.equal(paused.status, 0, paused.stderr)
  assert.equal(state.mode("STR-1", job.id), "paused")

  const before = state.meta("lastPoll")?.at ?? 0
  const second = await launchServe(f, "serve-2")
  await waitFor(() => {
    const poll = state.meta("lastPoll")
    return poll?.ok === true && poll.at > before
  })
  assert.equal(state.get(job.id).phase, "queued")
  assert.equal(state.mode("STR-1", job.id), "paused")
  assert.equal(second.stderr(), "")
  await second.stop()
  const resumed = lockedRun(f, "resume", "STR-1")
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.equal(state.mode("STR-1", job.id), "auto")
})

test("production entrypoint dispatches controller on an isolated fixture", {
  skip: skipImage
}, t => {
  const f = fixture(t)
  const { home, locks, state, job, file } = f
  const entry = (...args) => spawnSync("docker", [
    "run", "--rm", ...dockerOptions(home, locks), dockerTestImage, ...args
  ], { encoding: "utf8", timeout: 30000 })

  const missing = entry()
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /Pass controller operation and profile path/)

  const status = entry("status", file, "--json")
  assert.equal(status.status, 0, status.stderr)
  assert.equal(JSON.parse(status.stdout).jobs[0].id, job.id)

  const paused = entry("pause", file, "STR-1")
  assert.equal(paused.status, 0, paused.stderr)
  assert.equal(state.mode("STR-1", job.id), "paused")

  const resumed = entry("resume", file, "STR-1")
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.equal(state.mode("STR-1", job.id), "auto")
})
