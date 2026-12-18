import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {execFileSync,spawn} from "node:child_process"
import {once} from "node:events"
import {openState} from "../state.mjs"
import {checkout} from "../project.mjs"
import {atomicJSON,jobLock,executionLock,lockBusy,classifyTurnFailure} from "../runtime.mjs"
import {turnOutcome,recovery,readRetry,sessionStatus,completedBuildTurn,doneObservation,mergeObservation,workerCrashPatch,buildProgress,buildTurnAttempt} from "../session-policy.mjs"
import {cycleDir,sessionHistory,resolveSession,describeSession,manualLock,controlLock} from "../sessions.mjs"
import {changeOwnership} from "../ownership.mjs"
import {recordWorkerError} from "../controller.mjs"
import {checkoutFingerprint} from "../checkout-progress.mjs"

const result=(patch={})=>({code:0,signal:null,failure:null,held:false,timedOut:false,...patch})

test("build retries terminate for unchanged, cyclic and always-changing outputs", () => {
  const c = { interval: 600_000, attempts: 2 }
  for (const [pattern, expected] of [["unchanged", 2], ["cycle", 4], ["churn", 6]]) {
    let job = {}
    let before = "start"
    let tries = 0
    for (let i = 0; i < 20; i++) {
      const attempt = buildTurnAttempt(job, c)
      if (attempt.blocked) break
      tries++
      const after = pattern === "unchanged" ? before : pattern === "cycle" ? String(i % 2) : String(i)
      const progress = buildProgress(job, before, after, c)
      if (progress.blocked) break
      job = { ...job, ...attempt, ...progress }
      before = after
    }
    assert.equal(tries, expected, pattern)
  }
})

test("build remembers the original checkout across the automatic turn budget", () => {
  const c = { interval: 600_000, attempts: 3 }
  let job = {}
  for (let i = 0; i < 8; i++) {
    const attempt = buildTurnAttempt(job, c)
    assert.equal(attempt.blocked, undefined)
    job = { ...job, ...attempt, ...buildProgress(job, `before-${i}`, `after-${i}`, c) }
  }
  assert.equal(buildProgress(job, "different", "before-0", c).noProgress, 1)
})

test("checkout progress remains observable when an untracked file cannot be read", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-checkout-progress-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd: root })
  git("init", "-q")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-qm", "baseline")
  const unreadable = path.join(root, "unreadable")
  const editable = path.join(root, "editable")
  fs.writeFileSync(unreadable, "private")
  fs.writeFileSync(editable, "first")

  const open = fs.openSync
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (String(file) === unreadable) throw Object.assign(new Error("Permission denied"), { code: "EACCES" })
    return open(file, ...args)
  })
  const before = checkoutFingerprint(root, git)
  assert.equal(checkoutFingerprint(root, git), before)
  fs.writeFileSync(editable, "second")
  assert.notEqual(checkoutFingerprint(root, git), before)
})
test("operator intent is independent of native interruption and completion",()=>{
  assert.equal(turnOutcome(result({held:true,signal:"SIGTERM"})),"operator_hold")
  assert.equal(turnOutcome(result({signal:"SIGINT",code:null})),"interrupted")
  assert.equal(turnOutcome(result({failure:"interrupted"})),"interrupted")
  assert.equal(turnOutcome(result({signal:"SIGKILL",code:null})),"crashed")
  assert.equal(turnOutcome(result({timedOut:true,signal:"SIGTERM"})),"timeout")
  assert.equal(turnOutcome(result({failure:"transient"})),"provider_unavailable")
  assert.equal(turnOutcome(result()),"returned")
  assert.equal(turnOutcome(result({failure:"unknown"})),"crashed")
  assert.equal(classifyTurnFailure(JSON.stringify({type:"session.execution.interrupted"})),"interrupted")
  assert.equal(classifyTurnFailure(JSON.stringify({type:"text",text:"stop"})),null)
  assert.equal(classifyTurnFailure(JSON.stringify({type:"session.execution.interrupted",sessionID:"ses_child"}),"ses_root"),null)
  assert.equal(classifyTurnFailure(JSON.stringify({type:"session.execution.interrupted",sessionID:"ses_root"}),"ses_root"),"interrupted")
})
test("unknown crashes are bounded even with changing worktree; provider retry uses backoff",()=>{
  const c={interval:600000,attempts:3}, crash=result({code:1})
  const first=recovery({},crash,c,1000), second=recovery(first,crash,c,1000)
  assert.equal(first.retryAt,16000)
  assert.equal(second.retryAt,31000)
  assert.equal(recovery(second,crash,c,1000).blocked,true)
  const transient=result({failure:"transient"})
  const wait=recovery({},transient,c,1000)
  assert.equal(wait.retryAt,16000)
  assert.equal(wait.providerRetries,1)
  const providerSecond=recovery(wait,transient,c,1000)
  assert.equal(providerSecond.retryAt,31000)
  assert.equal(providerSecond.blocked,false)
  assert.equal(recovery(providerSecond,transient,c,1000).blocked,true)
  assert.equal(recovery({providerRetries:20},transient,c,1000).blocked,true)
  assert.equal(recovery({},result({failure:"auth"}),c).blocked,true)
  assert.equal(recovery({},result({failure:"permission"}),c).blocked,true)
  assert.equal(recovery({},result({held:true}),c),null)
  assert.equal(readRetry({},c,"network").readRetries,1)
  assert.equal(readRetry({readRetries:2},c,"network").blocked,true)
  const publishedHead = "a".repeat(40)
  assert.equal(doneObservation({status:"done"},{state:"merged",head:publishedHead},publishedHead),"done")
  assert.match(doneObservation({status:"done"},{state:"opened",head:publishedHead},publishedHead),/merged/)
  assert.match(doneObservation({status:"done"},{state:"merged",head:"b".repeat(40)},publishedHead),/published head/)
  assert.equal(doneObservation({status:"testing"},{state:"merged",head:publishedHead},publishedHead),null)
  assert.equal(mergeObservation(false,{state:"opened"}),null)
  assert.equal(mergeObservation(undefined,{state:"opened"}),null)
  assert.equal(mergeObservation(true,{state:"merged"}),null)
  assert.match(mergeObservation(true,{state:"opened"}),/not merged/)
})

