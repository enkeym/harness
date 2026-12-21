import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"
import { DatabaseSync } from "node:sqlite"
import { hash, openState } from "../state.mjs"
import { claim, jobLock } from "../runtime.mjs"
import { folder } from "../project.mjs"
import { createAdmission } from "../admission.mjs"
import { recoverWriter, recordWorkerError } from "../controller.mjs"
import { claimWindowElapsed } from "../session-policy.mjs"

const controller = new URL("../controller.mjs", import.meta.url).href
const project = new URL("../project.mjs", import.meta.url).href
const database = new URL("../state.mjs", import.meta.url).href
const runtime = new URL("../runtime.mjs", import.meta.url).href

async function startController(t, server, profile = {}, jobs = [], { manualPriorities = "", claimId, allowClaimGit = false, claimPauseMode, ownership = [], beforeStart, gitDelayMs = 0, failGitClone = false, hangWorkers = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-poll-"))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${server.address().port}`
  const remote = "git@gitlab.test:team/project.git"
  const root = path.join(home, ".local/state/harness/tasker", hash([origin, "team", remote]))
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
  if [ "$arg" = "ls-remote" ]; then ${gitDelayMs > 0 ? `sleep ${gitDelayMs / 1000}; ` : ""}exit ${allowClaimGit ? 0 : 1}; fi
  ${failGitClone ? 'if [ "$arg" = "clone" ]; then exit 1; fi' : ""}
done
exec ${JSON.stringify(git)} "$@"
`, { mode: 0o700 })
  const workerPids = path.join(home, "worker-pids")
  const flock = spawnSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).stdout.trim()
  fs.writeFileSync(path.join(bin, "flock"), `#!/bin/sh
case " $* " in
  *"/controller.mjs worker "*)
    printf '%s\\n' "$$" >> ${JSON.stringify(workerPids)}
    ${hangWorkers ? "exec sleep 30" : `exec ${JSON.stringify(flock)} "$@"`}
    ;;
  *) exec ${JSON.stringify(flock)} "$@" ;;
