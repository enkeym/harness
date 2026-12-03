import fs from "node:fs/promises"
import { readHandoffPrompt } from "../ai-hooks/bin/context-policy.mjs"
import { cachePolicy } from "./cache-policy.mjs"
import {
  acknowledgeSteering,
  adoptPlan,
  briefDeliveredKey,
  briefKey,
  clearHarnessPrompt,
  ensurePlan,
  markHarnessPrompt,
  planReference,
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
  waitForCompaction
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
    continueAfterCompaction = true,
    onConfirmed,
    kind = "handoff"
  }) => {
    if (active.has(sessionID)) {
      if (transfer) {
        await active.get(sessionID)
        if (isCurrent && !await isCurrent()) return false
        return execute({
          sessionID,
          transfer,
          isCurrent,
          continueAfterCompaction,
          onConfirmed,
          kind
        })
      }
      await notify(
        sessionID,
        "preparing",
        "Очистка контекста уже выполняется в этой сессии."
      )
      return false
    }
    const completed = Promise.withResolvers()
    active.set(sessionID, completed.promise)
    try {
      await notify(
        sessionID,
        "preparing",
        "Готовлю очистку контекста в текущей сессии: сохраняю план и доказательства."
      )
      await context.session.wait({ sessionID })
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
      const closedPlan = Boolean(plan?.completedAt)
      const stage = activePlan?.stage ?? transfer?.brief?.stage ?? "handoff"
      const request = prompt?.text?.trim() ?? ""
      const explicit = /^[^\s]+\.md$/.test(request) ? request : null
      if (explicit) {
        activePlan = await adoptPlan(context, {
          sessionID,
          directory,
          file: explicit,
          stage
        })
      }
      if (!activePlan && !closedPlan) {
        const text = transfer?.summary !== undefined
          ? transfer.summary
          : (await context.session.generate({ sessionID, prompt: readHandoffPrompt() })).text
        if (!text.trim()) throw new Error("Empty Handoff; transfer stopped")
        if (
          text.length > cachePolicy.taskCheckpointChars ||
          hasRawConfiguration(text)
        )
          throw new Error(
            "Handoff contains oversized or raw configuration content; shorten the Handoff and retry"
          )
        activePlan = await ensurePlan(context, {
          sessionID,
          directory,
          objective: text,
          stage
        })
      }
      const planText = activePlan ? await fs.readFile(activePlan.file, "utf8") : ""
      const reference = activePlan ? planReference(activePlan, directory) : ""
      const manualResume = reference && continueAfterCompaction && !transfer
      const steeringBefore = manualResume
        ? await context.storage.get(steeringKey(sessionID))
        : undefined
      const instructionBefore = manualResume && plan?.id === activePlan.id
        ? await currentInstruction(context, sessionID, reference)
        : ""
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
      const result = await waitForCompaction(operation, waitMs)
      if (result.status !== "completed") {
        const message = compactionErrorText(result)
        await notify(sessionID, "error", message)
        throw new Error(message)
      }
      if (isCurrent && !await isCurrent()) return false
      const currentSource = await context.session.get({ sessionID })
      if (currentSource.location?.directory !== directory) {
        await notify(
          sessionID,
          "error",
          "Session moved to another directory during compaction; no continuation was sent."
        )
        return false
      }
      const currentPlan = await readPlan(context, sessionID)
      const currentPlanText = currentPlan
        ? await fs.readFile(currentPlan.file, "utf8")
        : ""
      if (
        activePlan &&
        (!currentPlan || !samePlan(activePlan, currentPlan, planText, currentPlanText))
      ) {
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
      const instruction = transfer || newSteering ? savedInstruction : instructionBefore
      const history = instruction && continueAfterCompaction && activePlan
        ? await context.session.context?.({ sessionID }).catch(() => undefined)
        : undefined
      const recent = history?.findLast((message) =>
        message.type === "compaction" && message.status === "completed"
      )?.metadata?.recent
      const retained = typeof recent === "string" && recent
        .split(/\n\n(?=\[(?:User|Assistant|Tool)\]: )/)
        .includes(`[User]: ${instruction}`)
      const continuation = activePlan
        ? [
            reference,
            instruction && !retained ? `New user instruction: ${instruction}` : ""
          ]
            .filter(Boolean)
            .join("\n")
        : ""
      const pendingState = transfer
        ? (await context.storage.get(briefKey(sessionID)))?.pending
        : null
      if (transfer && pendingState?.id !== transfer.id) return false
      const rest = transfer
        ? (() => {
            const { pending, submitted, ...value } = pendingState
            return value
          })()
        : null
      let delivered = false
      if (continueAfterCompaction && activePlan && continuation) {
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
        await acknowledgeSteering(context, sessionID, steering)
      if (transfer) {
        if (rest)
          await context.storage.set(briefKey(sessionID), {
            ...rest,
            ...(transfer.brief ?? {})
          })
        await context.storage.set(briefDeliveredKey(sessionID), {
          transferID: transfer.id,
          planID: activePlan?.id,
          at: Date.now()
        })
      }
      if (onConfirmed) await onConfirmed()
      await notify(
        sessionID,
        "ready",
        activePlan
          ? "Контекст очищен; план и кеш сохранены."
          : "Контекст очищен; задача закрыта, продолжение не требуется."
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
        "Compact this session and continue from the managed task plan",
      execute
    })
  })
  return execute
}
