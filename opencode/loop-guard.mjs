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
import { compareCompactionOrder, compactionOrderOf } from "./session-compaction.mjs"
import { cacheCompletion, cacheLifecycleKey, executeResearchEvidence, executeTokenSaveReadInput, isIndexedDirectReadTool, isIndexedResearchTool, isUnchangedRead, nativeReadContinuation, recordedCacheCompletion, readResultBlocks, researchEvidence, tokenSaveReadRange } from "./read-results.mjs"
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

const researchCategories = new Set(["search", "read"])
const researchModes = Object.freeze({ RESEARCH: "research", FOCUSED: "focused", ACTION: "action" })
const actionInstruction = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
const focusedInstruction = "End broad research. Broad search is closed for this checkpoint. Retrieve only the specific missing fact needed for the next action, then act."
const repeatRecoveryInstruction = "This targeted recovery was already used; change strategy or delegate the next step instead of repeating it."
const strategyInstruction = "All targeted recoveries are used without confirmed progress; change strategy or delegate the next step using retained evidence."
const modeMessage = (mode, total = 0) => mode === researchModes.ACTION
  ? `Harness research: ${actionInstruction}`
  : mode === researchModes.FOCUSED
    ? `Harness research: ${total} research rounds since the last action. ${focusedInstruction}`
    : ""
const researchTools = new Set(["read", "grep", "glob", "webfetch", "websearch"])
const nativeSearchTools = new Set(["grep", "glob", "websearch"])
const shellTools = new Set(["shell", "bash"])
const shellSearchCommand = /^(?:grep|rg|git(?:\s+-C\s+(?:"[^"]*"|'[^']*'|\S+))?\s+grep)(?=\s|$)/
const shellVerifyCommand = new RegExp(
  "^(?:" + [
    "node\\s+--test\\b",
    "npm\\s+(?:test|run\\s+(?:test|lint|check|typecheck|build))\\b",
    "npx\\s+(?:tsc|vitest|jest|eslint|playwright|prettier\\s+--check)\\b",
    "(?:pnpm|yarn|bun)\\s+(?:test|run\\s+(?:test|lint|check|typecheck|build))\\b",
    "deno\\s+(?:test|check|lint)\\b",
    "pytest\\b",
    "python3?\\s+-m\\s+(?:pytest|unittest)\\b",
    "vitest\\b",
    "jest\\b",
    "make\\s+(?:test|check|verify|lint|build)\\b",
    "go\\s+test\\b",
    "cargo\\s+test\\b",
    "dotnet\\s+test\\b",
    "ruff\\b",
    "tsc\\b",
    "eslint\\b",
    "playwright\\b",
    "bash\\s+\\S*(?:test|check|verify|lint|build)[\\w./-]*\\.(?:sh|bash)\\b"
  ].join("|") + ")"
)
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
    const classified = classifyExecuteCall(call?.input)
    const edit = isFileEdit("execute", call?.input)
    if (edit && !(classified.researchCount > 0)) return false
    const blocks = executeResearchEvidence(part.result)
    if (blocks.length) {
      executeEvidence.set(part.id, blocks)
      return true
    }
    if (tokenSaveReadRange(part.result)) return true
    return Boolean(classified.nonIndexedResearch || (edit && classified.researchCount > 0))
  }
  return isResearchCategory(classifyCall(part.name, call?.input))
}

const executeOperationName = text => {
  const segments = [...text.matchAll(/\.\s*([A-Za-z_$][\w$]*)|\[\s*["']([^"']+)["']\s*\]/g)]
    .map(match => match[1] ?? match[2])
  if (segments[0] === "tools" || segments[0] === "tool") segments.shift()
  const name = segments.at(-1) ?? text
  if (segments.includes("tokensave") && /^tokensave_/.test(name) && !name.startsWith("tokensave_tokensave_"))
    return `tokensave_${name}`
  if (segments.includes("ragsave") && /^rag_/.test(name) && !name.startsWith("ragsave_rag_"))
    return `ragsave_${name}`
  return name
}
const shellSearchText = command => Boolean(splitShellSegments(command)?.some(segment =>
  shellSearchCommand.test(segment.trim())))