esac
`, { mode: 0o700 })
  const file = path.join(home, "profile.json")
  fs.writeFileSync(file, JSON.stringify({
    enabled: true, remote, baseBranch: "main", branchPrefix: "feature",
    memoryPerJobMiB: Number.MAX_SAFE_INTEGER, ...profile
  }), { mode: 0o600 })
  fs.writeFileSync(path.join(home, "profile.env"), [
    "GANTUS_BASE_URL=" + origin, "GANTUS_TEAM_ID=team", "GANTUS_USER_ID=42", "GANTUS_SESSION_COOKIE=session=fixture",
    "GANTUS_REVIEW_COLUMN_ID=review", "GANTUS_REVIEW_FROM_COLUMN_IDS=work", "GITLAB_TOKEN=fixture",
    `TASKER_MANUAL_PRIORITIES=${manualPriorities}`, ""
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
    const pauseMode = ${JSON.stringify(claimPauseMode)}
    const claimState = pauseMode ? new Proxy(state, {
      get(target, property) {
        if (property === "saveAutomatic") return (job, patch, ownershipVersion) => {
          const saved = target.saveAutomatic(job, patch, ownershipVersion)
          if (saved && patch?.phase === "claiming") target.setMode(job.key, pauseMode, job.id, "auto")
          return saved
        }
        const value = target[property]
        return typeof value === "function" ? value.bind(target) : value
      }
    }) : state
    try {
      if (claimId) claim(c, claimState, state.get(claimId))
      else await serve(c, claimState)
    } finally { state.close() }
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
    env: { ...process.env, HOME: home, PATH: bin + ":" + process.env.PATH }, stdio: ["ignore", "ignore", "pipe"],
    detached: true
  })
  let stderr = ""
  child.stderr.on("data", chunk => { stderr += chunk })
  const exited = once(child, "exit")
  const signalGroup = (pid, signal) => {
    try { process.kill(-pid, signal); return true } catch (error) {
      if (error.code === "ESRCH") return false
      throw error
    }
  }
  const groupAlive = pid => {
    try { process.kill(-pid, 0); return true } catch (error) {
      if (error.code === "ESRCH") return false
      throw error
    }
  }
  const workerGroups = () => fs.existsSync(workerPids)
    ? [...new Set(fs.readFileSync(workerPids, "utf8").split("\n").map(Number)
      .filter(pid => Number.isSafeInteger(pid) && pid > 1))]
    : []
  const waitGroupsGone = async (pids, timeout) => {
    const deadline = Date.now() + timeout
    while (pids.some(groupAlive)) {
      if (Date.now() >= deadline) return false
      await sleep(10)
    }
    return true
  }
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    signalGroup(child.pid, "SIGTERM")
    const stopped = await Promise.race([
      exited.then(() => true),
      once(AbortSignal.timeout(3000), "abort").then(() => false)
    ])
    if (!stopped) {
      signalGroup(child.pid, "SIGKILL")
      await exited
    }
    if (groupAlive(child.pid)) {
      signalGroup(child.pid, "SIGKILL")
      if (!await waitGroupsGone([child.pid], 2000))
        throw new Error("Controller process group did not exit before cleanup")
    }
    const workers = workerGroups().filter(groupAlive)
    if (workers.length) {
      for (const pid of workers) signalGroup(pid, "SIGTERM")
      if (!await waitGroupsGone(workers, 1000)) {
        for (const pid of workers.filter(groupAlive)) signalGroup(pid, "SIGKILL")
        if (!await waitGroupsGone(workers, 2000))
          throw new Error("Detached worker process group did not exit before cleanup")
      }
    }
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

test("graceful shutdown releases its host reservation before exit", async t => {
  const server = boardServer([{ id: "one", taskKey: "STR-1", columnId: "todo" }], () => [])
  const job = { id: "one", key: "STR-1", phase: "queued", cycle: 1, createdAt: Date.now() - 600_000,
    sourceColumn: "todo", task: { priority: "P2" } }
  const { child, exited, root, state, stderr } = await startController(t, server,
    { pollSeconds: 1, memoryPerJobMiB: 1, diskPerJobMiB: 1 }, [job], { allowClaimGit: true, gitDelayMs: 30000, hangWorkers: true })
  await firstPoll(state)
  const deadline = AbortSignal.timeout(8000)
  while (!state.get("one").workerAttempt && !deadline.aborted) await sleep(25)
  assert.ok(state.get("one").workerAttempt, stderr())
  const db = new DatabaseSync(path.join(path.dirname(root), "admission.sqlite"))
  t.after(() => db.close?.())
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM reservations").get().n
  assert.equal(count(), 1)

  child.kill("SIGTERM")
  const outcome = await Promise.race([
    exited,
    once(AbortSignal.timeout(2500), "abort").then(() => null)
  ])

  assert.deepEqual(outcome, [0, null], "Controller did not stop after SIGTERM: " + stderr())
  assert.equal(count(), 0, "Reservation survived graceful shutdown")
})

test("a per-key conflict skips that job and still admits another ready task", async t => {
  const server = boardServer([], () => [])
  const createdAt = Date.now() - 600_000
  const jobs = [
    { id: "one", key: "STR-1", phase: "queued", cycle: 1, createdAt, sourceColumn: "todo", task: { priority: "P1" } },
    { id: "two", key: "STR-2", phase: "queued", cycle: 1, createdAt: createdAt + 1, sourceColumn: "todo", task: { priority: "P2" } }
  ]
  const { state, stderr } = await startController(t, server,
    { pollSeconds: 1, memoryPerJobMiB: 1, diskPerJobMiB: 1 }, jobs, {
      beforeStart({ root }) {
        const admission = createAdmission(path.dirname(root))
        const jobDir = path.join(root, "jobs", hash("one"))
        const token = admission.reserve({ key: hash([root, "one"]),
          lockfile: path.join(jobDir, "job.lock"),
          execution: path.join(jobDir, "cycle-1", "execution.lock"), memory: 1, disk: 1 })
        assert.ok(token)
        admission.close()
      }
    })
  await firstPoll(state)
  const deadline = AbortSignal.timeout(8000)
  while (!state.get("two").workerAttempt && !deadline.aborted) await sleep(25)

  assert.ok(state.get("two").workerAttempt, "Second ready task was starved by a per-key reservation: " + stderr())
  assert.equal(state.get("one").workerAttempt, undefined)
})

test("recoverWriter recovers a dead native turn and releases its retry fence", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-native-recover-"))
  const root = path.join(home, "state")
  const c = { root, remote: "git@gitlab.test:team/project.git", base: "main", taskKeyPrefix: "STR", prefix: "feature" }
  const state = openState(root)
  t.after(() => { state.close(); fs.rmSync(home, { recursive: true, force: true }) })
  const turn = "00000000-0000-4000-8000-000000000001"
  const now = Date.now()
  state.add({ id: "one", key: "STR-1", phase: "building", cycle: 1, branch: "feature/STR-1",
    startHead: "head", createdAt: now - 600_000, sourceColumn: "todo", task: { priority: "P2" },
    workerAttempt: "dead-token", turnStarted: true })
  const job = state.get("one")
  const jobDir = path.join(root, "jobs", hash("one"))
  fs.mkdirSync(path.join(jobDir, "cycle-1"), { recursive: true })
  fs.writeFileSync(path.join(jobDir, "execution.json"), JSON.stringify({
    version: 1, root, id: "one", cycle: 1, phase: "build", backend: "native", turn
  }))
  const victim = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" })
  const victimExit = once(victim, "exit")
  t.after(() => { try { process.kill(-victim.pid, "SIGKILL") } catch {} })
  fs.writeFileSync(path.join(jobDir, "cycle-1", "turn.json"), JSON.stringify({
    version: 2, root, id: "one", cycle: 1, phase: "build", turn,
    writerTag: "a".repeat(8) + "-" + "a".repeat(4) + "-4" + "a".repeat(3) + "-" + "a".repeat(4) + "-" + "a".repeat(12),
    pid: victim.pid, startedAt: now - 1000, outcome: "running"
  }))
  const holder = spawn("flock", ["-x", jobLock(c, job), "sh", "-c", "echo held; exec sleep 30"], {
    detached: true, stdio: ["ignore", "pipe", "ignore"]
  })
  t.after(() => { try { process.kill(-holder.pid, "SIGKILL") } catch {} })
  await once(holder.stdout, "data")

  assert.equal(await recoverWriter(c, state, "one"), false, "Live native writer was recovered prematurely")
  assert.equal(state.get("one").workerAttempt, "dead-token")
  assert.equal(fs.existsSync(path.join(jobDir, "execution.json")), true)

  process.kill(-victim.pid, "SIGKILL")
  await victimExit
  assert.equal(await recoverWriter(c, state, "one"), true, "Dead native writer was never recovered")
  const recoveredState = state.get("one")
  assert.equal(recoveredState.workerAttempt, null)
  assert.match(recoveredState.reason, /Recovered dead native writer/)
  assert.equal(recoveredState.retryAt, 0)
  const recovered = JSON.parse(fs.readFileSync(path.join(jobDir, "cycle-1", "turn.json"), "utf8"))
  assert.equal(recovered.outcome, "crashed")
  assert.equal(recovered.stopConfirmed, true)
  assert.equal(fs.existsSync(path.join(jobDir, "execution.json")), false)
  assert.equal(await recoverWriter(c, state, "one"), false)
})

function boardServer(cards, readDetails, beforeRead) {
  const board = {
    board: { id: "board", deptId: "dept", teamId: "team", teamName: "Team" },
    columns: [["todo", "todo"], ["work", "inprogress"], ["review", "review"]]
      .map(([id, status]) => ({ id, boardId: "board", status }))
  }
  const server = createServer(async (request, response) => {
    let rawBody = ""
    if (request.method === "PATCH") {
      for await (const chunk of request) rawBody += chunk
      let body = rawBody
      try { body = rawBody ? JSON.parse(rawBody) : null } catch {}
      server.patches.push({ url: request.url, method: request.method, body })
    }
    await beforeRead?.(request.url)
    const boardPayload = request.url === "/api/kanban/boards/team" && server.boardOverrides.length
      ? server.boardOverrides.shift()
      : { ...board, cards: cards.map(({ id, columnId }) => ({ id, columnId })) }
    const payloads = {
      "/api/auth/me": { id: 42, employeeId: "employee" },
      "/api/data/bootstrap": {
        departments: [{ id: "dept", tag: "STR", teamComments: { Team: true } }],
        tasks: cards.map(({ id, taskKey, priority, assignee = "employee" }) => ({ id, taskKey, priority, dept: "dept", team: "Team", assignee }))
      },
      "/api/kanban/boards/team": boardPayload
    }
    const payload = payloads[request.url] ?? await readDetails?.(request.url, request.method, rawBody, { request, response, cards, server })
    if (response.destroyed) return
    response.setHeader("content-type", "application/json")
    response.statusCode = payload === undefined ? 503 : 200
    response.end(JSON.stringify(payload ?? {}))
  })
  server.patches = []
  server.boardOverrides = []
  return server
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-claim-window-"))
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

test("task scope boundaries exclude empty lists and duplicates while absent fields allow selection", async t => {
  const emptyServer = boardServer([{ id: "one", taskKey: "STR-1", columnId: "todo" }], () => [])
  const empty = await startController(t, emptyServer, { taskKeys: [] })
  await firstPoll(empty.state)
  assert.equal(empty.state.get("one"), undefined)

  const duplicateServer = boardServer([
    { id: "dup-a", taskKey: "STR-1", columnId: "todo" },
    { id: "dup-b", taskKey: "STR-1", columnId: "todo" }
  ], () => [])
  const duplicate = await startController(t, duplicateServer, {})
  await firstPoll(duplicate.state)
  assert.equal(duplicate.state.get("dup-a"), undefined)
  assert.equal(duplicate.state.get("dup-b"), undefined)

  const allowedServer = boardServer([{ id: "one", taskKey: "STR-1", columnId: "todo" }], () => [])
  const allowed = await startController(t, allowedServer, {})
  await firstPoll(allowed.state)
  assert.equal(allowed.state.get("one")?.phase, "queued")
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

test("manual priority hold records firstSeenAt once across polls, restart, pause, manual and repeated P0", async t => {
  const cards = [{ id: "one", taskKey: "STR-1", columnId: "todo", priority: "P0" }]
  const server = boardServer(cards, () => [])
  const { root, state } = await startController(t, server, { pollSeconds: 1 }, [], { manualPriorities: "P0" })
  await firstPoll(state)

  const held = state.ownership("STR-1")
  assert.equal(held.mode, "manual")
  assert.equal(held.cardId, "one")
  assert.ok(Number.isFinite(held.firstSeenAt))
  assert.equal(state.get("one"), undefined)
  assert.equal(state.meta("capacity").hostReservations, 0)
  const firstSeenAt = held.firstSeenAt

  const nextPoll = async () => {
    const at = state.meta("lastPoll").at
    const deadline = AbortSignal.timeout(8000)
    while (state.meta("lastPoll").at === at && !deadline.aborted) await sleep(25)
    assert.ok(state.meta("lastPoll").at > at)
  }
  await nextPoll()
  assert.equal(state.ownership("STR-1").firstSeenAt, firstSeenAt)

  const reopened = openState(root)
  try { assert.equal(reopened.ownership("STR-1").firstSeenAt, firstSeenAt) } finally { reopened.close() }

  state.setMode("STR-1", "auto", "one", "manual")
  await nextPoll()
  assert.equal(state.ownership("STR-1").mode, "manual")
  assert.equal(state.ownership("STR-1").firstSeenAt, firstSeenAt)
  assert.equal(state.get("one"), undefined)

  state.setMode("STR-1", "paused", "one", "manual")
  assert.equal(state.ownership("STR-1").firstSeenAt, firstSeenAt)
  state.setMode("STR-1", "auto", "one", "paused")
  assert.equal(state.ownership("STR-1").firstSeenAt, firstSeenAt)
  state.setMode("STR-1", "manual", "one", "auto")
  assert.equal(state.ownership("STR-1").firstSeenAt, firstSeenAt)
  state.setMode("STR-1", "auto", "one", "manual")

  cards[0].priority = "P2"
  await nextPoll()
  const job = state.get("one")
  assert.equal(job.phase, "queued")
  assert.ok(job.createdAt >= firstSeenAt)
  assert.equal(state.ownership("STR-1").firstSeenAt, firstSeenAt)
  assert.equal(claimWindowElapsed(job, firstSeenAt + 599_999, state.ownership("STR-1")), false)
  assert.equal(claimWindowElapsed(job, firstSeenAt + 600_000, state.ownership("STR-1")), true)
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

for (const mode of ["503-before-write", "503-after-write", "connection-drop", "200-no-change", "stale-get"]) {
  test(`ambiguous claim move (${mode}) reconciles from stored claiming without a second PATCH`, async t => {
    const card = { id: "one", taskKey: "STR-1", columnId: "todo", priority: "P2" }
    const moved = ["503-after-write", "connection-drop", "stale-get"].includes(mode)
    const server = boardServer([card], (route, method, raw, { response, server }) => {
      if (method !== "PATCH") return []
      if (mode === "503-before-write") return undefined
      if (mode === "503-after-write") { card.columnId = "work"; return undefined }
      if (mode === "connection-drop") { card.columnId = "work"; response.destroy(); return undefined }
      if (mode === "200-no-change") return []
      card.columnId = "work"
      server.boardOverrides.push({
        board: { id: "board", deptId: "dept", teamId: "team", teamName: "Team" },
        columns: [["todo", "todo"], ["work", "inprogress"], ["review", "review"]]
          .map(([id, status]) => ({ id, boardId: "board", status })),
        cards: [{ id: "one", columnId: "todo" }]
      })
      return []
    })
    const job = { id: "one", key: "STR-1", phase: "queued", cycle: 1, sourceColumn: "todo",
      createdAt: Date.now() - 600_000, task: { priority: "P2" } }
    const first = await startController(t, server, {}, [job], { claimId: "one", allowClaimGit: true })
    assert.equal((await first.exited)[0], 1, first.stderr())
    assert.equal(server.patches.length, 1)
    assert.equal(server.patches[0].body.columnId, "work")
    assert.equal(card.columnId, moved ? "work" : "todo")

    const stored = openState(first.root)
    let saved
    try { saved = stored.get("one") } finally { stored.close() }
    assert.equal(saved.phase, "claiming")

    const replayServer = boardServer([card], () => [])
    const replay = await startController(t, replayServer, {}, [saved], { claimId: "one", allowClaimGit: true })
    const [status] = await replay.exited
    assert.equal(replayServer.patches.length, 0)
    if (moved) {
      assert.equal(status, 0, replay.stderr())
      assert.equal(replay.state.get("one").phase, "building")
    } else {
      assert.equal(status, 1, replay.stderr())
      assert.match(replay.stderr(), /Interrupted card move not confirmed/)
      assert.equal(replay.state.get("one").phase, "claiming")
    }
    assert.equal(card.columnId, moved ? "work" : "todo")
  })
}

for (const pausedMode of ["paused", "manual"]) {
  test(`claim pause after saving claiming rolls back before a later auto claim (${pausedMode})`, async t => {
    const job = { id: "one", key: "STR-1", phase: "queued", cycle: 1, sourceColumn: "todo",
      createdAt: Date.now() - 600_000, task: { priority: "P2" } }
    const firstCard = { id: job.id, taskKey: job.key, columnId: "todo", priority: "P2" }
    const firstServer = boardServer([firstCard], () => [])
    const first = await startController(t, firstServer, {}, [job], {
      claimId: job.id, allowClaimGit: true, claimPauseMode: pausedMode
    })
    assert.deepEqual(await first.exited, [0, null], first.stderr())
    assert.equal(firstServer.patches.length, 0)
    assert.equal(firstCard.columnId, "todo")
    assert.equal(first.state.mode(job.key, job.id), pausedMode)
    assert.equal(first.state.get(job.id).phase, "queued")

    first.state.setMode(job.key, "auto", job.id, pausedMode)
    assert.equal(first.state.mode(job.key, job.id), "auto")
    assert.equal(first.state.get(job.id).phase, "queued")

    const replayCard = { ...firstCard, columnId: "todo" }
    const replayServer = boardServer([replayCard], (route, method) => {
      if (method === "PATCH" && route === "/api/kanban/cards/one") replayCard.columnId = "work"
      return []
    })
    const replay = await startController(t, replayServer, {}, [first.state.get(job.id)], {
      claimId: job.id, allowClaimGit: true
    })
    assert.deepEqual(await replay.exited, [0, null], replay.stderr())
    assert.equal(replayServer.patches.length, 1)
    assert.equal(replayServer.patches[0].body.columnId, "work")
    assert.equal(replayCard.columnId, "work")
    assert.equal(replay.state.get(job.id).phase, "building")
    assert.doesNotMatch(replay.stderr(), /Interrupted card move|uncertain/i)
  })
}

test("claim reconciliation separates transient read errors, ambiguous writes and ownership loss", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-claim-reconcile-"))
  const state = openState(root)
  t.after(() => { state.close(); fs.rmSync(root, { recursive: true, force: true }) })
  state.add({ id: "one", key: "STR-1", phase: "claiming", cycle: 1, sourceColumn: "todo",
    createdAt: Date.now() - 600_000, workerAttempt: "attempt" })
  const job = state.get("one")
  const network = Object.assign(new Error("board read failed"), { code: "network" })
  const c = { attempts: 2, interval: 15_000, get gantus() { throw network } }
  assert.throws(() => claim(c, state, job), /board read failed/)
  assert.equal(state.get("one").phase, "claiming")

  const retried = recordWorkerError(c, state, { id: "one", cycle: 1, workerAttempt: "attempt" }, network, null)
  assert.equal(retried.phase, "claiming")
  assert.equal(retried.readRetries, 1)
  assert.ok(retried.retryAt > Date.now())

  const ambiguous = Object.assign(new Error("Interrupted card move not confirmed"), { ambiguous: true, code: "network" })
  const exhausted = recordWorkerError(c, state, { id: "one", cycle: 1, workerAttempt: "attempt" }, ambiguous, null)
  assert.equal(exhausted.phase, "blocked")
  assert.equal(exhausted.blockedFrom, "claiming")
  assert.equal(exhausted.readRetries, 2)
  assert.equal(exhausted.retryAt, 0)
  assert.match(exhausted.reason, /Interrupted card move not confirmed/)

  state.setMode("STR-1", "manual", "one")
  const current = state.get("one")
  const lost = claim({ get gantus() { throw new Error("must not read board after ownership loss") } }, state, current)
  assert.equal(lost, current)
  assert.equal(state.get("one").phase, "blocked")
  assert.equal(state.get("one").blockedFrom, "claiming")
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
