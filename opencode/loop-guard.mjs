import { constants } from "node:fs"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { artifactReaderName, mcpArtifactReaderName } from "../ai-hooks/bin/context-artifact.mjs"
import { contextPolicy } from "../ai-hooks/bin/context-policy.mjs"
import { briefEditTargets, isFileEdit } from "./brief-edits.mjs"
import { objectLiteralAfter, objectProperties, stringValueAt } from "./code-arguments.mjs"
import { deduplicateContext } from "./context-cache.mjs"
import { projectedTextLines } from "./instructions.mjs"
import { boundToolResult, registerArtifactReader } from "./output-bounds.mjs"
import { sanitizeMessageTexts } from "./dsml.mjs"
import { inside } from "./local-state.mjs"
import { acceptanceBlockerNotice, readPlan } from "./plan-store.mjs"
import { cacheCompletion, cacheLifecycleKey, executeResearchEvidence, executeTokenSaveReadInput, isIndexedResearchTool, isUnchangedRead, nativeReadContinuation, recordedCacheCompletion, readResultBlocks, researchEvidence, tokenSaveReadRange } from "./read-results.mjs"
import { projectIndexMarkers } from "./retrieval-routing.mjs"
import { canonicalProfile, researchProfiles, workerProfiles } from "./subagent-profiles.mjs"

const auxiliaryTools = new Set(["execute", "skill", "subagent", "context_cache", "brief_transition"])
const nativeResearchNames = new Set(["read", "grep", "glob"])
const retrievalReminderAfter = 3
const indexedCallPattern = /(?:tokensave|rag)_[a-z_]+/
const retrievalReminderText = (markers, nativeReads) => {
  const route = markers.tokensave && markers.ragsave
    ? "TokenSave (tools.tokensave.*) and RAGSave (tools.ragsave.*)"
    : markers.tokensave
      ? "TokenSave (tools.tokensave.*)"
      : "RAGSave (tools.ragsave.*)"
  const question = markers.tokensave && markers.ragsave
    ? "structural or semantic"
    : markers.tokensave ? "structural" : "semantic"
  return `Harness retrieval: ${nativeReads} native read/search calls used without the available ${route} index. For simple file reads prefer native read/grep/glob over shell sed -n/cat/head/tail; for ${question} questions switch to the indexed route before more reads, reusing confirmed evidence, and use shell when a pipeline, script, git command or temporary/outside file needs it. Do not re-read evidence already in context or reload a skill whose current text is retained.`
}
const isArtifactReader = (name) =>
  name === artifactReaderName ||
  name === mcpArtifactReaderName ||
  name?.endsWith(`.${mcpArtifactReaderName}`) ||
  name?.endsWith(`_${mcpArtifactReaderName}`)
const resumeParts = new WeakSet()
const stableKey = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableKey(value[key])}`)
      .join(",")}}`
  return JSON.stringify(value ?? null)
}

const appendNotice = (event, text) => {
  const result = event.result
  if (!result) return
  if (Array.isArray(result.content)) result.content.push({ type: "text", text })
  else if (typeof result.content === "string")
    result.content = [
      { type: "text", text: result.content },
      { type: "text", text }
    ]
  else if (typeof result.output === "string")
    result.output = `${result.output}\n\n${text}`
  else result.content = [{ type: "text", text }]
}

const reviewSourceExtension = /^\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|php|swift|cpp|cc|c|h|sh|bash|sql|vue|svelte|css|scss|html)$/i
const hasReviewSource = (event) =>
  briefEditTargets(event.tool, event.input).some((target) =>
    reviewSourceExtension.test(path.extname(target)) &&
    !/(?:^|\/)\.opencode\/plans\//.test(path.normalize(target))
  )

