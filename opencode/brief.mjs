import { randomUUID } from "node:crypto"
import { readBriefPolicy, planningInstructions } from "../ai-hooks/bin/brief-policy.mjs"
import { briefDeliveredKey, briefKey, createPlan, isHarnessPrompt, planTarget, readPlan, recordSteering, updatePlan } from "./plan-store.mjs"
import { acceptanceBlockerNotice, approveAcceptanceProposal, inspectAcceptanceProposal, setAcceptanceBlocker } from "./plan-store.mjs"
import { hasRawConfiguration } from "./handoff.mjs"
import { canonicalProfile, workerProfiles } from "./subagent-profiles.mjs"
import { projectedTextLines } from "./instructions.mjs"
import { recordLifecycle } from "./lifecycle-metrics.mjs"
import { briefEditTargets, isFileEdit, isPlanTarget, verificationOrder } from "./brief-edits.mjs"
import { clearTaskCheckpoint, projectTaskCheckpoint } from "./task-checkpoint.mjs"
import { createGuidance } from "./guidance.mjs"

const registry = (name) =>
  (globalThis[Symbol.for(`harness.brief.${name}`)] ??= new Set())

const noImplementationTransfer = "Do not call brief_transition while implementing this plan."
const pendingInstruction = "A brief transfer is queued or delivered. End this turn immediately. Do not perform more work in this session."
const planGuidancePrefix = "Harness plan: "
const planGuidance = createGuidance("brief")

function clearPlanGuidance(event) {
  planGuidance.clear(event)
}

function appendPlanGuidance(event, text) {
  planGuidance.append(event, planGuidancePrefix + text)
}

export async function registerBrief(context, handoff, policy = readBriefPolicy("opencode")) {
  if (!policy.enabled) return { settle: async () => {} }
  const queueing = registry("queueing")
  const settling = registry("settling")
  await context.command.transform(editor => {
    editor.add({
      name: "revise-acceptance",
      description: "Approve a specific acceptance scope revision with the token from acceptance_control",
      async execute({ sessionID, prompt }) {
        await approveAcceptanceProposal(context, sessionID, prompt?.text?.trim())
      }
    })
    editor.add({
      name: "unblock-acceptance",
      description: "Resume a blocked criterion: /unblock-acceptance AC-01",
      async execute({ sessionID, prompt }) {
        await setAcceptanceBlocker(context, sessionID, prompt?.text?.trim())
      }
    })
  })
  await context.tool.transform(editor => editor.add({
    name: "acceptance_control",
    description: "Record a concrete acceptance blocker, or display the proposed scope revision for explicit user approval.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["block", "proposal"] },
        criterion: { type: "string" },
        reason: { type: "string", maxLength: 500 }
      },
      required: ["action"],
      additionalProperties: false
    },
    async execute({ action, criterion, reason }, { sessionID }) {
      if (action === "proposal") return { content: JSON.stringify(await inspectAcceptanceProposal(context, sessionID)) }
      if (action !== "block" || !reason?.trim()) throw new Error("Provide the acceptance criterion and concrete blocker.")
      await setAcceptanceBlocker(context, sessionID, criterion, reason)
      return { content: `Recorded blocker for ${criterion.toUpperCase()}. Do not retry until it is resolved.` }
    }
  }))
  await context.tool.transform(editor => editor.add({
    name: "brief_transition",
    description: "Open a managed brief as directed by task-brief with stage=plan, or enter authorized implementation with stage=implement; continue the same session after the turn. End the turn after success.",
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
        return { content: "Brief transfer queued. Finish this turn now; the harness continues this session after execution succeeds. Do not implement, call more tools or launch another worker." }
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
    clearTaskCheckpoint(event.messages)
    clearPlanGuidance(event)
    const state = await context.storage.get(briefKey(event.sessionID))
    if (state?.pending) {
      event.tools = {}
      appendPlanGuidance(event, pendingInstruction)
      return
    }
    let plan
    try {
      plan = await readPlan(context, event.sessionID)
    } catch (error) {
      if (error.code !== "ERR_MISSING_PLAN") throw error
      const text = error.planStage === "implementation" ? `${error.message} ${noImplementationTransfer}` : error.message
      appendPlanGuidance(event, text)
      return
    }
    const phase = plan?.completedAt ? undefined : plan?.stage
    if (phase !== "planning" && phase !== "implementation") return
    const source = await context.session.get({ sessionID: event.sessionID })
    const { location } = source
    const target = planTarget(plan, location?.directory)
    const line = `Task plan: ${target}`
    const pointer = projectedTextLines(event.messages).has(line) ? "" : ` ${line}.`
    if (phase === "planning") {
      appendPlanGuidance(event, `${planningInstructions}${pointer} Call stage=implement only when implementation is authorized. Pass only the plan path in the Handoff; do not repeat the objective, decisions, checkpoint and remaining steps in the Handoff.`)
    } else {
      await projectTaskCheckpoint(context, event, plan, location, source)
      const blocked = acceptanceBlockerNotice(plan)
      const resume = blocked || "Continue the next unfinished step. Use the current bound plan when it is shown in this request; otherwise read the relevant section of the plan only if its current state is missing or changed."
      const completion = blocked
        ? "Keep the plan open until blocked criteria are resolved."
        : plan.trackAcceptance
          ? "Use context_cache(action=status) for uncertain progress and observations for missing native check IDs. Reuse matching evidence and verify only missing or invalidated criteria; do not rerun unchanged checks. Explicitly bind relevant reuseReceipt via verify. Call context_cache(action=complete) once all criteria are verified; it revalidates bound evidence once."
          : "Use context_cache(action=complete) when the work is finished."
      appendPlanGuidance(event, `Implementation is authorized.${pointer} ${noImplementationTransfer} ${resume} Record scope changes and the next step in the plan. ${verificationOrder} ${completion}`)
    }
  })
  if (typeof context.tool?.hook === "function") {
    await context.tool.hook("execute.before", async event => {
      if (event.tool !== "brief_transition" &&
          (await context.storage.get(briefKey(event.sessionID)))?.pending)
        throw new Error("A brief transfer is queued; finish this turn before calling more tools.")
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
      if ((await context.storage.get(briefKey(event.sessionID)))?.pending)
        throw new Error("A brief transfer is queued; finish this turn before editing or starting a worker.")
      if (plan.stage !== "planning") return
      if (worker) throw new Error("Planning permits research delegates only; implementation requires coordinator authorization.")
      const { location } = await context.session.get({ sessionID: event.sessionID })
      if (targets.length && targets.every(target => isPlanTarget(target, location?.directory ?? plan.root, plan.file))) return
      throw new Error(
        "Planning phase allows only edits to the managed plan. Use brief_transition(stage=implement) when implementation is authorized. " +
        (plan.trackAcceptance
          ? "If the user explicitly cancels, use context_cache(action=complete, cancelled=true)."
          : "Use context_cache(action=complete) to close a brief that only required analysis.")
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