const shellSegmentMatches = (command, pattern) => Boolean(splitShellSegments(command)?.some(segment =>
  pattern.test(segment.replace(/^do\s+/, "").trim())))
const shellNoOpOnly = command => {
  const segments = splitShellSegments(command)
  return Boolean(segments?.length) && segments.every(segment => {
    const text = segment.replace(/^do\s+/, "").trim()
    return !text || /^cd(?:\s|$)/.test(text) || shellNoOp.test(text)
  })
}
const classifyShellCall = input => {
  const command = input?.command
  if (typeof command !== "string") return "action"
  if (isShellResearch({ name: "shell", input })) return shellSearchText(command) ? "search" : "read"
  if (shellSegmentMatches(command, shellVerifyCommand)) return "verify"
  if (isShellOutputOnly({ name: "shell", input }) || shellNoOpOnly(command)) return "control"
  return "action"
}
const integerValueAt = (node) => {
  const text = node.trim()
  if (!/^(?:0|[1-9]\d*)$/.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : undefined
}
const executeCallInput = (code, match) => {
  const open = code.indexOf("(", match.index + match[0].length)
  if (open < 0) return {}
  const object = objectLiteralAfter(code, open + 1)
  const properties = object && objectProperties(object)
  if (!properties) return {}
  const input = {}
  for (const [key, node] of properties) {
    const value = stringValueAt(node, 0)
    if (value !== null) input[key] = value
    else if (key === "symbols") input.symbols = true
    else if (key === "limit" || key === "max_depth") {
      const integer = integerValueAt(node)
      if (integer === undefined) input[key] = null
      else input[key] = integer
    }
  }
  return input
}
const narrowLookupTools = new Set([
  "tokensave_tokensave_callers",
  "tokensave_tokensave_impact",
  "tokensave_callers",
  "tokensave_impact"
])
const isNarrowLookupCall = (tool, input) => {
  if (!narrowLookupTools.has(tool)) return false
  if (typeof input?.symbol !== "string" || !input.symbol.trim() || input.symbols !== undefined) return false
  if (!Number.isInteger(input.limit) || input.limit <= 0 || input.limit > 3) return false
  if (/impact$/.test(tool))
    return Number.isInteger(input.max_depth) && input.max_depth >= 0 && input.max_depth <= 1
  return input.max_depth === undefined ||
    (Number.isInteger(input.max_depth) && input.max_depth >= 0 && input.max_depth <= 1)
}
const promiseAllRanges = code => {
  const ranges = []
  for (const match of code.matchAll(/\bPromise\s*\.\s*all(?:Settled)?\s*\(/g)) {
    let depth = 0
    let quote = null
    let escaped = false
    let regex = false
    let inClass = false
    let lastSignificant = "("
    for (let index = match.index + match[0].length - 1; index < code.length; index++) {
      const char = code[index]
      if (escaped) { escaped = false; continue }
      if (quote) {
        if (char === "\\" && quote !== "'") { escaped = true; continue }
        if (char === quote) quote = null
        continue
      }
      if (regex) {
        if (char === "\\") { escaped = true; continue }
        if (char === "[") { inClass = true; continue }
        if (char === "]") { inClass = false; continue }
        if (char === "/" && !inClass) { regex = false; lastSignificant = ")" }
        continue
      }
      if (char === "/" && code[index + 1] === "/") {
        const end = code.indexOf("\n", index + 2)
        index = end < 0 ? code.length : end - 1
        continue
      }
      if (char === "/" && code[index + 1] === "*") {
        const end = code.indexOf("*/", index + 2)
        if (end < 0) break
        index = end + 1
        continue
      }
      if (char === "/" && !/[A-Za-z0-9_$)\]]/.test(lastSignificant)) {
        regex = true
        inClass = false
        continue
      }
      if (char === '"' || char === "'" || char === "`") { quote = char; lastSignificant = char; continue }
      if (char === "(") depth++
      else if (char === ")" && --depth === 0) {
        ranges.push([match.index, index])
        break
      }
      if (!/\s/.test(char)) lastSignificant = char
    }
  }
  return ranges
}
const classifyExecuteCall = input => {
  if (isSingleExecuteEdit(input)) return { category: "action", nested: [] }
  const code = input?.code ?? ""
  const matches = executeToolCalls(code)
  if (!matches.length) return { category: "action", nested: [] }
  const nested = matches.map(match => executeOperationName(match[0]))
  const categories = matches.map((match, index) =>
    classifyCall(nested[index], executeCallInput(code, match)))
  const researchCount = nested.filter((name, index) => isResearchCategory(categories[index])).length
  if (!researchCount)
    return {
      category: categories.includes("action") ? "action" : categories.includes("verify") ? "verify" : "control",
      nested
    }
  const ranges = promiseAllRanges(code)
  const parallelGroups = new Set()
  let researchRounds = 0
  for (let index = 0; index < matches.length; index++) {
    if (!isResearchCategory(categories[index])) continue
    const group = ranges.findIndex(([start, end]) => matches[index].index > start && matches[index].index < end)
    if (group < 0) researchRounds++
    else if (!parallelGroups.has(group)) {
      parallelGroups.add(group)
      researchRounds++
    }
  }
  return {
    category: categories.includes("action") ? "action" : researchCount && categories.includes("search") ? "search" : "read",
    nested,
    researchCount,
    researchRounds: Math.max(1, researchRounds),
    hasSearch: categories.includes("search"),
    nonIndexedResearch: nested.some((name, index) =>
      isResearchCategory(categories[index]) && !isIndexedResearchTool(name) && name !== "ragsave_rag_search"),
    parallel: parallelGroups.size > 0
  }
}
function classifyCall(tool, input) {
  if (tool === "execute") return classifyExecuteCall(input)
  if (shellTools.has(tool)) return classifyShellCall(input)
  if (researchTools.has(tool)) return nativeSearchTools.has(tool) ? "search" : "read"
  if (isIndexedResearchTool(tool))
    return isIndexedDirectReadTool(tool) || isNarrowLookupCall(tool, input) ? "read" : "search"
  if (isArtifactReader(tool)) return "read"
  if (tool === "tokensave_tokensave_more") return "read"
  if (tool === "tokensave_tokensave_status" || tool === "ragsave_rag_status") return "control"
  if (tool === "context_cache") {
    if (input?.action === "verify") return "verify"
    return input?.action === "complete" ? "action" : "control"
  }
  if (tool === "subagent" || tool === "task") return "action"
  if (auxiliaryTools.has(tool) || tool === "context_cache_restore") return "control"
  return "action"
}
const isResearchCategory = category => researchCategories.has(category)
const categoryOf = call => {
  const result = classifyCall(call?.name, call?.input)
  return typeof result === "string" ? result : result.category
}

