import { activeCompaction } from "./session-compaction.mjs"
import { acknowledgeSteering, markHarnessPrompt, clearHarnessPrompt } from "./plan-store.mjs"
import { continuationText, taskCheckpoint } from "./task-checkpoint.mjs"

const attempted =
  (globalThis[Symbol.for("harness.auto-continue")] ??= new Map())
const interruptions =
  (globalThis[Symbol.for("harness.auto-continue.interruptions")] ??= new Map())

const keyFor = (checkpoint) =>
  [
    checkpoint.plan.id,
    checkpoint.plan.updatedAt ?? "",
    checkpoint.planDigest ?? "",
    checkpoint.first ?? "finalize",
    checkpoint.criterion ?? "",
    checkpoint.check ?? "",
    checkpoint.steeringAt ?? "",
    checkpoint.instruction ?? ""
  ].join("\u0000")

const permissionPending = async (context, sessionID) => {
  const pending = await context.permission?.list?.({ sessionID })
  return Array.isArray(pending)
    ? pending.length > 0
    : (pending?.data?.length ?? 0) > 0
}

export function noteInterrupted(sessionID) {
  interruptions.set(sessionID, (interruptions.get(sessionID) ?? 0) + 1)
}

export async function autoContinue(context, sessionID, cacheReference = "") {
  if (!sessionID || activeCompaction(sessionID)) return false
  const generation = interruptions.get(sessionID) ?? 0
  const state = await context.storage.get(`brief:${sessionID}`)
  if (state?.pending || state?.submitted) return false
  const reference =
    typeof cacheReference === "function"
      ? await cacheReference(sessionID)
      : cacheReference
  const checkpoint = await taskCheckpoint(context, sessionID, reference)
  if (!checkpoint || checkpoint.blocked) return false
  const key = keyFor(checkpoint)
  if (attempted.get(sessionID) === key) return false
  const latest = await taskCheckpoint(context, sessionID, reference)
  if (!latest || latest.blocked || keyFor(latest) !== key) return false
  const currentState = await context.storage.get(`brief:${sessionID}`)
  if (currentState?.pending || currentState?.submitted) return false
  if (activeCompaction(sessionID)) return false
  if (await permissionPending(context, sessionID)) return false
  const finalState = await context.storage.get(`brief:${sessionID}`)
  if (finalState?.pending || finalState?.submitted) return false
  if (activeCompaction(sessionID)) return false
  if ((interruptions.get(sessionID) ?? 0) !== generation) return false
  const final = await taskCheckpoint(context, sessionID, reference)
  if (!final || final.blocked || keyFor(final) !== key) return false
  const text = continuationText(final, context.location?.directory)
  attempted.set(sessionID, key)
  if (attempted.size > 500) attempted.delete(attempted.keys().next().value)
  markHarnessPrompt(sessionID, text)
  try {
    await context.session.prompt({
      sessionID,
      text,
      delivery: "steer"
    })
    if (latest.steeringAt !== undefined)
      await acknowledgeSteering(context, sessionID, {
        at: latest.steeringAt,
        text: latest.instruction
      })
    return true
  } finally {
    clearHarnessPrompt(sessionID, text)
  }
}

export function resetAutoContinue(sessionID) {
  attempted.delete(sessionID)
  interruptions.delete(sessionID)
}
