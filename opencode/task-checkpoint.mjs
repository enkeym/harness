import { createHash } from "node:crypto"
import { constants } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { cachePolicy } from "./cache-policy.mjs"
import { nativeCacheCompletion, recordedCacheCompletion } from "./read-results.mjs"
import {
  acceptanceBlockerNotice, continuationPrompt, planPath, planReference, readPlan, sameFileRevision, sectionContent, statOptions
} from "./plan-store.mjs"

const limit = (text, max) =>
  text.length > max ? `${text.slice(0, max)}…` : text

const checkpointMarker = (sessionID, plan, location) =>
  `Harness plan checkpoint: ${createHash("sha256").update(JSON.stringify([
    sessionID, plan.id, plan.file, location?.directory, location?.workspaceID
  ])).digest("hex")}`

async function boundedPlanText(file) {
  if (await fs.realpath(file) !== file) return null
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat(statOptions)
    if (!before.isFile() || before.size > BigInt(cachePolicy.taskSourceBytes)) return null
    const buffer = Buffer.alloc(Number(before.size))
    for (let offset = 0; offset < buffer.length;) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) return null
      offset += bytesRead
    }
    if (await fs.realpath(file) !== file || !sameFileRevision(before, await fs.stat(file, statOptions))) return null
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer)
  } finally {
    await handle.close()
  }
}

function continuationBlock(text) {
  const header = "Current bound plan (verified for this request; follow newer user instructions):\n\n"
  const footer = "\n\nEnd current bound plan."
  const budget = cachePolicy.taskCheckpointChars - header.length - footer.length
  if (text.trim() && text.length <= budget) return header + text + footer
  const continuation = sectionContent(text, "## Continuation", true)
  const acceptance = sectionContent(text, "## Acceptance", true)
  if (!acceptance || !["Scope", "Constraints", "Checkpoint", "Next step"].every(label =>
    continuation.split("\n").some(line => line.startsWith(`${label}: `) && line.slice(label.length + 2).trim())
  )) return null
  const excerpt = `## Continuation\n${continuation}\n\n## Acceptance\n${acceptance}`
  return excerpt.length <= budget ? header + excerpt + footer : null
}

const projectedPlanParts = new WeakMap()

export async function projectTaskCheckpoint(context, event, plan, location, source) {
  for (const message of event.messages ?? []) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      const previous = projectedPlanParts.get(part)
      if (!previous) continue
      if (typeof part.text === "string")
        part.text = part.text.replace(previous.projection, () => previous.summary)
      projectedPlanParts.delete(part)
    }
  }
  if (location?.directory !== plan.root || context.location?.directory !== plan.root ||
      location.workspaceID || context.location.workspaceID || !context.permission?.assert ||
      typeof context.session.context !== "function" || !event.agent) return false
  const resource = planPath(plan).split(path.sep).join("/")
  if (resource.includes("\\") || process.platform !== "win32" && plan.file.includes("\\")) return false
  const marker = checkpointMarker(event.sessionID, plan, location)
  const candidates = event.messages?.flatMap(message => message.role === "user" && Array.isArray(message.content)
    ? message.content.filter(part => part.type === "text" && part.text?.includes(marker) && part.text.split("\n").includes(marker)) : [])
  if (!candidates?.length) return false
  try {
    const history = await context.session.context({ sessionID: event.sessionID })
    const latest = history.findLast(message => message.type === "compaction")
    if (latest?.status !== "completed" || !latest.summary?.split("\n").includes(marker)) return false
    const candidate = candidates.findLast(part => part.text.includes(latest.summary))
    if (!candidate) return false
    const initial = source ?? await context.session.get({ sessionID: event.sessionID })
    if ((initial.subpath && initial.subpath !== ".") ||
        checkpointMarker(event.sessionID, plan, initial.location) !== marker) return false
    await context.permission.assert({ sessionID: event.sessionID, agent: event.agent, action: "read", resources: [resource], save: [resource] })
    const [current, session] = await Promise.all([
      readPlan(context, event.sessionID),
      context.session.get({ sessionID: event.sessionID })
    ])
    if ((session.subpath && session.subpath !== ".") || current?.completedAt || current?.stage !== "implementation" ||
        checkpointMarker(event.sessionID, current, session.location) !== marker) return false
    const text = await boundedPlanText(current.file)
    const block = text === null ? null : continuationBlock(text)
    if (!block) return false
    const projection = `${latest.summary}\n\n${block}`
    if (!candidate.text.includes(projection)) {
      candidate.text = candidate.text.replace(latest.summary, () => projection)
      projectedPlanParts.set(candidate, { projection, summary: latest.summary })
    }
    return true
  } catch {
    return false
  }
}