const repeatable = name => researchTools.has(name) || shellTools.has(name) ||
  auxiliaryTools.has(name) || isIndexedResearchTool(name) || isArtifactReader(name) || name === "ragsave_rag_search"
const isReadOnlyAgent = agent =>
  agent !== "build" && !workerProfiles.includes(canonicalProfile(agent))
const researchModeOf = state => {
  const total = state?.progress?.rounds?.length ?? 0
  if (total >= contextPolicy.opencode.researchStopAfter) return researchModes.ACTION
  if (total >= contextPolicy.opencode.researchActionAfter) return researchModes.FOCUSED
  return researchModes.RESEARCH
}
const executeToolCallPattern = /\btools?\s*(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[\s*["'][^"']+["']\s*\])+|(?<![.\w$])(?:tokensave|ragsave|rag)_[a-z_]+/g
const executeToolCalls = code =>
  typeof code === "string" ? [...code.matchAll(executeToolCallPattern)] : []
const isSingleExecuteEdit = input => {
  if (!isFileEdit("execute", input)) return false
  const calls = executeToolCalls(input?.code)
  return calls.length === 1
}
const executeEditTargets = input => {
  const code = input?.code
  if (typeof code !== "string") return []
  const targets = []
  for (const call of executeToolCalls(code)) {
    if (!isFileEdit(executeOperationName(call[0]), {})) continue
    const values = executeCallInput(code, call)
    const target = values.path ?? values.file
    if (typeof target === "string" && target) targets.push(target)
  }
  return targets
}
const blockedNestedResearch = (tool, input) => {
  if (tool !== "execute") return false
  const classified = classifyExecuteCall(input)
  return classified.nested?.some(name => isResearchCategory(classifyCall(name, {}))) ?? false
}
const noOpEditText = text => {
  const first = text.trim().split(/\r?\n/, 1)[0] ?? ""
  return /^(?:no changes?\b|nothing to (?:change|edit)\b|0 (?:changes|files)\b|applied 0 (?:changes|files)\b|not modified\b|already (?:applied|exists|identical)\b|(?:unchanged|skipped)(?=\s|$|[:=-]))/i.test(first)
}
const verifyFingerprint = text => text
  .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<time>")
  .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>")
  .replace(/\b\d+(?:\.\d+)?\s*(?:ms|sec|seconds|s)\b/gi, "<duration>")
  .replace(/\b(?:pid|PID)[=:\s]+\d+/g, "<pid>")
