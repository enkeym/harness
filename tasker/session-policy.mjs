import { isCommitHash } from "./project.mjs"

const initialClaimDelayMs = 600_000
const buildTurnBudgetFactor = 3
const milestoneLimit = 12
const researchHistoryLimit = 128
export function initialTodoJob(job, todoId) {
  return job.phase === "queued" && job.cycle === 1 && job.sourceColumn === todoId
}
export function claimWindowElapsed(job, now = Date.now(), ownership = null) {
  if (job.phase !== "queued" || job.cycle > 1) return true
  const observations = []
  if (Number.isFinite(job.createdAt)) observations.push(job.createdAt)
  if (job.id != null && ownership?.cardId === job.id && Number.isFinite(ownership.firstSeenAt))
    observations.push(ownership.firstSeenAt)
  if (!observations.length) return true
  return now >= Math.min(...observations) + initialClaimDelayMs
}

// Runtime observations never change task ownership or prove completion.
export function turnOutcome({code,signal,failure,held,timedOut,cardError,requirementsChanged}) {
  if (requirementsChanged) return "requirements_changed"
  if (cardError) return "card_ineligible"
  if (held) return "operator_hold"
  if (timedOut) return "timeout"
  if (failure === "permission" || failure === "auth") return failure
  if (failure === "transient") return "provider_unavailable"
  if (failure === "interrupted" || signal === "SIGINT" || code === 130) return "interrupted"
  if (signal || code !== 0 || failure) return "crashed"
  return "returned"
}
// A readiness receipt may precede a crash, interruption or later tool failure.
export function completedBuildTurn(proof, turn) {
  return Boolean(proof && Number.isFinite(proof.verifiedAt) && turn?.phase === "build" &&
    turn.stopConfirmed === true && turn.outcome === "returned" && turn.code === 0 && !turn.signal && !turn.failure &&
    Number.isFinite(turn.startedAt) && Number.isFinite(turn.endedAt) &&
    turn.startedAt <= proof.verifiedAt && proof.verifiedAt <= turn.endedAt)
}
const buildTurnLimit = c => c.attempts * buildTurnBudgetFactor

