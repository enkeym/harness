import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { opencodeDefaultModel } from "../bin/env.mjs"
import {
  contextPolicy,
  continuationSummaryPrompt,
  observationTimeoutMs,
  observationWaitMs
} from "../ai-hooks/bin/context-policy.mjs"
import { awaitBounded, recordLifecycle } from "./lifecycle-metrics.mjs"
import { registerHandoff } from "./handoff.mjs"
import {
  activeCompaction,
  compactionEnded,
  compactionFailed,
  compactionStarted,
  cancelCompactions,
  finishCompaction,
  interruptCompaction
} from "./session-compaction.mjs"
import { registerBrief } from "./brief.mjs"
import { isFileEdit } from "./brief-edits.mjs"
import {
  boundedCompactionSummary,
  compactionContinuation,
  taskCheckpoint
} from "./task-checkpoint.mjs"
import { projectHarnessInstructions } from "./instructions.mjs"
import { registerContextCache } from "./evidence-cache.mjs"
import { isHarnessPrompt, planTarget, readPlan, verificationKey } from "./plan-store.mjs"
import { registerLoopGuard } from "./loop-guard.mjs"
import { registerQuestionGuard } from "./question-guard.mjs"
import { NOTICE as EMPTY_RESPONSE_CONTINUATION, registerEmptyResponseGuard } from "./empty-response.mjs"
import { registerFirstResponse } from "./first-response.mjs"
import { collectObservations, observationAPI } from "./observations.mjs"
import {
  refreshCostReport,
  localDate
} from "./cost-report.mjs"
import { registerRetrievalRouting } from "./retrieval-routing.mjs"
import { pruneHarnessState } from "./state-retention.mjs"
import {
  sanitizeDsmlJsonStream,
  sanitizeDsmlStream,
  sanitizeMessageTexts
} from "./dsml.mjs"
import { applyDeepSeekBudget, deepseekBudgetFallback, deepseekModels } from "./model-routing.mjs"
import {
  applyResearchPermissions,
  canonicalProfile,
  configureAskAgent,
  configureCompactionAgent,
  configureSubagentAgents,
  inheritedPermissionKey,
  researchProfiles,
  routeSubagentLaunch
} from "./subagent-routing.mjs"
import { billingPolicy, isPeakAt } from "./cost-policy.mjs"
import { registerSetupOffers } from "./setup-offers.mjs"

