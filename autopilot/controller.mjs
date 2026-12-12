#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { openState, hash, fingerprintFeedback, newFeedback, runnable } from "./state.mjs"
import { config, boardSnapshot, exactCard, collectFeedback, gitlabIdentity, gitlab, mrHead, checkMR, folder, fail, taskSnapshot, sameRequirements, git, command, harnessRoot } from "./project.mjs"
import { jobLock, boardLock, lockBusy, runLocked, readJSON, script, claim, build, publish, executionBusy, executionLock, clearBlock } from "./runtime.mjs"

import { activateEnvironment } from "./profiles.mjs"
import { createAdmission } from "./admission.mjs"
import { isStrictTaskKey } from "../skills/gantus/scripts/keys.mjs"

const errorText = error => String(error?.message ?? error).slice(0, 1000)
function block(state, job, error) {
  return state.save(job, { phase: "blocked", blockedFrom: job.phase, reason: errorText(error) })
}
function handleError(c, state, job, error) {
  const safeReadRetry = !error.ambiguous && (error.code === "network" || (error.code === "http" && /HTTP (429|5\d\d)/.test(error.message)))
  const reconcileWrite = error.ambiguous && ["claiming", "publishing"].includes(job.phase)
  // Claiming/publishing may already contain an external write. Re-entering those
  // phases is read-only reconciliation, never a repeated mutation.
  if (safeReadRetry || reconcileWrite) return state.save(job, { reason: errorText(error), retryAt: Date.now() + c.interval })
  return block(state, job, error)
}
function localDoctor(c) {
  command("flock", ["--version"])
  const help = command("opencode", ["run", "--help"])
  if (!["--standalone", "--auto", "--session", "--format"].every(flag => help.includes(flag))) fail("Missing required OpenCode V2 CLI flags")
  const install = path.join(process.env.HOME, ".config/harness/repo")
  if (fs.realpathSync(install) !== fs.realpathSync(harnessRoot) || !fs.existsSync(path.join(install, "opencode/autopilot.mjs"))) fail("Install this autopilot checkout of Harness first")
}
function doctor(c) {
  localDoctor(c)
  const s = boardSnapshot(c), user = gitlabIdentity(c)
  if (!git(harnessRoot, "ls-remote", "--heads", c.remote, "refs/heads/" + c.base)) fail("Configured base branch is unavailable")
  return { ok: true, board: s.board.id, todo: s.todo.id, work: s.work.id, review: s.review.id, gitlabUser: user, root: c.root }
}
function verifiedGitlabUser(c, state) {
  const user = gitlabIdentity(c), pinned = state.meta("gitlabOwner")
  if (pinned !== null && pinned !== user) fail("GitLab identity changed; refusing to reuse this project state")
  if (pinned === null) state.meta("gitlabOwner", user)
  return user
}
function observe(c, state) {
  const snapshot = boardSnapshot(c)
  const { identity, board, todo, work, feedback } = snapshot
  const user = verifiedGitlabUser(c, state)
  const cards = board.cards.filter(card => card.assignee === identity.employeeId && isStrictTaskKey(card.taskKey, c.taskKeyPrefix))
  state.meta("feedbackError", null)
  const counts = new Map()
  for (const card of board.cards) counts.set(card.taskKey, (counts.get(card.taskKey) ?? 0) + 1)
  for (const card of cards.filter(card => card.columnId === todo.id).sort((a,b) => (a.priority ?? "P9").localeCompare(b.priority ?? "P9") || a.order - b.order)) {
    if (counts.get(card.taskKey) !== 1 || state.get(card.id) || state.byKey(card.taskKey) || state.mode(card.taskKey, card.id) !== "auto") continue
    try {
      if (!card.commentsEnabled) fail("Gantus comments are required for publication")
      const comments = fingerprintFeedback(collectFeedback(c, snapshot, card, null, user))
      state.add({ id: card.id, key: card.taskKey, phase: "queued", cycle: 1, generation: 1, sourceColumn: card.columnId,
        task: { ...taskSnapshot(c, card), comments }, feedback: [], seen: comments.map(item => item.event), createdAt: Date.now() })
    } catch (error) {
      state.meta("feedbackError", { key: card.taskKey, at: Date.now(), reason: errorText(error) })
    }
  }
  for (let job of state.all().filter(item => item.phase === "awaiting_review")) {
    if (state.mode(job.key, job.id) !== "auto" || lockBusy(jobLock(c, job)) || executionBusy(c, job)) continue
    try {
      const card = exactCard(snapshot, job)
      const column = board.columns.find(col => col.id === card.columnId)
      if (column?.status === "done") {
        state.save(job, { phase: "done", lastColumn: card.columnId, reason: null })
        continue
      }
      if (!feedback.has(card.columnId) && card.columnId !== work.id) {
        block(state, job, new Error("Card moved outside the authorized review / feedback workflow"))
        continue
      }
      const mr = checkMR(c, gitlab(c, "merge_requests/" + job.mr), job)
      if (mrHead(mr) !== job.publishedHead) {
        block(state, job, new Error("MR head changed externally; preserve other work"))
        continue
      }
      if (!["opened", "merged"].includes(mr.state)) {
        block(state, job, new Error("MR was closed without merging"))
        continue
      }
      const items = collectFeedback(c, snapshot, card, mr, user)
      // Moving a tracked card back to work is a distinct, durable event.
      if (card.columnId === work.id && job.lastColumn !== work.id)
        items.push({ source: "return", id: job.cycle, body: "Card returned to work; inspect the new QA or review requirements." })
      const currentTask = taskSnapshot(c, card)
      if (!sameRequirements(currentTask, job.task))
        items.push({ source: "requirements", id: job.cycle, body: JSON.stringify(currentTask) })
      const fresh = newFeedback(items, job.seen)
      if (!fresh.length) {
        if (job.lastColumn !== card.columnId) state.save(job, { lastColumn: card.columnId })
        continue
      }
      // A new MR branch is required only after the previous MR was merged.
      const merged = mr.state === "merged"
      const previousPublication = { branch: job.branch, mr: job.mr, publishedHead: job.publishedHead, generation: job.generation }
      state.save(job, {
        phase: "queued", cycle: job.cycle + 1, generation: job.generation + (merged ? 1 : 0),
        branch: merged ? null : job.branch, mr: merged ? null : job.mr, publishedHead: merged ? null : job.publishedHead,
        previousPublication, previousHead: merged ? null : job.publishedHead, startHead: null,
        sourceColumn: card.columnId, returnColumn: card.columnId === work.id ? job.lastColumn : card.columnId,
        task: currentTask, feedback: fresh, seen: [...new Set([...(job.seen ?? []), ...fresh.map(item => item.event)])],
        proof: null, turnStarted: false, noProgress: 0, progressHistory: [], workerCrashes: 0, retryAt: 0, reason: null
      })
    } catch (error) {
      // Read failures are not evidence of a changed card. Retry the observation.
      state.meta("feedbackError", { key: job.key, at: Date.now(), reason: errorText(error) })
    }
  }
  state.meta("lastPoll", { at: Date.now(), ok: true, discovered: cards.length })
}
async function internal(c, state, operation, id) {
  const job = state.get(id)
  if (!job || !["claim", "publish"].includes(operation)) fail("Unknown job or operation")
  try {
    if (state.mode(job.key, job.id) !== "auto") return
    verifiedGitlabUser(c, state)
    if (state.mode(job.key, job.id) !== "auto") return
    if (operation === "claim") return claim(c, state, job)
    return await publish(c, state, job)
  } catch (error) {
    const current = state.get(id)
    if (current && runnable.has(current.phase)) handleError(c, state, current, error)
    // The parent worker reads the persisted result rather than overwriting the reason.
    return
  }
}
async function worker(c, state, id) {
  let job = state.get(id)
  if (!job || !runnable.has(job.phase) || executionBusy(c, job) || state.mode(job.key, job.id) !== "auto" || (job.retryAt ?? 0) > Date.now()) return
  try {
    verifiedGitlabUser(c, state)
    if (["queued", "claiming"].includes(job.phase)) {
      runLocked(boardLock(c), ["internal", c.file, "claim", id])
      job = state.get(id)
    }
    if (state.mode(job.key, job.id) !== "auto") return
    if (job.phase === "building" && (job.retryAt ?? 0) <= Date.now()) {
      job = await build(c, state, job)
    }
    if (state.mode(job.key, job.id) !== "auto") return
    if (["ready", "publishing"].includes(job.phase) && (job.retryAt ?? 0) <= Date.now()) {
      runLocked(boardLock(c), ["internal", c.file, "publish", id])
    }
  } catch (error) {
    job = state.get(id)
    if (job && runnable.has(job.phase)) handleError(c, state, job, error)
    throw error
  }
}
function activeJobs(c, jobs) {
  return jobs.filter(job => runnable.has(job.phase) && (lockBusy(jobLock(c, job)) || executionBusy(c, job)))
}
async function serve(c, state) {
  const children = new Map(), admission = createAdmission()
  let stopping = false
  let nextPoll = 0, failures = 0
  state.meta("pollingSince", null)
  state.meta("pollError", null)
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stopping = true })
  state.meta("lastPoll", null)
  state.meta("service", { pid: process.pid, startedAt: Date.now() })
  try {
    while (!stopping) {
      if (Date.now() >= nextPoll) {
        state.meta("pollingSince", Date.now())
        try {
          observe(c, state)
          failures = 0
          nextPoll = Date.now() + c.interval
          state.meta("pollError", null)
        } catch (error) {
          failures++
          const auth = error.code === "auth" || /identity changed|user does not match/i.test(errorText(error))
          nextPoll = Date.now() + (auth ? c.interval : Math.min(c.interval, 15000 * 2 ** Math.min(failures - 1, 8)))
          state.meta("lastPoll", { at: Date.now(), ok: false })
          state.meta("pollError", { at: Date.now(), reason: errorText(error), kind: auth ? "auth_required" : "degraded", failures })
        } finally {
          state.meta("pollingSince", null)
          state.meta("nextPollAt", nextPoll)
        }
      }
      const jobs = state.all()
      const active = new Set([...activeJobs(c, jobs).map(job => job.id), ...children.keys()])
      const healthy = state.meta("lastPoll")?.ok === true
      state.meta("capacity", { active: active.size, hostReservations: admission.list().length, queued: jobs.filter(job => runnable.has(job.phase) && !active.has(job.id)).length, at: Date.now() })
      const ready = jobs.filter(job => runnable.has(job.phase) && state.mode(job.key, job.id) === "auto" && !active.has(job.id) && (job.retryAt ?? 0) <= Date.now())
      ready.sort((a,b) => (["publishing","ready","claiming"].includes(a.phase) ? 0 : 1) - (["publishing","ready","claiming"].includes(b.phase) ? 0 : 1) || (a.task?.priority ?? "P9").localeCompare(b.task?.priority ?? "P9") || a.createdAt - b.createdAt)
      for (const job of healthy ? ready : []) {
        if (stopping) break
        if (state.mode(job.key, job.id) !== "auto") continue
        const file = jobLock(c, job)
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        const key = hash([c.root, job.id])
        const token = admission.reserve({ key, lockfile: file, execution: executionLock(c, job), memory: c.memory, disk: c.disk })
        if (!token) break
        const log = fs.openSync(path.join(folder(c, job), "worker.log"), "a", 0o600)
        const child = spawn("flock", ["-n", file, process.execPath, script, "worker", c.file, job.id], { stdio: ["ignore", log, log], detached: false })
        fs.closeSync(log)
        children.set(job.id, child)
        const release = () => {
          children.delete(job.id)
          if (!stopping) admission.release(key, token)
        }
        child.on("error", err => { release(); if (!stopping) state.meta("workerError", { key: job.key, reason: errorText(err), at: Date.now() }) })
        child.on("close", (code, signal) => {
          release()
          if (stopping || code === 0 || state.mode(job.key, job.id) !== "auto") return
          // An unexpected worker exit must not cause a 5-second respawn loop.
          try {
            const current = state.get(job.id)
            if (!current || !runnable.has(current.phase) || (current.retryAt ?? 0) > Date.now()) return
            const crashes = (current.workerCrashes ?? 0) + 1
            if (crashes >= c.attempts) block(state, current, new Error("Repeated unexpected worker exits; inspect worker.log"))
            else state.save(current, { workerCrashes: crashes, retryAt: Date.now() + Math.min(c.interval, 15000 * 2 ** (crashes - 1)), reason: "Worker exited unexpectedly (" + (signal ?? code) + ")" })
          } catch (error) { state.meta("workerError", { key: job.key, reason: errorText(error), at: Date.now() }) }
        })
      }
      await sleep(5000)
    }
  } finally {
    // Docker removes the entire container process tree on stop.
    for (const child of children.values()) child.kill("SIGTERM")
    admission.close()
    state.meta("service", { stoppedAt: Date.now() })
  }
}
function status(c, state, json) {
  const jobs = state.all().map(job => {
    const active = runnable.has(job.phase) && (lockBusy(jobLock(c, job)) || executionBusy(c, job))
    const cycle = path.join(folder(c, job), "cycle-" + job.cycle)
    let sessionID = null
    try { sessionID = readJSON(path.join(cycle, "session.json"))?.sessionID ?? null } catch {}
    const mode = state.mode(job.key, job.id)
    return { id: job.id, key: job.key, phase: job.phase, mode, handoff: mode !== "auto" && active ? "draining" : mode !== "auto" && ["claiming","publishing"].includes(job.phase) ? "reconcile_required" : mode !== "auto" ? "idle" : null, active, branch: job.branch ?? null, mr: job.mr ?? null,
      sessionID, cycle: job.cycle, lastTurnAt: job.lastTurnAt ?? null, updatedAt: new Date(job.updatedAt).toISOString(), reason: job.reason ?? null,
      log: path.join(folder(c, job), "worker.log"), buildLog: path.join(cycle, "build.log"), publishLog: path.join(cycle, "publish.log") }
  })
  const info = { running: lockBusy(path.join(c.root, "service.lock")), lastPoll: state.meta("lastPoll"), pollError: state.meta("pollError"),
    feedbackError: state.meta("feedbackError"), capacity: state.meta("capacity"), ownership: state.ownerships(), jobs }
  info.nextPollAt = state.meta("nextPollAt")
  info.health = !info.running ? "stopped" : info.pollError?.kind ?? (state.meta("pollingSince") ? "polling" : info.lastPoll?.ok ? "healthy" : "starting")
  if (json) console.log(JSON.stringify(info, null, 2))
  else {
    console.log("Autopilot:", info.running ? "running" : "stopped", "| last poll:", info.lastPoll ? new Date(info.lastPoll.at).toISOString() + (info.lastPoll.ok ? " OK" : " ERROR") : "never")
    if (info.pollError) console.log("Poll error:", info.pollError.reason)
    if (info.feedbackError) console.log("Feedback read error:", info.feedbackError.key, info.feedbackError.reason)
    console.table(jobs.map(({ key, phase, active, branch, mr, cycle, sessionID, updatedAt, reason }) => ({ key, phase, active, branch, mr, cycle, sessionID, updatedAt, reason })))
  }
}
async function main() {
  const [operation, file, arg, id] = process.argv.slice(2)
  if (!operation || !file) fail("Usage: node autopilot/controller.mjs <run|status|doctor|logs|retry> CONFIG [--json|TASK_KEY]")
  const c = config(file, { allowDisabled: ["status", "logs", "doctor", "manual", "pause", "auto", "resume"].includes(operation) })
  activateEnvironment(c.env)
  fs.mkdirSync(c.root, { recursive: true, mode: 0o700 })
  if (operation === "run") {
    localDoctor(c)
    const boardService = path.join(path.dirname(boardLock(c)), "service.lock")
    fs.mkdirSync(path.dirname(boardService), { recursive: true, mode: 0o700 })
    const result = spawnSync("flock", ["-n", boardService, "flock", "-n", path.join(c.root, "service.lock"), process.execPath, script, "serve", c.file], { stdio: "inherit" })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
    return
  }
  const state = openState(c.root)
  try {
    const owner = state.meta("owner")
    if (owner !== null && owner !== c.gantus.userId) fail("State belongs to a different Gantus user")
    if (owner === null) state.meta("owner", c.gantus.userId)
    if (operation === "serve") await serve(c, state)
    else if (operation === "worker") await worker(c, state, arg)
    else if (operation === "internal") await internal(c, state, arg, id)
    else if (operation === "status") status(c, state, arg === "--json")
    else if (operation === "doctor") {
      console.log(JSON.stringify(doctor(c)))
    } else if (operation === "logs") {
      const job = state.byKey(arg)
      if (!job) fail("Unknown task key")
      console.log(path.join(folder(c, job), "worker.log"))
      console.log(path.join(folder(c, job), "cycle-" + job.cycle, "build.log"))
      console.log(path.join(folder(c, job), "cycle-" + job.cycle, "publish.log"))
    } else if (["manual","pause","auto","resume"].includes(operation)) {
      if (!isStrictTaskKey(arg, c.taskKeyPrefix)) fail("Invalid task key for this project")
      const job = state.byKey(arg)
      const active = job && (lockBusy(jobLock(c, job)) || executionBusy(c, job))
      const mode = state.mode(arg, job?.id)
      if (["auto","resume"].includes(operation)) {
        if (active) fail("Task still draining; wait until status is idle")
        if (operation === "resume" && mode !== "paused") fail("resume requires a paused task; use auto for manual")
        // A manual owner may have changed branch/MR/card externally. Do not silently
        // resume old receipts/session. An untouched queued job or a never-seen card is safe.
        if (mode === "manual" && job && !["queued","done"].includes(job.phase))
          fail("Previously claimed manual task requires explicit reconciliation; old session cannot be silently resumed. Use pause/resume for temporary holds.")
        state.setMode(arg, "auto", job?.id ?? null, mode)
      } else {
        state.setMode(arg, operation === "manual" ? "manual" : "paused", job?.id ?? null)
      }
      const afterActive = job && (lockBusy(jobLock(c, job)) || executionBusy(c, job))
      const latest = state.byKey(arg)
      const unresolved = latest && ["claiming","publishing"].includes(latest.phase)
      console.log(JSON.stringify({ key: arg, mode: state.mode(arg, latest?.id), active: Boolean(afterActive), handoff: afterActive ? "draining" : unresolved ? "reconcile_required" : "idle" }))
    } else if (operation === "retry") {
      const job = state.byKey(arg)
      if (!job || job.phase !== "blocked" || !runnable.has(job.blockedFrom) && job.blockedFrom !== "awaiting_review") fail("Only a blocked execution or review phase can be retried")
      if (state.mode(job.key, job.id) !== "auto") fail("Task is not automatic")
      if (lockBusy(jobLock(c, job)) || executionBusy(c, job)) fail("Job is still active")
      clearBlock(c, job)
      // A retry never resets task identity, session, branch or an ambiguous write.
      state.save(job, { phase: job.blockedFrom, reason: null, noProgress: 0, workerCrashes: 0, retryAt: 0 })
      console.log("Queued for reconciliation:", job.key)
    } else fail("Unknown operation")
  } finally { state.close() }
}
main().catch(error => { console.error("Autopilot:", errorText(error)); process.exitCode = 1 })