export function buildTurnAttempt(job, c) {
  const buildTurns = (job.buildTurns ?? 0) + 1
  const limit = buildTurnLimit(c)
  return buildTurns > limit
    ? { blocked: true, reason: "Build reached its automatic limit of " + limit + " turns without a new verified criterion" }
    : { buildTurns }
}
export function buildProgress(job, before, after, c, now = Date.now(), { research = [], criteria = [] } = {}) {
  const history = job.progressHistory ?? []
  const researchHistory = job.researchHistory ?? []
  const buildMilestones = job.buildMilestones ?? []
  const newResearch = research.filter(value => !researchHistory.includes(value))
    .slice(0, Math.max(0, researchHistoryLimit - researchHistory.length))
  const milestones = criteria.filter(value => !buildMilestones.includes(value))
    .slice(0, Math.max(0, milestoneLimit - buildMilestones.length))
  const changedCheckout = before !== after && !history.includes(after)
  const noProgress = changedCheckout || newResearch.length || milestones.length ? 0 : (job.noProgress ?? 0) + 1
  if (noProgress >= c.attempts) return { blocked: true, reason: "No verified progress; inspect session and logs" }
  const historyLimit = 2 * buildTurnLimit(c) * (milestoneLimit + 1)
  return {
    noProgress,
    progressHistory: [...new Set([...history, before, after])].slice(-historyLimit),
    ...(newResearch.length && { researchHistory: [...researchHistory, ...newResearch] }),
    ...(milestones.length && { buildTurns: 0, buildMilestones: [...buildMilestones, ...milestones] }),
    retryAt: now + (noProgress ? c.interval : 5000)
  }
}
export function recovery(job, result, c, now = Date.now()) {
  const outcome = turnOutcome(result)
  if (outcome === "operator_hold" || outcome === "returned" || outcome === "requirements_changed") return null
  if (outcome === "auth" || outcome === "permission")
    return { blocked: true, reason: "OpenCode " + outcome + " rejected; inspect the task log" }
  const transient = outcome === "provider_unavailable"
  const count = (transient ? job.providerRetries ?? 0 : job.turnCrashes ?? 0) + 1
  const reason = transient ? "OpenCode provider temporarily unavailable; resume existing session" : "OpenCode " + outcome + "; resume existing session"
  if (count >= c.attempts) return {
    blocked: true,
    reason: transient
      ? "OpenCode provider unavailable after " + count + " attempts; inspect credentials, quota or network"
      : "Repeated " + outcome + "; inspect the existing session and logs",
    ...(transient ? { providerRetries: count } : { turnCrashes: count })
  }
  return { blocked: false, reason, retryAt: now + Math.min(c.interval, 15000 * 2 ** Math.min(count-1,8)),
    ...(transient ? { providerRetries: count } : { turnCrashes: count }) }
}
export function readRetry(job, c, reason, now = Date.now()) {
  const count = (job.readRetries ?? 0) + 1
  if (count >= c.attempts) return {
    blocked: true,
    readRetries: count,
    reason: "Repeated transient read failures; inspect connectivity: " + reason
  }
  return { blocked: false, readRetries: count, reason, retryAt: now + c.interval }
}
export function workerCrashPatch(current, attempt, c, outcome, now = Date.now()) {
  if (!attempt.workerAttempt || current.workerAttempt !== attempt.workerAttempt || current.cycle !== attempt.cycle ||
      (current.retryAt ?? 0) > now) return null
  const crashes = (current.workerCrashes ?? 0) + 1
  const settled = { workerAttempt: null, workerCrashes: crashes }
  return crashes >= c.attempts
    ? { ...settled, phase: "blocked", blockedFrom: current.phase, reason: "Repeated unexpected worker exits; inspect worker.log" }
    : { ...settled, retryAt: now + Math.min(c.interval, 15000 * 2 ** (crashes - 1)), reason: "Worker exited unexpectedly (" + outcome + ")" }
}
export function doneObservation(column, mr, publishedHead) {
  if (column?.status !== "done") return null
  if (!isCommitHash(publishedHead) || mr?.state !== "merged" || mr.head !== publishedHead)
    return "Card moved to done before its MR was merged at the published head"
  return "done"
}
export function mergeObservation(autoMerge, mr) {
  if (autoMerge !== true || mr?.state === "merged") return null
  return "autoMerge is enabled but the MR is not merged; merge it manually or disable autoMerge in the profile"
}
export function sessionStatus({job,mode,manualOpen,workerActive,executionActive,running,health,turn,sessionID,now=Date.now(),handoff}) {
  if (manualOpen) return "manual_open"
  if (mode !== "auto" && (workerActive || executionActive)) return "draining"
  if (mode !== "auto" && handoff === "reconcile_required") return "reconcile_required"
  if (mode === "manual") return "manual_idle"
  if (mode === "paused") return "paused"
  if (job.phase === "blocked") return "blocked"
  if (job.phase === "done") return "completed"
  if (executionActive) return turn?.phase === "publish" ? "publishing" : "running"
  if (workerActive) return job.phase === "claiming" ? "claiming" : job.phase === "publishing" ? "reconciling" : "preparing"
  if (job.phase === "awaiting_review") return "awaiting_review"
  if (!running) return "service_offline"
  if (health !== "healthy") return health === "auth_required" ? "auth_required" : "waiting_service"
  if ((job.retryAt ?? 0) > now) return turn?.outcome === "provider_unavailable" ? "waiting_provider" : "retry_wait"
  if (["claiming","publishing"].includes(job.phase)) return "reconciling"
  if (job.phase === "ready") return "ready_to_publish"
  if (turn?.outcome === "running" || (sessionID && ["crashed","interrupted","timeout"].includes(turn?.outcome))) return "recovering"
  return job.phase === "queued" ? "queued" : sessionID ? "continuation_queued" : "queued"
}
