import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import {
  contextPolicy,
  readHandoffPrompt,
  observationTimeoutMs,
  observationWaitMs
} from "../ai-hooks/bin/context-policy.mjs"
import {
  recordLifecycle,
  awaitBounded,
  serialByKey
} from "./lifecycle-metrics.mjs"
import { readInstructions } from "./instructions.mjs"
import { deduplicateContext } from "./context-cache.mjs"
import { registerHandoff } from "./handoff.mjs"
import { registerCompactionRouting } from "./compaction-routing.mjs"
import notifyRpc from "./notify-rpc.mjs"
import { finishCompaction } from "./session-compaction.mjs"
import { registerBrief } from "./brief.mjs"
import { registerContextCache } from "./evidence-cache.mjs"
import { acceptanceStatus, registerPlanEditor } from "./plan-store.mjs"
import { registerLoopGuard } from "./loop-guard.mjs"
import { registerQuestionGuard } from "./question-guard.mjs"
import {
  clearPlanReadiness,
  createPlanResumeNotifier,
  registerPlanReadiness
} from "./plan-readiness.mjs"
import { registerEmptyResponseGuard } from "./empty-response.mjs"
import { registerFirstResponse } from "./first-response.mjs"
import { boundSubagentReports, registerDelegation } from "./delegation.mjs"
import { registerIsolatedCheck } from "./isolated-check.mjs"
import { collectObservations, observationAPI } from "./observations.mjs"
import {
  refreshCostReport,
  localDate,
  defaultCostConfig
} from "./cost-report.mjs"
import { registerRetrievalRouting } from "./retrieval-routing.mjs"
import {
  sanitizeDsmlJsonStream,
  sanitizeDsmlStream,
  sanitizeMessageTexts
} from "./dsml.mjs"
import { deepseekModels } from "./model-routing.mjs"
import { isPeakAt, deepseekTokenRates } from "./cost-policy.mjs"

export { createPlanResumeNotifier }

export function createAcceptanceNotifier(notify) {
  const seen = new Set()
  return async (context, sessionID) => {
    const status = await acceptanceStatus(context, sessionID)
    if (!status) return false
    const key = `${sessionID}:${status.planID ?? status.path ?? status.kind}:${status.kind}:${status.first ?? ""}`
    if (seen.has(key)) return false
    seen.add(key)
    notify("Приёмка не завершена", status.message)
    return true
  }
}

export const LONG_SESSION_NOTICE =
  "Контекст сессии растёт; запустите /handoff вручную, когда закончите текущий шаг."

export function createLongSessionNotifier(synthetic) {
  const seen = new Set()
  return async (sessionID) => {
    if (seen.has(sessionID)) return false
    await synthetic({
      sessionID,
      text: LONG_SESSION_NOTICE,
      resume: false
    })
    seen.add(sessionID)
    return true
  }
}

export async function handleSuccessfulTurn({
  context,
  sessionID,
  source,
  questionGuard,
  emptyResponseGuard,
  acceptanceNotifier,
  verificationBlocker,
  settle,
  planResume
}) {
  let injected = false
  try {
    injected = Boolean(await questionGuard.check(sessionID, source)) || injected
  } catch (error) {
    process.stderr.write(`Harness question guard failed: ${error.message}\n`)
  }
  try {
    injected = Boolean(await emptyResponseGuard.check(sessionID, source)) || injected
  } catch (error) {
    process.stderr.write(`Harness empty response guard failed: ${error.message}\n`)
  }
  injected = Boolean(await settle()) || injected
  try {
    await acceptanceNotifier(context, sessionID)
  } catch (error) {
    process.stderr.write(`Harness acceptance notice failed: ${error.message}\n`)
  }
  if (verificationBlocker) {
    try {
      if (
        await verificationBlocker({
          context,
          sessionID,
          source,
          injected,
          synthetic: input => context.session.synthetic(input)
        })
      )
        return
    } catch (error) {
      process.stderr.write(`Harness required check failed: ${error.message}\n`)
    }
  }
  if (!planResume) return
  try {
    await planResume({ context, sessionID, source, injected })
  } catch (error) {
    process.stderr.write(`Harness plan resume failed: ${error.message}\n`)
  }
}

