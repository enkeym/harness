import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { readBriefPolicy, planningInstructions } from "../ai-hooks/bin/brief-policy.mjs"
import { createPlan, consumeHarnessPrompt, planPath, planReference, readPlan, recordSteering, updatePlan } from "./plan-store.mjs"
import { hasRawConfiguration } from "./handoff.mjs"
import { recordLifecycle } from "./lifecycle-metrics.mjs"
import { inside } from "./local-state.mjs"
import {
  activeInvestigation, editTargets, hasResearch, investigationGuidance, investigationRequired,
  isBuildEdit, isPlanTarget, isProductionFile, requireRed, requireResearch, verificationOrder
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
        const current = await context.storage.get(`brief:${sessionID}`)
        const boundPlan = await readPlan(context, sessionID)
        const completed = Boolean(boundPlan?.completedAt)
        if (current?.pending || current?.submitted) throw new Error("Brief transfer already queued; finish this turn")
        if (stage === "implement" && completed) throw new Error("No planning phase to complete; start a new brief")
        if (stage === "implement" && current?.implemented) throw new Error("Implementation is already authorized; continue it")
        if (stage === "implement" && current?.stage !== "planning") throw new Error("No planning phase to complete")
        if (stage === "plan" && current?.stage === "planning") throw new Error("Already planning; do not transfer recursively")
        if (stage === "plan" && current?.stage === "implementation" && !completed) throw new Error("Implementation is authorized; record authorized scope changes in the bound plan and continue without a transfer")
        if (typeof summary !== "string" || !summary.trim() || summary.length > 6000) throw new Error("Expected a compact Handoff")
        if (hasRawConfiguration(summary)) throw new Error("Handoff contains raw configuration content")
        const source = await context.session.get({ sessionID })
        const investigation = activeInvestigation(current, buildDirectory(source))
        let researchVerified = current?.researchVerified
        if (investigation && researchVerified !== investigation.selectedAt) {
          if (stage === "implement") {
            await requireResearch(context, sessionID, investigation)
            researchVerified = investigation.selectedAt
          } else if (await hasResearch(context, sessionID, investigation)) {
            researchVerified = investigation.selectedAt
          }
        }
        const originalModel = stage === "plan" ? source.model : current.originalModel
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
            implemented: stage === "implement",
            routeRequired: stage === "plan" ? Boolean(buildDirectory(source)) : current.routeRequired,
            researchVerified
          }
        }
        await context.storage.set(`brief:${sessionID}`, { ...current, originalModel, pending: transfer })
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
        const key = `brief:${sessionID}`
        const state = await context.storage.get(key)
        const current = routeMode(state, directory)
        if (state?.pending || state?.submitted) throw new Error("Brief transfer already queued; finish this turn.")
        const plan = await readPlan(context, sessionID)
        const root = await fs.realpath(directory)
        if (plan && !plan.completedAt && plan.root !== root)
          throw new Error("Return to the active plan's project before changing its Build route.")
        if (mode === "local") {
          if (current === "investigation" || (plan && !plan.completedAt))
            throw new Error("An active investigation cannot switch to the local route.")
        }
        if (current !== mode)
          await context.storage.set(key, { ...state, route: { mode, directory, root, selectedAt: Date.now() } })
        return {
          content: mode === "local"
            ? "Local route selected. Make the isolated change and run its targeted check."
            : `Investigation route selected. ${investigationRequired}`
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
    const state = await context.storage.get(`brief:${event.sessionID}`)
    const resetRoute = !internal && state?.route && (activePlan?.completedAt || activePlan === null)
    if (state?.pending || state?.submitted || resetRoute) {
      const { pending, submitted, route, ...rest } = state
      if (resetRoute) delete rest.investigationEvidence
      await context.storage.set(`brief:${event.sessionID}`, resetRoute || !route ? rest : { ...rest, route })
    }
  })
  await context.session.hook("context", async event => {
    const state = await context.storage.get(`brief:${event.sessionID}`)
    let directory
    if (!state?.pending) {
      directory = buildDirectory(await context.session.get({ sessionID: event.sessionID }))
      if (!directory) {
        if (event.tools) delete event.tools.build_route
      } else if (!routeMode(state, directory) && state?.stage !== "planning" && state?.stage !== "implementation") {
        event.system.push({ type: "text", text: routeRequired })
      } else if (activeInvestigation(state, directory) && state?.stage !== "implementation") {
        const text = state.researchVerified === state.route.selectedAt
          ? "Parallel research and synthesis were verified before compaction. Reuse the findings; do not repeat the investigations."
          : investigationRequired
        event.system.push({ type: "text", text })
      }
    }
    if (!state) return
    if (state.pending) {
      event.tools = {}
      event.system.push({ type: "text", text: "A brief transfer is queued or delivered. End this turn immediately. Do not perform more work in this session." })
    } else if (state.stage === "planning") {
      const plan = await readPlan(context, event.sessionID)
      event.system.push({ type: "text", text: `${planningInstructions}${plan ? ` Task plan: ${planPath(plan)}. Keep the objective, decisions, checkpoint and remaining steps there; do not repeat them in the Handoff.` : ""} Use brief_transition(stage=implement) only when implementation is authorized and the plan is ready. Pass only the plan path in the Handoff for a saved plan; include the remaining steps only as a fallback if they could not be saved.` })
      if (activeInvestigation(state, directory))
        event.system.push({ type: "text", text: 'Write exact test commands in acceptance rows before running the check. For Node use `node --test --test-name-pattern "scenario" path/to/file.test.mjs`, with options before the file, or name the suite after `# "scenario name"`. Check unfamiliar flags with runner help rather than launching a trial test.' })
    } else if (state.stage === "implementation") {
      let plan
      try {
        plan = await readPlan(context, event.sessionID)
      } catch (error) {
        if (error.code !== "ERR_MISSING_PLAN") throw error
        event.system.push({ type: "text", text: `${error.message} ${noImplementationTransfer}` })
        return
      }
      if (plan?.completedAt) {
        if (directory && !routeMode(state, directory))
          event.system.push({ type: "text", text: routeRequired })
        return
      }
      const location = plan ? ` Task plan: ${planPath(plan)}.` : ""
      event.system.push({ type: "text", text: `Implementation is authorized.${location} ${noImplementationTransfer} Record authorized scope changes in the same plan. Before editing, read the saved plan line by line and account for every requirement and check in its acceptance rows. Start at the first unresolved row. Never remove a row or substitute a nearby check. Each row needs its own evidence; context_cache(action=complete) must succeed before reporting completion.` })
      if (directory && state.routeRequired && !routeMode(state, directory))
        event.system.push({ type: "text", text: routeRequired })
      const investigation = plan && activeInvestigation(state, directory)
      if (investigation) {
        event.system.push({ type: "text", text: verificationOrder })
        const guidance = await investigationGuidance(context, event.sessionID, investigation, plan)
        if (guidance) event.system.push({ type: "text", text: guidance })
      }
    }
  })
  if (typeof context.tool?.hook === "function") {
    await context.tool.hook("execute.before", async event => {
      if (!isBuildEdit(event.tool)) return
      const state = await context.storage.get(`brief:${event.sessionID}`)
      const targets = editTargets(event.tool, event.input)
      if (!targets.length) return
      const directory = buildDirectory(await context.session.get({ sessionID: event.sessionID }))
      if (state?.stage === "planning") {
        const plan = await readPlan(context, event.sessionID)
        if (!plan || plan.ownership !== "managed" || plan.completedAt) return
        if (targets.every(target => isPlanTarget(target, directory ?? plan.root, plan))) return
        throw new Error(
          "Planning phase keeps production files read-only; edit the managed plan and call brief_transition(stage=implement) when it is ready."
        )
      }
      if (!directory || !targets.some(target => inside(directory, path.resolve(directory, target)))) return
      if (routeMode(state, directory) === "local") return
      const investigation = activeInvestigation(state, directory)
      if (state?.stage === "implementation") {
        const plan = await readPlan(context, event.sessionID)
        if (plan && !plan.completedAt && (plan.root === directory || plan.root === await fs.realpath(directory))) {
          const projectFiles = targets.filter(target => !isPlanTarget(target, directory, plan))
          if (!projectFiles.length) return
          if (!investigation && state.routeRequired) throw new Error(routeRequired)
          if (investigation && state.researchVerified !== investigation.selectedAt) {
            await requireResearch(context, event.sessionID, investigation)
            const key = `brief:${event.sessionID}`
            const current = await context.storage.get(key)
            if (current?.stage !== "implementation" ||
                activeInvestigation(current, directory)?.selectedAt !== investigation.selectedAt)
              throw new Error("The Build investigation changed during research verification. Retry the edit.")
            if (current.researchVerified !== investigation.selectedAt)
              await context.storage.set(key, { ...current, researchVerified: investigation.selectedAt })
          }
          if (investigation && projectFiles.some(isProductionFile))
            await requireRed(context, event.sessionID, investigation, plan)
          return
        }
      }
      if (investigation) throw new Error(investigationRequired)
      throw new Error(routeRequired)
    })
  }
  return {
    async settle(sessionID, succeeded) {
      if (settling.has(sessionID)) return
      settling.add(sessionID)
      try {
        const state = await context.storage.get(`brief:${sessionID}`)
        if (!state?.pending || state.submitted) return
        if (!succeeded) {
          await context.storage.set(`brief:${sessionID}`, { ...state, pending: undefined })
          return
        }
        const isCurrent = async () => (await context.storage.get(`brief:${sessionID}`))?.pending?.id === state.pending.id
        const handoffStarted = Date.now()
        let confirmed = false
        const delivered = await handoff({
          sessionID,
          transfer: state.pending,
          isCurrent,
          kind: "brief",
          onConfirmed: async () => {
            const { pending, submitted, ...rest } = state
            await context.storage.set(`brief:${sessionID}`, { ...rest, ...pending.brief })
            confirmed = true
          }
        })
        void recordLifecycle(
          { sessionID, stage: "settle-handoff", durationMs: Date.now() - handoffStarted, delivered: Boolean(delivered) },
          { directory: context.location?.directory }
        )
        if (delivered && confirmed) return true
        const marker = await context.storage.get(`brief-delivered:${sessionID}`)
        if (marker?.transferID === state.pending.id) return true
        return false
      } finally {
        settling.delete(sessionID)
      }
    }
  }
}
