import { cachePolicy } from "./cache-policy.mjs"
import { planReference, readPlan } from "./plan-store.mjs"

const limit = (text, max) =>
  text.length > max ? `${text.slice(0, max)}…` : text

export async function currentInstruction(context, sessionID, reference) {
  const history = await context.session.context?.({ sessionID }) ?? []
  const prompt = history.findLastIndex((message) => message.type === "user")
  const instruction = history[prompt]?.text?.trim()
  if (!instruction) return ""
  const idle = history.findLastIndex((message) => message.type === "idle")
  if (instruction.startsWith(reference) || idle > prompt)
    return ""
  return instruction
}

export async function taskCheckpoint(context, sessionID, cacheReference = "") {
  let plan
  try {
    plan = await readPlan(context, sessionID)
  } catch (error) {
    if (error.code !== "ERR_MISSING_PLAN") throw error
    return null
  }
  if (!plan || plan.completedAt || plan.stage === "planning") return null
  const cached = String(cacheReference)
    .split("\n")
    .find((line) => line.startsWith("Cached context: "))
  const session = await context.session.get?.({ sessionID }).catch(() => undefined)
  const reference = planReference(plan, session?.location?.directory)
  const instruction = await currentInstruction(context, sessionID, reference)
  return {
    plan,
    instruction,
    summary: limit(
      [reference, cached].filter(Boolean).join("\n"),
      cachePolicy.taskCheckpointChars
    )
  }
}
