import fs from "node:fs/promises"
import { cachePolicy } from "./cache-policy.mjs"
import {
  adoptPlan,
  briefDeliveredKey,
  briefKey,
  clearHarnessPrompt,
  continuationPrompt,
  markHarnessPrompt,
  planReference,
  setSteeringDelivery,
  readPlan,
  steeringKey
} from "./plan-store.mjs"
import handoffRpc from "./handoff-rpc.mjs"
import { currentInstruction } from "./task-checkpoint.mjs"
import {
  beginCompaction,
  cancelCompactions,
  compactSession,
  compactionErrorText,
  waitForCompaction,
  waitForIdleBeforeCompaction
} from "./session-compaction.mjs"

const active =
  (globalThis[Symbol.for("harness.handoff.active")] ??= new Map())

export const hasRawConfiguration = (text) =>
  /^\s*(?:export\s+)?[A-Z][A-Z0-9_]*\s*=\s*\S+/m.test(text)

const samePlan = (before, after, beforeText, afterText) =>
  Boolean(
    before &&
      after &&
      before.id === after.id &&
      before.file === after.file &&
      before.updatedAt === after.updatedAt &&
      beforeText === afterText &&
      !after.completedAt
  )

const retainsInstruction = (summary, recent, instruction) =>
  Boolean(instruction) && (
    (typeof summary === "string" &&
      summary.endsWith("\nNew user instruction: " + instruction)) ||
    (typeof recent === "string" && recent
      .split(/\n\n(?=\[(?:User|Assistant|Tool)\]: )/)
      .includes(`[User]: ${instruction}`))
  )

