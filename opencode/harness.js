import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import {
  contextPolicy,
  continuationSummaryPrompt,
  observationTimeoutMs,
  observationWaitMs
} from "../ai-hooks/bin/context-policy.mjs"
import {
  recordLifecycle,
  awaitBounded,
  serialByKey
} from "./lifecycle-metrics.mjs"
import {
  isHarnessInstructionsBlock,
  readInstructions
} from "./instructions.mjs"
import { deduplicateContext } from "./context-cache.mjs"
import { hasRawConfiguration, registerHandoff } from "./handoff.mjs"
import { cachePolicy } from "./cache-policy.mjs"
import {
  compactionEnded,
  compactionFailed,
  compactionStarted,
  cancelCompactions,
  finishCompaction
} from "./session-compaction.mjs"
import { registerBrief } from "./brief.mjs"
import { taskCheckpoint } from "./task-checkpoint.mjs"
import { autoContinue, noteInterrupted } from "./auto-continue.mjs"
import { registerContextCache } from "./evidence-cache.mjs"
import { acceptanceStatus } from "./plan-store.mjs"
import { registerLoopGuard } from "./loop-guard.mjs"
import { registerQuestionGuard } from "./question-guard.mjs"
import { registerEmptyResponseGuard } from "./empty-response.mjs"
import { registerFirstResponse } from "./first-response.mjs"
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
import {
  applyResearchPermissions,
  configureSubagentAgents,
  researchProfiles,
  subagentModelReference
} from "./subagent-routing.mjs"
import { billingPolicy, isPeakAt } from "./cost-policy.mjs"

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

