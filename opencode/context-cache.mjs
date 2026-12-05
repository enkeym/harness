import { createHash } from "node:crypto"
import { isFileEdit } from "./brief-edits.mjs"
import { cachePolicy } from "./cache-policy.mjs"
import { readResultBlocks, readTexts, tokenSaveMetrics, tokenSaveReadRange } from "./read-results.mjs"

const incompleteRead = /full_result=|unchanged: true|\[Output truncated\./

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

export function deduplicateContext(messages, retainedCalls) {
  const held = new Map()
  const edits = new Set()
  let readEpoch = 0
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type === "tool-call" && isFileEdit(part.name, part.input)) {
          if (part.id) edits.add(part.id)
          readEpoch++
          return part
        }
        if (part.type !== "tool-result" || part.providerExecuted || !part.id)
          return part
        if (edits.has(part.id)) {
          readEpoch++
          return part
        }
        const blocks = readResultBlocks(part.result)
        if (!blocks.length) return part
        const text = blocks.join("\n")
        if (incompleteRead.test(text)) return part

        const earlierCall = (value) => {
          const epoch = part.name === "skill" ? 0 : readEpoch
          const key = createHash("sha256")
            .update(JSON.stringify([part.namespace, part.name, epoch, value]))
            .digest("hex")
          const previous = held.get(key)
          if (!previous) held.set(key, part.id)
          return previous === part.id ? undefined : previous
        }
        const batch = projectReadBatch(part, blocks, earlierCall)
        if (batch) return batch

        const indexedRead = part.name !== "read" && readTexts(text).length > 0
        const nativeRead = part.name === "read" && /^Read file .+, lines \d+-\d+\r?\n/.test(text)
        if (
          (!indexedRead && !nativeRead && part.name !== "skill") ||
          Buffer.byteLength(text) < cachePolicy.readResultMinBytes
        )
          return part
        if (indexedRead) blocks[blocks.length - 1] = blocks.at(-1).replace(tokenSaveMetrics, "")
        const previous = earlierCall(blocks)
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
