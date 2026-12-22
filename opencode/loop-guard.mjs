import { constants } from "node:fs"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { parse } from "acorn"
import { artifactReaderName, mcpArtifactReaderName } from "../ai-hooks/bin/context-artifact.mjs"
import { contextPolicy } from "../ai-hooks/bin/context-policy.mjs"
import { briefEditTargets, isFileEdit } from "./brief-edits.mjs"
import { deduplicateContext } from "./context-cache.mjs"
import { projectedTextLines } from "./instructions.mjs"
import { boundToolResult, registerArtifactReader } from "./output-bounds.mjs"
import { sanitizeMessageTexts } from "./dsml.mjs"
import { inside } from "./local-state.mjs"
import { acceptanceBlockerNotice, readPlan } from "./plan-store.mjs"
import { compareCompactionOrder, compactionOrderOf } from "./session-compaction.mjs"
import { cacheCompletion, cacheLifecycleKey, executeResearchEvidence, executeTokenSaveReadInput, isIndexedResearchTool, isUnchangedRead, nativeReadContinuation, recordedCacheCompletion, readResultBlocks, researchEvidence, tokenSaveReadRange } from "./read-results.mjs"
import { projectIndexMarkers } from "./retrieval-routing.mjs"
import { canonicalProfile, researchProfiles, workerProfiles } from "./subagent-profiles.mjs"
import { createGuidance, isSyntheticGuidanceMessage } from "./guidance.mjs"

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

const researchModes = Object.freeze({ RESEARCH: "research", FOCUSED: "focused", ACTION: "action" })
const actionInstruction = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
const readOnlyActionInstruction = "Research is closed for this checkpoint. For read-only work, no action remains: Answer the supported read-only question now using retained evidence. If one decision-critical fact is missing, use only a remaining targeted recovery for that fact. Do not attempt actions or continue broad research."
const readOnlyExhaustedInstruction = "Research is closed for this checkpoint. For read-only work, no action remains: Answer the supported read-only question now using retained evidence. Do not continue research or repeat rejected calls."
const actionInstructionFor = (readOnly, exhausted = false) => readOnly
  ? exhausted ? readOnlyExhaustedInstruction : readOnlyActionInstruction
  : actionInstruction
const focusedInstruction = total => {
  const remaining = contextPolicy.opencode.researchStopAfter - total
  return `${total} research rounds since the last action. ${remaining} research round${remaining === 1 ? "" : "s"} remaining before the action checkpoint. Focus on missing evidence. For full_result use the artifact reader named in the preview.`
}
const repeatRecoveryInstruction = "This targeted recovery was already used; change strategy or delegate the next step instead of repeating it."
const strategyInstruction = "All targeted recoveries are used without confirmed progress; change strategy or delegate the next step using retained evidence."
const readOnlyRepeatRecoveryInstruction = "This targeted recovery was already used; change strategy or answer the supported read-only question using retained evidence instead of repeating it."
const readOnlyStrategyInstruction = "All targeted recoveries are used without confirmed progress; answer the supported read-only question using retained evidence."
const readOnlyRecoveryInstruction = "Only one targeted recovery is allowed per call; answer the supported read-only question using retained evidence."
const recoveryLimit = contextPolicy.opencode.researchRecoveryLimit
const recoveryExhausted = progress =>
  (progress?.recoveries?.length ?? 0) >= recoveryLimit ||
  (progress?.attempts ?? 0) >= recoveryLimit
const modeMessage = (mode, total = 0, readOnly = false, exhausted = false) => mode === researchModes.ACTION
  ? `Harness research: ${actionInstructionFor(readOnly, exhausted)}`
  : mode === researchModes.FOCUSED
    ? `Harness research: ${focusedInstruction(total)}`
    : ""
const researchTools = new Set(["read", "grep", "glob", "webfetch", "websearch"])
const shellTools = new Set(["shell", "bash"])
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
    const edit = isGuardEdit("execute", call?.input)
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

