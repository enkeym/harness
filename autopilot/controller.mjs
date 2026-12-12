#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { openState, hash, fingerprintFeedback, newFeedback, runnable } from "./state.mjs"
import { config, boardSnapshot, exactCard, collectFeedback, gitlabIdentity, gitlab, mrHead, checkMR, folder, fail, taskSnapshot, sameRequirements, git, command, harnessRoot, checkout } from "./project.mjs"
import { jobLock, boardLock, lockBusy, runLocked, readJSON, script, claim, build, publish, executionBusy, executionLock, clearBlock } from "./runtime.mjs"

import { activateEnvironment } from "./profiles.mjs"
import { createAdmission } from "./admission.mjs"
import { isStrictTaskKey } from "../skills/gantus/scripts/keys.mjs"
import { changeOwnership, handoffStatus } from "./ownership.mjs"
import { runtimeLocks } from "./locks.mjs"
import { describeSession, resolveSession, cycleDir, manualLock, controlLock } from "./sessions.mjs"
import { validateWorkspace } from "./runtime.mjs"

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
  // Capture before the first network read, including the board snapshot itself.
  const ownershipVersions = new Map(state.ownerships().map(row => [row.key, row.updatedAt]))
  const reviewJobs = state.all().filter(item => item.phase === "awaiting_review")
  const snapshot = boardSnapshot(c)
  const { identity, board, todo, work, feedback } = snapshot
  const user = verifiedGitlabUser(c, state)
  const cards = board.cards.filter(card => card.assignee === identity.employeeId && isStrictTaskKey(card.taskKey, c.taskKeyPrefix))
  state.meta("feedbackError", null)
  const counts = new Map()
  for (const card of board.cards) counts.set(card.taskKey, (counts.get(card.taskKey) ?? 0) + 1)
  for (const card of cards.filter(card => card.columnId === todo.id).sort((a,b) => (a.priority ?? "P9").localeCompare(b.priority ?? "P9") || a.order - b.order)) {
    const ownershipVersion = ownershipVersions.get(card.taskKey) ?? null
    if (counts.get(card.taskKey) !== 1 || state.get(card.id) || state.byKey(card.taskKey) || state.mode(card.taskKey, card.id) !== "auto") continue
    try {
      if (!card.commentsEnabled) fail("Gantus comments are required for publication")
      const comments = fingerprintFeedback(collectFeedback(c, snapshot, card, null, user))
      state.addAutomatic({ id: card.id, key: card.taskKey, phase: "queued", cycle: 1, generation: 1, sourceColumn: card.columnId,
        task: { ...taskSnapshot(c, card), comments }, feedback: [], seen: comments.map(item => item.event), createdAt: Date.now() }, ownershipVersion)
    } catch (error) {
      state.meta("feedbackError", { key: card.taskKey, at: Date.now(), reason: errorText(error) })
    }
  }
  for (const job of reviewJobs) {
    const ownershipVersion = ownershipVersions.get(job.key) ?? null
    const save = patch => state.saveAutomatic(job, patch, ownershipVersion)
    const blockObservation = reason => save({ phase: "blocked", blockedFrom: job.phase, reason })
    if (state.mode(job.key, job.id) !== "auto" || lockBusy(jobLock(c, job)) || executionBusy(c, job)) continue
    try {
      const card = exactCard(snapshot, job)
      const column = board.columns.find(col => col.id === card.columnId)
      if (column?.status === "done") {
        save({ phase: "done", lastColumn: card.columnId, reason: null })
        continue
      }
      if (!feedback.has(card.columnId) && card.columnId !== work.id) {
        blockObservation("Card moved outside the authorized review / feedback workflow")
        continue
      }
      const mr = checkMR(c, gitlab(c, "merge_requests/" + job.mr), job)
      if (mrHead(mr) !== job.publishedHead) {
        blockObservation("MR head changed externally; preserve other work")
        continue
      }
      if (!["opened", "merged"].includes(mr.state)) {
        blockObservation("MR was closed without merging")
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
        if (job.lastColumn !== card.columnId) save({ lastColumn: card.columnId })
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
        task: currentTask, feedback: fresh, seen: [...new Set([...(job.seen ?? []), ...fresh.map(item => item.event)])],
        proof: null, turnStarted: false, noProgress: 0, progressHistory: [], workerCrashes: 0, turnCrashes: 0, providerRetries: 0, retryAt: 0, reason: null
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
    if (state.mode(job.key, job.id) !== "auto" || executionBusy(c, job)) return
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
  return jobs.filter(job => lockBusy(jobLock(c, job)) || executionBusy(c, job))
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
          const auth = error.code === "auth" || /HTTP (401|403)\b|identity changed|user does not match/i.test(errorText(error))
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
      state.meta("capacity", { active: active.size, hostReservations: admission.list().length, queued: jobs.filter(job => runnable.has(job.phase) && state.mode(job.key, job.id) === "auto" && !active.has(job.id)).length, at: Date.now() })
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
        const child = spawn("flock", ["-n", "-E", "75", file, process.execPath, script, "worker", c.file, job.id], { stdio: ["ignore", log, log], detached: false })
        fs.closeSync(log)
        children.set(job.id, child)
        const release = () => {
          children.delete(job.id)
          if (!stopping) admission.release(key, token)
        }
        child.on("error", err => { release(); if (!stopping) state.meta("workerError", { key: job.key, reason: errorText(err), at: Date.now() }) })
        child.on("close", (code, signal) => {
          release()
          if (stopping || code === 0 || code === 75 || state.mode(job.key, job.id) !== "auto") return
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
  const running=lockBusy(path.join(c.root,"service.lock")), lastPoll=state.meta("lastPoll"), pollError=state.meta("pollError")
  const health=!running?"stopped":pollError?.kind??(state.meta("pollingSince")?"polling":lastPoll?.ok?"healthy":"starting")
  const jobs=state.all().map(job=>{
    const cycle=cycleDir(c,job), session=describeSession(c,state,job,{running,health})
    return {id:job.id,key:job.key,phase:job.phase,...session,branch:job.branch??null,mr:job.mr??null,
      cycle:job.cycle,lastTurnAt:job.lastTurnAt??null,updatedAt:new Date(job.updatedAt).toISOString(),reason:job.reason??null,
      log:path.join(folder(c,job),"worker.log"),buildLog:path.join(cycle,"build.log"),publishLog:path.join(cycle,"publish.log")}
  })
  const info={running,health,lastPoll,pollError,feedbackError:state.meta("feedbackError"),capacity:state.meta("capacity"),ownership:state.ownerships(),jobs,nextPollAt:state.meta("nextPollAt")}
  if(json) console.log(JSON.stringify(info,null,2))
  else {
    console.log("Autopilot:",health,"| last poll:",lastPoll?new Date(lastPoll.at).toISOString():"never")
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
  if(status.mode!=="manual") fail("Explicit manual ownership required: autopilot manual or takeover PROFILE TASK/SESSION")
  if(status.handoff!=="idle") fail("Session is draining or external write needs reconciliation")
  lockedCommand([controlLock(c,job.key),jobLock(c,job),manualLock(c,job)],["manual-session",c.file,session.sessionID])
}
function manualSession(c,state,arg) {
  const {job,session}=resolveSession(c,state,arg,{currentOnly:true})
  if(![controlLock(c,job.key),jobLock(c,job),manualLock(c,job)].every(lockBusy)||state.mode(job.key,job.id)!=="manual"||executionBusy(c,job)) fail("Manual session requires exclusive ownership and locks")
  if (["claiming","publishing"].includes(job.phase) || job.phase === "blocked" && ["claiming","publishing"].includes(job.blockedFrom)) fail("External write requires reconciliation before manual editing")
  const dir=validateWorkspace(c,job)
  // Prefer the native isolated interactive client. Do not start a second auto worker.
  const help=command("opencode",["mini","--help"])
  if(!help.includes("--session")||!help.includes("--standalone")) fail("Installed OpenCode mini lacks --session/--standalone; manual TUI unavailable")
  const result=spawnSync("opencode",["mini","--standalone","--session",session.sessionID],{cwd:dir,env:c.env,stdio:"inherit"})
  if(result.error) throw result.error
  if(result.status!==0) fail("Manual OpenCode client exited ("+(result.signal??result.status)+"); ownership remains manual")
}
async function main() {
  const [operation, file, arg, id] = process.argv.slice(2)
  if (!operation || !file) fail("Usage: node autopilot/controller.mjs <run|status|doctor|logs|retry|manual|auto|pause|resume|open|takeover|inspect> CONFIG [--json|TASK_KEY|SESSION_ID]")
  const c = config(file, { allowDisabled: ["status", "logs", "doctor", "manual", "pause", "auto", "resume", "inspect", "open", "takeover", "manual-session", "ownership", "export-session"].includes(operation) })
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
  if (["serve","worker","internal"].includes(operation) && (!runtimeLocks(c).every(lockBusy) || !lockBusy(path.join(c.root,"service.lock")))) fail("Autopilot service locks are not held")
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
      if(!lockBusy(controlLock(c,key))) fail("Retry requires ownership lock")
      const job = state.byKey(key)
      if (!job || job.phase !== "blocked" || !runnable.has(job.blockedFrom) && job.blockedFrom !== "awaiting_review") fail("Only a blocked execution or review phase can be retried")
      if (state.mode(job.key, job.id) !== "auto") fail("Task is not automatic")
      if (lockBusy(jobLock(c, job)) || executionBusy(c, job)) fail("Job is still active")
      clearBlock(c, job)
      // A retry never resets task identity, session, branch or an ambiguous write.
      state.save(job, { phase: job.blockedFrom, reason: null, noProgress: 0, workerCrashes: 0, turnCrashes: 0, providerRetries: 0, retryAt: 0 })
      console.log("Queued for reconciliation:", job.key)
    } else fail("Unknown operation")
  } finally { state.close() }
}
main().catch(error => { console.error("Autopilot:", errorText(error)); process.exitCode = 1 })
