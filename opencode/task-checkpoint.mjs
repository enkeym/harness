import { createHash } from "node:crypto"
import { constants } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { cachePolicy } from "./cache-policy.mjs"
import {
  acceptanceBlockerNotice, checkpointHeading, continuationPrompt, planPath, planReference, readPlan, remainingHeading, sameFileRevision, sectionContent, statOptions
} from "./plan-store.mjs"

const limit = (text, max) =>
  text.length > max ? `${text.slice(0, max)}…` : text

export function boundedCompactionSummary(summary, instruction = "") {
  const budget = cachePolicy.taskCheckpointChars
  const clip = (text, max) => max <= 0 ? "" : text.length > max ? `${text.slice(0, max - 1)}…` : text
  const suffix = instruction ? `\nNew user instruction: ${instruction}` : ""
  if (!suffix) return clip(summary, budget)
  const suffixLimit = Math.min(suffix.length, budget)
  const base = clip(summary, Math.max(0, budget - suffixLimit))
  const remaining = budget - base.length
  if (!remaining) return clip(suffix.trimStart(), budget)
  return base + clip(suffix, remaining)
}

export async function compactionContinuation(context, sessionID, cacheReference = "", history, plan) {
  if (plan === undefined) {
    try {
      plan = await readPlan(context, sessionID)
    } catch (error) {
      if (error.code !== "ERR_MISSING_PLAN") throw error
      plan = null
    }
  }
  if (!plan?.completedAt) return null
  const instruction = await currentInstruction(context, sessionID, "", history)
  return boundedCompactionSummary(
    "Previous plan is complete. Continue only the current user request.",
    instruction
  )
}

const checkpointLabel = "Harness plan checkpoint: "
const projectionHeader = "Current bound plan (verified for this request; follow newer user instructions):\n\n"
const projectionFooter = "\n\nEnd current bound plan."
const checkpointMarker = (sessionID, plan, location) =>
  `${checkpointLabel}${createHash("sha256").update(JSON.stringify([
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
  const budget = cachePolicy.taskCheckpointChars - projectionHeader.length - projectionFooter.length
  if (text.trim() && text.length <= budget) return projectionHeader + text + projectionFooter
  const continuation = sectionContent(text, "## Continuation", true)
  const acceptance = sectionContent(text, "## Acceptance", true)
  if (acceptance && ["Scope", "Constraints", "Checkpoint", "Next step"].every(label =>
    continuation.split("\n").some(line => line.startsWith(`${label}: `) && line.slice(label.length + 2).trim())
  )) {
    const excerpt = `## Continuation\n${continuation}\n\n## Acceptance\n${acceptance}`
    if (excerpt.length <= budget) return projectionHeader + excerpt + projectionFooter
  }
  let excerpt = ""
  for (const heading of [checkpointHeading, remainingHeading, "## Acceptance"]) {
    const body = sectionContent(text, heading, true)
    if (!body) continue
    const block = `${heading}\n\n${body}`
    const candidate = excerpt ? `${excerpt}\n\n${block}` : block
    if (candidate.length <= budget) excerpt = candidate
  }
  return excerpt ? projectionHeader + excerpt + projectionFooter : null
}

const isProjectionPart = part =>
  part?.type === "text" && typeof part.text === "string" &&
  part.text.startsWith(projectionHeader) && part.text.endsWith(projectionFooter)

export function clearTaskCheckpoint(messages = []) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role !== "user" || !Array.isArray(message.content)) continue
    const content = message.content.filter(part => !isProjectionPart(part))
    if (content.length === message.content.length) continue
    if (!content.length) messages.splice(index, 1)
    else message.content = content
  }
}

export async function projectTaskCheckpoint(context, event, plan, location, source) {
  if (location?.directory !== plan.root || context.location?.directory !== plan.root ||
      location.workspaceID || context.location.workspaceID || !context.permission?.assert ||
      typeof context.session.context !== "function" || !event.agent) return false
  const resource = planPath(plan).split(path.sep).join("/")
  if (resource.includes("\\") || process.platform !== "win32" && plan.file.includes("\\")) return false
  const messages = event.messages
  const targetIndex = messages?.length ? messages.length - 1 : -1
  const target = messages?.[targetIndex]
  if (target?.role !== "user" || !Array.isArray(target.content)) return false
  const marker = checkpointMarker(event.sessionID, plan, location)
  const candidates = messages.slice(0, targetIndex).flatMap((message, messageIndex) =>
    message.role === "user" && Array.isArray(message.content)
      ? message.content.flatMap((part, index) => part.type === "text" && part.text?.split("\n").includes(marker)
        ? [{ part, content: message.content, index, messageIndex }]
        : []) : [])
  if (!candidates.length) return false
  try {
    const history = await context.session.context({ sessionID: event.sessionID })
    const latest = history.findLast(message => message.type === "compaction")
    if (latest?.status !== "completed" || !latest.summary?.split("\n").includes(marker)) return false
    const candidate = candidates.findLast(({ part }) => part.text.includes(latest.summary))
    if (!candidate) return false
    const initial = source ?? await context.session.get({ sessionID: event.sessionID })
    if ((initial.subpath && initial.subpath !== ".") ||
        checkpointMarker(event.sessionID, plan, initial.location) !== marker) return false
    try {
      await context.permission.assert({ sessionID: event.sessionID, agent: event.agent, action: "read", resources: [resource], save: [resource] })
    } catch {
      return false
    }
    const [current, session] = await Promise.all([
      readPlan(context, event.sessionID),
      context.session.get({ sessionID: event.sessionID })
    ])
    if ((session.subpath && session.subpath !== ".") || current?.completedAt || current?.stage !== "implementation" ||
        checkpointMarker(event.sessionID, current, session.location) !== marker) return false
    const text = await boundedPlanText(current.file)
    const block = text === null ? null : continuationBlock(text)
    if (!block || candidate.content[candidate.index] !== candidate.part) return false
    if (event.messages !== messages || messages.length !== targetIndex + 1 ||
        messages[targetIndex] !== target || target.role !== "user" || !Array.isArray(target.content)) return false
    target.content.unshift({ type: "text", text: block })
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
  const cachedLines = String(cacheReference).split("\n")
  const cached = cachedLines
    .filter((line) =>
      line.startsWith("Cached context: ") ||
      line.startsWith("Cached ranges: ") ||
      line.startsWith("Use context_cache_restore ") ||
      line.startsWith("Verification evidence:"))
  const session = await context.session.get?.({ sessionID }).catch(() => undefined)
  const reference = planReference(plan, session?.location?.directory)
  const instruction = await currentInstruction(context, sessionID, reference, history)
  return {
    plan,
    instruction,
    summary: limit(
      [reference.split("\n")[0], checkpointMarker(sessionID, plan, session?.location),
         acceptanceBlockerNotice(plan) || "Harness continuation: continue the first unfinished step of the current bound plan.",
        ...cached].filter(Boolean).join("\n"),
      cachePolicy.taskCheckpointChars
    )
  }
}
