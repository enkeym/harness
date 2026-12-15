import { createHash } from "node:crypto"
import { isFileEdit } from "./brief-edits.mjs"
import { cachePolicy } from "./cache-policy.mjs"
import { instructionPath, managedSkillVersion, skillBodyDigest } from "./instructions.mjs"
import { cacheCompletion, isIndexedReadTool, isIndexedResearchTool, researchEvidence, readResultBlocks, readTexts, tokenSaveMetrics, tokenSaveReadRange } from "./read-results.mjs"

const incompleteRead = /full_result=|unchanged: true|\[Output truncated\./
const retainedSkillReference = /\[harness: current skill instructions retained in tool call ([^;\]\r\n]+); use that version\.\]/g
const staleSkillReference = "[harness: retained skill instructions are no longer in context; reload the current skill if relevant.]"

function sanitizeSkillReferences(result, callIds) {
  if (!result || typeof result !== "object") return result
  const replace = text => text.replace(retainedSkillReference, (match, id) =>
    callIds.has(id) ? match : staleSkillReference)
  if (result.type === "text" && typeof result.value === "string") {
    const value = replace(result.value)
    return value === result.value ? result : { ...result, value }
  }
  if (result.type === "content" && Array.isArray(result.value)) {
    let changed = false
    const value = result.value.map(item => {
      if (item?.type !== "text" || typeof item.text !== "string") return item
      const text = replace(item.text)
      if (text === item.text) return item
      changed = true
      return { ...item, text }
    })
    return changed ? { ...result, value } : result
  }
  return result
}

function projectReadBatch(part, blocks, earlierCall) {
  const [text] = blocks
  if (part.name !== "execute" || blocks.length !== 1 || !text.trimStart().startsWith("["))
    return null

  let batch
  try {
    batch = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(batch)) return null

  let changed = false
  const projected = batch.map((item) => {
    const fulfilled = item?.status === "fulfilled"
    const value = fulfilled ? item.value : item
    if (typeof value !== "string" || incompleteRead.test(value) ||
        Buffer.byteLength(value) < cachePolicy.readResultMinBytes) return item
    const range = tokenSaveReadRange({ type: "text", value })
    if (!range?.observed.length) return item
    const previous = earlierCall([value.replace(tokenSaveMetrics, "")])
    if (!previous) return item

    changed = true
    const lines = range.start === range.end ? `line ${range.start}` : `lines ${range.start}–${range.end}`
    const reference = `[harness: ${range.file}, ${lines}, retained in tool call ${previous}; reuse that complete text.]`
    return fulfilled ? { ...item, value: reference } : reference
  })
  if (!changed) return null

  const value = JSON.stringify(projected)
  const result = part.result.type === "text"
    ? { ...part.result, value }
    : {
        ...part.result,
        value: [{ ...part.result.value[0], text: value }]
      }
  return { ...part, result }
}

function skillIdentity(part, call) {
  if (part.name !== "skill" || call?.name !== "skill" ||
      part.namespace !== call.namespace) return null
  const blocks = readResultBlocks(part.result)
  if (blocks.length !== 1 || incompleteRead.test(blocks[0])) return null
  const text = blocks[0].trim().replace(/\n\nHarness repeat guard: this exact skill call already ran as tool call [^\r\n]+\. Use the current result\. Reuse earlier findings only where the evidence still matches\.$/, "")
  const name = /^<skill_content name="([^"\r\n]+)">\r?\n/.exec(text)?.[1]
  if (!name || name !== (call.input?.id ?? call.input?.name) ||
      !text.endsWith("</skill_content>")) return null
  const bases = [...text.matchAll(/^Base directory for this skill: ([^\r\n]+)$/gm)]
  if (bases.length !== 1) return null
  const base = instructionPath(bases[0][1].trim())
  if (!base) return null
  const header = `# Skill: ${name}\n\n`
  const body = text.replace(/\r\n/g, "\n").split("\n").slice(1).join("\n")
  const boundary = body.indexOf("\n\nBase directory for this skill: ")
  return { key: JSON.stringify([part.namespace, name, base]), name, base, text,
    digest: body.startsWith(header) && boundary >= header.length ? skillBodyDigest(body.slice(header.length, boundary)) : null }
}

