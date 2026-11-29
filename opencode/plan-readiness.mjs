import { acceptanceStatus } from "./plan-store.mjs"
import { lastTurn } from "./question-guard.mjs"

const readinessKey = sessionID => `plan-ready:${sessionID}`

const normalizeRow = value => String(value ?? "").trim().toLowerCase()

const rootAgents = new Set(["build", "orchestrator"])

const currentTarget = status =>
  status.kind === "unfinalized" ? "finalize" : status.criterion

const validTarget = value => typeof value === "string" && value.trim() !== ""

const readyCall = (mark, tool, status, input) =>
  tool === "plan_ready" &&
  status === "completed" &&
  input?.plan === mark.planID &&
  normalizeRow(input?.row) === normalizeRow(mark.row)

const lastTurnPlanReady = (messages, mark) => {
  const list = Array.isArray(messages) ? messages : []
  let start = list.length
  for (let i = list.length - 1; i >= 0; i--)
    if (list[i]?.type === "user") {
      start = i
      break
    }
  for (let i = start + 1; i < list.length; i++) {
    const message = list[i]
    if (message?.type !== "assistant") continue
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part?.type !== "tool") continue
      const state = part.state ?? {}
      if (readyCall(mark, part.name, state.status, state.input ?? part.input))
        return true
      const calls = state.metadata?.toolCalls ?? part.metadata?.toolCalls ?? []
      for (const call of Array.isArray(calls) ? calls : [])
        if (readyCall(mark, call?.tool, call?.status, call?.input)) return true
    }
  }
  return false
}

export async function registerPlanReadiness(context) {
  await context.tool.transform(editor =>
    editor.add({
      name: "plan_ready",
      description:
        "Record explicit readiness for the harness to resume the managed implementation plan after this root turn. Pass the exact current plan id and its first unresolved acceptance id, or finalize when every row is checked.",
      input: {
        type: "object",
        properties: {
          plan: { type: "string", minLength: 1 },
          row: { type: "string", minLength: 1 }
        },
        required: ["plan", "row"],
        additionalProperties: false
      },
      execute: async (input, invocation) => {
        const keys = new Set(["plan", "row"])
        if (
          Object.keys(input).some(key => !keys.has(key)) ||
          Object.values(input).some(
            value => typeof value !== "string" || !value.trim()
          )
        )
          throw new Error("plan_ready accepts only plan and row.")
        const sessionID = invocation?.sessionID
        if (!sessionID) throw new Error("plan_ready needs an active root session.")
        const source = await context.session.get({ sessionID })
        if (!source || source.parentID || !rootAgents.has(source.agent))
          throw new Error("plan_ready is available only to the root Build or orchestrator session.")
        const status = await acceptanceStatus(context, sessionID)
        if (!status || (status.kind !== "unfinished" && status.kind !== "unfinalized"))
          throw new Error(
            "plan_ready needs an open managed implementation plan with an unresolved target."
          )
        const target = currentTarget(status)
        if (!validTarget(target))
          throw new Error("plan_ready needs an exact unresolved acceptance id.")
        if (input.plan !== status.planID)
          throw new Error("plan_ready plan does not match the bound managed plan.")
        if (normalizeRow(input.row) !== normalizeRow(target))
          throw new Error("plan_ready row is not the current unresolved target.")
        const messages = await context.session.context({ sessionID })
        const turn = lastTurn(messages)
        if (turn.human === null || turn.menu)
          throw new Error("plan_ready needs the current root turn without a native question.")
        await context.storage.set(readinessKey(sessionID), {
          planID: status.planID,
          row: target,
          kind: status.kind,
          human: turn.human,
          at: Date.now()
        })
        return { plan: status.planID, row: target }
      }
    })
  )
}

export async function takePlanReadiness(context, sessionID) {
  const key = readinessKey(sessionID)
  const mark = await context.storage.get(key)
  if (mark) await context.storage.remove(key)
  return mark ?? null
}

export async function clearPlanReadiness(context, sessionID) {
  await context.storage.remove(readinessKey(sessionID))
}

export function createPlanResumeNotifier({ synthetic, hasBackground }) {
  const seen = new Set()
  return async ({ context, sessionID, source, injected = false }) => {
    if (!sessionID || source?.parentID) return false
    const mark = await takePlanReadiness(context, sessionID)
    if (!mark) return false
    if (injected) return false
    const status = await acceptanceStatus(context, sessionID)
    if (!status || (status.kind !== "unfinished" && status.kind !== "unfinalized"))
      return false
    const target = currentTarget(status)
    if (!validTarget(target)) return false
    if (mark.planID !== status.planID || normalizeRow(mark.row) !== normalizeRow(target))
      return false
    if (hasBackground(sessionID)) return false
    const checkTurn = async () => {
      const messages = await context.session.context({ sessionID })
      const turn = lastTurn(messages)
      return (
        turn.human === mark.human &&
        !turn.menu &&
        turn.tools &&
        lastTurnPlanReady(messages, mark)
      )
    }
    if (!await checkTurn()) return false
    const key = `${sessionID}:${status.planID}:${status.kind}:${target}:${mark.human}`
    if (seen.has(key)) return false
    if (!await checkTurn()) return false
    const latest = await acceptanceStatus(context, sessionID)
    const latestTarget = latest ? currentTarget(latest) : null
    if (
      !latest ||
      !validTarget(latestTarget) ||
      latest.kind !== status.kind ||
      latest.planID !== mark.planID ||
      normalizeRow(latestTarget) !== normalizeRow(mark.row) ||
      injected ||
      hasBackground(sessionID)
    )
      return false
    if (!await checkTurn()) return false
    if (hasBackground(sessionID)) return false
    if (seen.has(key)) return false
    seen.add(key)
    if (seen.size > 500) seen.delete(seen.keys().next().value)
    await synthetic({ sessionID, text: planResumeText(latest) })
    return true
  }
}

const planResumeText = status =>
  status.kind === "unfinalized"
    ? "Harness plan resume: every acceptance row is checked but the managed plan is not finalized. Call context_cache(action=complete) for this task before reporting completion."
    : `Harness plan resume: the managed plan is still open at ${status.criterion}. Continue with the first unresolved acceptance row, run its exact check and record its evidence before reporting completion.`
