#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { openState, hash, fingerprintFeedback, newFeedback, runnable } from "./state.mjs"
import { config, boardSnapshot, exactCard, gitlabIdentity, mrHead, checkMR, folder, fail, sameRequirements, git, command, harnessRoot, checkout } from "./project.mjs"
import { jobLock, boardLock, lockBusy, runLocked, script, claim, build, publish, executionBusy, executionLock, clearBlock, rotateLog, openAppendLog, recoverableWriter, recoverDockerWriter, recoverNativeWriter, workspaceTurn } from "./runtime.mjs"

import { activateEnvironment } from "./profiles.mjs"
import { createAdmission } from "./admission.mjs"
import { isStrictTaskKey } from "../skills/gantus/scripts/keys.mjs"
import { changeOwnership, handoffStatus } from "./ownership.mjs"
import { runtimeLocks } from "./locks.mjs"
import { describeSession, resolveSession, cycleDir, manualLock, controlLock } from "./sessions.mjs"
import { invalidateReady, readinessConfirmationProof, validateWorkspace } from "./runtime.mjs"
import { claimWindowElapsed, initialTodoJob, doneObservation, readRetry, workerCrashPatch } from "./session-policy.mjs"
import { controllerReadinessConfirmation, readinessConfirmationExists, readinessConfirmationWait, readinessDiagnostics } from "./readiness-verifier.mjs"
import { withPollReader } from "./poll-reader.mjs"
import { contactWriter } from "./writer-client.mjs"
import { configurePublisher } from "./publish-writes.mjs"

const errorText = error => String(error?.message ?? error).slice(0, 1000)
const inTaskScope = (c, key) => c.taskKeys === null || c.taskKeys.has(key)
const transientRead = error => !error.ambiguous && (error.code === "network" || (error.code === "http" && /HTTP (429|5\d\d)/.test(error.message)))
const ownershipVersionOf = (state, job) => state.ownership(job.key)?.updatedAt ?? null
const stillAutomatic = (state, job, version) =>
  state.mode(job.key, job.id) === "auto" && ownershipVersionOf(state, job) === version

export function readinessWaitCardCurrent({ card, job, workId, identity, counts }) {
  return Boolean(card && job && workId) &&
    card.id === job.id &&
    card.taskKey === job.key &&
    card.assignee === identity.employeeId &&
    counts.get(card.taskKey) === 1 &&
    card.columnId === workId
}

