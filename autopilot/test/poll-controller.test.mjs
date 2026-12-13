import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"
import { hash, openState } from "../state.mjs"
import { claim } from "../runtime.mjs"

const controller = new URL("../controller.mjs", import.meta.url).href
const project = new URL("../project.mjs", import.meta.url).href
const database = new URL("../state.mjs", import.meta.url).href

async function startController(t, server, profile = {}, jobs = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-poll-"))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${server.address().port}`
  const remote = "git@gitlab.test:team/project.git"
  const root = path.join(home, ".local/state/harness/autopilot", hash([origin, "team", remote]))
  const bin = path.join(home, "bin")
  fs.mkdirSync(bin)
  const curl = spawnSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).stdout.trim()
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh
for arg do
  case "$arg" in
    https://gitlab.test/api/v4/user) printf '{"id":5}\\n200'; exit 0 ;;
    https://gitlab.test/api/v4/*/merge_requests/1) printf '{"iid":1,"source_branch":"feature/STR-1","target_branch":"main","source_project_id":1,"target_project_id":1,"state":"opened","sha":"head"}\\n200'; exit 0 ;;
    https://gitlab.test/*) printf '{}\\n503'; exit 0 ;;
  esac
done
exec ${JSON.stringify(curl)} "$@"
`, { mode: 0o700 })
  const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1" = "ls-remote" ]; then exit 1; fi
exec ${JSON.stringify(git)} "$@"
`, { mode: 0o700 })
  const file = path.join(home, "profile.json")
  fs.writeFileSync(file, JSON.stringify({
    enabled: true, remote, baseBranch: "main", branchPrefix: "feature",
    memoryPerJobMiB: Number.MAX_SAFE_INTEGER, ...profile
  }), { mode: 0o600 })
  fs.writeFileSync(path.join(home, "profile.env"), [
    "GANTUS_BASE_URL=" + origin, "GANTUS_TEAM_ID=team", "GANTUS_USER_ID=42", "GANTUS_SESSION_COOKIE=session=fixture",
    "GANTUS_REVIEW_COLUMN_ID=review", "GANTUS_REVIEW_FROM_COLUMN_IDS=work", "GITLAB_TOKEN=fixture", ""
  ].join("\n"), { mode: 0o600 })
  const state = openState(root)
  for (const job of jobs) state.add(job)
  const program = `
    import { serve } from ${JSON.stringify(controller)}
    import { config } from ${JSON.stringify(project)}
    import { openState } from ${JSON.stringify(database)}
    const c = config(${JSON.stringify(file)})
    const state = openState(c.root)
    try { await serve(c, state) } finally { state.close() }
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
    env: { ...process.env, HOME: home, PATH: bin + ":" + process.env.PATH }, stdio: ["ignore", "ignore", "pipe"]
  })
  let stderr = ""
  child.stderr.on("data", chunk => { stderr += chunk })
  const exited = once(child, "exit")
  t.after(async () => {
    child.kill("SIGKILL")
    server.closeAllConnections()
    server.close()
    await exited
    state.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  return { child, exited, state, stderr: () => stderr }
}

test("the controller stops while the board API is still withholding a response", async t => {
  const server = createServer()
  const pending = once(server, "request", { signal: AbortSignal.timeout(5000) })
  const { child, exited, stderr } = await startController(t, server)
  const [request] = await pending
  assert.equal(request.url, "/api/auth/me")

  child.kill("SIGTERM")

  const outcome = await Promise.race([
    exited,
    once(AbortSignal.timeout(2500), "abort").then(() => null)
  ])
  assert.deepEqual(outcome, [0, null], "Controller did not stop before the API responded: " + stderr())
})

test("the controller keeps refreshing queue capacity while the poll is pending", async t => {
  const server = createServer()
  const pending = once(server, "request", { signal: AbortSignal.timeout(5000) })
  const { state } = await startController(t, server)
  await pending

  const deadline = AbortSignal.timeout(2000)
  while (!state.meta("capacity") && !deadline.aborted) await sleep(25)

  assert.equal(state.meta("capacity")?.active, 0)
  assert.equal(state.meta("lastPoll"), null)
  assert.ok(state.meta("pollingSince"))
})

function boardServer(cards, readDetails) {
  const board = {
    board: { id: "board", deptId: "dept", teamId: "team", teamName: "Team" },
    columns: [["todo", "todo"], ["work", "inprogress"], ["review", "review"]]
      .map(([id, status]) => ({ id, boardId: "board", status })),
    cards: cards.map(({ id, columnId }) => ({ id, columnId }))
  }
  return createServer(async (request, response) => {
    const payloads = {
      "/api/auth/me": { id: 42, employeeId: "employee" },
      "/api/data/bootstrap": {
        departments: [{ id: "dept", tag: "STR", teamComments: { Team: true } }],
        tasks: cards.map(({ id, taskKey }) => ({ id, taskKey, dept: "dept", team: "Team", assignee: "employee" }))
      },
      "/api/kanban/boards/team": board
    }
    const payload = payloads[request.url] ?? await readDetails?.(request.url)
    response.setHeader("content-type", "application/json")
    response.statusCode = payload === undefined ? 503 : 200
    response.end(JSON.stringify(payload ?? {}))
  })
}

async function firstPoll(state) {
  const deadline = AbortSignal.timeout(5000)
  while (!state.meta("lastPoll") && !deadline.aborted) await sleep(25)
  assert.equal(state.meta("lastPoll")?.ok, true, JSON.stringify(state.meta("pollError")))
}

test("claim honors the persisted ten-minute deadline rather than the polling interval", t => {
  const createdAt = 1_000_000
  let now = createdAt + 599_999
  t.mock.method(Date, "now", () => now)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-claim-window-"))
  const previous = openState(root)
  previous.add({ id: "one", key: "STR-1", phase: "queued", cycle: 1, createdAt })
  previous.close()
  const state = openState(root)
  t.after(() => {
    state.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const job = state.get("one")
  let reads = 0
  const c = {
    interval: 15_000,
    get gantus() {
      reads++
      throw new Error("board read")
    }
  }
  assert.equal(claim(c, state, job), job)
  now++
  state.setMode(job.key, "manual", job.id)
  assert.equal(claim(c, state, job), job)
  assert.equal(reads, 0)

  state.setMode(job.key, "auto", job.id)
  assert.throws(() => claim(c, state, job), /board read/)
  assert.equal(reads, 1)
  assert.throws(() => claim(c, state, { ...job, cycle: 2, createdAt: now }), /board read/)
  assert.throws(() => claim(c, state, { ...job, phase: "claiming", createdAt: now }), /board read/)
})

test("board discovery fetches details and queues only the exact configured card", async t => {
  const detailReads = []
  const server = boardServer([
    { id: "selected", taskKey: "STR-2", columnId: "todo" },
    { id: "excluded", taskKey: "STR-20", columnId: "todo" }
  ], route => { detailReads.push(route); return [] })
  const { state } = await startController(t, server, { taskKeys: ["STR-2"] })

  await firstPoll(state)

  assert.equal(state.get("selected")?.phase, "queued")
  assert.equal(state.get("excluded"), undefined)
  assert.deepEqual(detailReads.sort(), [
    "/api/attachments/selected",
    "/api/data/tasks/selected/checklist",
    "/api/data/tasks/selected/comments"
  ])
})

test("repeated polling preserves first discovery and does not attempt early reservation", async t => {
  const server = boardServer([{ id: "one", taskKey: "STR-1", columnId: "todo" }], () => [])
  const { state } = await startController(t, server, { pollSeconds: 1, memoryPerJobMiB: 1, diskPerJobMiB: 1 })
  await firstPoll(state)
  const first = state.get("one")
  const firstPollAt = state.meta("lastPoll").at
  const deadline = AbortSignal.timeout(8000)

  while (state.meta("lastPoll").at === firstPollAt && !deadline.aborted) await sleep(25)

  assert.ok(state.meta("lastPoll").at > firstPollAt, "The completed reader must allow another poll")
  assert.equal(state.get("one").createdAt, first.createdAt)
  assert.equal(state.get("one").phase, "queued")
  assert.equal(state.get("one").workerAttempt, undefined)
  assert.equal(state.meta("capacity").hostReservations, 0)
})

test("discovery discards feedback read across a manual-to-auto ownership change", async t => {
  let provideState
  const stateReady = new Promise(resolve => { provideState = resolve })
  const server = boardServer([{ id: "one", taskKey: "STR-1", columnId: "todo" }], async route => {
    if (route.endsWith("/comments")) {
      const state = await stateReady
      state.setMode("STR-1", "manual", "one")
      state.setMode("STR-1", "auto", "one")
    }
    return []
  })
  const { state } = await startController(t, server)
  provideState(state)

  await firstPoll(state)

  assert.equal(state.mode("STR-1", "one"), "auto")
  assert.equal(state.get("one"), undefined)
})

test("a failed review feedback read respects the profile attempt budget", async t => {
  const server = boardServer([{ id: "one", taskKey: "STR-1", columnId: "review" }], () => [])
  const { state } = await startController(t, server, { maxNoProgressAttempts: 1 }, [
    { id: "one", key: "STR-1", phase: "awaiting_review", cycle: 1, branch: "feature/STR-1", mr: 1, publishedHead: "head" }
  ])

  await firstPoll(state)
  const job = state.get("one")
  assert.match(state.meta("feedbackError")?.reason, /GitLab temporarily unavailable/)
  assert.equal(job.blockedFrom, "awaiting_review")
  assert.equal(job.phase, "blocked")
  assert.equal(job.readRetries, 1)
  assert.match(job.reason, /GitLab temporarily unavailable/)
})