export async function currentInstruction(context, sessionID, reference, messages) {
  const history = messages ?? await context.session.context?.({ sessionID }) ?? []
  const prompt = history.findLastIndex((message) => message.type === "user")
  const instruction = history[prompt]?.text?.trim()
  if (!instruction) return ""
  const idle = history.findLastIndex((message) => message.type === "idle")
  if (idle > prompt) return ""
  for (const prefix of [reference, continuationPrompt]) {
    if (instruction === prefix) return ""
    const marker = prefix + "\nNew user instruction: "
    if (instruction.startsWith(marker)) return instruction.slice(marker.length)
  }
  return instruction
}

export async function taskCheckpoint(context, sessionID, cacheReference = "", history) {
  let plan
  try {
    plan = await readPlan(context, sessionID)
  } catch (error) {
    if (error.code !== "ERR_MISSING_PLAN") throw error
    return null
  }
  if (!plan || plan.completedAt || plan.stage !== "implementation") return null
  const cached = String(cacheReference)
    .split("\n")
    .find((line) => line.startsWith("Cached context: "))
  const session = await context.session.get?.({ sessionID }).catch(() => undefined)
  const reference = planReference(plan, session?.location?.directory)
  const instruction = await currentInstruction(context, sessionID, reference, history)
  return {
    plan,
    instruction,
    summary: limit(
      [reference.split("\n")[0], checkpointMarker(sessionID, plan, session?.location),
         acceptanceBlockerNotice(plan) || "Harness continuation: continue the first unfinished step of the current bound plan.",
        cached].filter(Boolean).join("\n"),
      cachePolicy.taskCheckpointChars
    )
  }
}

export function completedTaskBoundary(plan, messages, minimumTokens, completion) {
  if (!plan?.completedAt || plan.cancelledAt || !Array.isArray(messages)) return null
  const idle = messages.at(-1)
  const final = messages.at(-2)
  if (idle?.type !== "idle" || idle.outcome !== "succeeded" ||
      final?.type !== "assistant" || final.error || final.finish !== "stop" ||
      !final.id || !final.content?.some(part => part.type === "text" && part.text?.trim()))
    return null
  const start = messages.findLastIndex((message, index) =>
    index < messages.length - 2 && ["user", "idle", "synthetic", "compaction"].includes(message.type)
  )
  const began = messages[start]?.time?.created
  if (!Number.isFinite(began) || began > plan.completedAt ||
      !Number.isFinite(final.time?.created) || final.time.created < plan.completedAt)
    return null
  const recorded = recordedCacheCompletion(completion, plan)
  const receipt = recorded && !recorded.cancelled && recorded.at >= began && recorded.at <= final.time.created ||
    messages.slice(start + 1, -2).some(message =>
    message.content?.some(part => {
      const completed = nativeCacheCompletion(part)
      return completed?.planID === plan.id && !completed.cancelled
    })
  )
  const size = message => {
    const input = message.tokens?.input
    const cached = message.tokens?.cache?.read
    return [input, cached].every(value => Number.isFinite(value) && value >= 0) ? input + cached : null
  }
  const epoch = messages.findLastIndex(message => message.type === "compaction" && message.status === "completed")
  const baseline = messages.slice(epoch + 1, -2).find(message =>
    message.type === "assistant" && message.model?.id && final.model?.id &&
    JSON.stringify(message.model) === JSON.stringify(final.model) && message.agent === final.agent && size(message) !== null)
  if (!receipt || !baseline || size(final) === null || size(final) - size(baseline) < minimumTokens) return null
  return final.id
}