test("a merged MR without a recorded head does not complete the card", () => {
  const done = { status: "done" }
  assert.match(doneObservation(done, { state: "merged" }, undefined), /published head/)
  assert.match(doneObservation(done, { state: "merged", head: null }, null), /published head/)
  assert.match(doneObservation(done, { state: "merged", head: "" }, ""), /published head/)
  assert.match(doneObservation(done, { state: "merged", head: "legacy" }, "legacy"), /published head/)
})

test("an unexpected worker exit counts after a state update for the same attempt", t => {
  const { state, job } = fixture(t)
  const c = { interval: 600000, attempts: 2 }
  const attempt = state.save(job, { workerAttempt: "first" })
  const current = state.save(attempt, { turnStarted: true })

  const patch = workerCrashPatch(current, attempt, c, "SIGKILL", 1000)
  assert.equal(patch?.workerCrashes, 1)
  assert.equal(patch.retryAt, 16000)
  const waiting = state.save(current, patch)
  assert.equal(workerCrashPatch(waiting, attempt, c, "SIGKILL", 1001), null)

  const next = state.save(waiting, { workerAttempt: "second", phase: "publishing" })
  assert.equal(workerCrashPatch(next, attempt, c, "SIGKILL", 17000), null)
  assert.equal(workerCrashPatch({ ...next, cycle: next.cycle + 1 }, next, c, "SIGKILL", 17000), null)
  const blocked = workerCrashPatch(next, next, c, "SIGKILL", 17000)
  assert.equal(blocked.phase, "blocked")
  assert.equal(blocked.blockedFrom, "publishing")
})

test("worker errors cannot overwrite manual ownership or a later automatic attempt", t => {
  const { state, job } = fixture(t)
  const c = { interval: 600000, attempts: 2 }
  const attempt = state.save(job, { workerAttempt: "first" })
  const error = Error("late worker failure")
  state.setMode(job.key, "manual", job.id)
  assert.equal(recordWorkerError(c, state, attempt, error, null), null)
  state.setMode(job.key, "auto", job.id)
  assert.equal(recordWorkerError(c, state, attempt, error, null), null)
  const version = state.ownership(job.key).updatedAt
  const next = state.save(attempt, { workerAttempt: "second" })
  assert.equal(recordWorkerError(c, state, attempt, error, version), null)
  assert.equal(recordWorkerError(c, state, { ...next, cycle: next.cycle - 1 }, error, version), null)
  assert.equal(state.get(job.id).phase, "building")
  const blocked = recordWorkerError(c, state, next, error, version)
  assert.equal(blocked.phase, "blocked")
  assert.equal(blocked.blockedFrom, "building")
})

test("worker read retries persist the final count and clear the delay on exhaustion", t => {
  const { state, job } = fixture(t)
  const c = { interval: 600000, attempts: 2 }
  const attempt = state.save(job, { workerAttempt: "first", phase: "publishing" })
  const error = Object.assign(Error("lost write confirmation"), { ambiguous: true })
  const waiting = recordWorkerError(c, state, attempt, error, null)
  assert.equal(waiting.phase, "publishing")
  assert.equal(waiting.readRetries, 1)
  assert.ok(waiting.retryAt > 0)
  const blocked = recordWorkerError(c, state, attempt, error, null)
  assert.equal(blocked.phase, "blocked")
  assert.equal(blocked.blockedFrom, "publishing")
  assert.equal(blocked.readRetries, 2)
  assert.equal(blocked.retryAt, 0)
})