export function recordWorkerError(c, state, attempt, error, ownershipVersion) {
  const job = state.get(attempt.id)
  if (!job || !runnable.has(job.phase) || job.cycle !== attempt.cycle ||
      job.workerAttempt !== attempt.workerAttempt) return null
  const reconcileWrite = error.ambiguous && ["claiming", "publishing"].includes(job.phase)
  // Re-entering claiming/publishing is read-only reconciliation. Reject late
  // errors from another attempt or a manual/pause handoff, even after ABA.
  const { blocked, ...patch } = transientRead(error) || reconcileWrite
    ? readRetry(job, c, errorText(error))
    : { blocked: true, reason: errorText(error) }
  return state.saveAutomatic(job, blocked
    ? { ...patch, phase: "blocked", blockedFrom: job.phase, blockedKind: null, retryAt: 0 }
    : { ...patch, blockedKind: null }, ownershipVersion)
}
function localDoctor(c) {
  command("flock", ["--version"])
  const help = command("opencode", ["run", "--help"])
  if (!["--standalone", "--auto", "--session", "--format"].every(flag => help.includes(flag))) fail("Missing required OpenCode V2 CLI flags")
  const install = path.join(process.env.HOME, ".config/harness/repo")
  if (fs.realpathSync(install) !== fs.realpathSync(harnessRoot) || !fs.existsSync(path.join(install, "opencode/tasker.mjs"))) fail("Install this tasker checkout of Harness first")
}
function doctor(c) {
  localDoctor(c)
  const s = boardSnapshot(c), user = gitlabIdentity(c)
  if (!git(harnessRoot, "ls-remote", "--heads", c.remote, "refs/heads/" + c.base)) fail("Configured base branch is unavailable")
  return { ok: true, board: s.board.id, todo: s.todo.id, work: s.work.id, review: s.review.id, gitlabUser: user, root: c.root, readiness: readinessDiagnostics(c) }
}
function pinGitlabUser(state, user) {
  const pinned = state.meta("gitlabOwner")
  if (pinned !== null && pinned !== user) fail("GitLab identity changed; refusing to reuse this project state")
  if (pinned === null) state.meta("gitlabOwner", user)
  return user
}
function verifiedGitlabUser(c, state) {
  return pinGitlabUser(state, gitlabIdentity(c))
}
async function observe(c, state, read, signal) {
  // Capture before the first network read, including the board snapshot itself.
  const ownershipVersions = new Map(state.ownerships().map(row => [row.key, row.updatedAt]))
  const reviewJobs = state.all().filter(item => item.phase === "awaiting_review" && inTaskScope(c, item.key))
  const snapshot = await read("board")
  const observedAt = Date.now()
  const { identity, board, todo, work, feedback } = snapshot
  const user = pinGitlabUser(state, await read("user"))
  const cards = board.cards.filter(card => card.assignee === identity.employeeId && isStrictTaskKey(card.taskKey, c.taskKeyPrefix) && inTaskScope(c, card.taskKey))
  state.meta("feedbackError", null)
  const counts = new Map()
  for (const card of board.cards) counts.set(card.taskKey, (counts.get(card.taskKey) ?? 0) + 1)
  const automaticCards = cards.filter(card => {
    if (card.columnId !== todo.id || counts.get(card.taskKey) !== 1) return false
    if (!c.manualPriorities?.has(card.priority)) return true
    const job = state.byKey(card.taskKey)
    if (!job || initialTodoJob(job, todo.id))
      state.holdAutomatic(card.taskKey, card.id, job, ownershipVersions.get(card.taskKey) ?? null, observedAt)
    return false
  })
  for (const card of automaticCards.sort((a,b) => (a.priority ?? "P9").localeCompare(b.priority ?? "P9") || a.order - b.order)) {
    const ownershipVersion = ownershipVersions.get(card.taskKey) ?? null
    if (state.get(card.id) || state.byKey(card.taskKey) || state.mode(card.taskKey, card.id) !== "auto") continue
    try {
      if (!card.commentsEnabled) fail("Gantus comments are required for publication")
      const { items, task } = await read("feedback", identity, card, null, user)
      const comments = fingerprintFeedback(items)
      state.addAutomatic({ id: card.id, key: card.taskKey, phase: "queued", cycle: 1, generation: 1, sourceColumn: card.columnId,
        task: { ...task, comments }, feedback: [], seen: comments.map(item => item.event), createdAt: observedAt }, ownershipVersion)
    } catch (error) {
      signal.throwIfAborted()
      if (error.code === "poll_reader") throw error
      state.meta("feedbackError", { key: card.taskKey, at: Date.now(), reason: errorText(error) })
    }
  }
  for (const job of reviewJobs) {
    const ownershipVersion = ownershipVersions.get(job.key) ?? null
    const save = patch => state.saveAutomatic(job, patch, ownershipVersion)
    const blockObservation = reason => save({ phase: "blocked", blockedFrom: job.phase, reason })
    if ((job.retryAt ?? 0) > Date.now() || state.mode(job.key, job.id) !== "auto" || lockBusy(jobLock(c, job)) || executionBusy(c, job)) continue
    try {
      const card = exactCard(snapshot, job)
      const column = board.columns.find(col => col.id === card.columnId)
      if (column?.status === "done") {
        const merged = checkMR(c, await read("mr", job.mr), job)
        const done = doneObservation(column, { state: merged.state, head: mrHead(merged) }, job.publishedHead)
        if (done !== "done") {
          blockObservation(done)
          continue
        }
        save({ phase: "done", lastColumn: card.columnId, reason: null, readRetries: 0, retryAt: 0 })
        continue
      }
      if (!feedback.has(card.columnId) && card.columnId !== work.id) {
        blockObservation("Card moved outside the authorized review / feedback workflow")
        continue
      }
      const mr = checkMR(c, await read("mr", job.mr), job)
      if (mrHead(mr) !== job.publishedHead) {
        blockObservation("MR head changed externally; preserve other work")
        continue
      }
      if (!["opened", "merged"].includes(mr.state)) {
        blockObservation("MR was closed without merging")
        continue
      }
      const { items, task: currentTask } = await read("feedback", identity, card, mr, user)
      // Moving a tracked card back to work is a distinct, durable event.
      if (card.columnId === work.id && job.lastColumn !== work.id)
        items.push({ source: "return", id: job.cycle, body: "Card returned to work; inspect the new QA or review requirements." })
      if (!sameRequirements(currentTask, job.task))
        items.push({ source: "requirements", id: job.cycle, body: JSON.stringify(currentTask) })
      const fresh = newFeedback(items, job.seen)
      if (!fresh.length) {
        if (job.lastColumn !== card.columnId || job.readRetries)
          save({ lastColumn: card.columnId, readRetries: 0, retryAt: 0, reason: null })
        continue
      }
      // A new MR branch is required only after the previous MR was merged.
      const merged = mr.state === "merged"
      const previousPublication = { branch: job.branch, mr: job.mr, publishedHead: job.publishedHead, generation: job.generation }
      save({
        phase: "queued", cycle: job.cycle + 1, generation: job.generation + (merged ? 1 : 0),
        branch: merged ? null : job.branch, mr: merged ? null : job.mr, publishedHead: merged ? null : job.publishedHead,
        previousPublication, previousHead: merged ? null : job.publishedHead, startHead: null,
        sourceColumn: card.columnId, returnColumn: card.columnId === work.id ? job.lastColumn : card.columnId,
        task: currentTask, taskRevision: 0, requirementsChangedAt: null, feedback: fresh, seen: [...new Set([...(job.seen ?? []), ...fresh.map(item => item.event)])],
        proof: null, turnStarted: false, buildTurns: 0, noProgress: 0, progressHistory: [], researchHistory: [], buildMilestones: [],
        workerCrashes: 0, turnCrashes: 0, providerRetries: 0, readRetries: 0, retryAt: 0, reason: null
      })
    } catch (error) {
      signal.throwIfAborted()
      if (error.code === "poll_reader") throw error
      const reason = errorText(error)
      const { blocked, ...patch } = transientRead(error)
        ? readRetry(job, c, reason)
        : { blocked: true, reason }
      if (save(blocked ? { ...patch, phase: "blocked", blockedFrom: job.phase, retryAt: 0 } : patch))
        state.meta("feedbackError", { key: job.key, at: Date.now(), reason })
    }
  }
  for (const job of state.all().filter(item => readinessConfirmationWait(item) && inTaskScope(c, item.key))) {
    const ownershipVersion = ownershipVersions.get(job.key) ?? null
    if (!stillAutomatic(state, job, ownershipVersion)) continue
    try {
      const handoff = handoffStatus(c, state, job.key)
      const card = exactCard(snapshot, job)
      const cardCurrent = readinessWaitCardCurrent({ card, job, workId: work.id, identity, counts })
      if (handoff.mode !== "auto" || handoff.active || handoff.handoff !== "idle" || !cardCurrent) continue
      if (!readinessConfirmationExists(c, job.proof?.writerTurn)) continue
      const proof = await readinessConfirmationProof(c, job)
      if (!proof) continue
      const { task: currentTask } = await read("feedback", identity, card, null, user)
      if (!sameRequirements(currentTask, job.task)) continue
      state.saveAutomatic(job, {
        phase: "ready",
        proof,
        blockedKind: null,
        reason: null,
        retryAt: 0,
        readRetries: 0
      }, ownershipVersion)
    } catch (error) {
      signal.throwIfAborted()
      if (error.code === "poll_reader") throw error
      state.meta("feedbackError", { key: job.key, at: Date.now(), reason: errorText(error) })
    }
  }
  state.meta("lastPoll", { at: Date.now(), ok: true, discovered: cards.length })
}
async function internal(c, state, operation, id) {
  const job = state.get(id)
  if (!job || !["claim", "publish"].includes(operation)) fail("Unknown job or operation")
  if (!inTaskScope(c, job.key)) return
  const ownershipVersion = ownershipVersionOf(state, job)
  try {
    if (!stillAutomatic(state, job, ownershipVersion) || executionBusy(c, job) ||
        (operation === "claim" && !claimWindowElapsed(job, Date.now(), state.ownership(job.key)))) return
    if (operation === "claim" && job.phase === "queued" && c.writerSocket)
      await contactWriter(c.writerSocket, { operation: "ping" })
    verifiedGitlabUser(c, state)
    if (!stillAutomatic(state, job, ownershipVersion)) return
    if (operation === "claim") return claim(c, state, job)
    return await publish(c, state, job)
  } catch (error) {
    recordWorkerError(c, state, job, error, ownershipVersion)
    // The parent worker reads the persisted result rather than overwriting the reason.
    return
  }
}
async function worker(c, state, id, attempt) {
  let job = state.get(id)
  if (!attempt || job?.workerAttempt !== attempt || !inTaskScope(c, job.key) || !runnable.has(job.phase) || executionBusy(c, job) || state.mode(job.key, job.id) !== "auto" || (job.retryAt ?? 0) > Date.now() || !claimWindowElapsed(job, Date.now(), state.ownership(job.key))) return
  const started = job, ownershipVersion = ownershipVersionOf(state, job)
  try {
    verifiedGitlabUser(c, state)
    if (!stillAutomatic(state, job, ownershipVersion)) return
    if (["queued", "claiming"].includes(job.phase)) {
      runLocked(boardLock(c), ["internal", c.file, "claim", id])
      job = state.get(id)
    }
    if (!stillAutomatic(state, job, ownershipVersion)) return
    if (job.phase === "building" && (job.retryAt ?? 0) <= Date.now()) {
      job = await build(c, state, job)
    }
    if (!stillAutomatic(state, job, ownershipVersion)) return
    if (["ready", "publishing"].includes(job.phase) && (job.retryAt ?? 0) <= Date.now()) {
      runLocked(boardLock(c), ["internal", c.file, "publish", id])
    }
  } catch (error) {
    recordWorkerError(c, state, started, error, ownershipVersion)
    throw error
  }
}
function activeJobs(c, jobs) {
  return jobs.filter(job => {
    try {
      return lockBusy(jobLock(c, job)) || executionBusy(c, job)
    } catch {
      // An unreadable job record must not stop the scheduler. Keep it fenced
      // (treated as active) so it is never dispatched from a corrupt state.
      return true
    }
  })
}
export async function recoverWriter(c, state, id) {
  const job = state.get(id)
  if (!job || !lockBusy(jobLock(c, job)) || !recoverableWriter(c, job)) return false
  if (workspaceTurn(c, job)) {
    await recoverDockerWriter(c, job)
    return true
  }
  if (!recoverNativeWriter(c, job)) return false
  const current = state.get(job.id)
  if (current && runnable.has(current.phase) && current.workerAttempt) {
    state.saveAutomatic(current, { workerAttempt: null, reason: "Recovered dead native writer; retry", retryAt: 0 }, ownershipVersionOf(state, current))
  }
  return true
}

