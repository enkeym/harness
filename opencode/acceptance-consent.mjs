import {
  acceptanceConsentKey,
  acceptanceConsentTTL,
  criterionHash,
  readPlan
} from "./plan-store.mjs"

const CALL_LIMIT = 200
const refusalLabels = new Set(["Keep current", "Оставить текущий"])

const activePlan = async (context, sessionID) => {
  const plan = await readPlan(context, sessionID).catch(() => null)
  return plan?.stage === "implementation" && !plan.completedAt ? plan : null
}

const baselineOf = (plan) =>
  new Map(
    (plan.acceptanceBaseline ?? [])
      .filter((row) => row?.id && row.criterion)
      .map((row) => [row.id.toLowerCase(), row])
  )

export async function registerAcceptanceConsent(context) {
  if (typeof context.tool?.hook !== "function") return null
  const pending = new Map()
  const keyOf = (sessionID, callID) => `${sessionID}\0${callID}`

  await context.tool.hook("execute.before", async (event) => {
    try {
      if (event.tool !== "question") return
      if (typeof event.id !== "string" || !event.id) return
      const questions = event.input?.questions
      if (!Array.isArray(questions) || !questions.length) return
      const openedAt = Date.now()
      for (const [key, call] of pending)
        if (openedAt - call.openedAt > acceptanceConsentTTL) pending.delete(key)
      const plan = await activePlan(context, event.sessionID)
      if (!plan) return
      const baseline = baselineOf(plan)
      const entries = questions.map((question) => {
        if (question?.multiple || typeof question?.header !== "string")
          return null
        const row = baseline.get(question.header.trim().toLowerCase())
        if (!row || !Array.isArray(question.options)) return null
        return {
          criterionID: row.id,
          baselineHash: criterionHash(row),
          baselineRevision: Number(row.revision ?? 0),
          labels: question.options.map((option) => option?.label)
        }
      })
      if (!entries.some(Boolean)) return
      pending.set(keyOf(event.sessionID, event.id), {
        planID: plan.id,
        openedAt,
        entries
      })
      if (pending.size > CALL_LIMIT) pending.delete(pending.keys().next().value)
    } catch (error) {
      process.stderr.write(
        `Harness acceptance consent failed: ${error.message}\n`
      )
    }
  })

  await context.tool.hook("execute.after", async (event) => {
    try {
      if (event.tool !== "question") return
      if (typeof event.id !== "string" || !event.id) return
      const key = keyOf(event.sessionID, event.id)
      const call = pending.get(key)
      pending.delete(key)
      if (!call || event.status !== "completed") return
      if (Date.now() - call.openedAt > acceptanceConsentTTL) return
      const answers = event.result?.output?.answers
      if (!Array.isArray(answers) || answers.length !== call.entries.length)
        return
      const plan = await activePlan(context, event.sessionID)
      if (plan?.id !== call.planID) return
      const baseline = baselineOf(plan)
      for (const [index, entry] of call.entries.entries()) {
        if (
          !entry ||
          !Array.isArray(answers[index]) ||
          answers[index].length !== 1
        )
          continue
        const [answer] = answers[index]
        if (
          typeof answer !== "string" ||
          !answer.trim() ||
          refusalLabels.has(answer)
        )
          continue
        if (!entry.labels.includes(answer)) continue
        const row = baseline.get(entry.criterionID.toLowerCase())
        if (!row || criterionHash(row) !== entry.baselineHash) continue
        await context.storage.set(
          acceptanceConsentKey(event.sessionID, plan.id, row.id),
          {
            version: 2,
            planID: plan.id,
            criterionID: row.id,
            criterion: answer,
            baselineHash: entry.baselineHash,
            baselineRevision: entry.baselineRevision,
            at: Date.now(),
            callID: event.id
          }
        )
      }
    } catch (error) {
      process.stderr.write(
        `Harness acceptance consent failed: ${error.message}\n`
      )
    }
  })
  return null
}
