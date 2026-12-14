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
import { folder } from "../project.mjs"

const controller = new URL("../controller.mjs", import.meta.url).href
const project = new URL("../project.mjs", import.meta.url).href
const database = new URL("../state.mjs", import.meta.url).href
const runtime = new URL("../runtime.mjs", import.meta.url).href

async function startController(t, server, profile = {}, jobs = [], { manualPriorities = "", claimId, allowClaimGit = false, ownership = [], beforeStart } = {}) {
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
    https://gitlab.test/api/v4/user) cat >/dev/null; printf '{"id":5}\\n200'; exit 0 ;;
    https://gitlab.test/api/v4/*/merge_requests/1) cat >/dev/null; printf '{"iid":1,"source_branch":"feature/STR-1","target_branch":"main","source_project_id":1,"target_project_id":1,"state":"opened","sha":"head"}\\n200'; exit 0 ;;
    https://gitlab.test/*) cat >/dev/null; printf '{}\\n503'; exit 0 ;;
  esac
done
exec ${JSON.stringify(curl)} "$@"
`, { mode: 0o700 })
  const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
for arg do
  if [ "$arg" = "ls-remote" ]; then exit ${allowClaimGit ? 0 : 1}; fi
done
exec ${JSON.stringify(git)} "$@"
`, { mode: 0o700 })
  const file = path.join(home, "profile.json")
  fs.writeFileSync(file, JSON.stringify({
    enabled: true, remote, baseBranch: "main", branchPrefix: "feature",
    memoryPerJobMiB: Number.MAX_SAFE_INTEGER, ...profile
  }), { mode: 0o600 })
  fs.writeFileSync(path.join(home, "profile.env"), [
    "GANTUS_BASE_URL=" + origin, "GANTUS_TEAM_ID=team", "GANTUS_USER_ID=42", "GANTUS_SESSION_COOKIE=session=fixture",
    "GANTUS_REVIEW_COLUMN_ID=review", "GANTUS_REVIEW_FROM_COLUMN_IDS=work", "GITLAB_TOKEN=fixture",
    `AUTOPILOT_MANUAL_PRIORITIES=${manualPriorities}`, ""
  ].join("\n"), { mode: 0o600 })
  const state = openState(root)
  for (const job of jobs) state.add(job)
  for (const row of ownership) state.setMode(...row)
  beforeStart?.({ root, state })
  const program = `
    import { serve } from ${JSON.stringify(controller)}
    import { claim } from ${JSON.stringify(runtime)}
    import { config } from ${JSON.stringify(project)}
    import { openState } from ${JSON.stringify(database)}
    const c = config(${JSON.stringify(file)})
    const state = openState(c.root)
    const claimId = ${JSON.stringify(claimId)}
    try {
      if (claimId) claim(c, state, state.get(claimId))
      else await serve(c, state)
    } finally { state.close() }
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
  return { child, exited, root, state, stderr: () => stderr }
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

function boardServer(cards, readDetails, beforeRead) {
  const board = {
    board: { id: "board", deptId: "dept", teamId: "team", teamName: "Team" },
    columns: [["todo", "todo"], ["work", "inprogress"], ["review", "review"]]
      .map(([id, status]) => ({ id, boardId: "board", status }))
  }
  return createServer(async (request, response) => {
    await beforeRead?.(request.url)
    const payloads = {
      "/api/auth/me": { id: 42, employeeId: "employee" },
      "/api/data/bootstrap": {
        departments: [{ id: "dept", tag: "STR", teamComments: { Team: true } }],
        tasks: cards.map(({ id, taskKey, priority }) => ({ id, taskKey, priority, dept: "dept", team: "Team", assignee: "employee" }))
      },
      "/api/kanban/boards/team": { ...board, cards: cards.map(({ id, columnId }) => ({ id, columnId })) }
    }
    const payload = payloads[request.url] ?? await readDetails?.(request.url, request.method)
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

for (const kind of ["directory", "fifo"]) {
  test("invalid worker log isolates the job instead of stopping the controller: " + kind, async t => {
    const job = { id: "one", key: "STR-1", phase: "queued", cycle: 1,
      sourceColumn: "todo", createdAt: Date.now() - 600_000 }
    const server = boardServer([{ id: job.id, taskKey: job.key, columnId: "todo" }], () => [])
    const { state, child } = await startController(t, server,
      { pollSeconds: 1, memoryPerJobMiB: 1, diskPerJobMiB: 1 }, [job], {
        beforeStart: ({ root }) => {
          const log = path.join(folder({ root }, job), "worker.log")
          fs.mkdirSync(path.dirname(log), { recursive: true })
          if (kind === "directory") fs.mkdirSync(log)
          else assert.equal(spawnSync("mkfifo", [log]).status, 0)
        }
      })
    await firstPoll(state)
    const deadline = AbortSignal.timeout(8000)
    while (state.get(job.id).phase !== "blocked" && !deadline.aborted) await sleep(25)
    assert.equal(state.get(job.id).phase, "blocked")
    assert.equal(state.get(job.id).blockedFrom, "queued")
    assert.equal(child.exitCode, null)
    const first = state.meta("lastPoll").at
    const next = AbortSignal.timeout(8000)
    while (state.meta("lastPoll").at === first && !next.aborted) await sleep(25)
    assert.ok(state.meta("lastPoll").at > first)
    assert.equal(state.meta("capacity").hostReservations, 0)
  })
}

test("an unreadable job record isolates the job instead of stopping the controller", async t => {
  const corrupt = { id: "corrupt", key: "STR-1", phase: "queued", cycle: 1, sourceColumn: "todo", createdAt: Date.now() - 600_000 }
  const healthy = { id: "healthy", key: "STR-2", phase: "queued", cycle: 1, sourceColumn: "todo", createdAt: Date.now() - 600_000 }
  const server = boardServer([
    { id: corrupt.id, taskKey: corrupt.key, columnId: "todo" },
    { id: healthy.id, taskKey: healthy.key, columnId: "todo" }
  ], () => [])
  const { state, child } = await startController(t, server,
    { pollSeconds: 1, memoryPerJobMiB: 1, diskPerJobMiB: 1 }, [corrupt, healthy], {
      beforeStart: ({ root }) => {
        const cycle = path.join(folder({ root }, corrupt), "cycle-1")
        fs.mkdirSync(path.dirname(cycle), { recursive: true })
        fs.writeFileSync(cycle, "not a directory")
      }
    })
  await firstPoll(state)
  const deadline = AbortSignal.timeout(8000)
  while ((state.get(healthy.id).workerCrashes ?? 0) === 0 && !deadline.aborted) await sleep(25)
  // The scheduler still dispatched the healthy job while fencing the corrupt one.
  assert.ok((state.get(healthy.id).workerCrashes ?? 0) > 0)
  assert.equal(state.get(corrupt.id).phase, "queued")
  assert.equal(state.get(corrupt.id).workerAttempt, undefined)
  assert.equal(child.exitCode, null)
  const first = state.meta("lastPoll").at
  const next = AbortSignal.timeout(8000)
  while (state.meta("lastPoll").at === first && !next.aborted) await sleep(25)
  assert.ok(state.meta("lastPoll").at > first)
})

test("manual priorities persist before discovery and queued admission without reading details", async t => {
  const cards = [
    { id: "new", taskKey: "STR-1", columnId: "todo", priority: "P0" },
    { id: "queued", taskKey: "STR-2", columnId: "todo", priority: "P0" },
    { id: "paused", taskKey: "STR-3", columnId: "todo", priority: "P0" },
    { id: "replacement", taskKey: "STR-4", columnId: "todo", priority: "P0" },
    { id: "active", taskKey: "STR-5", columnId: "todo", priority: "P0" },
    { id: "feedback", taskKey: "STR-6", columnId: "todo", priority: "P0" }
  ]
  const detailReads = []
  const server = boardServer(cards, route => { detailReads.push(route); return [] })
  const createdAt = Date.now()
  const queued = { id: "queued", key: "STR-2", phase: "queued", cycle: 1, createdAt, sourceColumn: "todo", task: { priority: "P2" } }
  const active = { ...queued, id: "active", key: "STR-5", phase: "building" }
  const feedback = { ...queued, id: "feedback", key: "STR-6", cycle: 2 }
  const { root, state } = await startController(t, server, { pollSeconds: 1 }, [queued, active, feedback], {
    manualPriorities: "P0", ownership: [["STR-3", "paused", "paused"], ["STR-4", "auto", "original"]]
  })

  await firstPoll(state)
  assert.deepEqual(state.ownerships().map(({ key, mode, cardId }) => [key, mode, cardId]), [
    ["STR-1", "manual", "new"], ["STR-2", "manual", "queued"], ["STR-3", "paused", "paused"], ["STR-4", "auto", "original"]
  ])
  assert.equal(state.get("new"), undefined)
  assert.equal(state.get("queued").createdAt, createdAt)
  assert.equal(state.get("queued").phase, "queued")
  assert.equal(state.get("queued").workerAttempt, undefined)
  assert.equal(state.meta("capacity").hostReservations, 0)
  assert.deepEqual(detailReads, [])

  const nextPoll = async () => {
    const at = state.meta("lastPoll").at
    const deadline = AbortSignal.timeout(8000)
    while (state.meta("lastPoll").at === at && !deadline.aborted) await sleep(25)
    assert.ok(state.meta("lastPoll").at > at)
    assert.equal(state.meta("lastPoll").ok, true)
  }
  state.setMode("STR-1", "auto", "new")
  await nextPoll()
  assert.equal(state.mode("STR-1", "new"), "manual")
  assert.equal(state.get("new"), undefined)

  cards[0].priority = "P2"
  await nextPoll()
  const reopened = openState(root)
  try {
    assert.equal(reopened.mode("STR-1", "new"), "manual")
    assert.equal(reopened.get("new"), undefined)
  } finally { reopened.close() }

  state.setMode("STR-1", "auto", "new")
  await nextPoll()
  assert.equal(state.get("new")?.phase, "queued")
})

test("a fresh claim uses the current card priority before Git or card writes", async t => {
  const card = { id: "one", taskKey: "STR-1", columnId: "todo", priority: "P0" }
  const detailReads = []
  const server = boardServer([card], route => { detailReads.push(route); return [] })
  const createdAt = Date.now() - 600_000
  const job = { id: "one", key: "STR-1", phase: "queued", cycle: 1, createdAt, sourceColumn: "todo", task: { priority: "P2" } }
  const { state, exited, stderr } = await startController(t, server, {}, [job], { manualPriorities: "P0", claimId: "one" })

  assert.deepEqual(await exited, [0, null], stderr())
  assert.equal(state.mode(job.key, job.id), "manual")
  assert.equal(state.get(job.id).phase, "queued")
  assert.equal(state.get(job.id).createdAt, createdAt)
  assert.deepEqual(detailReads, [])
})

test("a fresh claim proceeds when the board priority no longer matches", async t => {
  const card = { id: "one", taskKey: "STR-1", columnId: "todo", priority: "P2" }
  const moves = []
  const server = boardServer([card], (route, method) => {
    if (method === "PATCH" && route === "/api/kanban/cards/one") {
      moves.push(route)
      card.columnId = "work"
    }
    return []
  })
  const job = { id: "one", key: "STR-1", phase: "queued", cycle: 1, sourceColumn: "todo",
    createdAt: Date.now() - 600_000, task: { priority: "P0" } }
  const { state, exited, stderr } = await startController(t, server, {}, [job], {
    manualPriorities: "P0", claimId: "one", allowClaimGit: true
  })

  assert.deepEqual(await exited, [0, null], stderr())
  assert.equal(state.mode(job.key, job.id), "auto")
  assert.equal(state.get(job.id).phase, "building")
  assert.deepEqual(moves, ["/api/kanban/cards/one"])
})

for (const change of ["priority", "ownership", "column"]) {
  test("claim rechecks " + change + " after reading task details", async t => {
    const card = { id: "one", taskKey: "STR-1", columnId: "todo", priority: "P2" }
    const job = { id: card.id, key: card.taskKey, phase: "queued", cycle: 1,
      sourceColumn: "todo", createdAt: Date.now() - 600_000, task: { priority: "P2" } }
    let provideState
    const stateReady = new Promise(resolve => { provideState = resolve })
    const moves = []
    const server = boardServer([card], async (route, method) => {
      if (method === "PATCH") moves.push(route)
      if (route === "/api/attachments/one") {
        if (change === "priority") card.priority = "P0"
        if (change === "column") card.columnId = "review"
        if (change === "ownership") {
          const state = await stateReady
          state.setMode(job.key, "manual", job.id)
          state.setMode(job.key, "auto", job.id)
        }
      }
      return []
    })
    const { state, exited, stderr } = await startController(t, server, {}, [job], {
      manualPriorities: "P0", claimId: job.id, allowClaimGit: true
    })
    provideState(state)
    const result = await exited
    if (change === "column") {
      assert.equal(result[0], 1, stderr())
      assert.match(stderr(), /Card moved since discovery/)
    } else assert.deepEqual(result, [0, null], stderr())
    assert.equal(state.get(job.id).phase, "queued")
    assert.equal(state.mode(job.key, job.id), change === "priority" ? "manual" : "auto")
    assert.deepEqual(moves, [])
  })
}

test("a matching priority does not interrupt reconciliation of an existing claim", async t => {
  const card = { id: "one", taskKey: "STR-1", columnId: "work", priority: "P0" }
  const detailReads = []
  const server = boardServer([card], route => { detailReads.push(route); return [] })
  const job = { id: card.id, key: card.taskKey, phase: "claiming", cycle: 1, sourceColumn: "todo" }
  const { state, exited, stderr } = await startController(t, server, {}, [job], { manualPriorities: "P0", claimId: card.id })

  assert.deepEqual(await exited, [0, null], stderr())
  assert.equal(state.mode(job.key, job.id), "auto")
  assert.equal(state.get(job.id).phase, "building")
  assert.deepEqual(detailReads, [])
})

for (const operation of ["discovery", "claim"]) {
  test(`${operation} defers a matching priority after handback during the board read`, async t => {
    const card = { id: "one", taskKey: "STR-1", columnId: "todo", priority: "P0" }
    let provideState
    const stateReady = new Promise(resolve => { provideState = resolve })
    const detailReads = []
    const server = boardServer([card], route => { detailReads.push(route); return [] }, async route => {
      if (route !== "/api/auth/me") return
      const state = await stateReady
      state.setMode(card.taskKey, "manual", card.id)
      state.setMode(card.taskKey, "auto", card.id)
    })
    const claimId = operation === "claim" ? card.id : undefined
    const jobs = claimId ? [{ id: card.id, key: card.taskKey, phase: "queued", cycle: 1,
      sourceColumn: "todo", createdAt: Date.now() - 600_000 }] : []
    const { state, exited, stderr } = await startController(t, server, {}, jobs, { manualPriorities: "P0", claimId })
    provideState(state)

    if (claimId) assert.deepEqual(await exited, [0, null], stderr())
    else await firstPoll(state)
    assert.equal(state.mode(card.taskKey, card.id), "auto")
    assert.equal(state.get(card.id)?.phase, jobs[0]?.phase)
    assert.deepEqual(detailReads, [])
  })
}

test("a saved manual card stays excluded when the profile starts without the rule", async t => {
  const card = { id: "one", taskKey: "STR-1", columnId: "todo", priority: "P0" }
  const detailReads = []
  const server = boardServer([card], route => { detailReads.push(route); return [] })
  const { state } = await startController(t, server, {}, [], { ownership: [[card.taskKey, "manual", card.id]] })

  await firstPoll(state)
  assert.equal(state.mode(card.taskKey, card.id), "manual")
  assert.equal(state.get(card.id), undefined)
  assert.deepEqual(detailReads, [])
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