const researchTools = new Set(["read", "grep", "glob", "webfetch", "websearch", "ragsave_rag_search"])
const shellTools = new Set(["shell", "bash"])
const shellReadCommand = /^(?:cat|head|tail|wc|grep|rg|ls|pwd|stat|file|readlink|realpath|sed\s+-n|git(?:\s+-C\s+(?:"[^"]*"|'[^']*'|\S+))?\s+(?:diff|show|log|status|ls-files|grep))(?=\s|$)/
const unsafeSedScript = script => /(?:^|[;\n])\s*(?:(?:\d+|\$|\/[^/\n]*\/)(?:\s*,\s*(?:\d+|\$|\/[^/\n]*\/))?\s*!?\s*)?[eEwW](?=\s|$)/.test(script) ||
  /(?:^|[;\n])\s*[sy]([^\w\s]).*?\1.*?\1[^\s;]*[eEwW]/.test(script)
const isSafeShellRead = commandText => {
  if (/^sed(?:\s|$)/.test(commandText)) {
    const match = /^sed\s+-n\s+(?:'([^']*)'|"([^"]*)")/.exec(commandText)
    if (!match || /(?:^|\s)(?:-[^\s]*i[^\s]*|-[ef][^\s]*|--(?:in-place|file|expression)(?:=|\s|$))/.test(commandText)) return false
    return !unsafeSedScript(match[1] ?? match[2] ?? "")
  }
  if (/^rg(?:\s|$)/.test(commandText))
    return !/(?:^|\s)(?:--pre(?:=|\s|$)|--search-zip(?:=|\s|$)|-[A-Za-z]*z[A-Za-z]*(?=\s|$))/.test(commandText)
  if (/^git(?:\s|$)/.test(commandText))
    return !/(?:^|\s)--(?:output|ext-diff|textconv|open-files-in-pager)(?:=|\s|$)/.test(commandText)
  if (/^file(?:\s|$)/.test(commandText))
    return !/(?:^|\s)(?:--compile(?:=|\s|$)|-[A-Za-z]*C[A-Za-z]*(?=\s|$))/.test(commandText)
  return true
}
const shellLoop = /^for\s+[A-Za-z_][A-Za-z0-9_]*\s+in(?:\s+[^;&|<>]*)?$/
const shellNoOp = /^(?:true|:|exit\s+0)$/
const shellOutputCommand = /^(?:echo|printf)(?=\s|$)/
const hasUnquotedRedirect = text => {
  let quote = null
  let escaped = false
  for (const char of text) {
    if (escaped) { escaped = false; continue }
    if (char === "\\" && quote !== "'") { escaped = true; continue }
    if (quote) { if (char === quote) quote = null; continue }
    if (char === "'" || char === '"') { quote = char; continue }
    if (char === "<" || char === ">") return true
  }
  return false
}
const splitShellSegments = command => {
  const segments = []
  let current = ""
  let quote = null
  let escaped = false
  const push = () => {
    if (current.trim()) segments.push(current.trim())
    current = ""
  }
  for (let index = 0; index < command.length; index++) {
    const char = command[index]
    if (escaped) { current += char; escaped = false; continue }
    if (char === "\\" && quote !== "'") { current += char; escaped = true; continue }
    if (quote) {
      if (quote === '"' && (char === "`" || (char === "$" && command[index + 1] === "("))) return null
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"') { quote = char; current += char; continue }
    if (char === "`") return null
    if (char === "$") {
      if (command[index + 1] === "(") return null
      if (/[A-Za-z_{]/.test(command[index + 1] ?? "")) { current += char; continue }
      return null
    }
    if ((char === "<" || char === ">") && command[index + 1] === "(") return null
    if (char === "&") {
      if (command[index + 1] === "&") { push(); index++; continue }
      if (current.endsWith(">") || command[index + 1] === ">") { current += char; continue }
      return null
    }
    if (char === "|") {
      if (command[index + 1] === "|") index++
      push()
      continue
    }
    if (char === ";" || char === "\n" || char === "\r") { push(); continue }
    current += char
  }
  if (escaped || quote) return null
  push()
  return segments
}
const isShellResearch = call => {
  const command = call?.input?.command
  if (!shellTools.has(call?.name) || typeof command !== "string") return false
  const segments = splitShellSegments(command)
  if (!segments?.length) return false
  let read = false
  let loop = 0
  for (let segment of segments) {
    segment = segment
      .replace(/(^|\s)(?:\d*&?>>?|\d*>&)\s*(?:\/dev\/null|&?\d+)(?=\s|$)/g, " ")
      .replace(/(^|\s)\d*<\s*\/dev\/null(?=\s|$)/g, " ")
      .trim()
    if (!segment) continue
    if (hasUnquotedRedirect(segment)) return false
    if (shellLoop.test(segment)) { loop++; continue }
    if (segment === "done") {
      if (!loop) return false
      loop--
      continue
    }
    if (segment === "do") continue
    const commandText = segment.replace(/^do\s+/, "")
    if (commandText.startsWith("cd") && /^cd(?:\s|$)/.test(commandText)) continue
    if (shellNoOp.test(commandText)) continue
    if (shellOutputCommand.test(commandText)) continue
    if (!shellReadCommand.test(commandText) || !isSafeShellRead(commandText)) return false
    read = true
  }
  return loop === 0 && read
}
const isShellOutputOnly = call => {
  const command = call?.input?.command
  if (!shellTools.has(call?.name) || typeof command !== "string") return false
  const segments = splitShellSegments(command)
  if (!segments?.length) return false
  let output = false
  for (let segment of segments) {
    segment = segment
      .replace(/(^|\s)(?:\d*&?>>?|\d*>&)\s*(?:\/dev\/null|&?\d+)(?=\s|$)/g, " ")
      .replace(/(^|\s)\d*<\s*\/dev\/null(?=\s|$)/g, " ")
      .trim()
    if (!segment) continue
    if (hasUnquotedRedirect(segment)) return false
    const commandText = segment.replace(/^do\s+/, "")
    if (commandText.startsWith("cd") && /^cd(?:\s|$)/.test(commandText)) continue
    if (shellNoOp.test(commandText)) continue
    if (!shellOutputCommand.test(commandText)) return false
    output = true
  }
  return output
}
const isResearchResult = (part, call, executeEvidence) => {
  if (part.type !== "tool-result" || part.providerExecuted || !part.id)
    return false
  const { type, value } = part.result ?? {}
  const hasText = type === "text"
    ? typeof value === "string" && Boolean(value.trim())
    : type === "content" && Array.isArray(value) &&
      value.some((entry) => entry.type === "text" &&
        typeof entry.text === "string" && entry.text.trim())
  if (!hasText) return false
  if (part.name === "tokensave_tokensave_read" && isUnchangedRead(part.result)) return false
  if (part.name === "execute") {
    if (isSingleExecuteEdit(call?.input)) return false
    const blocks = executeResearchEvidence(part.result)
    if (blocks.length) {
      executeEvidence.set(part.id, blocks)
      return true
    }
    return Boolean(tokenSaveReadRange(part.result))
  }
  return researchTools.has(part.name) || isIndexedResearchTool(part.name) ||
    isArtifactReader(part.name) || isShellResearch(call)
}

const repeatable = name => researchTools.has(name) || shellTools.has(name) ||
  auxiliaryTools.has(name) || isIndexedResearchTool(name) || isArtifactReader(name)
const isReadOnlyAgent = agent =>
  agent !== "build" && !workerProfiles.includes(canonicalProfile(agent))
const isResearchToolName = name => researchTools.has(name) ||
  isIndexedResearchTool(name) || isArtifactReader(name) ||
  name === "context_cache_restore"
const researchStopReason = state => {
  if ((state?.progress?.stalled ?? 0) >= contextPolicy.opencode.researchStopAfter) return "stalled"
  if ((state?.progress?.broad ?? 0) >= contextPolicy.opencode.researchStopAfter) return "broad"
  return null
}
const researchBudgetExhausted = state => Boolean(researchStopReason(state))
const isDirectReadResult = part =>
  part.name === "read" ||
  part.name === "tokensave_tokensave_read" ||
  isArtifactReader(part.name) ||
  part.name === "execute" && Boolean(tokenSaveReadRange(part.result))
const executeToolCallPattern = /\btools?\s*(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[\s*["'][^"']+["']\s*\])+|(?<![.\w$])(?:tokensave|ragsave|rag)_[a-z_]+/g
const executeToolCalls = code =>
  typeof code === "string" ? [...code.matchAll(executeToolCallPattern)] : []
const isSingleExecuteRead = input => {
  const calls = executeToolCalls(input?.code)
  return calls.length === 1 && /tokensave_read$/.test(calls[0][0]) &&
    Boolean(executeTokenSaveReadInput(input?.code))
}
const isSingleExecuteEdit = input => {
  if (!isFileEdit("execute", input)) return false
  const calls = executeToolCalls(input?.code)
  return calls.length === 1
}
const executeEditTarget = input => {
  if (!isSingleExecuteEdit(input)) return null
  const call = executeToolCalls(input.code)[0]
  const open = input.code.indexOf("(", call.index + call[0].length)
  if (open < 0) return null
  const object = objectLiteralAfter(input.code, open + 1)
  const properties = object && objectProperties(object)
  if (!properties) return null
  for (const key of ["path", "file"]) {
    if (!properties.has(key)) continue
    const value = stringValueAt(properties.get(key), 0)
    if (value !== null) return value
  }
  return null
}
const isDirectReadTool = (tool, input) =>
  tool === "read" ||
  tool === "tokensave_tokensave_read" ||
  isArtifactReader(tool) ||
  tool === "context_cache" && input?.action === "restore" ||
  tool === "execute" && isSingleExecuteRead(input)
const isBlockedAfterResearchBudget = (tool, input, agent, reason) => {
  if (reason === "broad") {
    if (isDirectReadTool(tool, input) || isSingleExecuteEdit(input)) return false
    if (shellTools.has(tool)) return isShellResearch({ name: tool, input })
    return isResearchToolName(tool) || tool === "execute"
  }
  if (isReadOnlyAgent(agent)) return true
  if (isResearchToolName(tool)) return true
  if (tool === "context_cache" && input?.action === "restore") return true
  if (shellTools.has(tool) && isShellResearch({ name: tool, input })) return true
  if (tool === "execute") return !isSingleExecuteEdit(input)
  return false
}

const isProgressAction = (call, result) => {
  if (!call || !result || ["error", "error-text"].includes(result.type)) return false
  const edit = call.name === "execute" ? isSingleExecuteEdit(call.input) : isFileEdit(call.name, call.input)
  if (!edit && !shellTools.has(call.name) && call.name !== "subagent" && call.name !== "context_cache") return false
  const text = readResultBlocks(result).join("\n").trim()
  if (!text) return false
  if (edit) {
    if (call.name === "execute") {
      const target = executeEditTarget(call.input)
      if (target) return !/(?:^|\/)\.opencode\/plans\//.test(target.replace(/\\/g, "/"))
      return !/(?:^|\/)\.opencode\/plans\//.test((call.input?.code ?? "").replace(/\\/g, "/"))
    }
    const targets = briefEditTargets(call.name, call.input)
    if (!targets.length) return call.name !== "execute"
    return targets.some(target => !/(?:^|\/)\.opencode\/plans\//.test(target.replace(/\\/g, "/")))
  }
  if (shellTools.has(call.name)) return !isShellResearch(call) && !isShellOutputOnly(call)
  if (call.name === "subagent") {
    if (/^(?:subagent|task|session)\b[^\n]{0,100}\b(?:started|queued|running|pending|launched)\b/i.test(text)) return false
    try {
      if (/^(?:started|queued|running|pending|launched)$/.test(JSON.parse(text)?.status ?? "")) return false
    } catch { /* Completed tool output may be plain text. */ }
    return true
  }
  if (call.name === "context_cache") {
    if (cacheCompletion(call.input, result)) return true
    if (call.input?.action !== "verify") return false
    try {
      const value = JSON.parse(text)
      return (Array.isArray(value) ? value : [value]).some(entry => entry?.status === "VERIFIED")
    } catch { return false }
  }
  return false
}

function researchRange(part, includeComplete) {
  if (part.name === "read") return nativeReadContinuation(part.result, includeComplete)
  if (part.name === "execute" || part.name === "tokensave_tokensave_read")
    return tokenSaveReadRange(part.result)
  return null
}

async function sourcePath(root, name) {
  if (!root) return null
  try {
    const resolved = path.resolve(root, name)
    if (!inside(root, resolved)) return null
    const file = await fs.realpath(resolved)
    return inside(root, file) ? file : null
  } catch {
    return null
  }
}

async function stillMatchesSource(file, range) {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!(await handle.stat()).isFile()) return null
      const stream = handle.createReadStream({ autoClose: false })
      const lines = createInterface({ input: stream, crlfDelay: Infinity })
      try {
        let line = 0
        for await (const text of lines) {
          line++
          if (line < range.start) continue
          if (range.observed[line - range.start] !== text) return false
          if (line === range.end) return true
        }
      } finally {
        lines.close()
        stream.destroy()
      }
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
  return false
}

async function extendCoverage(root, file, range, earlierReads) {
  const { next } = range
  if (!next) return []
  const candidates = earlierReads.flatMap((read) => {
    const earlier = researchRange(read, true)
    return earlier?.observed.length && earlier.end >= next ? [{ read, range: earlier }] : []
  })
  candidates.sort((left, right) => left.range.start - right.range.start || right.range.end - left.range.end)
  if (!candidates.length || candidates[0].range.start >= next) return []

  const extensions = []
  let frontier = range
  for (const candidate of candidates) {
    const earlier = candidate.range
    if (earlier.start > frontier.end) break
    if (earlier.end <= frontier.end ||
        earlier.observed[frontier.end - earlier.start] !== frontier.observed.at(-1))
      continue
    if (await sourcePath(root, earlier.file) !== file || !await stillMatchesSource(file, earlier)) continue
    extensions.push(candidate)
    frontier = earlier
  }
  return extensions
}

function schemaMissingKey(error) {
  const match = /(?:^|\n|\s)([\w.\[\]-]+)\s*:\s*missing key\b/i.exec(error)
  return match?.[1] ?? null
}

function toolErrorMessage(part) {
  if (part.type !== "tool-result" || !part.result) return undefined
  const { type, value } = part.result
  const message = type === "error-text" ? value : type === "error" ? value?.error?.message : undefined
  return typeof message === "string" ? message : undefined
}

function sourceEvidenceKey(part, call, directory) {
  if (!directory || !call?.input) return null
  const range = researchRange(part, true)
  if (!range?.observed.length || range.next) return null
  let root = directory
  if (part.name === "read" && !path.isAbsolute(range.file)) return null
  if (part.name !== "read") {
    const input = part.name === "tokensave_tokensave_read"
      ? call.input
      : part.name === "execute" ? executeTokenSaveReadInput(call.input?.code) : null
    if (!input) return null
    root = input.graph_root ?? input.project_root
    if (!path.isAbsolute(root ?? "") || path.resolve(root) !== path.resolve(directory) ||
        Object.keys(input).some(key => /branch|revision|snapshot|commit|ref/i.test(key))) return null
  }
  return stableKey([path.resolve(root, range.file), range.start, range.end, range.observed])
}

export function projectResearchProgress(messages, retainedCalls = new Map(), directory, carried) {
  const history = messages.slice(messages.findLastIndex(message => message.role === "user") + 1)
  const visible = carried?.rounds.length ? new Set(history.flatMap(message => message.role === "tool" && Array.isArray(message.content)
    ? message.content.map(part => part.id) : [])) : null
  let prior = carried?.rounds.filter(round => !round.ids.some(id => visible.has(id))) ?? []
  const actionIDs = new Set(carried?.actionIDs)
  const calls = new Map(), seen = new Map(), observed = new Set(), executeEvidence = new Map()
  let rounds = [], reads = [], latest = [], repeated = [], batch = []
  let reset = false

  const flush = () => {
    if (!batch.length) return
    const findings = [], repeats = []
    let action = false, edit = false, productive = false, broad = false
    for (const part of batch) {
      if (part.type !== "tool-result" || part.providerExecuted || !part.id || observed.has(part.id)) continue
      observed.add(part.id)
      const call = calls.get(part.id)
      const research = isResearchResult(part, call, executeEvidence)
      const error = toolErrorMessage(part)
      const eligible = repeatable(part.name) || error && isFileEdit(part.name, call?.input)
      const complete = eligible ? researchEvidence(part.result) : null
      const blocks = executeEvidence.get(part.id) ?? complete
      const retained = retainedCalls.get(part.id)
      const keys = []
      const kind = error ? "error" : blocks ? "complete" : "preview"
      if (eligible && call?.input) {
        const scope = stableKey([part.namespace, part.name, call.input])
        const preview = !error && !blocks ? readResultBlocks(part.result)
          .map(text => text.replace(/full_result=[^;]+;/g, "full_result=<artifact>;")) : null
        keys.push([kind, scope, error ?? blocks ?? preview])
        if (error && schemaMissingKey(error)) keys.push(["schema", part.namespace, part.name, schemaMissingKey(error)])
        // Wrapper changes alone do not add graph evidence.
        if (research && part.name === "execute" && executeEvidence.has(part.id))
          keys.push(["execute-evidence", part.namespace, blocks])
        const source = research && sourceEvidenceKey(part, call, directory)
        if (source && complete) keys.push(["source", source])
      }
      const hashes = keys.map(key => createHash("sha256").update(stableKey(key)).digest("hex"))
      const retainedHere = retained && seen.has("id:" + retained)
      const previous = hashes.map(key => seen.get(key)).find(Boolean) || (retainedHere ? retained : undefined)
      if (research && !error && !previous) productive = true
      if (research && !error && !previous && !isDirectReadResult(part)) broad = true
      if (previous && previous !== part.id) repeats.push({
        part, previous, kind: retainedHere ? "complete" : kind, schema: Boolean(error && schemaMissingKey(error))
      })
      for (const key of hashes) if (!seen.has(key)) seen.set(key, part.id)
      if (complete) seen.set("id:" + part.id, part.id)
      if (research) findings.push(part)
      if (!previous && isProgressAction(call, part.result)) {
        action = true
        edit ||= (call.name === "execute" ? isSingleExecuteEdit(call.input) : isFileEdit(call.name, call.input)) || cacheCompletion(call.input, part.result) !== null
        if (!actionIDs.has(part.id)) {
          prior = []
          reset = true
        }
        actionIDs.add(part.id)
      }
    }
    if (action) {
      rounds = []
      reads = []
      if (edit) seen.clear()
    } else if (findings.length) {
      rounds.push({ ids: findings.map(part => part.id), productive, broad })
      reads.push(...findings)
    }
    latest = action ? [] : findings
    repeated = action ? [] : repeats
    batch = []
  }

  for (const message of history) {
    if (!Array.isArray(message.content)) continue
    if (message.role === "assistant") {
      flush()
      for (const part of message.content)
        if (part.type === "tool-call" && part.id) calls.set(part.id, part)
    } else if (message.role === "tool") batch.push(...message.content)
  }
  flush()
  const allRounds = [...prior, ...rounds]
  let stalled = 0
  for (let index = allRounds.length - 1; index >= 0 && allRounds[index].productive === false; index--)
    stalled++
  const broad = allRounds.filter(round => round.broad).length
  return { rounds: allRounds, actionIDs, reads, latest, repeated, reset, stalled, broad }
}

const isResearchGuidance = part =>
  typeof part?.text === "string" &&
  (part.text.startsWith("Harness research:") || part.text.startsWith("Harness retrieval:"))

const isResearchGuidanceMessage = message =>
  message.role === "user" &&
  Array.isArray(message.content) &&
  message.content.length === 1 &&
  isResearchGuidance(message.content[0])

function appendResearchGuidance(event, text) {
  if (!Array.isArray(event.messages)) return
  event.messages.push({ role: "user", content: [{ type: "text", text }] })
}

async function researchActionPrompt(event, messages, retainedCalls, directory, state) {
  if (Array.isArray(event.system))
    event.system = event.system.filter(part => !isResearchGuidance(part))
  if (state?.compacting) return
  const latest = messages.at(-1)?.role === "tool" ? messages.at(-1).content : null
  if (!Array.isArray(latest) && !state?.resume) return
  const hints = new Set()
  if (Array.isArray(latest)) {
    for (const part of latest) {
      const error = toolErrorMessage(part)
      if (!error) continue
      const indexed = /^(?:tokensave_|ragsave_)/.test(part.name ?? "") || part.name === "execute"
      const artifact = isArtifactReader(part.name)
      const denied = /permission (?:denied|rejected)|cannot ask the user for permission, so the request was rejected|access denied|not allowed|external_directory/i.test(error)
      const disconnected = /MCP server [^\r\n]+ lost its connection|\bMCP backend exited\b/i.test(error)
      if (indexed && /outside (?:the )?selected graph root|outside (?:the )?graph root|graph root.*(?:not initialized|not indexed)|(?:index|graph).*not (?:initialized|found)|not an indexed project/i.test(error))
        hints.add("The selected graph cannot read this path/revision. Use native read/search on the exact authorized file or pinned snapshot; do not try other MCP tools or initialize an index merely to read it.")
      else if (artifact && /invalid (?:artifact )?arguments|missing key|artifact.*(?:not found|must be)|ENOENT/i.test(error))
        hints.add("Artifact readers require the exact full_result marker path and reader name. Ordinary files and directories use native read. If the artifact is unavailable, obtain the specific missing evidence from the coordinator or original source.")
      else if (["read", "grep", "glob"].includes(part.name) && denied)
        hints.add("Do not retry the same route or bypass the permission. Request access or ask the coordinator for the missing authorized evidence.")
      else if (indexed && researchProfiles.includes(canonicalProfile(event.agent)) && disconnected)
        hints.add("Do not retry the same route or query other tools on the disconnected MCP server for this step. Use permitted native read/search or ask the coordinator for the specific missing evidence.")
      else if (indexed && researchProfiles.includes(canonicalProfile(event.agent)) && (denied || /unknown tool|not available/i.test(error)))
        hints.add("Do not retry the same route. Discover a corrected callable only if it is actually exposed; otherwise use permitted native read/search or ask the coordinator for the specific missing evidence.")
    }
  }

  const threshold = contextPolicy.opencode.researchActionAfter
  const progress = projectResearchProgress(messages, retainedCalls, directory, state?.carriedProgress)
  if (state) {
    state.progress = {
      rounds: progress.rounds,
      actionIDs: progress.actionIDs,
      stalled: progress.stalled,
      broad: progress.broad
    }
    if (progress.reset) state.carriedProgress = undefined
    if (!state.retrievalReminded) {
      const markers = projectIndexMarkers(directory)
      if (markers.tokensave || markers.ragsave) {
        const calls = new Map()
        for (const message of messages) {
          if (message.role !== "assistant" || !Array.isArray(message.content)) continue
          for (const part of message.content)
            if (part.type === "tool-call" && part.id) calls.set(part.id, part)
        }
        const shellReads = progress.reads.filter(part =>
          shellTools.has(part.name) && isShellResearch(calls.get(part.id))
        ).length
        const nativeReads = progress.reads.filter(part => nativeResearchNames.has(part.name)).length + shellReads
        const graphCalls = progress.reads.filter(part => {
          if (/^(?:tokensave_|ragsave_)/.test(part.name ?? "")) return true
          if (part.name !== "execute") return false
          return indexedCallPattern.test(calls.get(part.id)?.input?.code ?? "")
        }).length
        if (nativeReads >= retrievalReminderAfter && graphCalls === 0) {
          state.retrievalReminded = true
          appendResearchGuidance(event, retrievalReminderText(markers, nativeReads))
        }
      }
    }
  }
  const { rounds, reads, latest: latestReads, repeated, stalled, broad } = progress
  const total = rounds.length
  const fullStop = stalled >= contextPolicy.opencode.researchStopAfter
  const broadStop = !fullStop && broad >= contextPolicy.opencode.researchStopAfter
  const hardStop = fullStop || broadStop
  const due = total >= threshold && (latestReads.length > 0 || hardStop || state?.resume && total > 0)
  const continuation = latestReads.some(part => {
    const range = researchRange(part)
    return range?.next !== undefined || range?.hasArtifact
  })
  const active = Boolean(hardStop || due || repeated.length || continuation)
  const readOnly = isReadOnlyAgent(event.agent)
  if (!active && !hints.size) return
  if (!active) {
    appendResearchGuidance(event, "Harness research: " + [...hints].join(" ") + " Continue the assigned task with available evidence.")
    return
  }
  if (hardStop) {
    if (event.tools && typeof event.tools === "object") {
      if (fullStop && readOnly) event.tools = {}
      else if (fullStop) {
        for (const name of Object.keys(event.tools))
          if (isResearchToolName(name)) delete event.tools[name]
      } else {
        for (const name of Object.keys(event.tools))
          if (isResearchToolName(name) && !isDirectReadTool(name, {})) delete event.tools[name]
      }
    }
    const action = fullStop
      ? readOnly
        ? "Do not call more tools. Return the supported read-only answer now from the evidence already observed, with path:line anchors and unresolved gaps."
        : "Do not call more research or read-only tools. Take the next authorized action now or return the supported answer from the evidence already observed, with path:line anchors and unresolved gaps."
      : readOnly
        ? "End broad research. Use only focused direct reads for a specific missing fact, or return the supported read-only answer now with path:line anchors and unresolved gaps."
        : "End broad research. Use only focused direct reads for a specific missing fact, take the next authorized action now, or return the supported answer from the evidence already observed, with path:line anchors and unresolved gaps."
    const detail = fullStop
      ? `Research budget exhausted after ${stalled} research rounds without new evidence.`
      : `Broad search budget exhausted after ${broad} search rounds.`
    appendResearchGuidance(
      event,
      [`Harness research: ${detail}`, ...hints, action].join(" ")
    )
    return
  }

  let evidence = repeated.at(-1)?.part ?? latestReads.at(-1)
  let range
  for (let index = latestReads.length - 1; index >= 0; index--) {
    const read = latestReads[index]
    range = researchRange(read, true)
    if (range) {
      evidence = read
      break
    }
  }
  const action = readOnly
    ? "If evidence is sufficient, answer the supported read-only question now; do not continue broad research. If one decision-critical fact is missing, retrieve only that fact, then answer."
    : "Take the next authorized action now when evidence is sufficient: the current plan step, focused check, implementation or delegation. If one decision-critical fact is missing, retrieve only that fact, then act."
  let instruction = evidence
    ? `Use the available ${evidence.name} result (tool call ${retainedCalls.get(evidence.id) ?? evidence.id}) and prior findings.`
    : "Resume from the current checkpoint."
  if (range) {
    const root = directory ? await fs.realpath(directory).catch(() => null) : null
    const indexed = evidence.name !== "read"
    const file = indexed ? null : await sourcePath(root, range.file)
    const matches = !indexed && file && range.observed.length ? await stillMatchesSource(file, range) : null
    if (indexed) {
      instruction += ` Indexed evidence is scoped to the graph used by that call; do not compare it with another worktree. If needed, continue the same graph/range${range.next ? " at line " + range.next : ""}.`
      if (range.hasArtifact) instruction += " The full_result marker names the reader for the saved result."
    } else if (root && !inside(root, path.resolve(root, range.file))) {
      instruction += ` The authorized external read returned ${range.next ? "a preview" : "source evidence"} of ${JSON.stringify(range.file)}; freshness was not rechecked. Reuse the observed lines for the pinned snapshot.`
      if (range.next) instruction += ` If you need its tail, continue at line ${range.next}.`
      if (range.hasArtifact) instruction += " The full_result marker names the reader for the saved result."
    } else if (matches === false) {
      instruction = `The result for ${JSON.stringify(range.file)} no longer matches the current file. If it is needed, read the changed source again.`
    } else if (!file || (matches === null && range.observed.length)) {
      instruction = `The earlier result for ${JSON.stringify(range.file)} could not be verified against the current file. If it is needed, verify the current source before continuing.`
    } else {
      const formatRange = ({ start, end }) => start === end ? `line ${end}` : `lines ${start}–${end}`
      instruction += range.observed.length
        ? ` ${JSON.stringify(range.file)} already shows ${formatRange(range)}.`
        : ` ${JSON.stringify(range.file)} is only partially shown.`
      const candidates = reads.filter(read => read.id !== evidence.id)
      const extensions = matches ? await extendCoverage(root, file, range, candidates) : []
      for (const { read, range: earlier } of extensions) {
        instruction += ` The tool call ${retainedCalls.get(read.id) ?? read.id} also shows ${formatRange(earlier)}.`
      }
      const next = extensions.length ? extensions.at(-1).range.end + 1 : range.next
      if (next) instruction += ` If you need its tail, continue at line ${next}.`
      if (range.hasArtifact)
        instruction += " The full_result marker names the reader for the saved result."
    }
  }
  if (repeated.length) {
    const { part, previous, kind, schema } = repeated.at(-1)
    if (kind === "error") instruction = `${schema ? "The same schema error already occurred. " : ""}Tool call ${part.id} repeated the failure from ${previous}. Correct the missing prerequisite or change the authorized route. Use earlier confirmed findings, not the failed result.`
    else if (kind === "preview") instruction = `Tool call ${part.id} repeated the route from ${previous} without additional visible evidence. Do not assume the hidden output is identical; retrieve only the missing range if needed. ${instruction}`
    else instruction = `Tool call ${part.id} returned the same complete evidence as ${retainedCalls.get(previous) ?? previous}. Reuse it if scope and inputs match; change the approach instead of repeating it. ${instruction}`
  }
  const level = repeated.length ? "Repeated approach. " : due
    ? `${total} research rounds since the last action. ${total >= threshold ? "End broad research. " : ""}` : ""
  const text = `Harness research: ${level}${[...hints, instruction].join(" ")} ${action}`
  appendResearchGuidance(event, text)
}

export async function registerLoopGuard(
  context,
  contextCache,
  { outputDir = undefined } = {}
) {
  await registerArtifactReader(context, outputDir)
  const sessions = new Map()
  const state = (sessionID) => {
    if (!sessions.has(sessionID))
      sessions.set(sessionID, {
        skills: new Set(),
        skillVersions: new Map(),
        agent: undefined,
        progress: undefined,
        carriedProgress: undefined,
        compacting: false,
        resume: null,
        dsmlLoopWarned: false,
        reviewReminded: false,
        retrievalReminded: false,
        taskClosed: false
      })
    return sessions.get(sessionID)
  }
  const closeTask = s => {
    s.skills.clear()
    s.resume = null
    s.progress = undefined
    s.carriedProgress = undefined
    s.taskClosed = true
  }
  const syncLifecycle = async (sessionID, s, wrapper) => {
    const lifecycle = await context.storage.get(cacheLifecycleKey(sessionID))
    const completed = recordedCacheCompletion(lifecycle?.completion)
    if (completed && completed.id !== s.completionID && completed.at >= (s.startedAt ?? 0)) {
      s.completionID = completed.id
      closeTask(s)
    }
    if (completed?.callID) s.completionCall = completed.callID
    else if (completed && wrapper?.id && completed.messageID === wrapper.messageID) {
      await contextCache?.bindCompletionCall?.(sessionID, completed.id, wrapper.id)
      s.completionCall = wrapper.id
    }
    s.denial = lifecycle?.denial ?? null
  }

  await context.session.hook("compaction", async (event) => {
    if (event.sessionID) {
      const s = state(event.sessionID)
      await syncLifecycle(event.sessionID, s)
      s.compacting = true
    }
  })

  await context.session.hook("context", async (event) => {
    const s = event.sessionID ? state(event.sessionID) : null
    if (s && event.agent) s.agent = event.agent
    if (s && s.denial === undefined) await syncLifecycle(event.sessionID, s)
    const denial = s?.denial
    if (denial && denial.at >= (s.startedAt ?? 0) && denial.id !== s.denialID &&
        Array.isArray(event.system) && (await readPlan(context, event.sessionID))?.id === denial.planID) {
      s.denialID = denial.id
      event.system.push({ type: "text", text: `${denial.message} Do not retry verify or complete until the conflict changes. Use status for unaffected progress.` })
    }
    if (Array.isArray(event.messages)) {
      event.messages = event.messages.filter(message => !isResearchGuidanceMessage(message))
      const { changed, repeated } = sanitizeMessageTexts(event.messages)
      if (changed) {
        process.stderr.write(
          `Harness DSML guard: stripped leaked DSML markup from ${changed} outgoing message part(s).\n`
        )
      }
      const { messages } = event
      const retainedCalls = new Map()
      event.messages = deduplicateContext(messages, retainedCalls, s?.skillVersions, s?.completionCall)
      await researchActionPrompt(event, messages, retainedCalls, context.location?.directory, s)
      if (s && repeated.length && !s.dsmlLoopWarned) {
        s.dsmlLoopWarned = true
        event.messages.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `Harness DSML guard: ${repeated.length} repeated assistant block(s) contained raw DSML tool-call markup instead of an executed tool call. Do not copy that markup. Emit the tool call through the tool interface, or answer in prose if the tool result is already available.`
            }
          ]
        })
      }
    }
    if (s?.resume && Array.isArray(event.messages)) {
      const skills = s.resume
      s.resume = null
      if (event.messages.some(message => message.content?.some?.(part => resumeParts.has(part)))) return
      const projectedLines = projectedTextLines(event.messages)
      const plan = await readPlan(context, event.sessionID)
      const closed = Boolean(plan?.completedAt)
      const stopReason = closed ? null : researchStopReason(s)
      const exhausted = Boolean(stopReason)
      const reference = closed || exhausted ? "" : await contextCache.reference(event.sessionID)
      const cacheInstructions = stopReason === "stalled"
        ? `Research budget exhausted after ${s.progress.stalled ?? 0} research rounds without new evidence. Do not read more files. Return the supported answer now from the evidence retained in this conversation; state unresolved gaps with path:line anchors.`
        : stopReason === "broad"
          ? `Broad search budget exhausted after ${s.progress.broad ?? 0} search rounds. Stop broad searching; use only focused direct reads for a specific missing fact, take the next authorized action, or return the supported answer from the evidence retained in this conversation.`
          : reference
          ? reference.split("\n").filter((line) => !projectedLines.has(line)).join("\n")
          : closed ? "" : "No cached ranges. Do not rebuild the plan; follow the current resume instructions."
      const resume = {
        type: "text",
        text: exhausted
          ? [
              "Harness resume after compaction:",
              cacheInstructions
            ].join("\n")
          : [
              "Harness resume after compaction:",
              cacheInstructions,
              !closed && skills.size
                ? `Active skills before compaction: ${[...skills].join(", ")}. Select only skills relevant to the current step. Reload only a skill whose text is missing from the current context or has changed; do not load the same skill twice while its current text is present; a name alone does not prove its text is loaded.`
                : "",
              closed
                ? "Resume protocol: the previous plan is complete. Continue only the current user request."
                : acceptanceBlockerNotice(plan) || "Resume protocol: continue the next unfinished step authorized by the plan or user request. Reuse confirmed findings and cached ranges without repeating completed research or checks. Prefer named ranges; read a whole file only when you need the entire contract of a small file."
            ]
              .filter(Boolean)
              .join("\n")
      }
      resumeParts.add(resume)
      event.messages.push({ role: "user", content: [resume] })
    }
  })

  await context.tool.hook("execute.before", async (event) => {
    if (!event.sessionID) return
    const s = state(event.sessionID)
    const reason = researchStopReason(s)
    if (!reason) return
    let agent = s.agent ?? event.agent
    if (!agent) {
      const session = await context.session.get?.({ sessionID: event.sessionID })
        .catch(() => undefined)
      agent = session?.agent
    }
    if (!isBlockedAfterResearchBudget(event.tool, event.input, agent, reason)) return
    const readOnly = isReadOnlyAgent(agent)
    if (reason === "broad") {
      const action = readOnly
        ? "End broad research. Use only focused direct reads for a specific missing fact, or return the supported read-only answer now with path:line anchors and unresolved gaps."
        : "End broad research. Use only focused direct reads for a specific missing fact, take the next authorized action now, or return the supported answer from the evidence already observed, with path:line anchors and unresolved gaps."
      throw new Error(
        `Harness broad search budget exhausted after ${s.progress.broad ?? 0} search rounds. ${action}`
      )
    }
    const rounds = s.progress.rounds.length
    const action = readOnly
      ? "Do not call more tools. Return the supported read-only answer now from the evidence already observed, with path:line anchors and unresolved gaps."
      : "Do not call more research or read-only tools. Take the next authorized action now or return the supported answer from the evidence already observed, with path:line anchors and unresolved gaps."
    throw new Error(
      `Harness research budget exhausted after ${rounds} research rounds. ${action}`
    )
  })

  await context.tool.hook("execute.after", async (event) => {
    if (event.status === "completed")
      boundToolResult(
        event,
        outputDir === undefined ? undefined : { dir: outputDir }
      )
    if (!event.sessionID) return
    const s = state(event.sessionID)
    if (event.tool === "execute" || event.tool === "context_cache")
      await syncLifecycle(event.sessionID, s, event.tool === "execute" ? event : undefined)
    if (event.tool === "context_cache" && event.status === "completed" &&
        !event.error && !event.result?.isError &&
        cacheCompletion(event.input, {
          type: typeof event.result?.content === "string" ? "text" : "content",
          value: event.result?.content
        })) {
      closeTask(s)
    }
    if (
      event.tool === "skill" &&
      event.status === "completed" &&
      !event.error && !event.result?.isError &&
      typeof event.input?.id === "string"
    )
      s.skills.add(event.input.id)
    if (event.tool === "skill" && event.status === "completed") s.skillVersions.clear()
    if (event.status !== "completed" || event.error || event.result?.isError || !isFileEdit(event.tool, event.input)) return
    s.skillVersions.clear()
    if (s.reviewReminded || !event.result || event.result.isError ||
        event.agent === "ask" || event.agent === "plan" ||
        researchProfiles.includes(canonicalProfile(event.agent)) || !hasReviewSource(event)) return
    const child = await context.session.get?.({ sessionID: event.sessionID })
    if (child?.parentID) return
    appendNotice(event, "Harness: use the short pass in skills/shared/review-pass.md before staging or reporting source changes.")
    s.reviewReminded = true
  })

  return {
    startTurn(sessionID, { child = false, continuation = false, agent = undefined } = {}) {
      const s = state(sessionID)
      if (!continuation) {
        s.progress = undefined
        s.carriedProgress = undefined
      }
      if (agent) s.agent = agent
      s.taskClosed = false
      s.denial = undefined
      s.startedAt = Date.now()
      if (child) s.skills.clear()
      s.skillVersions.clear()
    },
    finishCompaction(sessionID, completed) {
      const s = sessions.get(sessionID)
      if (!s?.compacting) return
      s.compacting = false
      if (!completed) return
      s.resume = s.taskClosed ? null : new Set([...(s.resume ?? []), ...s.skills])
      s.skills.clear()
      s.skillVersions.clear()
      s.carriedProgress = s.taskClosed ? undefined : s.progress
    },
    forgetSession(sessionID) {
      sessions.delete(sessionID)
    },
    finishTurn(sessionID) {
      if (!sessionID) return
    const s = state(sessionID)
      s.reviewReminded = false
      s.dsmlLoopWarned = false
    }
  }
}
