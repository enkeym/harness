import { createHash } from "node:crypto"
import { cachePolicy } from "./cache-policy.mjs"
import { readResultBlocks, readTexts, tokenSaveMetrics } from "./read-results.mjs"

export function deduplicateContext(messages, retainedCalls) {
  const held = new Map()
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "tool-result" || part.providerExecuted || !part.id)
          return part
        const blocks = readResultBlocks(part.result)
        if (!blocks.length) return part
        const text = blocks.join("\n")
        const indexedRead = part.name !== "read" && readTexts(text).length > 0
        const nativeRead = part.name === "read" && /^Read file .+, lines \d+-\d+\r?\n/.test(text)
        if (
          (!indexedRead && !nativeRead && part.name !== "skill") ||
          Buffer.byteLength(text) < cachePolicy.readResultMinBytes ||
          /full_result=|unchanged: true|\[Output truncated\./.test(text)
        )
          return part
        if (indexedRead) blocks[blocks.length - 1] = blocks.at(-1).replace(tokenSaveMetrics, "")
        const key = createHash("sha256")
          .update(
            JSON.stringify([part.namespace, part.name, blocks])
          )
          .digest("hex")
        const previous = held.get(key)
        if (!previous) {
          held.set(key, part.id)
          return part
        }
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
