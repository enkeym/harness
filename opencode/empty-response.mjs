import { acceptanceBlockerNotice, briefKey, readPlan } from "./plan-store.mjs"

const recoverySource = "harness-empty-response"
const noAnswer = "OpenCode завершил ход без ответа"
const failureTitle = "Ответ не получен"

export const NOTICE =
  "Harness empty response guard: the previous reply contained no text and no tool call, so the turn ended without an answer. Continue the same task from the last verified step; do not repeat completed work."

export function emptyCompletion(messages) {
  const list = Array.isArray(messages) ? messages : []
  const idle = list.at(-1)
  if (idle?.type === "idle" && idle.outcome !== "succeeded") return null
  const last = idle?.type === "idle" ? list.at(-2) : idle
  if (!last || last.type !== "assistant") return null
  if (last.error || last.finish !== "stop") return null
  const parts = Array.isArray(last.content) ? last.content : []
  const answered = parts.some(
    (part) =>
      (part?.type === "text" && typeof part.text === "string" && part.text.trim()) ||
      part?.type === "tool"
  )
  return answered ? null : (last.id ?? "anonymous")
}

export async function registerEmptyResponseGuard(context, notify = () => {}) {
  const handled = new Map()
  const check = async (sessionID, source, readContext = () => context.session.context({ sessionID })) => {
    if (!sessionID || !source) return null
    const brief = await context.storage?.get(briefKey(sessionID))
    if (brief?.pending || brief?.submitted) return null
    const messages = await readContext()
    if (messages?.at(-1)?.type !== "idle") return null
    const empty = emptyCompletion(messages)
    if (!empty || handled.get(sessionID) === empty) return null
    if (source.parentID) {
      handled.set(sessionID, empty)
      if (handled.size > 500) handled.delete(handled.keys().next().value)
      notify(failureTitle, "Субагент завершился без отчёта; его проверка не подтверждена.")
      return null
    }
    const userIndex = messages.findLastIndex(({ type }) => type === "user")
    if (userIndex < 0) return null
    const turn = messages.slice(userIndex)
    const origin = turn.findLast(({ type }) =>
      type === "user" || type === "synthetic" || type === "compaction"
    )
    const isRecovery = (message) =>
      message.type === "synthetic" && message.metadata?.source === recoverySource && message.text === NOTICE
    const previousIdle = turn.findLastIndex(({ type }, index) =>
      type === "idle" && index < turn.length - 1
    )
    const attempt = turn.slice(previousIdle + 1)
    const lateSubagent = origin.type === "synthetic" && origin.metadata?.source === "subagent" &&
      turn[previousIdle]?.outcome === "succeeded" &&
      !attempt.some(({ type }) => type === "compaction")
    const recovered = (lateSubagent ? attempt : turn).some(isRecovery)
    const plan = await readPlan(context, sessionID).catch(() => null)
    const taskClosed = Boolean(plan?.completedAt || plan?.cancelledAt || acceptanceBlockerNotice(plan))
    const resume = !taskClosed && !recovered && (origin.type === "user" || lateSubagent)
    const failure = `${noAnswer}${recovered ? " и после повторной попытки" : ""}.`

    handled.set(sessionID, empty)
    if (handled.size > 500) handled.delete(handled.keys().next().value)
    try {
      await context.session.synthetic({
        sessionID,
        ...(resume
          ? { text: NOTICE }
          : { text: failure, description: failureTitle, resume: false }),
        metadata: { source: recoverySource }
      })
    } catch (error) {
      notify(failureTitle, failure)
      throw error
    }
    if (!resume) {
      notify(failureTitle, failure)
      return null
    }
    return empty
  }
  return { check }
}
