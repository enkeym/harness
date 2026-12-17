import path from "node:path"
import { hash } from "./state.mjs"
import { legacyCriterionKey } from "../opencode/plan-store.mjs"
import { nativeReadContinuation, researchEvidence, tokenSaveReadRange } from "../opencode/read-results.mjs"

const lineLimitBytes = 1024 * 1024
const observationLimit = 256
const observationDigest = /^[a-f0-9]{64}$/

export function progressForSession(value, sessionID) {
  if (value?.sessionID !== sessionID) return
  const valid = items => Array.isArray(items) && items.length <= observationLimit &&
    items.every(item => typeof item === "string" && observationDigest.test(item))
  if (valid(value.research) && valid(value.criteria)) return { research: value.research, criteria: value.criteria }
}

function observeLine(line, sessionID, root, research, criteria) {
  let event
  try { event = JSON.parse(line.toString("utf8")) } catch { return }
  const part = event?.part
  const state = part?.state
  if (event?.type !== "tool_use" || event.sessionID !== sessionID || part?.sessionID !== sessionID ||
      part.type !== "tool" || state?.status !== "completed" || state.isError || typeof part.id !== "string") return

  const metadata = state.metadata?.metadata
  if (metadata?.truncated) return
  if (part.tool === "read" || part.tool === "tokensave_tokensave_read") {
    if (research.size >= observationLimit) return
    const result = Array.isArray(state.metadata?.content)
      ? { type: "content", value: state.metadata.content } : { type: "text", value: state.output }
    if (!researchEvidence(result)) return
    const range = part.tool === "read" ? nativeReadContinuation(result, true) : tokenSaveReadRange(result)
    if (!range?.observed?.length) return
    const file = path.relative(root, path.resolve(root, range.file))
    if (!file || file === ".." || file.startsWith("../") || path.isAbsolute(file) || file.startsWith(".opencode/plans/")) return
    research.add(hash([file, range.start, range.observed]))
  } else if (part.tool === "context_cache" && state.input?.action === "verify") {
    let statuses
    try { statuses = JSON.parse(state.output) } catch { return }
    if (!Array.isArray(statuses) || statuses.length !== 1) return
    const { id, text, criterionKey, status, evidence } = statuses[0] ?? {}
    if (typeof id !== "string" || !/^AC-[0-9]{2,}$/.test(id) || typeof text !== "string" ||
        typeof state.input.criterion !== "string" || state.input.criterion.toUpperCase() !== id) return
    const key = hash(typeof criterionKey === "string" ? criterionKey : legacyCriterionKey(text))
    if (status !== "VERIFIED" || evidence?.sessionID !== sessionID || evidence.outcome !== "passed" ||
        !["command", "browser"].includes(evidence.kind))
      criteria.delete(key)
    else if (criteria.size < observationLimit) criteria.add(key)
  }
}

export async function observeBuildProgress(chunks, sessionID, root) {
  const research = new Set(), criteria = new Set()
  const line = Buffer.allocUnsafe(lineLimitBytes)
  let length = 0
  for await (const chunk of chunks) {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      if (length + end - start <= line.length) chunk.copy(line, length, start, end)
      length = Math.min(line.length + 1, length + end - start)
      if (newline === -1) break
      if (length <= line.length) observeLine(line.subarray(0, length), sessionID, root, research, criteria)
      length = 0
      start = newline + 1
    }
  }
  if (length && length <= line.length) observeLine(line.subarray(0, length), sessionID, root, research, criteria)
  return { sessionID, research: [...research], criteria: [...criteria] }
}