export async function handleSuccessfulTurn({
  context,
  sessionID,
  source,
  questionGuard,
  emptyResponseGuard,
  acceptanceNotifier,
  settle,
  continueWork
}) {
  let question = null
  let empty = null
  try {
    question = await questionGuard.check(sessionID, source)
  } catch (error) {
    process.stderr.write(`Harness question guard failed: ${error.message}\n`)
  }
  try {
    empty = await emptyResponseGuard.check(sessionID, source)
  } catch (error) {
    process.stderr.write(`Harness empty response guard failed: ${error.message}\n`)
  }
  const transferred = await settle()
  try {
    await acceptanceNotifier(context, sessionID)
  } catch (error) {
    process.stderr.write(`Harness acceptance notice failed: ${error.message}\n`)
  }
  if (question || empty || transferred || source?.parentID) return false
  if (typeof continueWork !== "function") return false
  try {
    return await continueWork()
  } catch (error) {
    process.stderr.write(`Harness continuation failed: ${error.message}\n`)
    return false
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
    let budgetDate = null
    const budgetReached = () =>
      budgetDate !== null && budgetDate === localDate(Date.now())
    const notify = (title, message) => {
      const pending = context.client.tui?.showToast?.({
        body: { title, message, variant: "warning", duration: 12000 }
      })
      pending?.catch?.(() => {})
    }
    const acceptanceNotifier = createAcceptanceNotifier(notify)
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
    if (context.agent?.transform && context.model?.list) {
      const listed = await context.model.list()
      const models = Array.isArray(listed) ? listed : (listed?.data ?? [])
      await context.agent.transform((editor) =>
        configureSubagentAgents(editor, {
          reference: subagentModelReference({
            harnessRoot: fileURLToPath(new URL("..", import.meta.url))
          }),
          models
        })
      )
    }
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
        `Достигнут дневной лимит ${defaultCostConfig.dailyNativeUSD} USD; Pro отключён до конца суток, сессия переведена на Flash.`
      )
      try {
        await context.model.reload()
      } catch (error) {
        process.stderr.write(
          `Harness model budget reload failed: ${error.message}\n`
        )
      }
      if (sessionID)
        try {
          await context.session.switchModel({
            sessionID,
            model: deepseekModels.flash
          })
        } catch (error) {
          process.stderr.write(
            `Harness model downgrade failed: ${error.message}\n`
          )
        }
    }
    const enqueueObservation = serialByKey()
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
    const contextCache = await registerContextCache(context)
    const loopGuard = await registerLoopGuard(context, contextCache)
    const handoff = await registerHandoff(context, observe)
    const brief = await registerBrief(context, handoff)
    await context.session.hook("prompt", async (event) => {
      if (event.agent && !researchProfiles.includes(event.agent)) return
      await applyResearchPermissions(context, event.sessionID, event.agent)
    })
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
      const cacheReference = await contextCache.reference(event.sessionID)
      const checkpoint = await taskCheckpoint(
        context,
        event.sessionID,
        cacheReference
      )
      if (checkpoint) {
        event.result = { summary: checkpoint.summary }
        return
      }
      event.messages = (event.messages ?? []).filter(
        (message) => !isHarnessInstructions(message)
      )
      sanitizeMessageTexts(event.messages)
      const cachedContext = cacheReference
        .split("\n")
        .filter(
          (line) =>
            line.startsWith("Cached context: ") ||
            line.startsWith("Task plan: ")
        )
        .join("\n")
      let summary = ""
      try {
        summary = String(
          (
            await context.session.generate({
              sessionID: event.sessionID,
              prompt: cachedContext
                ? `${continuationSummaryPrompt}\n\n${cachedContext}`
                : continuationSummaryPrompt
            })
          ).text ?? ""
        ).trim()
      } catch (error) {
        process.stderr.write(
          `Harness continuation summary failed: ${error.message}\n`
        )
      }
      if (
        summary &&
        summary.length <= cachePolicy.taskCheckpointChars &&
        !hasRawConfiguration(summary) &&
        !summary.includes("Harness skill instructions:")
      )
        event.result = { summary }
    })
    const abort = new AbortController()
    const events = await context.event.subscribe({
      signal: abort.signal,
      types: [
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.model.selected",
        "session.deleted",
        "session.compaction.started",
        "session.compaction.ended",
        "session.compaction.failed"
      ]
    })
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
            const { tokenRates } = billingPolicy()
            const flash = tokenRates[deepseekModels.flash.id].offPeak
            const pro = tokenRates[deepseekModels.pro.id].offPeak
            notify(
              "DeepSeek Pro",
              `Pro дороже Flash: вход ×${Math.round(pro.input / flash.input)}, выход ×${Math.round(pro.output / flash.output)}, чтение кеша ×${Math.round(pro.cacheRead / flash.cacheRead)}${peakNote}. Автоматические маршруты harness используют Flash, Pro — ручной выбор.`
            )
            if (agent === "build" && sessionID) {
              notify(
                "build на Pro",
                "build на Pro стоит ×4.5 за токен; harness переключает эту сессию на Flash."
              )
              try {
                await context.session.switchModel({
                  sessionID,
                  model: deepseekModels.flash
                })
              } catch (error) {
                process.stderr.write(
                  `Harness build downgrade failed: ${error.message}\n`
                )
              }
            }
          } else {
            if (peak)
              notify(
                "DeepSeek пик",
                "Сейчас пиковое окно DeepSeek: реальный тариф вдвое выше учтённого в конфиге. Отложите пакетную задачу через bin/opencode-offpeak.mjs."
              )
          }
          continue
        }
        if (event.type === "session.compaction.started") {
          compactionStarted(event.data)
          void recordLifecycle(
            {
              sessionID: event.data.sessionID,
              stage: "compaction-started",
              inputID: event.data.inputID
            },
            { directory }
          )
          continue
        }
        if (
          event.type === "session.compaction.ended" ||
          event.type === "session.compaction.failed"
        ) {
          const result =
            event.type === "session.compaction.ended"
              ? compactionEnded(event.data)
              : compactionFailed(event.data)
          finishCompaction(event.data.sessionID)
          void recordLifecycle(
            {
              sessionID: event.data.sessionID,
              stage: "compaction-ended",
              type: event.type,
              operationID: result?.id,
              status: result?.status
            },
            { directory }
          )
          continue
        }
        if (event.type === "session.deleted") {
          cancelCompactions(
            event.data.sessionID,
            "Session was deleted before compaction finished"
          )
          finishCompaction(event.data.sessionID)
          continue
        }
        if (event.type === "session.execution.interrupted") {
          noteInterrupted(event.data.sessionID)
          cancelCompactions(
            event.data.sessionID,
            "Session was interrupted before compaction finished"
          )
        }
        if (event.type.startsWith("session.execution.")) {
          const sessionID = event.data.sessionID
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
            notify(
              "Длинная сессия",
              "Контекст сессии растёт; запустите /handoff вручную, когда закончите текущий шаг."
            )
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
              return settled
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
          void (async () => {
            if (event.type === "session.execution.succeeded")
              await handleSuccessfulTurn({
                context,
                sessionID,
                source,
                questionGuard,
                emptyResponseGuard,
                acceptanceNotifier,
                settle: settleTurn,
                continueWork: () =>
                  autoContinue(
                    context,
                    sessionID,
                    contextCache.reference
                  )
              })
            else await settleTurn()
            try {
              await contextCache.prune()
            } catch (error) {
              process.stderr.write(
                `Harness context cache cleanup failed: ${error.message}\n`
              )
            }
          })().catch((error) => {
            process.stderr.write(
              `Harness turn handling failed: ${error.message}\n`
            )
          })
        }
      }
    }
    consume().catch((error) => {
      if (!abort.signal.aborted)
        process.stderr.write(
          `Harness autosync event stream failed: ${error.message}\n`
        )
    })
    await context.session.hook("context", (event) => {
      event.messages = deduplicateContext(event.messages)
      for (let i = event.system.length - 1; i >= 0; i--) {
        const text = event.system[i].text
        if (
          text?.startsWith("Harness skill instructions:\n") ||
          text?.startsWith("DeepSeek model routing:") ||
          isHarnessInstructionsBlock(text)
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
      await enqueueObservation.drain()
    }
  }
}