const editArguments = call => {
  if (call?.name !== "execute") {
    const input = call?.input ?? {}
    return [{ oldString: input.oldString ?? input.old_string, newString: input.newString ?? input.new_string }]
  }
  const code = call.input?.code
  if (typeof code !== "string") return []
  return executeToolCalls(code)
    .filter(match => isFileEdit(executeOperationName(match[0]), {}))
    .map(match => {
      const input = executeCallInput(code, match)
      return { oldString: input.oldString ?? input.old_string, newString: input.newString ?? input.new_string }
    })
}
const isNoOpEdit = (call, text) => {
  if (noOpEditText(text)) return true
  const pairs = editArguments(call).filter(pair =>
    typeof pair.oldString === "string" && typeof pair.newString === "string")
  return pairs.length > 0 && pairs.every(pair => pair.oldString === pair.newString)
}
const hasVerifiedStatus = (value, depth = 0) => {
  if (depth > 8 || value == null) return false
  if (typeof value === "string") {
    const body = value.trim()
    if (!body || !/^(?:\[|\{|")/.test(body)) return false
    try {
      return hasVerifiedStatus(JSON.parse(body), depth + 1)
    } catch {
      return false
    }
  }
  if (Array.isArray(value))
    return value.some(item => hasVerifiedStatus(item, depth + 1))
  if (typeof value !== "object") return false
  if (value.status === "VERIFIED") return true
  return Object.values(value).some(item => hasVerifiedStatus(item, depth + 1))
}
const verifyActionKey = (call, text, category = categoryOf(call)) => {
  if (category !== "verify") return null
  const code = call.input?.code ?? ""
  const cachedVerify = call.name === "context_cache" ||
    (call.name === "execute" && executeToolCalls(code).some(match =>
      executeOperationName(match[0]) === "context_cache" &&
      executeCallInput(code, match).action === "verify"))
  if (cachedVerify && !hasVerifiedStatus(text)) return null
  return stableKey([call.name, call.input, verifyFingerprint(text)])
}
const isProgressAction = (call, result, verifySeen = new Set(), editEpoch = 0, classified) => {
  if (!call || !result || ["error", "error-text"].includes(result.type)) return false
  const text = readResultBlocks(result).join("\n").trim()
  if (!text) return false
  const edit = isFileEdit(call.name, call.input)
  if (edit) {
    if (isNoOpEdit(call, text)) return false
    const targets = call.name === "execute"
      ? executeEditTargets(call.input)
      : briefEditTargets(call.name, call.input)
    if (!targets.length) return call.name === "execute" &&
      !/(?:^|\/)\.opencode\/plans\//.test((call.input?.code ?? "").replace(/\\/g, "/"))
    return targets.some(target => !/(?:^|\/)\.opencode\/plans\//.test(target.replace(/\\/g, "/")))
  }
  const category = classified?.category ?? categoryOf(call)
  if (category === "verify") {
    const key = classified && "verifyKey" in classified
      ? classified.verifyKey
      : verifyActionKey(call, text, category)
    if (!key) return false
    const stamped = `${key}@${editEpoch}`
    if (verifySeen.has(stamped)) return false
    verifySeen.add(stamped)
    return true
  }
  if (call.name === "context_cache") {
    if (cacheCompletion(call.input, result)) return true
    return false
  }
  if (call.name === "subagent" || call.name === "task") {
    if (/^(?:subagent|task|session)\b[^\n]{0,100}\b(?:started|queued|running|pending|launched)\b/i.test(text)) return false
    try {
      if (/^(?:started|queued|running|pending|launched)$/.test(JSON.parse(text)?.status ?? "")) return false
    } catch { /* Completed tool output may be plain text. */ }
    return true
  }
  if (category === "action" && !["execute", ...shellTools].includes(call.name)) return false
  if (shellTools.has(call.name)) return category === "action"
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
  const calls = new Map(), seen = new Map(carried?.seen ?? []), observed = new Set(), executeEvidence = new Map()
  const verifySeen = new Set(carried?.verified ?? [])
  let rounds = [], reads = [], latest = [], repeated = [], batch = []
  let reset = false, edits = carried?.edits ?? 0

  const flush = () => {
    if (!batch.length) return
    const findings = [], repeats = []
    let action = false, edit = false, roundCount = 1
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
      if (previous && previous !== part.id) repeats.push({
        part, previous, kind: retainedHere ? "complete" : kind, schema: Boolean(error && schemaMissingKey(error))
      })
      for (const key of hashes) if (!seen.has(key)) seen.set(key, part.id)
      if (complete) seen.set("id:" + part.id, part.id)
      if (research) {
        findings.push(part)
        if (part.name === "execute") {
          const classified = classifyExecuteCall(call?.input)
          if ((classified.researchRounds ?? 1) > 1)
            roundCount = Math.max(roundCount, classified.researchRounds)
        }
      }
      const category = call ? categoryOf(call) : null
      const verifyKey = category === "verify"
        ? verifyActionKey(call, readResultBlocks(part.result).join("\n").trim(), category)
        : null
      const classified = { category, verifyKey }
      const replay = previous === part.id
      const retryVerify = Boolean(previous) && !replay && !actionIDs.has(part.id) &&
        Boolean(verifyKey)
      const progressAction = !previous
        ? isProgressAction(call, part.result, verifySeen, edits, classified)
        : retryVerify && isProgressAction(call, part.result, verifySeen, edits, classified)
      if (progressAction) {
        action = true
        const fresh = !actionIDs.has(part.id)
        if (fresh && isFileEdit(call.name, call.input)) edits++
        edit ||= isFileEdit(call.name, call.input) || cacheCompletion(call.input, part.result) !== null
        if (fresh) {
          prior = []
          reset = true
        }
        actionIDs.add(part.id)
      }
    }
    if (action) {
      rounds = []
      reads = []
    } else if (findings.length) {
      for (let index = 0; index < roundCount; index++)
        rounds.push({ ids: findings.map(part => part.id) })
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
  return {
    rounds: allRounds,
    actionIDs,
    reads,
    latest,
    repeated,
    reset,
    edits,
    seen: [...seen],
    verified: [...verifySeen]
  }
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
      recoveries: progress.reset ? [] : (state.progress?.recoveries ?? []),
      epoch: (state.progress?.epoch ?? 0) + (progress.reset ? 1 : 0),
      edits: progress.edits,
      seen: progress.seen,
      verified: progress.verified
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
  const { rounds, reads, latest: latestReads, repeated } = progress
  const total = rounds.length
  const mode = total >= contextPolicy.opencode.researchStopAfter ? researchModes.ACTION
    : total >= threshold ? researchModes.FOCUSED : researchModes.RESEARCH
  const continuation = latestReads.some(part => {
    const range = researchRange(part)
    return range?.next !== undefined || range?.hasArtifact
  })
  const readOnly = isReadOnlyAgent(event.agent)
  if (event.tools && typeof event.tools === "object") for (const name of Object.keys(event.tools)) {
    const category = classifyCall(name, {})
    if (mode === researchModes.ACTION) {
      const keep = !readOnly || category === "control" || name === "execute"
      if (isResearchCategory(category) || !keep) delete event.tools[name]
    } else if (mode === researchModes.FOCUSED && category === "search") delete event.tools[name]
  }
  const active = Boolean(mode !== researchModes.RESEARCH || repeated.length || continuation || state?.resume && total > 0)
  if (!active && !hints.size) return
  if (mode === researchModes.ACTION) {
    appendResearchGuidance(event, modeMessage(researchModes.ACTION))
    return
  }
  if (!active) {
    appendResearchGuidance(event, "Harness research: " + [...hints].join(" ") + " Continue the assigned task with available evidence.")
    return
  }
  if (mode === researchModes.FOCUSED && !repeated.length && !hints.size && !latestReads.length) {
    appendResearchGuidance(event, modeMessage(researchModes.FOCUSED, total))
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
  const level = `${repeated.length ? "Repeated approach. " : ""}${mode === researchModes.FOCUSED
    ? `${total} research rounds since the last action. ` : ""}`
  const closing = mode === researchModes.FOCUSED ? `${focusedInstruction} ${action}` : action
  const text = `Harness research: ${level}${[...hints, instruction].join(" ")} ${closing}`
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
        compactionStart: null,
        compactionFinishedOrder: null,
        finishedCompactionEvents: new Set(),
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
      let resumeClosed = false
      if (s?.resume) {
        const resumePlan = await readPlan(context, event.sessionID)
        if (resumePlan?.completedAt && resumePlan.completedAt >= (s.startedAt ?? 0)) {
          s.progress = undefined
          s.carriedProgress = undefined
          resumeClosed = true
        }
      }
      if (!resumeClosed)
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
      const mode = closed ? null : researchModeOf(s)
      const reference = closed ? "" : await contextCache.reference(event.sessionID)
      const cached = reference
        ? reference.split("\n").filter((line) => !projectedLines.has(line)).join("\n")
        : ""
      const roundTotal = s.progress?.rounds?.length ?? 0
      const researchGuidanceEmitted = event.messages.some(message =>
        message.role === "user" &&
        (Array.isArray(message.content) ? message.content : []).some(part =>
          typeof part?.text === "string" && part.text.startsWith("Harness research:")))
      const modeResume = closed || researchGuidanceEmitted
        ? ""
        : mode === researchModes.ACTION
          ? modeMessage(researchModes.ACTION)
          : mode === researchModes.FOCUSED
            ? modeMessage(researchModes.FOCUSED, roundTotal)
            : ""
      const recoveryTotal = s.progress?.recoveries?.length ?? 0
      const progressResume = mode && roundTotal
        ? `Research checkpoint: ${roundTotal} research round(s) since the last confirmed action; recoveries used ${recoveryTotal}/${contextPolicy.opencode.researchRecoveryLimit}.`
        : ""
      const cacheInstructions = [modeResume, progressResume, cached].filter(Boolean).join("\n") ||
        (closed ? "" : "No cached ranges. Do not rebuild the plan; follow the current resume instructions.")
      const resume = {
        type: "text",
        text: [
          "Harness resume after compaction:",
          cacheInstructions,
          !closed && skills.size
            ? `Active skills before compaction: ${[...skills].join(", ")}. Select only skills relevant to the current step. Reload only a skill whose text is missing from the current context or has changed; do not load the same skill twice while its current text is present; a name alone does not prove its text is loaded.`
            : "",
          closed
            ? "Resume protocol: the previous plan is complete. Continue only the current user request."
            : acceptanceBlockerNotice(plan) || "Resume protocol: continue the next unfinished step authorized by the plan or user request. Reuse confirmed findings and cached ranges without repeating completed research or checks. Prefer named ranges; read a whole file only when you need the entire contract of a small file."
        ].filter(Boolean).join("\n")
      }
      resumeParts.add(resume)
      event.messages.push({ role: "user", content: [resume] })
    }
  })

  await context.tool.hook("execute.before", async (event) => {
    if (!event.sessionID) return
    const s = state(event.sessionID)
    const mode = researchModeOf(s)
    if (mode === researchModes.RESEARCH) return
    let agent = s.agent ?? event.agent
    if (!agent) {
      const session = await context.session.get?.({ sessionID: event.sessionID })
        .catch(() => undefined)
      agent = session?.agent
    }
    const classified = classifyCall(event.tool, event.input)
    const category = typeof classified === "string" ? classified : classified.category
    const nested = typeof classified === "object" ? classified : null
    const nestedResearch = nested?.researchCount ?? (blockedNestedResearch(event.tool, event.input) ? 1 : 0)
    const research = isResearchCategory(category) || nestedResearch > 0
    if (mode === researchModes.FOCUSED) {
      if (category === "search" || nested?.hasSearch)
        throw new Error(`Harness research: ${focusedInstruction}`)
      return
    }
    if (isReadOnlyAgent(agent) && category !== "control" && !research)
      throw new Error(`Harness research: ${actionInstruction}`)
    if (!research) {
      if (event.tool === "execute" && !isSingleExecuteEdit(event.input) &&
          !(nested?.nested?.length))
        throw new Error(`Harness research: ${actionInstruction} Call a concrete action tool or one targeted recovery instead of a no-op execute.`)
      return
    }
    const recoveries = s.progress.recoveries ?? []
    const singleTarget = event.tool !== "execute" || (nestedResearch === 1 && category !== "action")
    const opKey = stableKey([event.tool, event.input])
    const repeated = recoveries.some(entry => entry.opKey === opKey)
    if (singleTarget && !repeated &&
        recoveries.length < contextPolicy.opencode.researchRecoveryLimit) {
      const plan = await readPlan(context, event.sessionID).catch(() => null)
      const entry = {
        id: `recovery-${(s.progress.epoch ?? 0)}-${recoveries.length + 1}-${createHash("sha256").update(opKey).digest("hex").slice(0, 12)}`,
        opKey,
        operation: event.tool,
        planID: plan?.id ?? null,
        stage: plan?.stage ?? null
      }
      s.progress.recoveries = [...recoveries, entry]
      if (s.carriedProgress) s.carriedProgress = s.progress
      return
    }
    const guidance = repeated ? repeatRecoveryInstruction
      : recoveries.length >= contextPolicy.opencode.researchRecoveryLimit ? strategyInstruction
        : "Only one targeted recovery is allowed per call; execute the required action instead."
    throw new Error(`Harness research: ${actionInstruction} ${guidance}`)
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
    startCompaction(sessionID, meta = {}) {
      if (!sessionID) return false
      const s = sessions.get(sessionID)
      if (!s) return false
      const order = compactionOrderOf(meta)
      if (
        s.compactionFinishedOrder &&
        compareCompactionOrder(order, s.compactionFinishedOrder) < 0
      )
        return false
      if (
        s.compacting &&
        s.compactionStart &&
        compareCompactionOrder(order, s.compactionStart) <= 0
      )
        return false
      s.compacting = true
      s.compactionStart = order
      return true
    },
    finishCompaction(sessionID, completed, meta = {}) {
      if (!sessionID) return false
      const s = sessions.get(sessionID)
      if (!s) return false
      if (meta?.id) {
        if (s.finishedCompactionEvents.has(meta.id)) return false
        s.finishedCompactionEvents.add(meta.id)
        if (s.finishedCompactionEvents.size > 100)
          s.finishedCompactionEvents.delete(
            s.finishedCompactionEvents.values().next().value
          )
      }
      if (!s.compacting) return false
      if (
        s.compactionStart &&
        compareCompactionOrder(meta, s.compactionStart) < 0
      )
        return false
      s.compacting = false
      s.compactionStart = null
      s.compactionFinishedOrder = compactionOrderOf(meta)
      if (!completed) return true
      s.resume = s.taskClosed ? null : new Set([...(s.resume ?? []), ...s.skills])
      s.skills.clear()
      s.skillVersions.clear()
      s.carriedProgress = s.taskClosed ? undefined : s.progress
      return true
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
