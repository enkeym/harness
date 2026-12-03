import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { readBriefPolicy, planningInstructions } from "../ai-hooks/bin/brief-policy.mjs"
import { briefDeliveredKey, briefKey, createPlan, consumeHarnessPrompt, planPath, planReference, readPlan, recordSteering, updatePlan } from "./plan-store.mjs"
import { hasRawConfiguration } from "./handoff.mjs"
import { recordLifecycle } from "./lifecycle-metrics.mjs"
import { inside } from "./local-state.mjs"
import {
  activeInvestigation, editTargets, investigationRefusal,
  investigationRequired, isBuildEdit, isDocumentationTarget, isPlanTarget,
  verificationOrder
} from "./build-investigation.mjs"

const registry = (name) =>
  (globalThis[Symbol.for(`harness.brief.${name}`)] ??= new Set())

const noImplementationTransfer = "Do not call brief_transition while implementing this plan."
const routeRequired = "Choose a Build route with build_route before editing project files. Choose investigation for a bug that crosses entry points or affects consumers of shared state, or when cause, impact or a contract is uncertain. This applies even when the fix fits in one file and the cause already looks clear. Choose local only after confirming the change is isolated to one entry point and has no affected consumer."

const buildDirectory = source =>
  source?.agent === "build" && !source.parentID ? source.location?.directory : undefined

const routeMode = (state, directory) =>
  state?.route?.directory === directory ? state?.route?.mode : undefined