const literalString = node => {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value
  if (node?.type === "TemplateLiteral" && !node.expressions.length) return node.quasis[0].value.cooked
}
const executeOperationName = callee => {
  const head = callee?.type === "ChainExpression" ? callee.expression : callee
  if (head?.type === "MemberExpression") {
    const key = head.computed ? literalString(head.property) : head.property?.name
    if (["call", "apply", "bind"].includes(key) && executeOperationName(head.object))
      return undefined
  }
  const segments = []
  let node = callee
  while (node?.type === "MemberExpression" || node?.type === "ChainExpression") {
    if (node.type === "ChainExpression") {
      node = node.expression
      continue
    }
    const key = node.computed ? literalString(node.property) : node.property?.name
    if (!key) return
    segments.push(key)
    node = node.object
  }
  if (node?.type !== "Identifier") return
  if (!segments.length) return /^(?:tokensave|ragsave|rag)_/.test(node.name) ? node.name : undefined
  if (node.name !== "tools" && node.name !== "tool") return
  const name = segments[0]
  if (segments.includes("tokensave") && /^tokensave_/.test(name) && !name.startsWith("tokensave_tokensave_"))
    return `tokensave_${name}`
  if (segments.includes("ragsave") && /^rag_/.test(name) && !name.startsWith("ragsave_rag_"))
    return `ragsave_${name}`
  return name
}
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
  if (isShellResearch({ name: "shell", input })) return "research"
  if (shellSegmentMatches(command, shellVerifyCommand)) return "verify"
  if (isShellOutputOnly({ name: "shell", input }) || shellNoOpOnly(command)) return "control"
  return "action"
}
const executeCallInputState = new WeakMap()
const staticJsonValue = node => {
  if (node?.type === "Literal") {
    const value = node.value
    if (typeof value === "string" || typeof value === "boolean" || value === null ||
        (typeof value === "number" && Number.isFinite(value)))
      return value
  }
  if (node?.type === "TemplateLiteral" && !node.expressions.length) {
    const value = node.quasis[0].value.cooked
    if (typeof value === "string") return value
  }
  return undefined
}
const executeCallInput = object => {
  const input = Object.create(null)
  const state = { open: false }
  executeCallInputState.set(input, state)
  if (!object) return input
  if (object.type !== "ObjectExpression") {
    state.open = true
    return input
  }
  const unknownPriorValues = () => {
    for (const key of Object.keys(input)) input[key] = undefined
  }
  for (const property of object.properties) {
    if (property.type !== "Property") {
      state.open = true
      unknownPriorValues()
      continue
    }
    const key = !property.computed && property.key.type === "Identifier" ? property.key.name : literalString(property.key)
    if (key === undefined) {
      state.open = true
      unknownPriorValues()
      continue
    }
    input[key] = staticJsonValue(property.value)
  }
  return input
}
const patternNames = (node, names = []) => {
  if (!node) return names
  if (node.type === "Identifier") names.push(node.name)
  else if (node.type === "ObjectPattern") {
    for (const property of node.properties)
      patternNames(property.type === "RestElement" ? property.argument : property.value, names)
  } else if (node.type === "ArrayPattern") {
    for (const item of node.elements) patternNames(item, names)
  } else if (node.type === "AssignmentPattern") patternNames(node.left, names)
  else if (node.type === "RestElement") patternNames(node.argument, names)
  return names
}
const addLexicalDeclarations = (statements, names) => {
  for (let statement of statements ?? []) {
    if (statement?.type === "ExportNamedDeclaration" || statement?.type === "ExportDefaultDeclaration")
      statement = statement.declaration
    if (!statement) continue
    if (statement.type === "VariableDeclaration" && statement.kind !== "var") {
      for (const declaration of statement.declarations)
        for (const name of patternNames(declaration.id)) names.add(name)
    } else if ((statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") && statement.id)
      names.add(statement.id.name)
    else if (statement.type === "ImportDeclaration")
      for (const specifier of statement.specifiers) names.add(specifier.local.name)
  }
  return names
}
const addHoistedVariables = (node, names) => {
  if (!node || typeof node !== "object") return names
  if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ClassDeclaration", "ClassExpression"].includes(node.type))
    return names
  if (node.type === "VariableDeclaration" && node.kind === "var") {
    for (const declaration of node.declarations)
      for (const name of patternNames(declaration.id)) names.add(name)
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) addHoistedVariables(child, names)
    } else if (value?.type) addHoistedVariables(value, names)
  }
  return names
}
const calleeRootIdentifier = callee => {
  let node = callee
  while (node?.type === "ChainExpression" || node?.type === "MemberExpression")
    node = node.type === "ChainExpression" ? node.expression : node.object
  return node?.type === "Identifier" ? node : null
}
const parsedCalls = new WeakMap()
const executeToolCalls = input => {
  const code = input?.code
  if (typeof code !== "string") return []
  const cached = parsedCalls.get(input)
  if (cached?.code === code) return cached.calls
  const calls = []
  let program
  try {
    program = parse(code, { ecmaVersion: "latest", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true })
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error
    return []
  }
  let dynamic = false
  let repeatableDepth = 0
  const resolvedRoots = new Set()
  const isShadowed = (name, scopes) => scopes.some(scope => scope.has(name))
  const inRepeatable = fn => {
    repeatableDepth++
    try {
      return fn()
    } finally {
      repeatableDepth--
    }
  }
  function visitPattern(node, scopes, parent, group) {
    if (!node) return
    if (node.type === "Identifier") return
    if (node.type === "ObjectPattern") {
      for (const property of node.properties) {
        if (property.type === "RestElement") visitPattern(property.argument, scopes, property, group)
        else {
          if (property.computed) visit(property.key, scopes, property, group)
          visitPattern(property.value, scopes, property, group)
        }
      }
      return
    }
    if (node.type === "ArrayPattern") {
      for (const item of node.elements) visitPattern(item, scopes, node, group)
      return
    }
    if (node.type === "AssignmentPattern") {
      visitPattern(node.left, scopes, node, group)
      visit(node.right, scopes, node, group)
      return
    }
    if (node.type === "RestElement") {
      visitPattern(node.argument, scopes, node, group)
      return
    }
    visit(node, scopes, parent, group)
  }
  function visit(node, scopes, parent, group) {
    if (!node || typeof node !== "object") return
    switch (node.type) {
      case "Program": {
        const names = addLexicalDeclarations(node.body, new Set())
        addHoistedVariables(node, names)
        const inner = [...scopes, names]
        for (const statement of node.body) visit(statement, inner, node, group)
        return
      }
      case "BlockStatement":
      case "StaticBlock": {
        const names = addLexicalDeclarations(node.body, new Set())
        const inner = [...scopes, names]
        for (const statement of node.body) visit(statement, inner, node, group)
        return
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const names = new Set()
        if (node.type === "FunctionExpression" && node.id) names.add(node.id.name)
        for (const param of node.params)
          for (const name of patternNames(param)) names.add(name)
        addHoistedVariables(node.body, names)
        const inner = [...scopes, names]
        const singleIife = node.type !== "FunctionDeclaration" && !node.id &&
          parent?.type === "CallExpression" && parent.callee === node &&
          repeatableDepth === 0
        const visitFunction = () => {
          for (const param of node.params) visitPattern(param, inner, node, group)
          if (node.body) visit(node.body, inner, node, group)
        }
        if (singleIife) visitFunction()
        else inRepeatable(visitFunction)
        return
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        const names = new Set()
        if (node.type === "ClassExpression" && node.id) names.add(node.id.name)
        const inner = names.size ? [...scopes, names] : scopes
        if (node.superClass) visit(node.superClass, inner, node, group)
        visit(node.body, inner, node, group)
        return
      }
      case "ClassBody": {
        for (const child of node.body) visit(child, scopes, node, group)
        return
      }
      case "MethodDefinition":
      case "PropertyDefinition": {
        if (node.computed && node.key) visit(node.key, scopes, node, group)
        if (node.value) visit(node.value, scopes, node, group)
        return
      }
      case "Property": {
        if (node.computed) visit(node.key, scopes, node, group)
        visit(node.value, scopes, node, group)
        return
      }
      case "MemberExpression": {
        if (node.computed) visit(node.property, scopes, node, group)
        visit(node.object, scopes, node, group)
        return
      }
      case "ChainExpression": {
        visit(node.expression, scopes, node, group)
        return
      }
      case "CatchClause": {
        const names = new Set(patternNames(node.param))
        const inner = [...scopes, names]
        if (node.param) visitPattern(node.param, inner, node, group)
        visit(node.body, inner, node, group)
        return
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const declaration = node.type === "ForStatement" ? node.init : node.left
        const names = new Set()
        if (declaration?.type === "VariableDeclaration" && declaration.kind !== "var") {
          for (const item of declaration.declarations)
            for (const name of patternNames(item.id)) names.add(name)
        }
        const inner = names.size ? [...scopes, names] : scopes
        inRepeatable(() => {
          if (node.type === "ForStatement") {
            if (node.init) visit(node.init, inner, node, group)
            if (node.test) visit(node.test, inner, node, group)
            if (node.update) visit(node.update, inner, node, group)
          } else {
            if (node.left) visit(node.left, inner, node, group)
            if (node.right) visit(node.right, inner, node, group)
          }
          if (node.body) visit(node.body, inner, node, group)
        })
        return
      }
      case "WhileStatement":
      case "DoWhileStatement": {
        inRepeatable(() => {
          if (node.test) visit(node.test, scopes, node, group)
          if (node.body) visit(node.body, scopes, node, group)
        })
        return
      }
      case "VariableDeclaration": {
        for (const declaration of node.declarations) {
          visitPattern(declaration.id, scopes, declaration, group)
          if (declaration.init) visit(declaration.init, scopes, declaration, group)
        }
        return
      }
      case "ImportDeclaration":
        return
      case "SwitchStatement": {
        visit(node.discriminant, scopes, node, group)
        const names = new Set()
        for (const switchCase of node.cases) addLexicalDeclarations(switchCase.consequent, names)
        const inner = [...scopes, names]
        for (const switchCase of node.cases) visit(switchCase, inner, node, group)
        return
      }
      case "CallExpression": {
        const callee = node.callee
        const name = executeOperationName(callee)
        const root = name ? calleeRootIdentifier(callee) : null
        if (name && root && !isShadowed(root.name, scopes)) {
          calls.push({
            name,
            input: executeCallInput(node.arguments[0]),
            group,
            repeatable: repeatableDepth > 0
          })
          resolvedRoots.add(root)
        }
        let childGroup = group
        if (callee.type === "MemberExpression" && callee.object.name === "Promise" &&
            ["all", "allSettled"].includes(callee.computed ? literalString(callee.property) : callee.property.name))
          childGroup ??= node.start
        visit(callee, scopes, node, childGroup)
        for (const argument of node.arguments) visit(argument, scopes, node, childGroup)
        return
      }
      case "Identifier": {
        if (parent) {
          if (parent.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand) return
          if (parent.type === "MemberExpression" && parent.property === node && !parent.computed) return
          if ((parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") &&
              parent.key === node && !parent.computed) return
          if ((parent.type === "LabeledStatement" && parent.label === node) ||
              ((parent.type === "BreakStatement" || parent.type === "ContinueStatement") && parent.label === node))
            return
        }
        if ((node.name === "tools" || node.name === "tool") &&
            !isShadowed(node.name, scopes) && !resolvedRoots.has(node))
          dynamic = true
        return
      }
      default: {
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) {
            for (const child of value) if (child?.type) visit(child, scopes, node, group)
          } else if (value?.type) visit(value, scopes, node, group)
        }
      }
    }
  }
  visit(program, [], null, undefined)
  calls.dynamic = dynamic
  parsedCalls.set(input, { code, calls })
  return calls
}
const classifyExecuteCall = input => {
  const matches = executeToolCalls(input)
  const dynamic = Boolean(matches.dynamic)
  if (!matches.length)
    return dynamic
      ? { category: "research", nested: [], researchCount: 1, researchRounds: 1, nonIndexedResearch: true, dynamic: true, parallel: false }
      : { category: "action", nested: [] }
  const nested = matches.map(match => match.name)
  const categories = matches.map(match => classifyCall(match.name, match.input))
  const researchCount = nested.filter((name, index) => isResearchCategory(categories[index])).length
  if (!researchCount && !dynamic)
    return {
      category: categories.includes("action") ? "action" : categories.includes("verify") ? "verify" : "control",
      nested
    }
  const parallelGroups = new Set()
  let researchRounds = 0
  for (let index = 0; index < matches.length; index++) {
    if (!isResearchCategory(categories[index])) continue
    const group = matches[index].group
    if (group === undefined) researchRounds++
    else if (!parallelGroups.has(group)) {
      parallelGroups.add(group)
      researchRounds++
    }
  }
  const repeatable = matches.some((match, index) =>
    match.repeatable && isResearchCategory(categories[index]))
  return {
    category: dynamic || !categories.includes("action") ? "research" : "action",
    nested,
    researchCount: researchCount + (dynamic ? 1 : 0),
    researchRounds: Math.max(1, researchRounds),
    nonIndexedResearch: dynamic || nested.some((name, index) =>
      isResearchCategory(categories[index]) && !isIndexedResearchTool(name) && name !== "ragsave_rag_search"),
    parallel: parallelGroups.size > 0,
    ...(repeatable ? { repeatable: true } : {}),
    ...(dynamic ? { dynamic: true } : {})
  }
}
function classifyCall(tool, input) {
  if (tool === "execute") return classifyExecuteCall(input)
  if (shellTools.has(tool)) return classifyShellCall(input)
  if (researchTools.has(tool) || isIndexedResearchTool(tool) || isArtifactReader(tool) ||
      tool === "tokensave_tokensave_more") return "research"
  if (tool === "tokensave_tokensave_status" || tool === "ragsave_rag_status") return "control"
  if (tool === "context_cache") {
    if (input?.action === "verify") return "verify"
    return input?.action === "complete" ? "action" : "control"
  }
  if (tool === "subagent" || tool === "task") return "action"
  if (auxiliaryTools.has(tool) || tool === "context_cache_restore") return "control"
  return "action"
}
const isResearchCategory = category => category === "research"
const categoryOf = call => {
  const result = classifyCall(call?.name, call?.input)
  return typeof result === "string" ? result : result.category
}

