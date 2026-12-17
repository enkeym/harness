import fs from "node:fs"
import { boardSnapshot, exactCard, checkout, git, harnessRoot, sameRequirements, taskSnapshot, fail } from "./project.mjs"
import { jobLock, executionBusy, lockBusy, validateWorkspace, invalidateReady } from "./runtime.mjs"

export function handoffStatus(c, state, key, observed = {}) {
  const job = observed.job ?? state.byKey(key)
  const mode = observed.mode ?? state.mode(key, job?.id)
  const active = observed.active ?? Boolean(job && (lockBusy(jobLock(c, job)) || executionBusy(c, job)))
  const unresolved = job && (["claiming","publishing"].includes(job.phase) ||
    job.phase === "blocked" && ["claiming","publishing"].includes(job.blockedFrom))
  return { key, mode, active, handoff: active && mode !== "auto" ? "draining" : unresolved && mode !== "auto" ? "reconcile_required" : "idle",
    checkout: job && fs.existsSync(checkout(c, job)) ? checkout(c, job) : null }
}
export function changeOwnership(c, state, operation, key, verify = verifyReturn, selectedCycle = undefined) {
  const job = state.byKey(key), previous = state.mode(key, job?.id)
  if (selectedCycle !== undefined && job?.cycle !== selectedCycle) fail("Session cycle changed; refresh sessions")
  if (operation === "manual" || operation === "pause") {
    if (operation === "pause" && previous === "manual") fail("Manual ownership cannot be converted to pause; use auto to explicitly return the task")
    state.setMode(key, operation === "manual" ? "manual" : "paused", job?.id ?? null, previous, selectedCycle)
  } else {
    if (operation === "resume" && previous !== "paused") fail("resume requires a paused task; use auto for manual")
    if (previous === "auto") return handoffStatus(c, state, key)
    if (handoffStatus(c, state, key).active) fail("Task still draining; wait until status is idle")
    if (operation === "auto" && job && !["queued","done"].includes(job.phase)) verify(c, state, job)
    state.setMode(key, "auto", job?.id ?? null, previous, selectedCycle)
  }
  return handoffStatus(c, state, key)
}
function verifyReturn(c, state, job) {
  const phase = job.phase === "blocked" ? job.blockedFrom : job.phase
  if (["claiming","publishing"].includes(phase)) return // read-only reconciliation
  if (!["building","ready","awaiting_review"].includes(phase)) fail("Manual task needs explicit reconciliation")
  const s = boardSnapshot(c), card = exactCard(s, job)
  if (phase === "awaiting_review") {
    if (!s.feedback.has(card.columnId) && card.columnId !== s.work.id) fail("Manual card is no longer in the tracked review workflow")
    return
  }
  if (card.columnId !== s.work.id || !sameRequirements(taskSnapshot(c, card), job.task)) fail("Manual work changed the card; reconcile requirements before handback")
  if (job.branch && fs.existsSync(checkout(c, job))) {
    validateWorkspace(c, job)
    const head = git(harnessRoot, "ls-remote", "--heads", c.remote, "refs/heads/" + job.branch).split(/\s+/)[0]
    if (head !== (job.publishedHead ?? job.previousHead ?? "")) fail("Manual work changed the remote branch; automatic handback refused to preserve human commits")
  }
  invalidateReady(c, job)
  state.save(job, { phase: job.phase === "blocked" ? "blocked" : "building", ...(job.phase === "blocked" ? {blockedFrom:"building"} : {}), proof: null, noProgress: 0, progressHistory: [], turnCrashes:0, providerRetries:0, retryAt: 0, reason: job.phase === "blocked" ? job.reason : null })
}