test("status distinguishes locks, phases, intent, interruption and service failure",()=>{
  const base={job:{phase:"building"},mode:"auto",running:true,health:"healthy",sessionID:"ses_example",now:1000}
  const status=patch=>sessionStatus({...base,...patch})
  const rows=[
    [{executionActive:true},"running"],
    [{executionActive:true,turn:{phase:"publish"}},"publishing"],
    [{workerActive:true},"preparing"],
    [{mode:"manual",executionActive:true},"draining"],
    [{mode:"manual",manualOpen:true},"manual_open"],
    [{mode:"manual"},"manual_idle"],
    [{mode:"manual",handoff:"reconcile_required"},"reconcile_required"],
    [{mode:"paused"},"paused"],
    [{running:false},"service_offline"],
    [{health:"auth_required"},"auth_required"],
    [{job:{phase:"building",retryAt:2000},turn:{outcome:"provider_unavailable"}},"waiting_provider"],
    [{job:{phase:"building",retryAt:2000},turn:{outcome:"timeout"}},"retry_wait"],
    [{turn:{outcome:"running"}},"recovering"],
    [{turn:{outcome:"interrupted"}},"recovering"],
    [{job:{phase:"blocked"}},"blocked"],
    [{job:{phase:"awaiting_review"}},"awaiting_review"],
    [{job:{phase:"done"}},"completed"],
    [{job:{phase:"ready"}},"ready_to_publish"],
    [{job:{phase:"ready"},turn:{outcome:"crashed"}},"ready_to_publish"],
    [{turn:{outcome:"returned"}},"continuation_queued"]
  ]
  for(const [patch,expected] of rows) assert.equal(status(patch),expected,JSON.stringify(patch))
})
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"tasker-session-")),c={root},state=openState(root)
  t.after(()=>{state.close();fs.rmSync(root,{recursive:true,force:true})})
  state.add({id:"one",key:"STR-1",phase:"building",cycle:2,branch:"feature/STR-1"})
  const job=state.get("one")
  for(const cycle of [1,2]) {
    const dir=cycleDir(c,job,cycle)
    fs.mkdirSync(dir,{recursive:true})
    atomicJSON(path.join(dir,"session.json"),{cycle,root:checkout(c,job),sessionID:"ses_cycle"+cycle})
    atomicJSON(path.join(dir,"scope.json"),{branch:"feature/STR-1"})
  }
  return {c,state,job}
}
test("history survives new cycle and database reopen; historical ID cannot take over",t=>{
  const {c,state,job}=fixture(t)
  const reader=openState(c.root)
  try {
    assert.deepEqual(sessionHistory(c,reader.get(job.id)).map(x=>[x.sessionID,x.current]),[["ses_cycle2",true],["ses_cycle1",false]])
    assert.equal(resolveSession(c,reader,"ses_cycle1").session.cycle,1)
    assert.throws(()=>resolveSession(c,reader,"ses_cycle1",{currentOnly:true}),/Historical session/)
    assert.equal(resolveSession(c,reader,"STR-1").session.sessionID,"ses_cycle2")
    assert.throws(()=>resolveSession(c,reader,"ses_other"),/Unknown or ambiguous/)
    assert.throws(()=>resolveSession(c,reader,undefined),/Specify/)
  } finally {reader.close()}
  atomicJSON(path.join(cycleDir(c,job),"session.json"),{cycle:2,root:"/unrelated",sessionID:"ses_other"})
  assert.equal(describeSession(c,state,job,{running:true,health:"healthy"}).sessionStatus,"session_record_invalid")
})
test("manual lock plus job lock prevents auto return; closing TUI does not change mode",async t=>{
  const {c,state,job}=fixture(t)
  changeOwnership(c,state,"manual",job.key)
  for(const file of [controlLock(c,job.key),jobLock(c,job),manualLock(c,job)])fs.mkdirSync(path.dirname(file),{recursive:true})
  const holder=spawn("flock",["-n",controlLock(c,job.key),"flock","-n",jobLock(c,job),"flock","-n",manualLock(c,job),"sh","-c","echo held; sleep 1"],{stdio:["ignore","pipe","ignore"]})
  const done=once(holder,"close")
  await once(holder.stdout,"data")
  assert.equal(lockBusy(controlLock(c,job.key)),true)
  assert.equal(describeSession(c,state,job,{running:true,health:"healthy"}).sessionStatus,"manual_open")
  assert.throws(()=>changeOwnership(c,state,"auto",job.key,()=>assert.fail("TUI active")),/draining/)
  await done
  assert.equal(describeSession(c,state,job,{running:true,health:"healthy"}).sessionStatus,"manual_idle")
  assert.equal(state.mode(job.key,job.id),"manual")
})
test("legacy turn remains draining after execution lock disappears and across pause",async t=>{
  const {c,state,job}=fixture(t)
  atomicJSON(path.join(cycleDir(c,job),"turn.json"),{phase:"build",outcome:"running"})
  const file=executionLock(c,job), holder=spawn("flock",["-n",file,"sh","-c","echo held; sleep 1"],{stdio:["ignore","pipe","ignore"]})
  const done=once(holder,"close")
  await once(holder.stdout,"data")
  assert.equal(describeSession(c,state,job,{running:true,health:"healthy"}).sessionStatus,"running")
  await done
  assert.equal(describeSession(c,state,job,{running:true,health:"healthy"}).sessionStatus,"draining")
  changeOwnership(c,state,"pause",job.key)
  assert.equal(state.mode(job.key,job.id),"paused")
  assert.equal(describeSession(c,state,job,{running:false,health:"stopped"}).sessionStatus,"draining")
  assert.throws(()=>changeOwnership(c,state,"resume",job.key),/draining/)
  assert.equal(resolveSession(c,state,job.key).session.sessionID,"ses_cycle2")
})