export async function serve(c, state) {
  const children = new Map(), admission = createAdmission()
  const owned = new Map()
  const recoveries = new Map()
  const shutdown = new AbortController()
  let stopping = false, admissionClosed = false
  let nextPoll = 0, failures = 0
  state.meta("pollingSince", null)
  state.meta("pollError", null)
  const stop = () => { stopping = true; shutdown.abort() }
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, stop)
  state.meta("lastPoll", null)
  state.meta("service", { pid: process.pid, startedAt: Date.now() })
  let polling = null
  const poll = async () => {
    state.meta("pollingSince", Date.now())
    try {
      await withPollReader(c, shutdown.signal, read => observe(c, state, read, shutdown.signal))
      failures = 0
      nextPoll = Date.now() + c.interval
      state.meta("pollError", null)
    } catch (error) {
      if (stopping) return
      failures++
      const auth = error.code === "auth" || /HTTP (401|403)\b|identity changed|user does not match/i.test(errorText(error))
      nextPoll = Date.now() + (auth ? c.interval : Math.min(c.interval, 15000 * 2 ** Math.min(failures - 1, 8)))
      state.meta("lastPoll", { at: Date.now(), ok: false })
      state.meta("pollError", { at: Date.now(), reason: errorText(error), kind: auth ? "auth_required" : "degraded", failures })
    } finally {
      state.meta("pollingSince", null)
      state.meta("nextPollAt", nextPoll)
      polling = null
    }
  }
  try {
    while (!stopping) {
      if (!polling && Date.now() >= nextPoll) polling = poll()
      const jobs = state.all()
      for (const job of jobs) {
        if (children.has(job.id) || (recoveries.get(job.id) ?? 0) > Date.now()) continue
        try {
          const file = jobLock(c, job)
          if (lockBusy(file) || !recoverableWriter(c, job)) continue
          recoveries.set(job.id, Infinity)
          const child = spawn("flock", ["-n", "-E", "75", file, process.execPath, script, "recover-writer", c.file, job.id], { stdio: "inherit" })
          child.once("error", error => {
            if (!stopping) state.meta("workerError", { key: job.key, reason: errorText(error), at: Date.now() })
          })
          child.once("close", code => code === 0 ? recoveries.delete(job.id) : recoveries.set(job.id, Date.now() + c.interval))
        } catch (error) {
          recoveries.set(job.id, Date.now() + c.interval)
          state.meta("workerError", { key: job.key, reason: errorText(error), at: Date.now() })
        }
      }
      const active = new Set([...activeJobs(c, jobs).map(job => job.id), ...children.keys()])
      const healthy = state.meta("lastPoll")?.ok === true
      const queued = jobs.filter(job => inTaskScope(c, job.key) && runnable.has(job.phase) && state.mode(job.key, job.id) === "auto" && !active.has(job.id))
      state.meta("capacity", { active: active.size, hostReservations: admission.list().length, queued: queued.length, at: Date.now() })
      const now = Date.now()
      const ready = queued.filter(job => (job.retryAt ?? 0) <= now && claimWindowElapsed(job, now, state.ownership(job.key)))
      ready.sort((a,b) => (["publishing","ready","claiming"].includes(a.phase) ? 0 : 1) - (["publishing","ready","claiming"].includes(b.phase) ? 0 : 1) || (a.task?.priority ?? "P9").localeCompare(b.task?.priority ?? "P9") || a.createdAt - b.createdAt)
      for (const job of healthy ? ready : []) {
        if (stopping) break
        if (state.mode(job.key, job.id) !== "auto") continue
        const file = jobLock(c, job)
        const ownershipVersion = ownershipVersionOf(state, job)
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        } catch (error) {
          recordWorkerError(c, state, job, error, ownershipVersion)
          continue
        }
        const key = hash([c.root, job.id])
        let reservation
        try {
          reservation = admission.reserveDetailed({ key, lockfile: file, execution: executionLock(c, job), memory: c.memory, disk: c.disk })
        } catch (error) {
          recordWorkerError(c, state, job, error, ownershipVersion)
          continue
        }
        if (!reservation.token) {
          if (reservation.reason === "key") continue
          break
        }
        const token = reservation.token
        owned.set(key, token)
        const attempt = state.saveAutomatic(job, { workerAttempt: token }, ownershipVersion)
        if (!attempt) {
          owned.delete(key)
          admission.release(key, token)
          continue
        }
        const workerLog = path.join(folder(c, job), "worker.log")
        let child, log
        try {
          rotateLog(workerLog)
          log = openAppendLog(workerLog)
          child = spawn("flock", ["-n", "-E", "75", file, process.execPath, script, "worker", c.file, job.id, token], { stdio: ["ignore", log, log], detached: true })
        } catch (error) {
          owned.delete(key)
          admission.release(key, token)
          recordWorkerError(c, state, attempt, error, ownershipVersion)
          state.meta("workerError", { key: job.key, reason: errorText(error), at: Date.now() })
          continue
        } finally {
          if (log !== undefined) fs.closeSync(log)
        }
        children.set(job.id, child)
        child.once("error", err => {
          if (!stopping) state.meta("workerError", { key: job.key, reason: errorText(err), at: Date.now() })
        })
        // Node emits close after exit or a failed spawn. Release only this
        // child's reservation once, not from both error and close callbacks.
        child.once("close", (code, signal) => {
          if (children.get(job.id) === child) children.delete(job.id)
          if (owned.get(key) === token) {
            owned.delete(key)
            if (!admissionClosed) admission.release(key, token)
          }
          if (stopping || code === 0 || code === 75 || state.mode(job.key, job.id) !== "auto") return
          // An unexpected worker exit must not cause a 5-second respawn loop.
          // Apply the crash only to the attempt that spawned this worker; a late
          // close must not overwrite a new cycle or a changed ownership mode.
          try {
            const current = state.get(job.id)
            if (!current || !runnable.has(current.phase)) return
            const patch = workerCrashPatch(current, attempt, c, signal ?? code)
            if (patch) state.saveAutomatic(current, patch, ownershipVersion)
          } catch (error) { state.meta("workerError", { key: job.key, reason: errorText(error), at: Date.now() }) }
        })
      }
      const tick = sleep(5000, undefined, { signal: shutdown.signal }).catch(error => {
        if (!stopping) throw error
      })
      if (polling) await Promise.race([tick, polling])
      else await tick
    }
  } finally {
    stop()
    await polling
    const signalChildren = signal => {
      for (const child of children.values()) {
        try {
          if (child.pid) process.kill(-child.pid, signal)
          else child.kill(signal)
        } catch (error) {
          if (error.code !== "ESRCH") throw error
        }
      }
    }
    const waitChildren = async timeout => {
      const end = Date.now() + timeout
      while (children.size && Date.now() < end) await sleep(25)
    }
    signalChildren("SIGTERM")
    await waitChildren(1500)
    if (children.size) {
      signalChildren("SIGKILL")
      await waitChildren(300)
    }
    for (const [key, token] of owned) admission.release(key, token)
    owned.clear()
    for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, stop)
    admissionClosed = true
    admission.close()
    state.meta("service", { stoppedAt: Date.now() })
  }
}
function status(c, state, json, includeHistory) {
  const running=lockBusy(path.join(c.root,"service.lock")), lastPoll=state.meta("lastPoll"), pollError=state.meta("pollError")
  const health=!running?"stopped":pollError?.kind??(state.meta("pollingSince")?"polling":lastPoll?.ok?"healthy":"starting")
  const jobs=state.all().map(job=>{
    const cycle=cycleDir(c,job), session=describeSession(c,state,job,{running,health,includeHistory})
    return {id:job.id,key:job.key,phase:job.phase,...session,inTaskScope:inTaskScope(c,job.key),branch:job.branch??null,mr:job.mr??null,
      cycle:job.cycle,priority:job.task?.priority??null,taskRevision:job.taskRevision??0,requirementsChangedAt:job.requirementsChangedAt??null,lastTurnAt:job.lastTurnAt??null,updatedAt:new Date(job.updatedAt).toISOString(),reason:job.reason??null,
      log:path.join(folder(c,job),"worker.log"),buildLog:path.join(cycle,"build.log"),publishLog:path.join(cycle,"publish.log")}
  })
  const taskScope=c.taskKeys===null?"all":c.taskKeys.size===0?"empty":"restricted"
  const readiness=readinessDiagnostics(c)
  const info={running,health,taskScope,lastPoll,pollError,feedbackError:state.meta("feedbackError"),capacity:state.meta("capacity"),ownership:state.ownerships(),readiness,jobs,nextPollAt:state.meta("nextPollAt")}
  if(json) console.log(JSON.stringify(info,null,2))
  else {
    console.log("Tasker:",health,"| last poll:",lastPoll?new Date(lastPoll.at).toISOString():"never")
    console.log("Automatic publication:",readiness.automaticPublication,"|",readiness.reason)
    console.table(jobs.map(({key,phase,mode,sessionStatus,sessionID,cycle,reason})=>({key,phase,mode,sessionStatus,sessionID,cycle,reason})))
  }
}
function lockedCommand(files,args) {
  for(const file of files) fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700})
  const lockArgs=files.flatMap((file,index)=>[...(index?["flock"]:[]),"-n",file])
  const result=spawnSync("flock",[...lockArgs,process.execPath,script,...args],{stdio:"inherit"})
  if(result.error) throw result.error
  if(result.status!==0) fail("Operation failed or session is locked; inspect status")
}
function selectorKey(c,state,arg) {
  if(isStrictTaskKey(arg,c.taskKeyPrefix)) return arg
  return resolveSession(c,state,arg,{currentOnly:true}).job.key
}
function openManual(c,state,arg) {
  const {job,session}=resolveSession(c,state,arg,{currentOnly:true})
  const status=handoffStatus(c,state,job.key)
  if(status.mode!=="manual") fail("Explicit manual ownership required: tasker manual or takeover PROFILE TASK/SESSION")
  if(status.handoff!=="idle") fail("Session is draining or external write needs reconciliation")
  if (session.writerBackend === "docker") fail("Isolated Docker session requires an isolated native client")
  lockedCommand([controlLock(c,job.key),jobLock(c,job),manualLock(c,job)],["manual-session",c.file,session.sessionID])
}
function manualSession(c,state,arg) {
  const {job,session}=resolveSession(c,state,arg,{currentOnly:true})
  if(![controlLock(c,job.key),jobLock(c,job),manualLock(c,job)].every(lockBusy)||state.mode(job.key,job.id)!=="manual"||executionBusy(c,job)) fail("Manual session requires exclusive ownership and locks")
  if (session.writerBackend === "docker") fail("Isolated Docker session requires an isolated native client")
  if (["claiming","publishing"].includes(job.phase) || job.phase === "blocked" && ["claiming","publishing"].includes(job.blockedFrom)) fail("External write requires reconciliation before manual editing")
  const dir=validateWorkspace(c,job)
  // Prefer the native isolated interactive client. Do not start a second auto worker.
  const help=command("opencode",["mini","--help"])
  if(!help.includes("--session")||!help.includes("--standalone")) fail("Installed OpenCode mini lacks --session/--standalone; manual TUI unavailable")
  const result=spawnSync("opencode",["mini","--standalone","--session",session.sessionID],{cwd:dir,env:c.env,stdio:"inherit"})
  if(result.error) throw result.error
  if(result.status!==0) fail("Manual OpenCode client exited ("+(result.signal??result.status)+"); ownership remains manual")
}
export function configureDockerRuntime(c) {
  if (!c.writerSocket) return
  c.confirmReadiness = request => controllerReadinessConfirmation(c, request)
  configurePublisher(c)
}

