import { randomUUID } from "node:crypto"
import { readBriefPolicy, planningInstructions } from "../ai-hooks/bin/brief-policy.mjs"
import { briefDeliveredKey, briefKey, createPlan, isHarnessPrompt, planTarget, readPlan, recordSteering, updatePlan } from "./plan-store.mjs"
import { hasRawConfiguration } from "./handoff.mjs"
import { canonicalProfile, workerProfiles } from "./subagent-profiles.mjs"
import { projectedTextLines } from "./instructions.mjs"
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
    description: "Open a managed brief as directed by task-brief with stage=plan, or enter authorized implementation with stage=implement. End the turn after success.",
    input: {
      type: "object",
      properties: {
        stage: { type: "string", enum: ["plan", "implement"] },
        handoff: { type: "string", minLength: 1, maxLength: 6000 },
        trackAcceptance: { type: "boolean", description: "Use with stage=plan for briefs with intended implementation; requires a Markdown acceptance checklist." }
      },
      required: ["stage", "handoff"],
      additionalProperties: false
    },
    execute: async ({ stage, handoff: summary, trackAcceptance }, invocation) => {
      const sessionID = invocation.sessionID
      if ((await context.session.get({ sessionID }))?.parentID)
        throw new Error("The coordinator owns brief transitions; report the assigned result.")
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
              stage: "planning",
              trackAcceptance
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
    const line = `Task plan: ${target}`
    const pointer = projectedTextLines(event.messages).has(line) ? "" : ` ${line}.`
    if (phase === "planning") {
      event.system.push({ type: "text", text: `${planningInstructions}${pointer} Call stage=implement only when implementation is authorized. Pass only the plan path in the Handoff; do not repeat the objective, decisions, checkpoint and remaining steps in the Handoff.` })
    } else {
      event.system.push({ type: "text", text: `Implementation is authorized.${pointer} ${noImplementationTransfer} Read the plan and continue its next unfinished step. Record scope changes and the next step there; use context_cache for verification evidence. When work is finished, use context_cache(action=complete) to mark the plan complete and release its cached context.` })
      event.system.push({ type: "text", text: verificationOrder })
      if (plan.trackAcceptance)
        event.system.push({ type: "text", text: "Use context_cache(action=status) on resume and before completion. Get native check IDs with context_cache(action=observations). For a suggested reuseReceipt, check relevance to the current AC and explicitly bind it via verify; otherwise verify missing or invalidated evidence. After all criteria are VERIFIED, call complete before reporting completion. If a criterion is blocked, report its ID and the concrete blocker." })
    }
  })
  if (typeof context.tool?.hook === "function") {
    await context.tool.hook("execute.before", async event => {
      const editing = isFileEdit(event.tool, event.input)
      const delegated = event.tool === "subagent" && event.input?.sessionID
        ? (await context.session.get({ sessionID: event.input.sessionID }))?.agent
        : event.input?.agent
      const worker = event.tool === "subagent" && workerProfiles.includes(canonicalProfile(delegated))
      if (!editing && !worker) return
      const targets = briefEditTargets(event.tool, event.input)
      let source = await context.session.get({ sessionID: event.sessionID })
      const seen = new Set([event.sessionID])
      while (source?.parentID) {
        if (seen.has(source.parentID)) throw new Error("Invalid subagent ancestry.")
        seen.add(source.parentID)
        const owner = await readPlan(context, source.parentID)
        const pending = (await context.storage.get(briefKey(source.parentID)))?.pending
        if ((owner && !owner.completedAt && owner.stage === "planning") || pending)
          throw new Error("Parent planning is not authorized for implementation; report research to the coordinator.")
        source = await context.session.get({ sessionID: source.parentID })
      }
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
      if (worker) throw new Error("Planning permits research delegates only; implementation requires coordinator authorization.")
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