export async function registerHandoff(context, onTransfer, options = {}) {
  const waitMs = options.waitMs ?? cachePolicy.compactionWaitMs
  const rpc = await context.rpc.register(handoffRpc, {})
  const notify = (sessionID, status, message) =>
    rpc.events.emit("changed", { sessionID, status, message })
  const execute = async ({
    sessionID,
    prompt,
    transfer,
    isCurrent,
    kind = "handoff"
  }) => {
    const running = active.get(sessionID)
    if (running) {
      if (transfer) {
        await running.promise
        if (isCurrent && !await isCurrent()) return false
        return execute({
          sessionID,
          transfer,
          isCurrent,
          kind
        })
      }
      await notify(
        sessionID,
        "preparing",
        running.kind === "brief"
          ? "Продолжение уже выполняется в этой сессии."
          : "Очистка контекста уже выполняется в этой сессии."
      )
      return false
    }
    const completed = Promise.withResolvers()
    active.set(sessionID, { kind, promise: completed.promise })
    try {
      const shouldCompact = kind !== "brief"
      await notify(
        sessionID,
        "preparing",
        shouldCompact
          ? "Готовлю очистку контекста в текущей сессии: сохраняю план и доказательства."
          : "Готовлю продолжение в текущей сессии: сохраняю план и доказательства."
      )
      if (shouldCompact) await waitForIdleBeforeCompaction(context, sessionID)
      if (isCurrent && !await isCurrent()) return false
      const source = await context.session.get({ sessionID })
      const directory = source.location.directory
      const brief = await context.storage.get(briefKey(sessionID))
      if (!transfer && brief?.pending) {
        transfer = brief.pending
        isCurrent = async () =>
          (await context.storage.get(briefKey(sessionID)))?.pending?.id ===
          transfer.id
      }
      const plan = await readPlan(context, sessionID)
      let activePlan = plan?.completedAt ? null : plan
      const request = prompt?.text?.trim() ?? ""
      if (request) {
        if (!request.endsWith(".md")) throw new Error("Handoff expects an existing .md plan path")
        activePlan = await adoptPlan(context, {
          sessionID,
          directory,
          file: request,
          stage: activePlan?.stage
        })
        if (activePlan.completedAt) activePlan = null
      }
      if (transfer && (!activePlan || activePlan.id !== transfer.plan?.id))
        throw new Error("Brief transfer requires its active task plan")
      const planText = activePlan ? await fs.readFile(activePlan.file, "utf8") : ""
      const reference = activePlan ? planReference(activePlan, directory) : ""
      const manualResume = reference && !transfer
      const steeringBefore = manualResume
        ? await context.storage.get(steeringKey(sessionID))
        : undefined
      const instructionBefore = manualResume && plan?.id === activePlan.id
        ? await currentInstruction(context, sessionID, reference)
        : ""
      let result
      if (shouldCompact) {
        const operation = beginCompaction(sessionID, {
          planID: activePlan?.id,
          planPath: activePlan?.file,
          kind,
          reason: "manual"
        })
        try {
          await compactSession(context, sessionID, operation)
        } catch (error) {
          cancelCompactions(sessionID, error.message)
          await notify(sessionID, "error", error.message)
          throw error
        }
        result = await waitForCompaction(operation, waitMs)
        if (result.status !== "completed") {
          const message = compactionErrorText(result)
          await notify(sessionID, "error", message)
          throw new Error(message)
        }
      }
      if (isCurrent && !await isCurrent(shouldCompact ? { afterCompaction: true } : undefined))
        return false
      const currentSource = await context.session.get({ sessionID })
      if (currentSource.location?.directory !== directory) {
        await notify(
          sessionID,
          "error",
          "Session moved to another directory during compaction; no continuation was sent."
        )
        return false
      }
      const currentPlan = activePlan ? await readPlan(context, sessionID) : null
      const currentPlanText = currentPlan && !currentPlan.completedAt
        ? await fs.readFile(currentPlan.file, "utf8")
        : ""
      if (activePlan && !samePlan(activePlan, currentPlan, planText, currentPlanText)) {
        await notify(
          sessionID,
          "error",
          "Task plan changed or disappeared during compaction; the old step was not resumed."
        )
        return false
      }
      const steering = await context.storage.get(steeringKey(sessionID))
      const savedInstruction =
        steering?.pending &&
        (!steering.planID || steering.planID === activePlan?.id) &&
        typeof steering.text === "string" &&
        steering.text.trim()
          ? steering.text.trim()
          : ""
      const newSteering = savedInstruction &&
        (steering.at !== steeringBefore?.at || steering.text !== steeringBefore?.text)
      const instruction = transfer || newSteering || (savedInstruction && steering.retryDelivery)
        ? savedInstruction
        : instructionBefore
      let retained = !shouldCompact
      let referenceRetained = false
      const history = (shouldCompact
        ? activePlan && (instruction || !result.text?.includes?.(reference.split("\n")[0]))
        : Boolean(instruction))
        ? await context.session.context?.({ sessionID }).catch(() => undefined)
        : undefined
      if (shouldCompact) {
        const compacted = history?.findLast((message) =>
          message.type === "compaction" && message.status === "completed"
        )
        const summary = compacted?.summary ?? (typeof result.text === "string" ? result.text : "")
        const recent = compacted?.metadata?.recent
        retained = retainsInstruction(summary, recent, instruction)
        referenceRetained = reference && summary.split("\n").includes(reference.split("\n")[0])
      } else if (instruction) {
        const compactedIndex = history?.findLastIndex((message) =>
          message.type === "compaction" && message.status === "completed"
        ) ?? -1
        const compacted = history?.[compactedIndex]
        if (compacted && !history.slice(compactedIndex + 1).some((message) =>
          message.type === "user" && message.text?.trim() === instruction
        ))
          retained = retainsInstruction(compacted.summary, compacted.metadata?.recent, instruction)
      }
      const continuation = activePlan
        ? [
            referenceRetained ? continuationPrompt : reference,
            instruction && !retained ? `New user instruction: ${instruction}` : ""
          ]
            .filter(Boolean)
            .join("\n")
        : ""
      const pendingState = transfer
        ? (await context.storage.get(briefKey(sessionID)))?.pending
        : null
      if (transfer && pendingState?.id !== transfer.id) return false
      let delivered = false
      if (activePlan && continuation) {
        if (savedInstruction && instruction === savedInstruction)
          await setSteeringDelivery(context, sessionID, steering, false)
        markHarnessPrompt(sessionID, continuation)
        try {
          await context.session.prompt({
            sessionID,
            text: continuation,
            delivery: "steer"
          })
          delivered = true
        } finally {
          clearHarnessPrompt(sessionID, continuation)
        }
      }
      if (delivered && savedInstruction)
        await setSteeringDelivery(context, sessionID, steering, true)
      if (transfer) {
        if ((await context.storage.get(briefKey(sessionID)))?.pending?.id === transfer.id)
          await context.storage.set(briefKey(sessionID), {})
        await context.storage.set(briefDeliveredKey(sessionID), {
          transferID: transfer.id,
          planID: activePlan?.id,
          at: Date.now()
        })
      }
      await notify(
        sessionID,
        "ready",
        shouldCompact
          ? activePlan
            ? "Контекст очищен; план и кеш сохранены."
            : "Контекст очищен; открытого плана нет."
          : activePlan
            ? "Продолжение доставлено; план сохранён."
            : "Продолжение доставлено; открытого плана нет."
      )
      await onTransfer?.(sessionID)
      return true
    } catch (error) {
      await notify(
        sessionID,
        "error",
        error instanceof Error ? error.message : String(error)
      )
      throw error
    } finally {
      active.delete(sessionID)
      completed.resolve()
    }
  }
  await context.command.transform((editor) => {
    editor.add({
      name: "handoff",
      description:
        "Compact this session and resume the open task plan, if there is one",
      execute
    })
  })
  return execute
}
