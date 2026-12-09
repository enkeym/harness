import { cachePolicy } from "./cache-policy.mjs"
import { nativeCacheCompletion } from "./read-results.mjs"
import { planReference, readPlan, continuationPrompt } from "./plan-store.mjs"

const limit = (text, max) =>
  text.length > max ? `${text.slice(0, max)}…` : text

export async function currentInstruction(context, sessionID, reference, messages) {
  const history = messages ?? await context.session.context?.({ sessionID }) ?? []
  const prompt = history.findLastIndex((message) => message.type === "user")
  const instruction = history[prompt]?.text?.trim()
  if (!instruction) return ""
  const idle = history.findLastIndex((message) => message.type === "idle")
  if (idle > prompt) return ""
  for (const prefix of [reference, continuationPrompt]) {
    if (instruction === prefix) return ""
    const marker = prefix + "\nNew user instruction: "
    if (instruction.startsWith(marker)) return instruction.slice(marker.length)
  }
  return instruction
}

export async function taskCheckpoint(context, sessionID, cacheReference = "", history) {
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
  const instruction = await currentInstruction(context, sessionID, reference, history)
  return {
    plan,
    instruction,
    summary: limit(
      [reference, cached].filter(Boolean).join("\n"),
      cachePolicy.taskCheckpointChars
    )
  }
}

export function completedTaskBoundary(plan, messages, minimumTokens) {
  if (!plan?.completedAt || plan.cancelledAt || !Array.isArray(messages)) return null
  const idle = messages.at(-1)
  const final = messages.at(-2)
  if (idle?.type !== "idle" || idle.outcome !== "succeeded" ||
      final?.type !== "assistant" || final.error || final.finish !== "stop" ||
      !final.id || !final.content?.some(part => part.type === "text" && part.text?.trim()))
    return null
  const start = messages.findLastIndex((message, index) =>
    index < messages.length - 2 && ["user", "idle", "synthetic", "compaction"].includes(message.type)
  )
  const began = messages[start]?.time?.created
  if (!Number.isFinite(began) || began > plan.completedAt ||
      !Number.isFinite(final.time?.created) || final.time.created < plan.completedAt)
    return null
  const receipt = messages.slice(start + 1, -2).some(message =>
    message.content?.some(part => {
      const completed = nativeCacheCompletion(part)
      return completed?.planID === plan.id && !completed.cancelled
    })
  )
  const size = message => {
    const input = message.tokens?.input
    const cached = message.tokens?.cache?.read
    return [input, cached].every(value => Number.isFinite(value) && value >= 0) ? input + cached : null
  }
  const epoch = messages.findLastIndex(message => message.type === "compaction" && message.status === "completed")
  const baseline = messages.slice(epoch + 1, -2).find(message =>
    message.type === "assistant" && message.model?.id && final.model?.id &&
    JSON.stringify(message.model) === JSON.stringify(final.model) && message.agent === final.agent && size(message) !== null)
  if (!receipt || !baseline || size(final) === null || size(final) - size(baseline) < minimumTokens) return null
  return final.id
}