const observationTimedOut = Symbol("observation-timed-out")
const claimed = (globalThis[Symbol.for("harness.events.claimed")] ??= new Set())
const claim = (event) => {
  if (!event.id) return true
  if (claimed.has(event.id)) return false
  claimed.add(event.id)
  if (claimed.size > 500) claimed.delete(claimed.values().next().value)
  return true
}

export default {
  id: "harness",
  setup: async (context) => {
    const directory = context.location.directory
    await registerRetrievalRouting(context)
    const sync = (warm = false, dir = directory) => {
      for (const script of ["tokensave-sync.sh", "ragsave-sync.sh"]) {
        const child = spawn(
          "bash",
          [
            fileURLToPath(
              new URL(`../ai-hooks/bin/${script}`, import.meta.url)
            ),
            ...(warm && script === "ragsave-sync.sh" ? ["--warm"] : []),
            dir
          ],
          { detached: true, stdio: "ignore" }
        )
        child.on("error", () => {})
        child.unref()
      }
    }
    sync(true)
    const notifications = await context.rpc.register(notifyRpc, {})
    let budgetDate = null
    const budgetReached = () =>
      budgetDate !== null && budgetDate === localDate(Date.now())
    const notify = (title, message) =>
      notifications.events.emit("warning", { title, message })
    const acceptanceNotifier = createAcceptanceNotifier(notify)
    const longSessionNotifier = createLongSessionNotifier((input) =>
      context.session.synthetic(input)
    )
    await context.model.transform((editor) => {
      for (const model of editor.list()) {
        if (model.limit.context <= 0) continue
        editor.update(model.providerID, model.id, (draft) => {
          draft.limit.input = Math.min(
            draft.limit.input > 0 ? draft.limit.input : draft.limit.context,
            draft.limit.context,
            contextPolicy.opencode.maxTokens
          )
          draft.limit.output = Math.min(
            draft.limit.output > 0 ? draft.limit.output : draft.limit.context,
            contextPolicy.maxOutputTokens
          )
          if (
            budgetReached() &&
            draft.providerID === deepseekModels.pro.providerID &&
            draft.id === deepseekModels.pro.id
          )
            draft.enabled = false
        })
      }
    })
    const refreshBudgetDay = async () => {
      if (budgetDate === null || budgetDate === localDate(Date.now())) return
      budgetDate = null
      try {
        await context.model.reload()
      } catch (error) {
        process.stderr.write(
          `Harness model budget reload failed: ${error.message}\n`
        )
      }
    }
    const enforceBudget = async (sessionID, date) => {
      if (budgetDate === date) return
      budgetDate = date
      notify(
        "Дневной бюджет DeepSeek",
        `Достигнут дневной лимит ${defaultCostConfig.dailyNativeUSD} USD; Pro отключён до конца суток.`
      )
      try {
        await context.model.reload()
      } catch (error) {
        process.stderr.write(
          `Harness model budget reload failed: ${error.message}\n`
        )
      }
    }
    const enqueueObservation = serialByKey()
    const finishTurn = serialByKey()
    const collectEvidence = async (sessionID, target, stats, started, cancelled) => {
      try {
        await refreshBudgetDay()
        return await collectObservations(observationAPI(context), sessionID, {
          directory: target,
          stats,
          cancelled
        })
      } catch (error) {
        void recordLifecycle(
          {
            sessionID,
            stage: "observe-end",
            durationMs: Date.now() - started,
            ok: false,
            error: error.name
          },
          { directory: target }
        )
        process.stderr.write(
          `Harness observation failed (${error.name}); session evidence remains incomplete.\n`
        )
        return null
      }
    }
    const refreshBudget = async (sessionID) => {
      const { report, newWarnings } = await refreshCostReport()
      for (const warning of newWarnings)
        process.stderr.write(
          `Harness cost warning: ${warning.code}; ${warning.sessionID ?? "daily"}; observed=${warning.observed}; limit=${warning.limit}.\n`
        )
      if (
        report.warnings.some(
          (warning) =>
            warning.code === "native-estimate-budget" ||
            warning.code === "provider-budget"
        )
      )
        await enforceBudget(sessionID, report.date)
      return newWarnings
    }
    const observe = (sessionID, target = directory) =>
      enqueueObservation(sessionID, async () => {
        const started = Date.now()
        void recordLifecycle({ sessionID, stage: "observe-start" }, { directory: target })
        const stats = {}
        const token = { expired: false }
        const files = await awaitBounded(
          collectEvidence(sessionID, target, stats, started, () => token.expired),
          observationTimeoutMs(),
          () => {
            token.expired = true
            void recordLifecycle(
              {
                sessionID,
                stage: "observe-timeout",
                durationMs: Date.now() - started,
                timeoutMs: observationTimeoutMs()
              },
              { directory: target }
            )
            process.stderr.write(
              "Harness observation exceeded its time limit; the queue continues and the next turn retries.\n"
            )
            return observationTimedOut
          }
        )
        if (files === null) return []
        try {
          const newWarnings = await awaitBounded(
            refreshBudget(sessionID),
            observationWaitMs(),
            () => {
              void recordLifecycle(
                {
                  sessionID,
                  stage: "budget-deferred",
                  durationMs: Date.now() - started,
                  waitedMs: observationWaitMs()
                },
                { directory: target }
              )
              return []
            }
          )
          void recordLifecycle(
            {
              sessionID,
              stage: "observe-end",
              durationMs: Date.now() - started,
              files: Array.isArray(files) ? files.length : 0,
              pages: stats.pages ?? 0,
              warnings: newWarnings.length
            },
            { directory: target }
          )
          return newWarnings
        } catch (error) {
          void recordLifecycle(
            {
              sessionID,
              stage: "observe-end",
              durationMs: Date.now() - started,
              ok: false,
              error: error.name
            },
            { directory: target }
          )
          process.stderr.write(
            `Harness observation failed (${error.name}); session evidence remains incomplete.\n`
          )
          return []
        }
      })
    await registerCompactionRouting(context)
    const delegation = await registerDelegation(context)
    await registerIsolatedCheck(context, delegation)
    await registerPlanReadiness(context)
    const planResume = createPlanResumeNotifier({
      synthetic: input => context.session.synthetic(input),
      hasBackground: delegation.hasBackground
    })
    await registerPlanEditor(context, delegation)
    const contextCache = await registerContextCache(context, delegation.runWithoutBackground)
    const loopGuard = await registerLoopGuard(context, contextCache)
    const handoff = await registerHandoff(context, observe)
    const brief = await registerBrief(context, handoff, undefined, delegation.runWithoutBackground)
    const questionGuard = await registerQuestionGuard(context)
    const emptyResponseGuard = await registerEmptyResponseGuard(context)
    await registerFirstResponse(context, directory)
    const sanitizeHttpResponse = (event) => {
      if (event.kind && event.kind !== "primary") return
      if (!event.response.body) return
      const contentType = event.response.headers.get("content-type") ?? ""
      const headers = new Headers(event.response.headers)
      headers.delete("content-encoding")
      headers.delete("content-length")
      const body = contentType.includes("application/json")
        ? sanitizeDsmlJsonStream(event.response.body)
        : contentType.includes("text/event-stream")
          ? sanitizeDsmlStream(event.response.body)
          : undefined
      if (!body) return
      event.response = new Response(body, {
        status: event.response.status,
        statusText: event.response.statusText,
        headers
      })
    }
    await context.session.hook("http.response", sanitizeHttpResponse, {
      providerID: deepseekModels.flash.providerID
    })
    const pluginAgentsInstructions = readInstructions().instructions
    const harnessInstructions = (sessionID) => {
      const layers = readInstructions()
      void recordLifecycle(
        {
          sessionID,
          stage: "instructions",
          coreBytes: Buffer.byteLength(layers.core),
          agentsBytes: Buffer.byteLength(layers.instructions),
          textBytes: Buffer.byteLength(layers.text)
        },
        { directory }
      )
      return { role: "user", content: [{ type: "text", text: layers.text }] }
    }
    const isHarnessInstructions = (message) =>
      message.role === "user" &&
      message.content?.[0]?.type === "text" &&
      message.content[0].text?.startsWith("Harness skill instructions:\n")
    await context.session.hook("compaction", async (event) => {
      const observeStarted = Date.now()
      await observe(event.sessionID)
      void recordLifecycle(
        {
          sessionID: event.sessionID,
          stage: "compaction-observe",
          durationMs: Date.now() - observeStarted
        },
        { directory }
      )
      event.messages = (event.messages ?? []).filter(
        (message) => !isHarnessInstructions(message)
      )
      event.messages = boundSubagentReports(event.messages)
      sanitizeMessageTexts(event.messages)
      event.messages.unshift(harnessInstructions(event.sessionID))
      event.messages.push({
        role: "user",
        content: [{ type: "text", text: readHandoffPrompt() }]
      })
    })
    const abort = new AbortController()
    const reports = await context.event.subscribe({
      signal: abort.signal,
      types: ["session.inbox.enqueued", "experimental.job.updated"]
    })
    const events = await context.event.subscribe({
      signal: abort.signal,
      types: [
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.model.selected",
        "session.compaction.ended",
        "session.compaction.failed"
      ]
    })
    const handleTurnEnd = async (event) => {
      const sessionID = event.data.sessionID
      delegation.finishTurn(sessionID, event.type)
      void recordLifecycle(
        { sessionID, stage: "turn-finished", type: event.type },
        { directory }
      )
      loopGuard.finishTurn(sessionID)
      const source = await context.session
        .get({ sessionID })
        .catch(() => undefined)
      const owner = source?.location.directory
      sync(false, owner ?? directory)
      const waitMs = observationWaitMs()
      const observed = await awaitBounded(
        observe(sessionID, owner ?? directory),
        waitMs,
        () => {
          void recordLifecycle(
            { sessionID, stage: "observe-deferred", waitedMs: waitMs },
            { directory: owner ?? directory }
          )
          return null
        }
      )
      const warnings = observed ?? []
      if (
        warnings.some(
          (warning) =>
            warning.code === "long-session" &&
            warning.sessionID === sessionID
        )
      )
        try {
          await longSessionNotifier(sessionID)
        } catch (error) {
          process.stderr.write(
            `Harness long-session notice failed: ${error.message}\n`
          )
        }
      const settleTurn = async () => {
        const settleStarted = Date.now()
        try {
          const settled = await brief.settle(
            sessionID,
            event.type === "session.execution.succeeded"
          )
          void recordLifecycle(
            {
              sessionID,
              stage: "settle",
              durationMs: Date.now() - settleStarted
            },
            { directory }
          )
          return settled === true
        } catch (error) {
          void recordLifecycle(
            {
              sessionID,
              stage: "settle",
              durationMs: Date.now() - settleStarted,
              ok: false,
              error: error.name
            },
            { directory }
          )
          process.stderr.write(
            `Harness brief transfer failed: ${error.message}\n`
          )
          return false
        }
      }
      if (event.type === "session.execution.succeeded")
        await handleSuccessfulTurn({
          context,
          sessionID,
          source,
          questionGuard,
          emptyResponseGuard,
          acceptanceNotifier: delegation.hasBackground(sessionID) ? () => false : acceptanceNotifier,
          verificationBlocker: delegation.verificationBlocker,
          settle: settleTurn,
          planResume
        })
      else {
        try {
          await clearPlanReadiness(context, sessionID)
        } catch (error) {
          process.stderr.write(
            `Harness plan readiness cleanup failed: ${error.message}\n`
          )
        }
        await settleTurn()
      }
      try {
        await contextCache.prune()
      } catch (error) {
        process.stderr.write(
          `Harness context cache cleanup failed: ${error.message}\n`
        )
      }
    }

    const consume = async () => {
      for await (const event of events) {
        if (!claim(event)) continue
        if (event.type === "session.model.selected") {
          const model = event.data.model
          const modelId = model?.id ?? model?.modelID
          const sessionID = event.data.sessionID
          const agent =
            event.data.agent ??
            (sessionID
              ? await context.session
                  .get({ sessionID })
                  .then((source) => source.agent)
                  .catch(() => undefined)
              : undefined)
          if (
            agent === "build" &&
            model?.variant === "high" &&
            modelId !== deepseekModels.pro.id
          )
            notify(
              "#high в build",
              "#high включает reasoning-токены: они тарифицируются как output и заметно удорожают ответы. Для обычных шагов build достаточно #low."
            )
          if (model?.providerID !== deepseekModels.flash.providerID) continue
          const peak = isPeakAt(new Date())
          const peakNote = peak
            ? "; сейчас пиковое окно DeepSeek, реальный тариф вдвое выше учтённого"
            : ""
          if (modelId === deepseekModels.pro.id) {
            const flash = deepseekTokenRates[deepseekModels.flash.id].offPeak
            const pro = deepseekTokenRates[deepseekModels.pro.id].offPeak
            notify(
              "DeepSeek Pro",
              `Pro дороже Flash: вход ×${Math.round(pro.input / flash.input)}, выход ×${Math.round(pro.output / flash.output)}, чтение кеша ×${Math.round(pro.cacheRead / flash.cacheRead)}${peakNote}. Автоматические маршруты harness используют Flash, Pro — ручной выбор.`
            )
          } else {
            if (peak)
              notify(
                "DeepSeek пик",
                "Сейчас пиковое окно DeepSeek: реальный тариф вдвое выше учтённого в конфиге. Отложите пакетную задачу через bin/opencode-offpeak.mjs."
              )
          }
          continue
        }
        if (
          event.type === "session.compaction.ended" ||
          event.type === "session.compaction.failed"
        ) {
          finishCompaction(event.data.sessionID)
          void recordLifecycle(
            {
              sessionID: event.data.sessionID,
              stage: "compaction-ended",
              type: event.type
            },
            { directory }
          )
          continue
        }
        if (event.type.startsWith("session.execution.")) {
          const sessionID = event.data.sessionID
          void finishTurn(sessionID, () => handleTurnEnd(event)).catch((error) => {
            if (!abort.signal.aborted)
              process.stderr.write(
                `Harness session event handling failed: ${error.message}\n`
              )
          })
        }
      }
    }
    const consumeReports = async () => {
      for await (const { type, data, created } of reports) {
        if (type === "experimental.job.updated") delegation.observeJob(data.info)
        else if (data.item?.type === "synthetic") delegation.observeReport(data.sessionID, data.item.payload, created)
      }
    }
    consumeReports().catch(error => {
      if (!abort.signal.aborted)
        process.stderr.write(`Harness subagent report stream failed: ${error.message}\n`)
    })
    consume().catch((error) => {
      if (!abort.signal.aborted)
        process.stderr.write(
          `Harness autosync event stream failed: ${error.message}\n`
        )
    })
    await context.session.hook("context", (event) => {
      event.messages = boundSubagentReports(deduplicateContext(event.messages))
      for (let i = event.system.length - 1; i >= 0; i--) {
        const text = event.system[i].text
        if (
          text?.startsWith("Harness skill instructions:\n") ||
          text?.startsWith("DeepSeek model routing:") ||
          (text?.startsWith("Instructions from: ") &&
            text.includes(pluginAgentsInstructions))
        )
          event.system.splice(i, 1)
      }
      event.messages = event.messages.filter(
        (message) => !isHarnessInstructions(message)
      )
      event.messages.unshift(harnessInstructions())
      if (budgetReached()) {
        event.options ??= {}
        event.options.maxTokens = Math.min(
          event.options.maxTokens ?? contextPolicy.maxOutputTokens,
          2048
        )
      }
    })
    return async () => {
      abort.abort()
      await finishTurn.drain()
      await enqueueObservation.drain()
    }
  }
}