async function main() {
  const [operation, file, arg, id] = process.argv.slice(2)
  if (!operation || !file) fail("Usage: node tasker/controller.mjs <run|status|doctor|logs|retry|manual|auto|pause|resume|open|takeover|inspect> CONFIG [--json|TASK_KEY|SESSION_ID]")
  const c = config(file, { allowDisabled: ["status", "logs", "doctor", "manual", "pause", "auto", "resume", "inspect", "open", "takeover", "manual-session", "ownership", "export-session"].includes(operation) })
  configureDockerRuntime(c)
  activateEnvironment(c.env)
  fs.mkdirSync(c.root, { recursive: true, mode: 0o700 })
  if (operation === "run") {
    localDoctor(c)
    const [repositoryService, boardService] = runtimeLocks(c)
    const result = spawnSync("flock", ["-n", repositoryService, "flock", "-n", boardService, "flock", "-n", path.join(c.root, "service.lock"), process.execPath, script, "serve", c.file], { stdio: "inherit" })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
    return
  }
  if (["serve","worker","internal","recover-writer"].includes(operation) && (!runtimeLocks(c).every(lockBusy) || !lockBusy(path.join(c.root,"service.lock")))) fail("Tasker service locks are not held")
  const state = openState(c.root)
  try {
    const owner = state.meta("owner")
    if (owner !== null && owner !== c.gantus.userId) fail("State belongs to a different Gantus user")
    if (owner === null) state.meta("owner", c.gantus.userId)
    if (operation === "serve") await serve(c, state)
    else if (operation === "worker") await worker(c, state, arg, id)
    else if (operation === "recover-writer") {
      await recoverWriter(c, state, arg)
    }
    else if (operation === "internal") await internal(c, state, arg, id)
    else if (operation === "status") status(c, state, arg === "--json", arg === "--json" && id !== "--current")
    else if (operation === "doctor") {
      console.log(JSON.stringify(doctor(c)))
    } else if (operation === "logs") {
      const {job,session}=resolveSession(c,state,arg,{allowKeyWithoutSession:true})
      const cycle=cycleDir(c,job,session?.cycle??job.cycle)
      const logs=[path.join(folder(c,job),"worker.log"),path.join(cycle,"build.log"),path.join(cycle,"publish.log")]
      const existing=id==="--follow"?logs:logs.filter(file=>fs.existsSync(file))
      if(!existing.length) {console.log("No logs yet");return}
      const result=spawnSync("tail",["-n","80",...(id==="--follow"?["-F"]:[]),"--",...existing],{stdio:"inherit"})
      if(result.error) throw result.error
      if(result.status!==0 && result.signal!=="SIGINT") fail("Log viewer exited")
    } else if (operation === "inspect") {
      const {job,session}=resolveSession(c,state,arg)
      // Native export is read-only. For a live worker use logs --follow instead,
      // avoiding a second runtime opening the same active native session.
      lockedCommand([controlLock(c,job.key),jobLock(c,job)],["export-session",c.file,session.sessionID])
    } else if (operation === "export-session") {
      const {job,session}=resolveSession(c,state,arg)
      if(!lockBusy(controlLock(c,job.key))||!lockBusy(jobLock(c,job))||executionBusy(c,job)) fail("Session busy; use logs --follow")
      if (session.writerBackend === "docker") fail("Isolated Docker session requires an isolated native client")
      const result=spawnSync("opencode",["session","export",session.sessionID,"--sanitize","--standalone"],{cwd:checkout(c,job),env:c.env,stdio:"inherit",timeout:120000})
      if(result.error||result.status!==0) fail("Native session export failed; history has not been deleted")
    } else if (["manual","pause","auto","resume","takeover"].includes(operation)) {
      const key=selectorKey(c,state,arg)
      if(operation==="takeover") {
        // Commit explicit intent before asking OpenCode to stop; no implicit auto-return.
        lockedCommand([controlLock(c,key)],["ownership",c.file,"manual",arg])
        const deadline=Date.now()+30000
        while(handoffStatus(c,state,key).handoff==="draining" && Date.now()<deadline) await sleep(500)
        openManual(c,state,arg)
      } else lockedCommand([controlLock(c,key)],["ownership",c.file,operation,arg])
    } else if (operation === "ownership") {
      const key=selectorKey(c,state,id)
      if(!["manual","pause","auto","resume"].includes(arg)||!lockBusy(controlLock(c,key))) fail("Invalid ownership operation")
      const selected = isStrictTaskKey(id,c.taskKeyPrefix) ? undefined : resolveSession(c,state,id,{currentOnly:true}).session.cycle
      console.log(JSON.stringify(changeOwnership(c,state,arg,key,undefined,selected)))
    } else if (operation === "open") {
      openManual(c,state,arg)
    } else if (operation === "manual-session") {
      manualSession(c,state,arg)
    } else if (operation === "retry") {
      const key=selectorKey(c,state,arg)
      lockedCommand([controlLock(c,key)],["retry-session",c.file,arg])
    } else if (operation === "retry-session") {
      const key=selectorKey(c,state,arg)
      if (!inTaskScope(c, key)) fail("Task is outside the profile taskKeys")
      if(!lockBusy(controlLock(c,key))) fail("Retry requires ownership lock")
      const job = state.byKey(key)
      if (!job || job.phase !== "blocked" || !runnable.has(job.blockedFrom) && job.blockedFrom !== "awaiting_review") fail("Only a blocked execution or review phase can be retried")
      if (state.mode(job.key, job.id) !== "auto") fail("Task is not automatic")
      if (lockBusy(jobLock(c, job)) || executionBusy(c, job)) fail("Job is still active")
      if (job.cardError) invalidateReady(c, job)
      clearBlock(c, job)
      // A retry never resets task identity, session, branch or an ambiguous write.
      state.save(job, { phase: job.blockedFrom, blockedKind: null, reason: null, cardError: null, buildTurns: 0, noProgress: 0, workerAttempt: null, workerCrashes: 0, turnCrashes: 0, providerRetries: 0, readRetries: 0, retryAt: 0 })
      console.log("Queued for reconciliation:", job.key)
    } else fail("Unknown operation")
  } finally { state.close() }
}
if (process.argv[1] && path.resolve(process.argv[1]) === script)
  main().catch(error => { console.error("Tasker:", errorText(error)); process.exitCode = 1 })