function skillProjection(messages, versions, completionCall) {
  const calls = new Map()
  const results = []
  const lastUser = messages.findLastIndex(message => message.role === "user")
  let closed = -1
  for (const [index, message] of messages.entries()) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (message.role === "assistant" && part.type === "tool-call" && part.id &&
          (part.name === "skill" || part.name === "context_cache" ||
            (part.name === "execute" && part.id === completionCall)))
        calls.set(part.id, part)
      if (message.role !== "tool" || part.type !== "tool-result" ||
          part.providerExecuted || !part.id) continue
      const call = calls.get(part.id)
      if (index < lastUser && ((call?.name === "context_cache" &&
          part.name === "context_cache" && cacheCompletion(call.input, part.result)) ||
          (part.id === completionCall && call?.name === "execute" && part.name === "execute")))
        closed = index
      const skill = skillIdentity(part, call)
      if (skill) results.push({ index, part, ...skill })
    }
  }
  const current = new Map()
  for (const item of results) {
    if (item.index <= closed) continue
    const digest = item.digest && managedSkillVersion(item.name, item.base, versions)
    if (digest && digest !== item.digest) continue
    const previous = current.get(item.key)
    if (!previous || previous.text !== item.text) current.set(item.key, item)
  }
  const projected = new Map()
  for (const item of results) {
    const retained = current.get(item.key)
    if (retained?.part.id === item.part.id) {
      projected.set(item.part, null)
      continue
    }
    projected.set(item.part, retained
      ? { callID: retained.part.id, text: "[harness: current skill instructions retained in tool call " + retained.part.id + "; use that version.]" }
      : { text: item.index <= closed
          ? "[harness: skill belongs to a completed task; load the current skill only if this request needs it.]"
          : "[harness: managed skill has changed; reload its current text if relevant.]" })
  }
  return projected
}

export function deduplicateContext(messages, retainedCalls, versions = new Map(), completionCall) {
  const skills = skillProjection(messages, versions, completionCall)
  const callIds = new Set()
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type === "tool-call" && part.id) callIds.add(part.id)
    }
  }
  const held = new Map()
  const edits = new Set()
  const calls = new Map()
  let readEpoch = 0
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type === "tool-call" && part.id) calls.set(part.id, part)
        if (part.type === "tool-call" && isFileEdit(part.name, part.input)) {
          if (part.id) edits.add(part.id)
          readEpoch++
          return part
        }
        if (part.type !== "tool-result" || part.providerExecuted || !part.id)
          return part
        const sanitized = sanitizeSkillReferences(part.result, callIds)
        if (sanitized !== part.result) part = { ...part, result: sanitized }
        if (skills.has(part)) {
          const selected = skills.get(part)
          if (!selected) return part
          if (selected.callID) retainedCalls?.set(part.id, selected.callID)
          return { ...part, result: { type: "text", value: selected.text } }
        }
        if (edits.has(part.id)) {
          readEpoch++
          return part
        }
        if (part.name !== "read" && part.name !== "skill" && part.name !== "execute" &&
            !isIndexedReadTool(part.name)) return part
        const blocks = readResultBlocks(part.result)
        if (!blocks.length) return part
        const text = blocks.join("\n")
        if (incompleteRead.test(text) ||
            (part.name !== "skill" && Buffer.byteLength(text) < cachePolicy.readResultMinBytes)) return part

        const call = calls.get(part.id)
        const earlierCall = (value) => {
          const epoch = part.name === "skill" ? 0 : readEpoch
          const scope = part.name === "execute" ? call?.input : undefined
          const key = createHash("sha256")
            .update(JSON.stringify([part.namespace, part.name, epoch, scope, value]))
            .digest("hex")
          const previous = held.get(key)
          if (!previous) held.set(key, part.id)
          return previous === part.id ? undefined : previous
        }
        const batch = projectReadBatch(part, blocks, earlierCall)
        if (batch) return batch

        const indexedRead = part.name !== "read" && readTexts(text).length > 0
        const indexedResearch = isIndexedResearchTool(part.name) && call?.name === part.name && call.namespace === part.namespace
        const nativeRead = part.name === "read" && /^Read file .+, lines \d+-\d+\r?\n/.test(text)
        if (!indexedRead && !indexedResearch && !nativeRead && part.name !== "skill") return part
        if (indexedRead) blocks[blocks.length - 1] = blocks.at(-1).replace(tokenSaveMetrics, "")
        const evidence = indexedResearch ? researchEvidence(part.result) : blocks
        if (!evidence) return part
        const previous = earlierCall(indexedResearch ? [call.input, evidence] : evidence)
        if (!previous) return part
        retainedCalls?.set(part.id, previous)
        return {
          ...part,
          result: {
            type: "text",
            value: `[harness: identical read result retained in tool call ${previous} in this request; use that complete text.]`
          }
        }
      })
    }
  })
}