const repeatable = name => researchTools.has(name) || shellTools.has(name) ||
  auxiliaryTools.has(name) || isIndexedResearchTool(name) || isArtifactReader(name) || name === "ragsave_rag_search"
const isReadOnlyAgent = agent =>
  agent !== "build" && !workerProfiles.includes(canonicalProfile(agent))
const researchModeOf = total => {
  if (total >= contextPolicy.opencode.researchStopAfter) return researchModes.ACTION
  if (total >= contextPolicy.opencode.researchActionAfter) return researchModes.FOCUSED
  return researchModes.RESEARCH
}
const isGuardEdit = (tool, input) => tool === "execute"
  ? executeToolCalls(input).some(call => isFileEdit(call.name, call.input))
  : isFileEdit(tool, input)
const executeEditTargets = input => {
  const targets = []
  for (const { name, input: values } of executeToolCalls(input)) {
    if (!isFileEdit(name, values)) continue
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
const operationKey = (tool, input) => stableKey([tool, input])
const staticResearchOperations = input => executeToolCalls(input)
  .filter(match => isResearchCategory(classifyCall(match.name, match.input)))
  .map(match => {
    const state = executeCallInputState.get(match.input)
    const complete = Boolean(state) && !state.open &&
      Object.values(match.input).every(value => value !== undefined)
    const opKey = operationKey(match.name, match.input)
    return {
      name: match.name,
      input: match.input,
      opKey,
      complete
    }
  })
const operationMatches = (expected, tool, input) => {
  if (!expected || expected.name !== tool) return false
  if (!expected.input || typeof expected.input !== "object" ||
      !input || typeof input !== "object") return false
  const open = executeCallInputState.get(expected.input)?.open === true
  const expectedKeys = Object.keys(expected.input)
  const actualKeys = Object.keys(input)
  if (!expectedKeys.length && !open) return actualKeys.length === 0
  const actualKeySet = new Set(actualKeys)
  if (!expectedKeys.every(key => {
    if (!actualKeySet.has(key)) return false
    const value = expected.input[key]
    return value === undefined || stableKey(value) === stableKey(input[key])
  })) return false
  return open || actualKeys.every(key => Object.hasOwn(expected.input, key))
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
  return executeToolCalls(call.input)
    .filter(match => isFileEdit(match.name, match.input))
    .map(({ input }) => {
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
  const cachedVerify = call.name === "context_cache" ||
    (call.name === "execute" && executeToolCalls(call.input).some(match =>
      match.name === "context_cache" && match.input.action === "verify"))
  if (cachedVerify && !hasVerifiedStatus(text)) return null
  return stableKey([call.name, call.input, verifyFingerprint(text)])
}
const isProgressAction = (call, result, verifySeen = new Set(), editEpoch = 0, classified) => {
  if (!call || !result || ["error", "error-text"].includes(result.type)) return false
  const text = readResultBlocks(result).join("\n").trim()
  if (!text) return false
  const edit = isGuardEdit(call.name, call.input)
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
  const history = messages.slice(messages.findLastIndex(message =>
    message.role === "user" && !isSyntheticGuidanceMessage(message)) + 1)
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
      const eligible = repeatable(part.name) || error && isGuardEdit(part.name, call?.input)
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
        if (research && part.name === "execute" && executeEvidence.has(part.id)) {
          const executeInput = executeTokenSaveReadInput(call?.input?.code)
          keys.push([
            "execute-evidence",
            part.namespace,
            executeInput?.graph_root ?? executeInput?.project_root ?? null,
            blocks
          ])
        }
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
      const knownAction = actionIDs.has(part.id)
      const retryVerify = Boolean(previous) && !replay && !knownAction &&
        Boolean(verifyKey)
      const progressAction = !previous || knownAction
        ? isProgressAction(call, part.result, verifySeen, edits, classified)
        : retryVerify && isProgressAction(call, part.result, verifySeen, edits, classified)
      if (progressAction) {
        action = true
        const fresh = !actionIDs.has(part.id)
        if (isGuardEdit(call.name, call.input)) edits++
        edit ||= isGuardEdit(call.name, call.input) || cacheCompletion(call.input, part.result) !== null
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

const researchGuidance = createGuidance("loop-guard.research")
const denialGuidance = createGuidance("loop-guard.denial")
const dsmlGuidance = createGuidance("loop-guard.dsml")
const resumeGuidance = createGuidance("loop-guard.resume")

function appendResearchGuidance(event, text) {
  researchGuidance.append(event, text)
}

function appendDenialGuidance(event, text) {
  denialGuidance.append(event, text)
}

const digestText = value => createHash("sha256").update(value).digest("hex")
async function denialConflictActive(denial, plan) {
  if (!plan || plan.completedAt || plan.id !== denial.planID) return false
  if (!denial.checklistDigest) return true
  if (denial.baselineDigest !== digestText(JSON.stringify(plan.acceptance?.criteria ?? [])))
    return false
  try {
    return denial.checklistDigest === digestText(await fs.readFile(plan.file, "utf8"))
  } catch {
    return false
  }
}

async function researchActionPrompt(event, messages, retainedCalls, directory, state) {
  researchGuidance.clearSystem(event.system)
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

  const carriedProgress = state?.carriedProgress
    ? {
        ...state.carriedProgress,
        actionIDs: new Set([
          ...(state.carriedProgress.actionIDs ?? []),
          ...(state.progress?.actionIDs ?? [])
        ])
      }
    : state?.progress
      ? { rounds: [], actionIDs: state.progress.actionIDs ?? [] }
      : undefined
  const progress = projectResearchProgress(messages, retainedCalls, directory, carriedProgress)
  if (state) {
    state.progress = {
      rounds: progress.rounds,
      actionIDs: progress.actionIDs,
      recoveries: progress.reset ? [] : (state.progress?.recoveries ?? []),
      attempts: progress.reset ? 0 : (state.progress?.attempts ?? 0),
      epoch: (state.progress?.epoch ?? 0) + (progress.reset ? 1 : 0),
      edits: progress.edits,
      seen: progress.seen,
      verified: progress.verified
    }
    if (progress.reset) {
      state.carriedProgress = undefined
      state.executions?.clear()
    }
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
  const mode = researchModeOf(total)
  const continuation = latestReads.some(part => {
    const range = researchRange(part)
    return range?.next !== undefined || range?.hasArtifact
  })
  const readOnly = isReadOnlyAgent(event.agent ?? state?.agent)
  const exhausted = recoveryExhausted(state?.progress)
  if (mode === researchModes.ACTION && event.tools) {
    for (const name of Object.keys(event.tools)) {
      const category = classifyCall(name, {})
      const keep = !readOnly || category === "control" || (name === "execute" && !exhausted)
      if (isResearchCategory(category) || !keep) delete event.tools[name]
    }
  }
  const active = Boolean(mode !== researchModes.RESEARCH || repeated.length || continuation || state?.resume && total > 0)
  if (!active && !hints.size) return
  if (mode === researchModes.ACTION) {
    appendResearchGuidance(event, modeMessage(researchModes.ACTION, 0, readOnly, exhausted))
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
    ? `${focusedInstruction(total)} ` : ""}`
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
        executions: new Map(),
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
    s.executions.clear()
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
    researchGuidance.clear(event)
    denialGuidance.clear(event)
    dsmlGuidance.clear(event)
    resumeGuidance.clear(event)
    const denial = s?.denial
    let denialNotice = null
    if (denial && denial.at >= (s.startedAt ?? 0)) {
      const denialPlan = await readPlan(context, event.sessionID).catch(() => null)
      const conflictActive = await denialConflictActive(denial, denialPlan)
      if (!conflictActive) s.denial = null
      else if (denial.id !== s.denialID) {
        s.denialID = denial.id
        denialNotice = `${denial.message} Do not retry verify or complete until the conflict changes. Use status for unaffected progress.`
      }
    }
    if (Array.isArray(event.messages)) {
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
          s.executions?.clear()
          resumeClosed = true
        }
      }
      if (!resumeClosed)
        await researchActionPrompt(event, messages, retainedCalls, context.location?.directory, s)
      if (s && repeated.length && !s.dsmlLoopWarned) {
        s.dsmlLoopWarned = true
        dsmlGuidance.append(
          event,
          `Harness DSML guard: ${repeated.length} repeated assistant block(s) contained raw DSML tool-call markup instead of an executed tool call. Do not copy that markup. Emit the tool call through the tool interface, or answer in prose if the tool result is already available.`
        )
      }
    }
    if (s?.resume && Array.isArray(event.messages)) {
      const skills = s.resume
      s.resume = null
      const projectedLines = projectedTextLines(event.messages)
      const plan = await readPlan(context, event.sessionID)
      const closed = Boolean(plan?.completedAt)
      const roundTotal = s.progress?.rounds?.length ?? 0
      const mode = closed ? null : researchModeOf(roundTotal)
      const reference = closed ? "" : await contextCache.reference(event.sessionID)
      const cached = reference
        ? reference.split("\n").filter((line) => !projectedLines.has(line)).join("\n")
        : ""
      const researchGuidanceEmitted = researchGuidance.has(event)
      const modeResume = closed || researchGuidanceEmitted
        ? ""
        : mode === researchModes.ACTION
          ? modeMessage(
              researchModes.ACTION,
              0,
              isReadOnlyAgent(event.agent ?? s.agent),
              recoveryExhausted(s.progress)
            )
          : mode === researchModes.FOCUSED
            ? modeMessage(researchModes.FOCUSED, roundTotal)
            : ""
      const recoveryTotal = s.progress?.recoveries?.length ?? 0
      const progressResume = mode && roundTotal
        ? `Research checkpoint: ${roundTotal} research round(s) since the last confirmed action; recoveries used ${recoveryTotal}/${contextPolicy.opencode.researchRecoveryLimit}.`
        : ""
      const cacheInstructions = [modeResume, progressResume, cached].filter(Boolean).join("\n") ||
        (closed ? "" : "No cached ranges. Do not rebuild the plan; follow the current resume instructions.")
      const resume = [
        "Harness resume after compaction:",
        cacheInstructions,
        !closed && skills.size
          ? `Active skills before compaction: ${[...skills].join(", ")}. Select only skills relevant to the current step. Reload only a skill whose text is missing from the current context or has changed; do not load the same skill twice while its current text is present; a name alone does not prove its text is loaded.`
          : "",
        closed
          ? "Resume protocol: the previous plan is complete. Continue only the current user request."
          : acceptanceBlockerNotice(plan) || "Resume protocol: continue the next unfinished step authorized by the plan or user request. Reuse confirmed findings and cached ranges without repeating completed research or checks. Prefer named ranges; read a whole file only when you need the entire contract of a small file."
      ].filter(Boolean).join("\n")
      resumeGuidance.append(event, resume)
    }
    if (denialNotice) appendDenialGuidance(event, denialNotice)
  })

  await context.tool.hook("execute.before", async (event) => {
    if (!event.sessionID) return
    const s = state(event.sessionID)
    if (researchModeOf(s.progress?.rounds?.length ?? 0) !== researchModes.ACTION) return
    let agent = s.agent ?? event.agent
    if (!agent) {
      const session = await context.session.get?.({ sessionID: event.sessionID })
        .catch(() => undefined)
      agent = session?.agent
    }
    const classified = classifyCall(event.tool, event.input)
    const category = typeof classified === "string" ? classified : classified.category
    const nested = typeof classified === "object" ? classified : null
    const readOnly = isReadOnlyAgent(agent)
    const instruction = actionInstructionFor(readOnly, recoveryExhausted(s.progress))
    const reject = guidance => {
      s.progress.attempts = (s.progress.attempts ?? 0) + 1
      if (s.carriedProgress) s.carriedProgress = s.progress
      throw new Error(`Harness research: ${instruction}${guidance ? ` ${guidance}` : ""}`)
    }
    if (nested?.dynamic)
      reject("Use statically named tool operations so the checkpoint can verify them.")
    const nestedResearch = nested?.researchCount ?? (blockedNestedResearch(event.tool, event.input) ? 1 : 0)
    const research = isResearchCategory(category) || nestedResearch > 0
    if (readOnly && category !== "control" && !research)
      reject()
    if (!research) {
      if (event.tool === "execute" && !nested?.nested?.length)
        reject("Call a concrete action tool or one targeted recovery instead of a no-op execute.")
      return
    }
    const recoveries = s.progress.recoveries ?? []
    if (event.tool !== "execute" && event.codemode === true &&
        typeof event.id === "string" && typeof event.messageID === "string") {
      const active = [...s.executions.values()].filter(wrapper =>
        wrapper.messageID === event.messageID &&
        wrapper.id !== event.id &&
        !wrapper.coveredID &&
        recoveries.some(entry => entry.id === wrapper.recoveryID))
      const matching = active.filter(wrapper =>
        operationMatches(wrapper.expected, event.tool, event.input))
      if (matching.length === 1) {
        const wrapper = matching[0]
        const entry = recoveries.find(item => item.id === wrapper.recoveryID)
        const nestedKey = operationKey(event.tool, event.input)
        const repeatedElsewhere = recoveries.some(item =>
          item.id !== entry.id &&
          (item.opKeys ?? [item.opKey]).includes(nestedKey))
        if (!repeatedElsewhere) {
          wrapper.coveredID = event.id
          const keys = entry.opKeys ?? [entry.opKey]
          if (!keys.includes(nestedKey)) entry.opKeys = [...keys, nestedKey]
          entry.actualOperation = event.tool
          if (s.carriedProgress) s.carriedProgress = s.progress
          return
        }
      }
    }
    const staticResearch = event.tool === "execute" ? staticResearchOperations(event.input) : []
    const singleTarget = event.tool !== "execute" ||
      (nestedResearch === 1 && category !== "action" && !nested?.repeatable)
    const opKey = operationKey(event.tool, event.input)
    const candidateKeys = new Set([
      opKey,
      ...staticResearch.filter(item => item.complete).map(item => item.opKey)
    ])
    const repeated = recoveries.some(entry =>
      (entry.opKeys ?? [entry.opKey]).some(key => candidateKeys.has(key)))
    const attemptsExhausted = (s.progress.attempts ?? 0) >= recoveryLimit
    const recoveryAllowed = recoveries.length < recoveryLimit &&
      (!readOnly || !attemptsExhausted)
    if (singleTarget && !repeated && recoveryAllowed) {
      const entry = {
        id: `recovery-${(s.progress.epoch ?? 0)}-${recoveries.length + 1}-${createHash("sha256").update(opKey).digest("hex").slice(0, 12)}`,
        opKey,
        opKeys: [...new Set(candidateKeys)],
        operation: event.tool,
        planID: null,
        stage: null
      }
      s.progress.recoveries = [...recoveries, entry]
      if (s.carriedProgress) s.carriedProgress = s.progress
      if (event.tool === "execute" && event.codemode === false &&
          typeof event.id === "string" && typeof event.messageID === "string" &&
          staticResearch.length === 1)
        s.executions.set(event.id, {
          id: event.id,
          messageID: event.messageID,
          recoveryID: entry.id,
          expected: staticResearch[0],
          coveredID: null
        })
      const plan = await readPlan(context, event.sessionID).catch(() => null)
      entry.planID = plan?.id ?? null
      entry.stage = plan?.stage ?? null
      return
    }
    const guidance = repeated
      ? (readOnly ? readOnlyRepeatRecoveryInstruction : repeatRecoveryInstruction)
      : recoveries.length >= recoveryLimit
        ? (readOnly ? readOnlyStrategyInstruction : strategyInstruction)
        : readOnly && attemptsExhausted
          ? ""
          : readOnly
            ? readOnlyRecoveryInstruction
            : "Only one targeted recovery is allowed per call; execute the required action instead."
    reject(guidance)
  })

  await context.tool.hook("execute.after", async (event) => {
    if (event.status === "completed")
      boundToolResult(
        event,
        outputDir === undefined ? undefined : { dir: outputDir }
      )
    if (!event.sessionID) return
    const s = state(event.sessionID)
    if (typeof event.id === "string") s.executions?.delete(event.id)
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
    if (event.status !== "completed" || event.error || event.result?.isError || !isGuardEdit(event.tool, event.input)) return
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
      s.executions.clear()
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
      s.executions.clear()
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
