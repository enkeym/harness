import { randomUUID } from "node:crypto"
import path from "node:path"
import { readBriefPolicy, planningInstructions } from "../ai-hooks/bin/brief-policy.mjs"
import { createPlan, planPath, planReference, readPlan, recordSteering, updatePlan } from "./plan-store.mjs"
import { hasRawConfiguration } from "./handoff.mjs"
import { recordLifecycle } from "./lifecycle-metrics.mjs"

const registry = (name) =>
  (globalThis[Symbol.for(`harness.brief.${name}`)] ??= new Set())

export async function registerBrief(context, handoff, policy = readBriefPolicy("opencode"), runWithoutBackground = (_, run) => run()) {
  if (!policy.enabled) return { settle: async () => {} }
  const queueing = registry("queueing")
  const settling = registry("settling")
  await context.tool.transform(editor => editor.add({
    name: "brief_transition",
    description: "Task-brief lifecycle: queue compacted-context planning, or return an executable plan to the original model. End the current turn after success. Never use for routine edits or an adequate existing plan.",
    input: {
      type: "object",
      properties: {
        stage: { type: "string", enum: ["plan", "implement"] },
        handoff: { type: "string", minLength: 1, maxLength: 6000 }
      },
      required: ["stage", "handoff"],
      additionalProperties: false
    },
    execute: async ({ stage, handoff: summary }, invocation) => runWithoutBackground(invocation.sessionID, async () => {
      const sessionID = invocation.sessionID
      if (queueing.has(sessionID)) throw new Error("Brief transfer already being queued")
      queueing.add(sessionID)
      try {
        const current = await context.storage.get(`brief:${sessionID}`)
        const boundPlan = await readPlan(context, sessionID)
        const completed = Boolean(boundPlan?.completedAt)
        if (current?.pending || current?.submitted) throw new Error("Brief transfer already queued; finish this turn")
        if (stage === "implement" && completed) throw new Error("No planning phase to complete; start a new brief")
        if (stage === "implement" && current?.implemented) throw new Error("Implementation is already authorized; continue it")
        if (stage === "implement" && current?.stage !== "planning") throw new Error("No planning phase to complete")
        if (stage === "plan" && current?.stage === "planning") throw new Error("Already planning; do not transfer recursively")
        if (stage === "plan" && current?.stage === "implementation" && !completed) throw new Error("Implementation is authorized; continue the remaining plan instead of planning again")
        if (typeof summary !== "string" || !summary.trim() || summary.length > 6000) throw new Error("Expected a compact Handoff")
        if (hasRawConfiguration(summary)) throw new Error("Handoff contains raw configuration content")
        const source = await context.session.get({ sessionID })
        const originalModel = source.model ?? current?.originalModel
        const next = stage === "plan" ? "planning" : "implementation"
        const plan = stage === "plan"
          ? await createPlan(context, { sessionID, directory: source.location.directory, objective: summary, stage: next })
          : (await updatePlan(context, { sessionID, remaining: summary })) ??
            await createPlan(context, { sessionID, directory: source.location.directory, objective: summary, stage: next })
        const transfer = {
          id: randomUUID(),
          plan: { id: plan.id, path: planPath(plan) },
          model: originalModel,
          brief: {
            stage: next,
            originalModel,
            planned: stage === "plan" || Boolean(current?.planned),
            implemented: stage === "implement"
          }
        }
        await context.storage.set(`brief:${sessionID}`, { ...current, originalModel, pending: transfer })
        return { content: "Brief transfer queued. Finish this turn now; the harness compacts this session after execution succeeds. Do not implement, call more tools or launch another worker." }
      } finally {
        queueing.delete(sessionID)
      }
    })
  }))
  await context.session.hook("prompt", async event => {
    if (!/^Task plan: /.test(event.prompt?.text ?? ""))
      await recordSteering(context, event.sessionID, event.prompt?.text ?? "")
    const state = await context.storage.get(`brief:${event.sessionID}`)
    if (state?.pending || state?.submitted) {
      const { pending, submitted, ...rest } = state
      await context.storage.set(`brief:${event.sessionID}`, rest)
    }
  })
  await context.session.hook("context", async event => {
    const state = await context.storage.get(`brief:${event.sessionID}`)
    if (!state) return
    if (state.pending) {
      event.tools = {}
      event.system.push({ type: "text", text: "A brief transfer is queued or delivered. End this turn immediately. Do not perform more work in this session." })
    } else if (state.stage === "planning") {
      const plan = await readPlan(context, event.sessionID)
      event.system.push({ type: "text", text: `${planningInstructions}${plan ? ` Task plan: ${planPath(plan)}. Keep the objective, decisions, checkpoint and remaining steps there; do not repeat them in the Handoff.` : ""} Use brief_transition(stage=implement) only when implementation is authorized and the plan is ready. Pass only the plan path in the Handoff for a saved plan; include the remaining steps only as a fallback if they could not be saved.` })
    } else if (state.stage === "implementation") {
      let plan
      try {
        plan = await readPlan(context, event.sessionID)
      } catch (error) {
        if (error.code !== "ERR_MISSING_PLAN") throw error
        event.system.push({ type: "text", text: error.message })
        return
      }
      if (plan?.completedAt) return
      event.system.push({ type: "text", text: "Before editing, read the saved plan line by line and account for every requirement and check in its acceptance rows. Start at the first unresolved row. Never remove a row or substitute a nearby check. Each row needs its own evidence; context_cache(action=complete) must succeed before reporting completion." })
    }
  })
  if (typeof context.tool?.hook === "function") {
    const fileTools = new Set(["edit", "write", "patch"])
    await context.tool.hook("execute.before", async event => {
      if (!fileTools.has(event.tool)) return
      const state = await context.storage.get(`brief:${event.sessionID}`)
      if (state?.stage !== "planning") return
      const plan = await readPlan(context, event.sessionID).catch(() => null)
      if (!plan || plan.ownership !== "managed" || plan.completedAt) return
      const patchText = event.input?.patchText
      const targets =
        event.tool === "patch" && typeof patchText === "string"
          ? [
              ...patchText.matchAll(/^\*\*\* (?:Add|Delete|Update) File: (.+)$/gm),
              ...patchText.matchAll(/^\*\*\* Move to: (.+)$/gm)
            ].map(match => match[1])
          : [event.input?.path]
      if (!targets.length || targets.some(target => typeof target !== "string" || !target)) return
      if (targets.every(target => path.resolve(plan.root, target) === plan.file)) return
      throw new Error(
        "Planning phase keeps production files read-only; edit the managed plan and call brief_transition(stage=implement) when it is ready."
      )
    })
  }
  return {
    async settle(sessionID, succeeded) {
      if (settling.has(sessionID)) return false
      settling.add(sessionID)
      try {
        const state = await context.storage.get(`brief:${sessionID}`)
        if (!state?.pending || state.submitted) return false
        if (!succeeded) {
          await context.storage.set(`brief:${sessionID}`, { ...state, pending: undefined })
          return false
        }
        const isCurrent = async () => (await context.storage.get(`brief:${sessionID}`))?.pending?.id === state.pending.id
        const handoffStarted = Date.now()
        const delivered = await handoff({
          sessionID,
          transfer: state.pending,
          isCurrent,
          continueAfterCompaction: false
        })
        void recordLifecycle(
          { sessionID, stage: "settle-handoff", durationMs: Date.now() - handoffStarted, delivered: Boolean(delivered) },
          { directory: context.location?.directory }
        )
        if (!delivered || !await isCurrent()) return false
        const { pending, submitted, ...rest } = state
        await context.storage.set(`brief:${sessionID}`, { ...rest, ...pending.brief })
        try {
          const plan = await readPlan(context, sessionID)
          if (plan) {
            const promptStarted = Date.now()
            const source = await context.session
              .get({ sessionID })
              .catch(() => undefined)
            await context.session.prompt({
              sessionID,
              text: planReference(plan, source?.location?.directory),
              delivery: "steer"
            })
            void recordLifecycle(
              { sessionID, stage: "resumed-prompt", durationMs: Date.now() - promptStarted },
              { directory: context.location?.directory }
            )
            return true
          }
          return false
        } catch (error) {
          await context.storage.set(`brief:${sessionID}`, state)
          throw error
        }
      } finally {
        settling.delete(sessionID)
      }
    }
  }
}
