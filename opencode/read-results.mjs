import { artifactMarker } from "../ai-hooks/bin/context-state.mjs"
import { objectLiteralAfter, objectProperties, stringValueAt } from "./code-arguments.mjs"

export const repeatNoticePrefix = "Harness repeat guard: this exact "

const tokenSaveHeader = /^file: (.+)\r?\nmode: (?:full|lines)\r?\ndigest: [a-f0-9]{64}\r?\n(?:token_count: \d+\r?\n)?/
const tokenSaveVersion = /^⚠️ tokensave v\S+ is installed, but v\S+ is available\. Run `tokensave upgrade` to update\.\r?\n/u
export const tokenSaveMetrics = /\n\ntokensave_metrics: [^\n]*\n?$/
const unchangedRead = /^file: .+\r?\n(?:unchanged: true\r?\nmode: (?:full|lines|map|signatures)\r?\ndigest: [a-f0-9]{64}(?:\r?\n|$)|mode: (?:full|lines|map|signatures)\r?\ndigest: [a-f0-9]{64}\r?\n(?:\r?\n)?unchanged: true(?:\r?\n|$))/
const tokenSaveMode = /^(?:full|lines|map|signatures)$/
const tokenSaveDigest = /^[a-f0-9]{64}$/

function tokenSaveReadMetadata(value) {
  return value !== null && typeof value === "object" &&
    typeof value.file === "string" && value.file.length > 0 &&
    !/[\r\n]/.test(value.file) &&
    tokenSaveMode.test(value.mode) && tokenSaveDigest.test(value.digest)
}

export function readResultBlocks(result) {
  const { type, value } = result ?? {}
  if (type === "text" && typeof value === "string") return [value]
  if (type !== "content" || !Array.isArray(value) ||
      !value.every((item) => item?.type === "text" && typeof item.text === "string"))
    return []
  const blocks = value.map((item) => item.text)
  if (blocks.length > 1 && blocks.at(-1).startsWith(repeatNoticePrefix))
    blocks.pop()
  return blocks
}