export async function registerBrief(context, handoff, policy = readBriefPolicy("opencode")) {
  if (!policy.enabled) return { settle: async () => {} }
  const queueing = registry("queueing")
  const settling = registry("settling")
  await context.tool.transform(editor => editor.add({
    name: "brief_transition",
    description: "Task-brief lifecycle: start a new brief with stage=plan, or return an authorized planning phase with stage=implement. End the current turn after success. During active implementation, update the bound plan in place without calling this tool. Skip routine edits.",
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
        const source = await context.session.get({ sessionID })
        const originalModel = stage === "plan" ? source.model : current?.originalModel ?? source.model
        const plan = stage === "plan"
          ? await createPlan(context, { sessionID, directory: source.location.directory, objective: summary, stage: "planning" })
          : await updatePlan(context, { sessionID, remaining: summary })
        if (!plan) throw new Error("No planning phase to complete")
        const transfer = {
          id: randomUUID(),
          plan: { id: plan.id, path: planPath(plan) },
          model: originalModel,
          brief: {
            originalModel,
            routeRequired: Boolean(buildDirectory(source))
          }
        }
        await context.storage.set(briefKey(sessionID), { ...current, ...transfer.brief, pending: transfer })
        return { content: "Brief transfer queued. Finish this turn now; the harness compacts this session after execution succeeds. Do not implement, call more tools or launch another worker." }
      } finally {
        queueing.delete(sessionID)
      }
    }
  }))
  await context.tool.transform(editor => editor.add({
    name: "build_route",
    description: `Declare how the current Build task will be handled. ${routeRequired} You may read files before choosing.`,
    input: {
      type: "object",
      properties: { mode: { type: "string", enum: ["local", "investigation"] } },
      required: ["mode"],
      additionalProperties: false
    },
    execute: async ({ mode }, { sessionID }) => {
      const directory = buildDirectory(await context.session.get({ sessionID }))
      if (!directory) throw new Error("Only a top-level Build session can declare a route.")
      if (queueing.has(sessionID)) throw new Error("A Build route or brief transfer is already being queued.")
      queueing.add(sessionID)
      try {
        const key = briefKey(sessionID)
        const state = await context.storage.get(key)
        const current = routeMode(state, directory)
        if (state?.pending || state?.submitted) throw new Error("Brief transfer already queued; finish this turn.")
        const plan = await readPlan(context, sessionID)
        const root = await fs.realpath(directory)
        if (plan && !plan.completedAt && plan.root !== root)
          throw new Error("Return to the active plan's project before changing its Build route.")
        if (mode === "local") {
          if (plan && !plan.completedAt)
            throw new Error("A plan in planning or implementation blocks switching to the local route.")
        }
        if (current !== mode) {
          const route = { mode, directory }
          await context.storage.set(key, { ...state, route })
        }
        if (mode === "local")
          return { content: "Local route selected. Make the isolated change and run its targeted check." }
        const guidance = plan && !plan.completedAt
          ? "Continue with the active plan."
          : investigationRequired
        return {
          content: `Investigation route selected. ${guidance}`
        }
      } finally {
        queueing.delete(sessionID)
      }
    }
  }))
  await context.session.hook("prompt", async event => {
    const promptText = event.prompt?.text ?? ""
    const internal = consumeHarnessPrompt(event.sessionID, promptText)
    const activePlan = await readPlan(context, event.sessionID).catch(() => undefined)
    if (!internal && activePlan && !activePlan.completedAt)
      await recordSteering(context, event.sessionID, promptText, activePlan.id)
    const key = briefKey(event.sessionID)
    const state = await context.storage.get(key)
    const newTask = !internal && (activePlan?.completedAt || activePlan === null)
    if (state?.pending || state?.submitted || newTask) {
      const { pending, submitted, route, ...rest } = state ?? {}
      await context.storage.set(key, newTask || !route ? rest : { ...rest, route })
    }
  })
  await context.session.hook("context", async event => {
    const state = await context.storage.get(briefKey(event.sessionID))
    if (state?.pending) {
      event.tools = {}
      event.system.push({ type: "text", text: "A brief transfer is queued or delivered. End this turn immediately. Do not perform more work in this session." })
      return
    }
    const directory = buildDirectory(await context.session.get({ sessionID: event.sessionID }))
    if (!directory && event.tools) delete event.tools.build_route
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
    const route = routeMode(state, directory)
    const investigation = activeInvestigation(state, directory)
    if (directory && !route && phase !== "planning" &&
        (phase !== "implementation" || state?.routeRequired))
      event.system.push({ type: "text", text: routeRequired })
    if (investigation && !phase)
      event.system.push({ type: "text", text: investigationRequired })
    if (phase === "planning") {
      event.system.push({ type: "text", text: `${planningInstructions} Task plan: ${planPath(plan)}. Keep the objective, decisions, checkpoint and remaining steps there; do not repeat them in the Handoff. Use brief_transition(stage=implement) only when implementation is authorized and the plan is ready. Pass only the plan path in the Handoff for a saved plan; include the remaining steps only as a fallback if they could not be saved.` })
    } else if (phase === "implementation") {
      event.system.push({ type: "text", text: `Implementation is authorized. Task plan: ${planPath(plan)}. ${noImplementationTransfer} Read the plan and continue its next unfinished step. Record scope changes, completed checks and the next step there. When work is finished, use context_cache(action=complete) to mark the plan complete and release its cached context.` })
      if (investigation)
        event.system.push({ type: "text", text: verificationOrder })
    }
  })
  if (typeof context.tool?.hook === "function") {
    await context.tool.hook("execute.before", async event => {
      if (!isBuildEdit(event.tool)) return
      const state = await context.storage.get(briefKey(event.sessionID))
      const targets = editTargets(event.tool, event.input)
      if (!targets.length) return
      const directory = buildDirectory(await context.session.get({ sessionID: event.sessionID }))
      const plan = await readPlan(context, event.sessionID)
      if (plan && !plan.completedAt && (plan.stage === "planning" || state?.pending)) {
        if (plan.ownership !== "managed") return
        if (targets.every(target => isPlanTarget(target, directory ?? plan.root, plan))) return
        throw new Error(
          "Planning phase keeps production files read-only; edit the managed plan and call brief_transition(stage=implement) when it is ready."
        )
      }
      if (!directory || !targets.some(target => inside(directory, path.resolve(directory, target)))) return
      if (routeMode(state, directory) === "local") return
      const investigation = activeInvestigation(state, directory)
      if (plan?.stage === "implementation" && !plan.completedAt) {
        if (plan.root === directory || plan.root === await fs.realpath(directory)) {
          const projectFiles = targets.filter(target => !isPlanTarget(target, directory, plan))
          if (!projectFiles.length) return
          if (!investigation && state?.routeRequired) throw new Error(routeRequired)
          return
        }
      }
      if (investigation) {
        if (!plan || plan.completedAt) {
          const documentation = await Promise.all(
            targets.map(target => isDocumentationTarget(target, directory))
          )
          if (documentation.every(Boolean)) return
        }
        throw new Error(investigationRefusal)
      }
      throw new Error(routeRequired)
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
          await context.storage.set(briefKey(sessionID), { ...state, pending: undefined })
          return
        }
        const isCurrent = async () => (await context.storage.get(briefKey(sessionID)))?.pending?.id === state.pending.id
        const handoffStarted = Date.now()
        let confirmed = false
        const delivered = await handoff({
          sessionID,
          transfer: state.pending,
          isCurrent,
          kind: "brief",
          onConfirmed: async () => {
            const { pending, submitted, ...rest } = state
            await context.storage.set(briefKey(sessionID), { ...rest, ...pending.brief })
            confirmed = true
          }
        })
        void recordLifecycle(
          { sessionID, stage: "settle-handoff", durationMs: Date.now() - handoffStarted, delivered: Boolean(delivered) },
          { directory: context.location?.directory }
        )
        if (delivered && confirmed) return true
        const marker = await context.storage.get(briefDeliveredKey(sessionID))
        if (marker?.transferID === state.pending.id) return true
        return false
      } finally {
        settling.delete(sessionID)
      }
    }
  }
}