test("readiness requires a successful native build turn covering the exact receipt time",()=>{
  const proof={verifiedAt:20}, turn={phase:"build",stopConfirmed:true,outcome:"returned",code:0,signal:null,failure:null,startedAt:10,endedAt:30}
  assert.equal(completedBuildTurn(proof,turn),true)
  for(const patch of [{stopConfirmed:false},{outcome:"running"},{outcome:"crashed",code:1},{outcome:"operator_hold"},{outcome:"timeout"},{failure:"permission"},{signal:"SIGTERM"},{phase:"publish"},{startedAt:21},{endedAt:19},{endedAt:null}])
    assert.equal(completedBuildTurn(proof,{...turn,...patch}),false,JSON.stringify(patch))
  assert.equal(completedBuildTurn(proof,null),false)
  assert.equal(completedBuildTurn({verifiedAt:null},turn),false)
})
test("status history keeps each cycle once and does not expose stored secrets", t => {
  const { c, state, job } = fixture(t)
  atomicJSON(path.join(cycleDir(c, job, 1), "session.json"), {
    cycle: 1, root: checkout(c, job), sessionID: "ses_cycle1", token: "secret-session-fixture"
  })
  atomicJSON(path.join(cycleDir(c, job, 1), "scope.json"), { branch: "feature/STR-1", cookie: "secret-scope-fixture" })
  const described = describeSession(c, state, job, { running: true, health: "healthy", includeHistory: true })
  assert.deepEqual(described.sessions.map(row => row.sessionID), ["ses_cycle2", "ses_cycle1"])
  assert.equal(described.sessions[0].status, described.sessionStatus)
  assert.equal(described.sessions[1].status, "historical")
  assert.equal(new Set(described.sessions.map(row => row.sessionID)).size, 2)
  const serialized = JSON.stringify(described)
  assert.doesNotMatch(serialized, /secret-session-fixture|secret-scope-fixture/)
})
test("corrupt auxiliary scope metadata does not hide a valid historical native ID",t=>{
  const {c,state,job}=fixture(t)
  fs.writeFileSync(path.join(cycleDir(c,job,1),"scope.json"),"{broken")
  const old=resolveSession(c,state,"ses_cycle1").session
  assert.equal(old.sessionID,"ses_cycle1")
  assert.equal(old.metadataError,"invalid_scope_record")
  assert.throws(()=>resolveSession(c,state,"ses_cycle1",{currentOnly:true}),/Historical session/)
})

test("historical lookup loads auxiliary metadata only for matching sessions and rejects duplicates", t => {
  const { c, state, job } = fixture(t)
  const activeScope = path.join(cycleDir(c, job), "scope.json")
  const open = fs.openSync
  const calls = t.mock.method(fs, "openSync", (...args) => open(...args))

  assert.equal(resolveSession(c, state, "ses_cycle1").session.cycle, 1)
  assert.equal(calls.mock.calls.some(call => call.arguments[0] === activeScope), false)

  atomicJSON(path.join(cycleDir(c, job), "session.json"), { cycle: job.cycle, root: checkout(c, job), sessionID: "ses_cycle1" })
  assert.throws(() => resolveSession(c, state, "ses_cycle1"), /ambiguous/)
})