export function isUnchangedRead(result) {
  return readResultBlocks(result).some((text) => {
    const body = text.replace(tokenSaveVersion, "")
    if (unchangedRead.test(body)) return true
    if (!/^\s*\{/.test(body)) return false
    try {
      const read = JSON.parse(body.replace(tokenSaveMetrics, ""))
      return tokenSaveReadMetadata(read) && read.unchanged === true
    } catch {
      return false
    }
  })
}

export function readTexts(value, depth = 0) {
  if (depth > 10 || value == null) return []
  if (typeof value === "string") {
    value = value.replace(tokenSaveVersion, "")
    if (unchangedRead.test(value)) return []
    if (
      /^file: .+\nmode: (?:full|lines|map|signatures)\ndigest: [a-f0-9]{64}\n/.test(value) &&
      (value.match(/^file: /gm)?.length ?? 0) === 1
    ) {
      if (
        /^file: .+\nmode: full\n/.test(value) &&
        !tokenSaveMetrics.test(value)
      )
        return []
      return [value]
    }
    if (/^\s*[{[]/.test(value)) {
      try {
        return readTexts(JSON.parse(value.replace(tokenSaveMetrics, "")), depth + 1)
      } catch {
        return []
      }
    }
    return []
  }
  if (
    tokenSaveReadMetadata(value) &&
    typeof value.body === "string" &&
    !value.unchanged &&
    !value.full_result
  )
    return [`file: ${value.file}\nmode: ${value.mode}\ndigest: ${value.digest}\n\n${value.body}`]
  if (typeof value === "object" && "file" in value && "mode" in value) return []
  return typeof value === "object"
    ? Object.values(value).flatMap(part => readTexts(part, depth + 1))
    : []
}

export function nativeReadContinuation(result, includeComplete = false) {
  const text = readResultBlocks(result).join("")
  const header = /^Read file (.+), lines (\d+)-(\d+)\r?\n/.exec(text)
  const artifact = artifactMarker.exec(text)
  const preview = text.slice(0, artifact?.index)
  const nativeLimit = /\r?\n\[Output truncated\. Continue reading with offset: (\d+)\]\s*$/.exec(preview)
  if (!header || (!includeComplete && !artifact && !nativeLimit)) return null

  const start = Number(header[2])
  const end = Number(header[3])
  const declaredTruncated = Boolean(artifact || nativeLimit)
  const resume = nativeLimit ? Number(nativeLimit[1]) : end + 1
  if (![start, end, resume].every(Number.isSafeInteger) || start < 1 || end < start || resume < start) return null
  const body = preview.slice(header[0].length, nativeLimit?.index)
  const lines = body.split(/\r?\n/)
  if (artifact && !nativeLimit) lines.pop()
  const observed = []
  let next = start
  for (const line of lines) {
    const prefix = `${next}:`
    if (next >= resume || !line.startsWith(prefix)) break
    observed.push(line.slice(prefix.length).replace(/^ /, ""))
    next++
  }
  if (!observed.length && !declaredTruncated) return null
  const truncated = declaredTruncated || next <= end
  return {
    file: header[1], start, end: next - 1, observed,
    ...(truncated && { next, hasArtifact: Boolean(artifact) })
  }
}

export function tokenSaveReadRange(result) {
  const joined = readResultBlocks(result).join("").replace(tokenSaveVersion, "")
  const bounded = artifactMarker.test(joined) && tokenSaveHeader.test(joined)
  const texts = bounded ? [joined] : readTexts(result?.value)
  for (const text of texts) {
    const header = tokenSaveHeader.exec(text)
    if (!header) continue
    const artifact = artifactMarker.exec(text)
    const rows = text.slice(header[0].length, artifact?.index).replace(/^\r?\n/, "").split(/\r?\n/)
    const start = Number(/^[ \t]*(\d+)\t/.exec(rows[0])?.[1])
    if (!Number.isSafeInteger(start) || start < 1) {
      if (artifact) return { file: header[1], observed: [], hasArtifact: true }
      continue
    }
    if (artifact) rows.pop()
    const observed = []
    let next = start
    for (const row of rows) {
      const entry = /^[ \t]*(\d+)\t(.*)$/.exec(row)
      if (Number(entry?.[1]) !== next) break
      observed.push(entry[2])
      next++
    }
    return { file: header[1], start, end: next - 1, observed, ...(artifact && { next, hasArtifact: true }) }
  }
  return null
}

export function executeTokenSaveReadInput(code) {
  if (typeof code !== "string") return null
  const calls = [...code.matchAll(/\btokensave_read\s*\(/g)]
  if (calls.length !== 1) return null
  const object = objectLiteralAfter(code, calls[0].index + calls[0][0].length)
  const properties = object && objectProperties(object)
  if (!properties) return null
  const input = {}
  for (const key of properties.keys()) {
    if (/branch|revision|snapshot|commit|ref/i.test(key)) return null
    if (key !== "graph_root" && key !== "project_root") continue
    const value = stringValueAt(properties.get(key), 0)
    if (value === null) return null
    input[key] = value
  }
  return input
}

export function cacheCompletion(input, result) {
  if (input?.action !== "complete") return null
  const text = readResultBlocks(result).join("\n").trim()
  const match = /^(?:Context cache cleared\.|No context cache file was removed\.)(?: Plan marked (complete|cancelled): ([^\r\n]+?)\.)? Other tasks and plan files were preserved\.$/.exec(text)
  return match ? { planID: match[2] ?? null, cancelled: match[1] === "cancelled" || input.cancelled === true } : null
}

export function nativeCacheCompletion(part) {
  if (part?.type !== "tool" || part.name !== "context_cache" ||
      part.state?.status !== "completed" || part.state.isError) return null
  const content = part.state.content
  return cacheCompletion(part.state.input, {
    type: typeof content === "string" ? "text" : "content",
    value: content
  })
}

export const cacheLifecycleKey = sessionID => `context-cache-lifecycle:${sessionID}`

export const recordedCacheCompletion = (receipt, plan) =>
  receipt && Number.isFinite(receipt.at) &&
  (!plan || receipt.planID === plan.id && receipt.completedAt === plan.completedAt) ? receipt : null


// Compare only complete text evidence. Never treat a preview or a digest stub as a complete result.
export function researchEvidence(result) {
  const blocks = readResultBlocks(result)
  if (!blocks.length) return null
  const values = blocks.map(text => text.replace(tokenSaveVersion, "").replace(tokenSaveMetrics, ""))
  if (values.some(text => !text.trim() || /full_result=|\[Output truncated\./.test(text)) ||
      isUnchangedRead(result)) return null
  return values
}

const hasSourceLocation = value => typeof value?.file === "string" && value.file.length > 0 &&
  Number.isSafeInteger(value.line) && value.line > 0
const graphRows = ["callers", "callees", "nodes"]

function searchEvidence(value, depth = 0) {
  if (depth > 10 || !value) return []
  if (typeof value === "string") {
    const body = value.trim().replace(tokenSaveVersion, "").replace(tokenSaveMetrics, "")
    if (/^count: \d+[^\n]*\n/.test(body) && /\n[^\n]+:\d+(?:-\d+)?:? [^\n]+/.test(body))
      return [body]
    if (/^Найдено фрагментов: \d+ \(проект: [^\n]+\)\n/.test(body) &&
        /\n--- \d+\. [^\n]+:\d+-\d+ {2}score=-?\d+\.\d{4}(?: {2}\[вне tokensave\])?\n\s*\S/.test(body))
      return [body]
    if (!/^[{[]/.test(body)) return []
    try { return searchEvidence(JSON.parse(body), depth + 1) }
    catch { return [] }
  }
  if (typeof value !== "object") return []
  if (Array.isArray(value)) {
    if (value.length && value.every(row => hasSourceLocation(row) &&
      typeof row.name === "string" && typeof row.score === "number")) return [JSON.stringify(value)]
    return value.flatMap(entry => searchEvidence(entry, depth + 1))
  }
  if (typeof value.symbol === "string" && Number.isSafeInteger(value.match_count) &&
    Array.isArray(value.matches) && value.matches.some(match => hasSourceLocation(match) &&
      graphRows.some(key => Array.isArray(match[key])))) return [JSON.stringify(value)]
  if (Number.isSafeInteger(value.count) &&
    graphRows.some(key => Array.isArray(value[key]) && value[key].some(hasSourceLocation)))
    return [JSON.stringify(value)]
  return []
}

export function executeResearchEvidence(result) {
  const complete = researchEvidence(result)
  if (!complete) return []
  return [
    ...readTexts(result.value).map(text => text.replace(tokenSaveMetrics, "")),
    ...complete.flatMap(text => searchEvidence(text))
  ]
}

const tokenSaveResearchNames = [
  "read", "search", "branch_search", "context", "body", "callers", "callees", "impact", "files",
  "diff", "branch_diff", "log", "ambiguous_calls", "annotations", "by_qualified_name",
  "call_chain", "callers_for", "circular", "complexity", "config", "constructors", "coupling",
  "dead_code", "dependencies", "dependency_depth", "derives", "diagnose", "distribution", "doc",
  "doc_coverage", "dsm", "entities", "field_sites", "file_dependents", "find_exact_symbol", "gini",
  "god_class", "health", "hotspots", "implementations", "impls", "imports", "inheritance_depth",
  "largest", "module_api", "node", "port_order", "port_status", "rank", "recursion", "redundancy",
  "runtime", "signature", "signature_search", "similar", "simplify_scan", "test_coverage",
  "test_map", "test_risk", "todos", "type_hierarchy", "unsafe_patterns", "unused_imports",
]
const tokenSaveReadNames = ["read", "body", "doc", "node", "signature"]
const tokenSaveReadActions = tokenSaveReadNames.map(name => `tokensave_tokensave_${name}`)
const indexedSearchActions = [
  ...tokenSaveResearchNames
    .filter(name => !tokenSaveReadNames.includes(name))
    .map(name => `tokensave_tokensave_${name}`),
  "ragsave_rag_search"
]
const indexedResearchActions = [...tokenSaveReadActions, ...indexedSearchActions]
const indexedResearchSet = new Set(indexedResearchActions)
const indexedReadSet = new Set(tokenSaveReadActions)
const indexedSearchSet = new Set(indexedSearchActions)
export const indexedReadActions = Object.freeze([
  ...indexedResearchActions,
  "tokensave_tokensave_status", "tokensave_tokensave_more",
  "tokensave_harness_read_result", "ragsave_rag_status",
  "ragsave_harness_read_result", "playwright_harness_read_result"
])
export const isIndexedResearchTool = name => indexedResearchSet.has(name)
export const isIndexedSearchTool = name => indexedSearchSet.has(name)
export const isIndexedReadTool = name => indexedReadActions.includes(name)
export const isIndexedDirectReadTool = name => indexedReadSet.has(name)
