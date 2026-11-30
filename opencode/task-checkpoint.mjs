import { cachePolicy } from "./cache-policy.mjs"
import {
  planReference,
  planTarget,
  readAcceptance,
  readPlan,
  steeringKey
} from "./plan-store.mjs"

const limit = (text, max) =>
  text.length > max ? `${text.slice(0, max)}…` : text

const checkText = (check) =>
  check
    ? `${check.kind} ${check.anchor}${
        check.inputs?.length ? ` | inputs: ${check.inputs.join(", ")}` : ""
      }`
    : ""

export async function taskCheckpoint(context, sessionID, cacheReference = "") {
  let plan
  try {
    plan = await readPlan(context, sessionID)
  } catch (error) {
    if (error.code !== "ERR_MISSING_PLAN") throw error
    return null
  }
  if (!plan || plan.completedAt || plan.stage !== "implementation") return null
  const acceptance = await readAcceptance(context, sessionID)
  if (!acceptance) return null
  const target = planTarget(plan, context.location?.directory)
  const cached = String(cacheReference)
    .split("\n")
    .find((line) => line.startsWith("Cached context: "))
  const steering = await context.storage.get(steeringKey(sessionID))
  const instruction =
    steering?.pending &&
    (!steering.planID || steering.planID === plan.id) &&
    typeof steering.text === "string" &&
    steering.text.trim()
      ? steering.text.trim()
      : ""
  const preamble = [`Task plan: ${target}`, cached].filter(Boolean)
  const settle = (value) => ({
    ...value,
    plan,
    planDigest: acceptance.planDigest,
    target,
    instruction: instruction || undefined,
    steeringAt: instruction ? steering.at : undefined
  })
  if (acceptance.issues.length) {
    const blocker = acceptance.issues[0]
    return settle({
      blocked: blocker,
      summary: limit(
        [
          ...preamble,
          `Blocker: ${blocker}`,
          "Resolve the blocker through its exact plan check; do not repeat completed steps."
        ].join("\n"),
        cachePolicy.taskCheckpointChars
      )
    })
  }
  const pending = acceptance.pending[0]
  if (!pending) {
    return settle({
      finalize: true,
      summary: limit(
        [
          ...preamble,
          "Acceptance: every criterion is checked; finalize with context_cache(action=complete)."
        ].join("\n"),
        cachePolicy.taskCheckpointChars
      )
    })
  }
  const row = acceptance.rows.find(
    (candidate) => candidate.id.toLowerCase() === pending.id.toLowerCase()
  )
  const criterion = limit(row?.criterion ?? pending.reason ?? "", 400)
  const check = checkText(row?.check)
  return settle({
    first: pending.id,
    criterion,
    check,
    summary: limit(
      [
        ...preamble,
        `First open criterion: ${pending.id} — ${criterion}`,
        check
          ? `Next step: run its declared check: ${check}`
          : "Next step: finish its exact check."
      ].join("\n"),
      cachePolicy.taskCheckpointChars
    )
  })
}

export function continuationText(checkpoint, directory) {
  if (!checkpoint) return ""
  const reference = planReference(checkpoint.plan, directory)
  const instruction = checkpoint.instruction
    ? `\nNew user instruction: ${checkpoint.instruction}`
    : ""
  if (checkpoint.blocked)
    return `${reference}${instruction}\nBlocker: ${checkpoint.blocked}`
  if (checkpoint.finalize)
    return `${reference}${instruction}\nAcceptance is checked; finalize it with context_cache(action=complete).`
  return `${reference}${instruction}\nFirst open criterion: ${checkpoint.first}. Run its exact check now.`
}
