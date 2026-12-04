import { randomUUID } from "node:crypto"
import { readBriefPolicy, planningInstructions } from "../ai-hooks/bin/brief-policy.mjs"
import { briefDeliveredKey, briefKey, createPlan, isHarnessPrompt, planTarget, readPlan, recordSteering, updatePlan } from "./plan-store.mjs"
import { hasRawConfiguration } from "./handoff.mjs"
import { recordLifecycle } from "./lifecycle-metrics.mjs"
import { briefEditTargets, isFileEdit, isPlanTarget, verificationOrder } from "./brief-edits.mjs"

const registry = (name) =>
  (globalThis[Symbol.for(`harness.brief.${name}`)] ??= new Set())

const noImplementationTransfer = "Do not call brief_transition while implementing this plan."

export async function registerBrief(context, handoff, policy = readBriefPolicy("opencode")) {
  if (!policy.enabled) return { settle: async () => {} }
  const queueing = registry("queueing")
  const settling = registry("settling")
  await context.tool.transform(editor => editor.add({
    name: "brief_transition",
    description: "Start an explicitly requested brief with stage=plan, or return an authorized planning phase with stage=implement. End the current turn after success. During active implementation, update the bound plan in place without calling this tool.",
    input: {
      type: "object",
      properties: {
        stage: { type: "string", enum: ["plan", "implement"] },
        handoff: { type: "string", minLength: 1, maxLength: 6000 }
      },
      required: ["stage", "handoff"],
      additionalProperties: false
    },
    execute: async ({ stage, handoff: summary }, invocation) => {
      const sessionID = invocation.sessionID
      if (queueing.has(sessionID)) throw new Error("Brief transfer already being queued")
      queueing.add(sessionID)
      try {
        const current = await context.storage.get(briefKey(sessionID))
        const boundPlan = await readPlan(context, sessionID)
        const phase = boundPlan?.completedAt ? undefined : boundPlan?.stage
        if (current?.pending || current?.submitted) throw new Error("Brief transfer already queued; finish this turn")
        if (stage === "implement" && phase === "implementation") throw new Error("Implementation is already authorized; continue it")
        if (stage === "implement" && phase !== "planning") throw new Error("No planning phase to complete")
        if (stage === "plan" && phase === "planning") throw new Error("Already planning; do not transfer recursively")
        if (stage === "plan" && phase === "implementation") throw new Error("Implementation is authorized; record authorized scope changes in the bound plan and continue without a transfer")
        if (typeof summary !== "string" || !summary.trim() || summary.length > 6000) throw new Error("Expected a compact Handoff")
        if (hasRawConfiguration(summary)) throw new Error("Handoff contains raw configuration content")
        const plan = stage === "plan"
          ? await createPlan(context, {
              sessionID,
              directory: (await context.session.get({ sessionID })).location.directory,
              objective: summary,
              stage: "planning"
            })
          : await updatePlan(context, {
              sessionID,
              remaining: isPlanTarget(
                summary.trim().replace(/^Task plan:\s*/, ""), boundPlan.root, boundPlan.file
              ) ? undefined : summary
            })
        if (!plan) throw new Error("No planning phase to complete")
        await context.storage.set(briefKey(sessionID), {
          pending: { id: randomUUID(), plan: { id: plan.id } }
        })
        return { content: "Brief transfer queued. Finish this turn now; the harness compacts this session after execution succeeds. Do not implement, call more tools or launch another worker." }
      } finally {
        queueing.delete(sessionID)
      }
    }
  }))
  await context.session.hook("prompt", async event => {
    const promptText = event.prompt?.text ?? ""
    if (isHarnessPrompt(event.sessionID, promptText)) return
    const activePlan = await readPlan(context, event.sessionID).catch(() => undefined)
    if (activePlan && !activePlan.completedAt)
      await recordSteering(context, event.sessionID, promptText, activePlan.id)
    const key = briefKey(event.sessionID)
    const state = await context.storage.get(key)
    if (state?.pending || state?.submitted) await context.storage.set(key, {})
  })
  await context.session.hook("context", async event => {
    const state = await context.storage.get(briefKey(event.sessionID))
    if (state?.pending) {
      event.tools = {}
      event.system.push({ type: "text", text: "A brief transfer is queued or delivered. End this turn immediately. Do not perform more work in this session." })
      return
    }
    let plan
    try {
      plan = await readPlan(context, event.sessionID)
    } catch (error) {
      if (error.code !== "ERR_MISSING_PLAN") throw error
      const text = error.planStage === "implementation" ? `${error.message} ${noImplementationTransfer}` : error.message
      event.system.push({ type: "text", text })
      return
    }
    const phase = plan?.completedAt ? undefined : plan?.stage
    if (phase !== "planning" && phase !== "implementation") return
    const { location } = await context.session.get({ sessionID: event.sessionID })
    const target = planTarget(plan, location?.directory)
    if (phase === "planning") {
      event.system.push({ type: "text", text: `${planningInstructions} Task plan: ${target}. Keep the objective, decisions, checkpoint and remaining steps in that file; do not repeat them in the Handoff. Use brief_transition(stage=implement) only when implementation is authorized and the plan is ready. Pass only the plan path in the Handoff. For a finished analysis-only brief or an explicitly cancelled brief, use context_cache(action=complete).` })
    } else {
      event.system.push({ type: "text", text: `Implementation is authorized. Task plan: ${target}. ${noImplementationTransfer} Read the plan and continue its next unfinished step. Record scope changes, completed checks and the next step there. When work is finished, use context_cache(action=complete) to mark the plan complete and release its cached context.` })
      event.system.push({ type: "text", text: verificationOrder })
    }
  })
  if (typeof context.tool?.hook === "function") {
    await context.tool.hook("execute.before", async event => {
      if (!isFileEdit(event.tool, event.input)) return
      const targets = briefEditTargets(event.tool, event.input)
      let plan
      try {
        plan = await readPlan(context, event.sessionID)
      } catch (error) {
        if (error.code !== "ERR_MISSING_PLAN") throw error
        const { location } = await context.session.get({ sessionID: event.sessionID })
        if (targets.length && targets.every(target => isPlanTarget(target, location.directory, error.planPath))) return
        throw error
      }
      if (plan?.ownership !== "managed" || plan.completedAt) return
      if (plan.stage !== "planning" && !(await context.storage.get(briefKey(event.sessionID)))?.pending) return
      const { location } = await context.session.get({ sessionID: event.sessionID })
      if (targets.length && targets.every(target => isPlanTarget(target, location?.directory ?? plan.root, plan.file))) return
      throw new Error(
        "Planning phase allows only edits to the managed plan. Use brief_transition(stage=implement) when implementation is authorized, or context_cache(action=complete) to close the brief."
      )
    })
  }
  return {
    async settle(sessionID, succeeded) {
      if (settling.has(sessionID)) return
      settling.add(sessionID)
      try {
        const state = await context.storage.get(briefKey(sessionID))
        if (!state?.pending || state.submitted) return
        if (!succeeded) {
          await context.storage.set(briefKey(sessionID), {})
          return
        }
        const isCurrent = async () => (await context.storage.get(briefKey(sessionID)))?.pending?.id === state.pending.id
        const handoffStarted = Date.now()
        const delivered = await handoff({
          sessionID,
          transfer: state.pending,
          isCurrent,
          kind: "brief"
        })
        void recordLifecycle(
          { sessionID, stage: "settle-handoff", durationMs: Date.now() - handoffStarted, delivered: Boolean(delivered) },
          { directory: context.location?.directory }
        )
        const marker = await context.storage.get(briefDeliveredKey(sessionID))
        if (marker?.transferID === state.pending.id) return true
        return false
      } finally {
        settling.delete(sessionID)
      }
    }
  }
}