export async function handleSuccessfulTurn({
  sessionID,
  source,
  questionGuard,
  emptyResponseGuard,
  readContext,
  settle
}) {
  if (!source) return settle()
  let messages
  const readOnce = readContext && (() => (messages ??= readContext()))
  try {
    await questionGuard.check(sessionID, source, readOnce)
  } catch (error) {
    process.stderr.write(`Harness question guard failed: ${error.message}\n`)
  }
  try {
    await emptyResponseGuard.check(sessionID, source, readOnce)
  } catch (error) {
    process.stderr.write(`Harness empty response guard failed: ${error.message}\n`)
  }
  await settle()
}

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
    const automaticObservations = process.env.HARNESS_AUTO_OBSERVATIONS === "1"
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
          { detached: true, stdio: "ignore", env: { ...process.env, HARNESS_SYNC_START: warm ? "1" : "0" } }
        )
        child.on("error", error => process.stderr.write(`Harness ${script}: ${error.message}\n`))
        child.unref()
      }
    }
    const warmedSessions = new Map()
    const warming = new Set()
    const warm = dir => {
      if (warming.has(dir)) return
      warming.add(dir)
      sync(true, dir)
      setTimeout(() => warming.delete(dir), contextPolicy.opencode.indexSyncDelayMs).unref()
    }
    warm(directory)
    const pendingSyncs = new Set()
    const scheduleSync = (dir) => {
      if (pendingSyncs.has(dir)) return
      pendingSyncs.add(dir)
      setTimeout(() => {
        pendingSyncs.delete(dir)
        sync(false, dir)
      }, contextPolicy.opencode.indexSyncDelayMs).unref()
    }
    let budgetDate = null
    const budgetReached = () =>
      budgetDate !== null && budgetDate === localDate(Date.now())
    const notify = (title, message) => {
      const pending = context.client?.tui?.showToast?.({
        body: { title, message, variant: "warning", duration: 12000 }
      })
      pending?.catch?.(() => {})
    }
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
          if (budgetReached() && draft.providerID === deepseekModels.flash.providerID)
            applyDeepSeekBudget(draft)
        })
      }
    })
    const listModels = async () => {
      const listed = await context.model.list()
      return Array.isArray(listed) ? listed : (listed?.data ?? [])
    }
    let refreshSubagentModels
    const envOptions = { harnessRoot: fileURLToPath(new URL("..", import.meta.url)) }
    if (context.agent?.transform && context.model?.list) {
      let reference
      try {
        reference = opencodeDefaultModel(envOptions)
      } catch {
        process.stderr.write("Harness could not read the subagent model setting; launches will report the configuration error.\n")
      }
      let models = reference ? await listModels().catch(() => []) : []
      await context.agent.transform((editor) => {
        configureSubagentAgents(editor, { reference, models })
        configureAskAgent(editor, { reference, models })
        configureCompactionAgent(editor, { reference, models })
      })
      if (context.agent.reload) {
        refreshSubagentModels = async () => {
          try {
            const refreshedModels = await listModels()
            reference = opencodeDefaultModel(envOptions)
            models = refreshedModels
            await context.agent.reload()
            return true
          } catch (error) {
            process.stderr.write(`Harness subagent model refresh failed: ${error.message}\n`)
            return false
          }
        }
      }
    }
    if (!process.env.HARNESS_TASKER_SCOPE && context.rpc?.register)
      await registerSetupOffers(context, {
        envOptions,
        listModels: context.model?.list ? listModels : undefined,
        onModelSaved: refreshSubagentModels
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
        `Достигнут дневной бюджет DeepSeek; Pro отключён до конца суток. Активная сессия DeepSeek Pro будет переведена на Flash.`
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
          const session = await context.session.get({ sessionID })
          const model = deepseekBudgetFallback(session?.model)
          if (model) await context.session.switchModel({ sessionID, model })
        } catch (error) {
          process.stderr.write(
            `Harness model downgrade failed: ${error.message}\n`
          )
        }
    }
    const pendingObservations = new Map()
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
    const collectObservation = async (sessionID, target) => {
      const started = Date.now()
      void recordLifecycle({ sessionID, stage: "observe-start" }, { directory: target })
      const stats = {}
      let expired = false
      try {
        await refreshBudgetDay()
        const files = await awaitBounded(
          collectObservations(observationAPI(context), sessionID, {
            directory: target,
            stats,
            cancelled: () => expired
          }),
          observationTimeoutMs(),
          () => {
            expired = true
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
              "Harness observation exceeded its time limit; the next turn can retry.\n"
            )
            return []
          }
        )
        const newWarnings = await awaitBounded(
          refreshBudget(sessionID),
          observationWaitMs(),
          () => {
            void recordLifecycle(
              { sessionID, stage: "budget-deferred", durationMs: Date.now() - started },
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
            files: files.length,
            pages: stats.pages ?? 0,
            warnings: newWarnings.length
          },
          { directory: target }
        )
        return newWarnings
      } catch (error) {
        void recordLifecycle(
          { sessionID, stage: "observe-end", durationMs: Date.now() - started, error: error.name },
          { directory: target }
        )
        process.stderr.write(
          `Harness observation failed (${error.name}); session evidence remains incomplete.\n`
        )
        return []
      }
    }
    const observe = (sessionID, target = directory) => {
      if (!automaticObservations) return
      if (pendingObservations.has(sessionID)) return pendingObservations.get(sessionID)
      const pending = collectObservation(sessionID, target)
        .finally(() => pendingObservations.delete(sessionID))
      pendingObservations.set(sessionID, pending)
      return pending
    }
    const contextCache = await registerContextCache(context, async (event, cacheReference, history) => {
      void observe(event.sessionID)
      if (Array.isArray(event.messages)) sanitizeMessageTexts(event.messages)
      if (Array.isArray(event.system)) event.system = projectHarnessInstructions(event.system)
      if (event.result) return
      const checkpoint = await taskCheckpoint(context, event.sessionID, cacheReference, history)
      if (checkpoint) {
        const manual = activeCompaction(event.sessionID)?.planID === checkpoint.plan.id
        const instruction = checkpoint.instruction && !manual ? checkpoint.instruction : ""
        event.result = { summary: boundedCompactionSummary(checkpoint.summary, instruction) }
        return
      }
      const plan = await readPlan(context, event.sessionID).catch(error => {
        if (error.code !== "ERR_MISSING_PLAN") throw error
        return null
      })
      const summary = await compactionContinuation(
        context,
        event.sessionID,
        cacheReference,
        history,
        plan
      )
      if (summary) {
        event.result = { summary }
        return
      }
      if (!Array.isArray(event.system)) return
      const planReference = plan && !plan.completedAt
        ? `Task plan: ${planTarget(plan, (await context.session.get({ sessionID: event.sessionID }).catch(() => undefined))?.location?.directory)}`
        : undefined
      const text = planReference ? `${continuationSummaryPrompt}\n\n${planReference}` : continuationSummaryPrompt
      if (!event.system.some(part => part.text === text))
        event.system.push({ type: "text", text })
    })
    const loopGuard = await registerLoopGuard(context, contextCache)
    const handoff = await registerHandoff(context)
    const brief = await registerBrief(context, handoff)
    const tasker = process.env.HARNESS_TASKER_SCOPE ? await (await import("./tasker.mjs")).registerTasker(context) : undefined
    await context.tool.hook("execute.before", async (event) => {
      if (event.tool === "subagent") {
        if (context.model?.list) {
          const route = await routeSubagentLaunch(context, event, listModels, () => opencodeDefaultModel(envOptions))
          if (route?.downgraded)
            notify("Subagent effort", `${event.input.agent}: requested ${route.requested}, using ${route.variant ?? "default model settings"} (variant unavailable).`)
        }
        return
      }
      if (event.tool !== "execute" || !isFileEdit(event.tool, event.input)) return
      const session = await context.session.get({ sessionID: event.sessionID })
      if (session?.agent === "ask") throw new Error("Ask mode does not allow file edits.")
    })
    await context.session.hook("prompt", async (event) => {
      const session = await context.session.get({ sessionID: event.sessionID }).catch(() => undefined)
      const owner = session?.location?.directory ?? directory
      if (session && !session.parentID && event.sessionID && warmedSessions.get(event.sessionID) !== owner) {
        warmedSessions.set(event.sessionID, owner)
        warm(owner)
      }
      loopGuard.startTurn(event.sessionID, {
        child: Boolean(session?.parentID),
        continuation: typeof event.prompt?.text === "string" &&
          (isHarnessPrompt(event.sessionID, event.prompt.text) || event.prompt.text === EMPTY_RESPONSE_CONTINUATION),
        agent: event.agent ?? session?.agent
      })
      if (session?.parentID && !researchProfiles.includes(canonicalProfile(event.agent ?? session.agent)))
        await contextCache.share(session.parentID, event.sessionID).catch((error) => {
          process.stderr.write(`Harness context cache share failed: ${error.message}\n`)
        })
      await applyResearchPermissions(context, event.sessionID, event.agent, tasker?.reviewTool ? [tasker.reviewTool] : [])
    })
    const questionGuard = await registerQuestionGuard(context)
    const emptyResponseGuard = await registerEmptyResponseGuard(context, notify)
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
    const abort = new AbortController()
    const events = await context.event.subscribe({
      signal: abort.signal,
      types: [
        ...(refreshSubagentModels ? ["model.updated"] : []),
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
    const compactionMeta = (event) => ({
      id: event.id,
      created: Number.isFinite(event.created)
        ? event.created
        : event.data?.created,
      durable: event.durable ?? event.data?.durable
    })
    const compactionEventData = (event) => ({
      ...event.data,
      ...(Number.isFinite(event.created) ? { created: event.created } : {}),
      ...(event.durable ? { durable: event.durable } : {})
    })
    const consume = async () => {
      for await (const event of events) {
        if (event.type === "model.updated") {
          if (event.location?.directory === context.location?.directory)
            await refreshSubagentModels?.()
          continue
        }
        const compactionFinished =
          event.type === "session.compaction.ended" ||
          event.type === "session.compaction.failed"
        if (compactionFinished && (event.data.reason || event.data.inputID))
          loopGuard.finishCompaction(
            event.data.sessionID,
            event.type === "session.compaction.ended",
            compactionMeta(event)
          )
        if (event.type === "session.compaction.started")
          loopGuard.startCompaction(event.data.sessionID, compactionMeta(event))
        if (event.type === "session.execution.interrupted")
          loopGuard.finishCompaction(event.data.sessionID, false)
        if (event.type === "session.deleted")
          loopGuard.forgetSession(event.data.sessionID)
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
          compactionStarted(compactionEventData(event))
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
        if (compactionFinished) {
          const result =
            event.type === "session.compaction.ended"
              ? compactionEnded(compactionEventData(event))
              : compactionFailed(compactionEventData(event))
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
          warmedSessions.delete(event.data.sessionID)
          cancelCompactions(
            event.data.sessionID,
            "Session was deleted before compaction finished"
          )
          finishCompaction(event.data.sessionID)
          await context.storage.remove(verificationKey(event.data.sessionID)).catch(() => {})
          await context.storage.remove(inheritedPermissionKey(event.data.sessionID)).catch(() => {})
          await contextCache.forgetEmptySelection(event.data.sessionID).catch((error) => {
            process.stderr.write(`Harness context cache cleanup failed: ${error.message}\n`)
          })
          continue
        }
        if (event.type === "session.execution.interrupted") {
          interruptCompaction(event.data.sessionID)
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
          if (!source?.parentID || !researchProfiles.includes(canonicalProfile(source.agent)))
            scheduleSync(owner ?? directory)
          void observe(sessionID, owner ?? directory)?.then((warnings) => {
            if (warnings.some(warning =>
              warning.code === "long-session" && warning.sessionID === sessionID
            ))
              notify(
                "Длинная сессия",
                "Контекст сессии растёт; запустите /handoff вручную, когда закончите текущий шаг."
              )
          })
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
                sessionID,
                source,
                questionGuard,
                emptyResponseGuard,
                readContext: () => context.session.context({ sessionID }),
                 settle: settleTurn
              })
            else await settleTurn()
            try {
              await contextCache.prune()
            } catch (error) {
              process.stderr.write(
                `Harness context cache cleanup failed: ${error.message}\n`
              )
            }
            try {
              await pruneHarnessState()
            } catch (error) {
              process.stderr.write(
                `Harness state cleanup failed: ${error.message}\n`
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
      event.system = projectHarnessInstructions(event.system)
    })
    return async () => {
      abort.abort()
      await Promise.allSettled(pendingObservations.values())
    }
  }
}
