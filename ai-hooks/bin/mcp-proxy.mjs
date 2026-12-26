#!/usr/bin/env node
// JSON-lines stdio bridge: compact TokenSave catalogs; start Playwright on demand.
import "../../bin/env-bootstrap.mjs"
import fs from "node:fs"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import path from "node:path"
import {
  boundTextResult,
  classify,
  contextOutputDir,
  hash,
  reserveTextBudget,
  redactDiagnostic,
  plainTextResult
} from "./context-state.mjs"
import { artifactInput, mcpArtifactReaderName, readArtifactResult } from "./context-artifact.mjs"
import { mcpPolicy as policy, retryAllowed, retryDelay } from "./mcp-policy.mjs"
import { execFileSync } from "node:child_process"
import { playwrightEnv } from "../../bin/playwright-env.mjs"
import { prepareTab } from "./playwright-tabs.mjs"
import {
  appendNote,
  freshnessNote,
  indexKind,
  realIndexBackend,
  recheckFreshness,
  resolveIndexRoot,
  verifyFreshness
} from "./index-freshness.mjs"

const args = process.argv.slice(2)
const split = args.indexOf("--")
const options = args.slice(0, split)
const command = args[split + 1]
if (split < 0 || !command)
  throw new Error(
    "usage: mcp-proxy.mjs [--compact] [--catalog file] [--restart-on-legacy-fallback] -- command [args]"
  )
const catalogAt = options.indexOf("--catalog")
const catalog =
  catalogAt < 0
    ? null
    : JSON.parse(fs.readFileSync(options[catalogAt + 1], "utf8"))
if (
  catalog &&
  (catalog.command !== command ||
    JSON.stringify(catalog.args) !== JSON.stringify(args.slice(split + 2)))
) {
  throw new Error("MCP command changed; refresh the pinned tool catalog")
}
const compact = options.includes("--compact")
const playwrightCompat = options.includes("--playwright-compat")
const playwrightHeadless = playwrightCompat && options.includes("--playwright-headless")
let legacyFallback = !catalog && options.includes("--restart-on-legacy-fallback")
let discoveryId
const traceFile = process.env.HARNESS_MCP_TRACE_FILE
let traceSequence = 0
let localRequestSequence = 0
let backendGeneration = 0
let backendRequestSequence = 0
const backendArgs = args.slice(split + 2)
const realBackend = realIndexBackend(backendArgs)
const extensionTokenRequired =
  playwrightCompat && !playwrightHeadless && backendArgs.includes("--extension")
const symbolAliases = new Map([
  ["tokensave_body", ["symbol", "node_id"]],
  ["tokensave_callers", ["symbol", "node_id"]],
  ["tokensave_callees", ["symbol", "node_id"]],
  ["tokensave_impact", ["symbol", "node_id"]],
  ["tokensave_similar", ["symbol"]],
  ["tokensave_type_hierarchy", ["symbol", "node_id"]],
  ["tokensave_node", ["node_id"]],
  ["tokensave_signature", ["node_id"]],
  ["tokensave_derives", ["node_id"]]
])
if (playwrightCompat && !catalog)
  throw new Error("--playwright-compat requires --catalog")
if (playwrightCompat) {
  for (const tool of catalog.tools) {
    const schema = tool.inputSchema
    if (tool.name === "browser_tabs") {
      schema.required = (schema.required || []).filter((key) => key !== "action")
      schema.properties.action.default = "list"
      schema.properties.action.description =
        "Operation to perform. Defaults to list when omitted. Upstream list is not passive: when the backend has no current tab it creates an about:blank tab, so use list only when the actual browser task needs to inspect or continue its target tab, never as a backend health check; use the tool catalog for health checks. Never select, close or reuse a tab unless you can prove ownership of this task's tab, including Welcome or unrelated about:blank tabs; prefer browser_navigate only for the current confirmed tab or action new with a known HTTP(S) url for a separate tab."
      schema.properties.url.description =
        "HTTP(S) URL for action \"new\". Create a separate owned tab with action new and this url; do not assume an existing tabs or bootstrap tab belongs to this task. Verify the fresh Page URL and snapshot after opening, and do not select, reuse or clean up another session's about:blank tab."
      if (extensionTokenRequired) {
        schema.properties.action.description = "With tabId: new opens only if absent, otherwise returns the existing snapshot. list checks that ID. select focuses it; close closes it. Omit index. Without tabId list is not passive: it can create about:blank. Use the catalog for health checks."
        schema.properties.url.description = "HTTP(S) initial URL for new. To change page, use browser_navigate with the same tabId."
      }
    } else if (tool.name === "browser_click") {
      schema.properties.ref = { type: "string", description: "Alias for target" }
      schema.required = (schema.required || []).filter((key) => key !== "target")
      schema.anyOf = [{ required: ["target"] }, { required: ["ref"] }]
    } else if (tool.name === "browser_evaluate") {
      schema.properties.expression = { type: "string", description: "JavaScript expression to evaluate" }
      schema.required = (schema.required || []).filter((key) => key !== "function")
      schema.anyOf = [{ required: ["function"] }, { required: ["expression"] }]
    } else if (tool.name === "browser_take_screenshot") {
      schema.required = (schema.required || []).filter((key) => key !== "scale")
    } else if (tool.name === "browser_run_code_unsafe") {
      schema.properties.code.description =
        `${schema.properties.code.description} Event listeners added to page or its context are removed when the snippet finishes.`
    }
    if (extensionTokenRequired && tool.name.startsWith("browser_")) {
      schema.required = [...(schema.required ?? []), "tabId"]
      schema.properties.tabId = {
        type: "string",
        description: "Pass sessionID + ':main' on every call. Use another suffix only for a parallel page. Same ID reuses the page across calls, errors and reconnects."
      }
      if (tool.name === "browser_close") tool.description = "Close only the named tab."
    }
  }
}
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (request, result) =>
  send({ jsonrpc: "2.0", id: request.id, result })
const pending = new Map()
const requestTimers = new Map()
const retryTimers = new Set()
const calls = new Map()
const failures = new Map()
const reads = new Map()
const trackedRequests = new Map()
const aliasedBackendIds = new Map()
const retiredBackendIds = new Set()
const retiredBackendIdLimit = 1024
const cancelledRequests = new Map()
let aliasAllBackendIds = false

function trace(event, fields = {}) {
  if (!traceFile) return
  const entry = {
    time: Date.now(),
    seq: ++traceSequence,
    generation: fields.generation ?? backendGeneration,
    event,
    ...fields
  }
  try {
    fs.appendFileSync(traceFile, `${JSON.stringify(entry)}\n`)
  } catch {}
}

function actionOf(message) {
  if (playwrightCompat && message?.params?.name === "browser_tabs")
    return typeof message.params.arguments?.action === "string"
      ? message.params.arguments.action
      : "list"
  return undefined
}

const traceMethods = new Set([
  "server/discover",
  "initialize",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/tools/list_changed",
  "tools/list",
  "tools/call",
  "ping"
])
const traceTools = new Set([
  "read",
  "more",
  "hang",
  "break",
  "browser_close",
  "browser_resize",
  "browser_console_messages",
  "browser_handle_dialog",
  "browser_emulate_media",
  "browser_evaluate",
  "browser_file_upload",
  "browser_drop",
  "browser_find",
  "browser_fill_form",
  "browser_press_key",
  "browser_type",
  "browser_navigate",
  "browser_navigate_back",
  "browser_network_requests",
  "browser_network_request",
  "browser_run_code_unsafe",
  "browser_take_screenshot",
  "browser_snapshot",
  "browser_click",
  "browser_drag",
  "browser_hover",
  "browser_select_option",
  "browser_tabs",
  "browser_wait_for",
  "tokensave_read",
  "tokensave_search",
  "tokensave_status",
  "tokensave_callers",
  "tokensave_callees",
  "tokensave_impact",
  "tokensave_body",
  "tokensave_node",
  "tokensave_signature",
  "tokensave_derives",
  "tokensave_similar",
  "tokensave_type_hierarchy"
])
const traceActions = new Set(["list", "new", "select", "close"])
const traceExtraKeys = new Set([
  "generation",
  "category",
  "callSeq",
  "method",
  "tool",
  "action",
  "outcome",
  "sent",
  "stage"
])

function safeTraceLabel(kind, value) {
  if (typeof value !== "string" || value.length > 64) return undefined
  if (kind === "method") return traceMethods.has(value) ? value : undefined
  if (kind === "tool") return traceTools.has(value) ? value : undefined
  if (kind === "action") return traceActions.has(value) ? value : undefined
  return undefined
}

function traceRequest(event, request, extra = {}) {
  const fields = {
    generation: request?.generation ?? backendGeneration,
    ...(request ? { callSeq: request.seq } : {}),
    category: extra.category ?? request?.category ?? "command"
  }
  const method = safeTraceLabel("method", request?.method)
  if (method) fields.method = method
  const tool = safeTraceLabel("tool", request?.tool)
  if (tool) fields.tool = tool
  const action = safeTraceLabel("action", request?.action)
  if (action) fields.action = action
  for (const [key, value] of Object.entries(extra)) {
    if (!traceExtraKeys.has(key) || key === "method" || key === "tool" || key === "action")
      continue
    if (key === "category") continue
    fields[key] = value
  }
  trace(event, fields)
}

function traceDiscovery(method, outcome, callSeq = ++localRequestSequence) {
  const label = safeTraceLabel("method", method)
  trace("discovery", {
    category: "discovery",
    method: label,
    callSeq,
    stage: "received"
  })
  trace("outcome", {
    category: "discovery",
    method: label,
    callSeq,
    stage: "replied",
    outcome
  })
}

function retireBackendId(id) {
  if (id === undefined || id === null) return
  retiredBackendIds.delete(id)
  retiredBackendIds.add(id)
  while (retiredBackendIds.size > retiredBackendIdLimit) {
    retiredBackendIds.delete(retiredBackendIds.values().next().value)
    aliasAllBackendIds = true
  }
}

function retireSentRequest(request) {
  if (!request?.sent) return
  retireBackendId(request.backendId)
  if (aliasedBackendIds.get(request.backendId) === request.clientId)
    aliasedBackendIds.delete(request.backendId)
}

function finishTrackedRequest(id, { retire = false } = {}) {
  const request = trackedRequests.get(id)
  if (retire) retireSentRequest(request)
  pending.delete(id)
  clearTimeout(requestTimers.get(id))
  requestTimers.delete(id)
  calls.delete(id)
  trackedRequests.delete(id)
  if (request) {
    if (aliasedBackendIds.get(request.backendId) === request.clientId)
      aliasedBackendIds.delete(request.backendId)
    if (request.backendId !== undefined && request.backendId !== request.clientId && request.sent)
      retireBackendId(request.backendId)
  }
  return request
}

function dropPending(id) {
  if (!pending.has(id) && !trackedRequests.has(id)) return false
  finishTrackedRequest(id)
  return true
}

function settleCancelledRequest(backendId, outcome, { restart = false } = {}) {
  const entry = cancelledRequests.get(backendId)
  if (!entry) return
  clearTimeout(entry.timer)
  cancelledRequests.delete(backendId)
  traceRequest("settle", entry.request, { outcome })
  if (!restart || !catalog || closing) return
  if (entry.request.generation !== backendGeneration) return
  if (!child || !backendAlive(child)) return
  restartBackend(
    new Error(
      "MCP backend request was cancelled and the backend ignored cancellation until the deadline; restarting the unresponsive backend generation; completion unknown"
    )
  )
}

function clearCancelledRequests(outcome) {
  for (const backendId of [...cancelledRequests.keys()])
    settleCancelledRequest(backendId, outcome)
}

function requestTimeoutFor(message) {
  if (playwrightCompat && message.method === "tools/call") {
    const name = message.params?.name
    if (name === "browser_tabs" && (message.params?.arguments?.action ?? "list") === "list")
      return policy.browserListTimeoutMs
    if (name === "browser_run_code_unsafe") return policy.browserRunTimeoutMs
    if (typeof name === "string" && name.startsWith("browser_"))
      return policy.browserRequestTimeoutMs
  }
  return policy.requestTimeoutMs
}

function requestCategory(message) {
  if (
    message.method === "server/discover" ||
    message.method === "initialize" ||
    message.method === "tools/list" ||
    message.method === "ping"
  )
    return "discovery"
  return "command"
}

function reserveBackendId(clientId) {
  const occupied = (id) =>
    retiredBackendIds.has(id) ||
    aliasedBackendIds.has(id) ||
    [...trackedRequests.values()].some((request) => request.backendId === id) ||
    [...cancelledRequests.values()].some((entry) => entry.request.backendId === id)
  let backendId = clientId
  if (aliasAllBackendIds || occupied(backendId)) {
    do backendId = `${String(clientId)}~harness~${++backendRequestSequence}`
    while (occupied(backendId))
  }
  if (backendId !== clientId) aliasedBackendIds.set(backendId, clientId)
  return backendId
}
const generationFile = process.env.HARNESS_CONTEXT_GENERATION_FILE
const artifactDir = contextOutputDir()
let generation
let generationStamp
const artifactTool = {
  name: mcpArtifactReaderName,
  description:
    "Read a full_result artifact from this proxy. offset and bytes select a UTF-8 byte range; an offset inside a character moves forward to the next one and the reply carries the effective offset. Continue at nextOffset until it is null. When it is null, the artifact is complete; do not read it again. full=true returns the complete original text as structuredContent {harnessArtifact, full, text}; returned unchanged from execute it passes the client output bound up to a hard ceiling, and larger replies are bounded like other results.",
  inputSchema: artifactInput,
  annotations: { readOnlyHint: true }
}

function artifactCall(message) {
  if (
    message.method !== "tools/call" ||
    message.params?.name !== artifactTool.name
  )
    return false
  try {
    const input = message.params.arguments || {}
    const artifact = readArtifactResult(input, artifactDir, policy.resultBytes)
    const replyArtifact = (payload) =>
      reply(message, { ...payload, resultType: "complete" })
    if (input.full)
      replyArtifact({
        ...artifact.result,
        structuredContent: {
          harnessArtifact: true,
          full: true,
          path: input.path,
          text: artifact.text
        }
      })
    else {
      const content = artifact.text ? [{ type: "text", text: artifact.text }] : []
      const pagination = artifact.nextOffset === null
        ? "End of artifact (nextOffset=null). Do not read this range again."
        : `Continue reading at nextOffset=${artifact.nextOffset}.`
      content.push({ type: "text", text: pagination })
      replyArtifact({ content, structuredContent: artifact })
    }
  } catch (error) {
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32602, message: redactDiagnostic(error.message) }
    })
  }
  return true
}
function currentGeneration() {
  let stamp = null
  try {
    const stat = fs.statSync(generationFile)
    stamp = `${stat.mtimeMs}:${stat.size}`
  } catch {}
  if (stamp === generationStamp) return generation
  let next
  try {
    const state = JSON.parse(fs.readFileSync(generationFile, "utf8"))
    next =
      state.v === 1 &&
      typeof state.task === "string" &&
      state.task.length > 0 &&
      Number.isSafeInteger(state.generation) &&
      state.generation >= 0
        ? JSON.stringify(state)
        : null
  } catch {
    next = null
  }
  generationStamp = stamp
  if (next !== generation) {
    reads.clear()
    generation = next
  }
  return next
}
const gitDirectories = new Map()
const gitHeads = new Map()

function gitDirectory(project) {
  const base = path.resolve(project)
  const cached = gitDirectories.get(base)
  if (cached) return cached
  let root = base
  let gitDir = path.join(root, ".git")
  while (!fs.existsSync(gitDir)) {
    const parent = path.dirname(root)
    if (parent === root) return ""
    root = parent
    gitDir = path.join(root, ".git")
  }
  if (fs.statSync(gitDir).isFile()) {
    const pointer = fs
      .readFileSync(gitDir, "utf8")
      .match(/^gitdir:[ \t]*(.+)$/m)
    if (!pointer) return ""
    gitDir = path.resolve(root, pointer[1].trim())
  }
  gitDirectories.set(base, gitDir)
  return gitDir
}

function gitHeadIdentity(project) {
  try {
    const gitDir = gitDirectory(project)
    if (!gitDir) return ""
    const file = path.join(gitDir, "HEAD")
    const stat = fs.statSync(file)
    const stamp = `${stat.mtimeMs}:${stat.size}`
    const cached = gitHeads.get(gitDir)
    if (cached?.stamp === stamp) return cached.identity
    const head = fs.readFileSync(file, "utf8").trim()
    const ref = head.match(/^ref:[ \t]*(.+)$/)
    const identity = ref
      ? ref[1].trim()
      : /^[0-9a-f]{40,64}$/i.test(head)
        ? head
        : ""
    gitHeads.set(gitDir, { stamp, identity })
    return identity
  } catch {
    return ""
  }
}

function indexFingerprint(root, database, branch) {
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    let file = path.join(dir, database)
    if (branch) {
      try {
        const indexDir = path.dirname(file)
        const meta = JSON.parse(fs.readFileSync(path.join(indexDir, "branch-meta.json"), "utf8"))
        const name = meta.branches?.[branch]?.db_file
        if (typeof name === "string" && name && !path.isAbsolute(name)) {
          const candidate = fs.realpathSync(path.resolve(indexDir, name))
          const base = fs.realpathSync(indexDir)
          if (candidate.startsWith(`${base}${path.sep}`)) file = candidate
        }
      } catch {}
    }
    try {
      const stat = fs.statSync(file)
      const wal = fs.statSync(`${file}-wal`, { throwIfNoEntry: false })
      const identity = info => info && [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]
      return [file, identity(stat), identity(wal)]
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return null
    }
    if (dir === path.dirname(dir)) return null
  }
}
function readKey(params, indexState) {
  const project =
    typeof params.graph_root === "string"
      ? params.graph_root
      : process.cwd()
  const branch = gitHeadIdentity(project)
  const identity = { ...params }
  delete identity.if_digest
  delete identity.force
  return hash(
    JSON.stringify([
      path.resolve(project),
      identity,
      command,
      args.slice(split + 2),
      params.graph_root,
      params.graph_branch,
      branch,
      indexState
    ])
  )
}
function wrapBrowserSnippet(code) {
  return `async (page) => {
  const __harnessListeners = []
  const __harnessPatched = []
  const __harnessErrors = []
  const __harnessTrack = (target) => {
    if (!target) return
    for (const method of ["on", "addListener", "once"]) {
      const original = target[method]
      if (typeof original !== "function") continue
      const hadOwn = Object.hasOwn(target, method)
      __harnessPatched.push([target, method, hadOwn, original])
      target[method] = function (event, listener, ...args) {
        if (typeof listener !== "function")
          return original.call(this, event, listener, ...args)
        const wrapped = function (...listenerArgs) {
          try {
            const result = listener.apply(this, listenerArgs)
            if (result && typeof result.then === "function")
              Promise.resolve(result).catch((error) => __harnessErrors.push(error))
            return result
          } catch (error) {
            __harnessErrors.push(error)
          }
        }
        __harnessListeners.push([target, event, wrapped])
        return original.call(this, event, wrapped, ...args)
      }
    }
  }
  let __harnessContext
  try {
    __harnessContext = page.context()
  } catch {}
  __harnessTrack(page)
  if (__harnessContext && __harnessContext !== page)
    __harnessTrack(__harnessContext)
  let __harnessResult
  let __harnessFailed = false
  let __harnessFailure
  try {
    __harnessResult = await (${code})(page)
  } catch (error) {
    __harnessFailed = true
    __harnessFailure = error
  } finally {
    for (const [target, event, listener] of __harnessListeners) {
      try {
        target.off?.(event, listener)
      } catch {}
    }
    for (const [target, method, hadOwn, original] of __harnessPatched) {
      try {
        if (hadOwn) target[method] = original
        else delete target[method]
      } catch {}
    }
  }
  if (__harnessFailed) throw __harnessFailure
  if (__harnessErrors.length) throw __harnessErrors[0]
  return __harnessResult
}`
}

function prepareCall(message) {
  if (message.method !== "tools/call") return true
  const params = message.params || {}
  if (playwrightCompat) {
    const input = params.arguments || {}
    if (
      extensionTokenRequired &&
      params.name?.startsWith("browser_") &&
      !process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN
    ) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32603,
          message:
            "Playwright extension token is missing. Put the token from the extension into PLAYWRIGHT_MCP_EXTENSION_TOKEN and start a new session."
        }
      })
      return false
    }
    if (params.name === "browser_tabs") {
      if (input.action === undefined) input.action = "list"
      if (Object.hasOwn(input, "url") && input.action !== "new") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32602,
            message:
              'browser_tabs only accepts url with action "new". Use action "new" with this url, or, only on a tab this task provably owns, verify the fresh Page URL and call browser_navigate on that tab.'
          }
        })
        return false
      }
      if (
        input.action === "new" &&
        Object.hasOwn(input, "url") &&
        (typeof input.url !== "string" || input.url.trim() === "")
      ) {
        send({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32602,
            message:
              'browser_tabs action "new" requires a non-empty string url when url is provided. Omit url to open an empty tab, or pass the target address and verify the Page URL and snapshot.'
          }
        })
        return false
      }
    } else if (params.name === "browser_click" && input.target === undefined && input.ref !== undefined)
      input.target = input.ref
    else if (params.name === "browser_evaluate" && input.function === undefined && input.expression !== undefined)
      input.function = `() => (${input.expression})`
    else if (params.name === "browser_take_screenshot" && input.scale === undefined)
      input.scale = "css"
    else if (
      params.name === "browser_run_code_unsafe" &&
      typeof input.code === "string"
    )
      input.code = wrapBrowserSnippet(input.code)
    if (params.name === "browser_click") delete input.ref
    if (params.name === "browser_evaluate") delete input.expression
    params.arguments = input
    if (extensionTokenRequired && params.name?.startsWith("browser_")) {
      try {
        const response = prepareTab(message)
        if (response) {
          reply(message, response)
          return false
        }
      } catch (error) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: error.message } })
        return false
      }
    }
  }
  const aliases = symbolAliases.get(params.name)
  if (aliases) {
    const input = params.arguments || {}
    if (aliases.includes("symbol") && input.symbol === undefined && input.name !== undefined)
      input.symbol = input.name
    if (aliases.includes("node_id") && input.node_id === undefined && input.id !== undefined)
      input.node_id = input.id
    delete input.name
    delete input.id
    params.arguments = input
  }
  if (params.name === "tokensave_body") {
    const input = params.arguments || {}
    const named = (value) => typeof value === "string" && value.trim() !== ""
    if (!named(input.symbol) && !named(input.node_id)) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32602,
          message:
            "tokensave_body requires a non-empty symbol or node_id; pass exactly one of them."
        }
      })
      return false
    }
  }
  if (params.name === "tokensave_read") {
    const input = params.arguments || {}
    const hasRange =
      (typeof input.lines === "string" && input.lines.trim() !== "") ||
      input.start !== undefined ||
      input.end !== undefined
    if (input.mode === "lines" && !hasRange) {
      input.mode = "full"
      delete input.lines
    }
    if (typeof input.lines === "string") {
      const value = input.lines.trim().replace(/[\u2013\u2014]/g, "-")
      const range = /^(\d+)\s*(?:[,;-]\s*|\s+)(\d+)$/.exec(value)
      if (range) {
        const start = Number(range[1])
        const end = Number(range[2])
        input.lines = `${Math.min(start, end)}-${Math.max(start, end)}`
      }
    }
    params.arguments = input
  }
  const safe =
    /^(tokensave_(read|search|files|context|callers|callees|impact|status)|rag_(search|status))$/.test(
      params.name
    )
  const normalize = (value) =>
    Array.isArray(value)
      ? value.map(normalize)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, normalize(value[key])])
          )
        : value
  const roots =
    (params.name?.startsWith("rag_")
      ? params.arguments?.project
      : params.arguments?.graph_root) ||
    process.cwd()
  const rootList = [roots].flat()
  const kind = indexKind(params.name)
  const database =
    kind === "ragsave" ? ".ragsave/rag.db" : ".tokensave/tokensave.db"
  const branchFor = (root) => {
    if (kind === "ragsave" || typeof root !== "string") return undefined
    const head = gitHeadIdentity(root)
    return (
      params.arguments?.graph_branch ||
      (head.startsWith("refs/heads/")
        ? head.slice("refs/heads/".length)
        : "")
    )
  }
  const targets = safe
    ? rootList.map((root, index) => {
        const branch = branchFor(root)
        return {
          raw: root,
          root: typeof root === "string" ? resolveIndexRoot(root, kind) : null,
          kind,
          db: indexStateFor(root, branch),
          index,
          fingerprint: () =>
            typeof root === "string"
              ? kind === "ragsave"
                ? indexFingerprint(root, database)
                : indexFingerprint(root, database, branch)
              : null
        }
      })
    : []
  function indexStateFor(root, branch) {
    if (typeof root !== "string") return null
    if (kind === "ragsave") return indexFingerprint(root, database)
    return indexFingerprint(root, database, branch)
  }
  const indexState = safe ? targets.map((target) => target.db) : null
  const freshness = safe
    ? verifyFreshness(targets, { realBackend })
    : null
  return {
    message,
    freshness,
    finalize(freshnessResult) {
      const cacheAllowed = !safe || Boolean(freshnessResult?.confirmed)
      const freshnessKey = freshnessResult?.key ?? null
      const key = hash(
        JSON.stringify(
          normalize([
            command,
            args.slice(split + 2),
            process.cwd(),
            indexState,
            freshnessKey,
            params
          ])
        )
      )
      const previous = failures.get(key)
      if (
        policy.errorsEnabled &&
        safe &&
        cacheAllowed &&
        previous?.count >= 2 &&
        (Date.now() < previous.until || previous.probing)
      ) {
        const response = structuredClone(previous.message)
        const note = ` [harness: repeated ${previous.kind} error suppressed temporarily; retry after ${new Date(previous.until).toISOString()}]`
        if (response.error) response.error.message += note
        else
          response.result.content = [
            ...(response.result.content || []),
            { type: "text", text: note }
          ]
        send({ ...response, id: message.id })
        return false
      }
      if (cacheAllowed && previous?.count >= 2) previous.probing = true
      const heldGeneration = currentGeneration()
      const rangeKey =
        policy.digestsEnabled &&
        cacheAllowed &&
        heldGeneration &&
        params.name === "tokensave_read"
          ? readKey(params.arguments || {}, indexState)
          : null
      const held = rangeKey && reads.get(rangeKey)
      const autoDigest = Boolean(
        policy.digestsEnabled &&
        cacheAllowed &&
        heldGeneration &&
        held &&
        !params.arguments?.force &&
        !Object.hasOwn(params.arguments || {}, "if_digest")
      )
      if (autoDigest)
        params.arguments = { ...params.arguments, if_digest: held }
      calls.set(message.id, {
        message,
        key,
        safe,
        rangeKey,
        autoDigest,
        generation: heldGeneration,
        retries: 0,
        freshness: freshnessResult,
        cacheAllowed,
        tabsHint:
          playwrightCompat &&
          params.name === "browser_tabs" &&
          params.arguments?.action === "new" &&
          !Object.hasOwn(params.arguments || {}, "url"),
        tabsErrorHint: !params.arguments?.tabId &&
          playwrightCompat &&
          params.name === "browser_tabs" &&
          params.arguments?.action === "new" &&
          typeof params.arguments?.url === "string" &&
          params.arguments.url.trim() !== ""
      })
      return true
    }
  }
}
let child
let initialization
let starting
let closing = false
let handshakeTimer
let shutdownTimer
const handshakeId = "harness:initialize"

function transform(message, method) {
  if (
    method === "initialize" &&
    message.result?.serverInfo?.name === "tokensave"
  )
    delete message.result.capabilities?.resources
  if (
    message.method === "notifications/tools/list_changed" ||
    method === "tools/list"
  )
    reads.clear()
  if (policy.outputEnabled && method === "tools/call" && message.result) {
    const result = message.result
    let budget = policy.resultBytes
    if (
      currentGeneration() &&
      process.env.HARNESS_CONTEXT_OUTPUT_BUDGET_FILE &&
      plainTextResult(result)
    ) {
      const requested = Math.min(
        budget,
        result.content.reduce((n, b) => n + Buffer.byteLength(b.text), 0)
      )
      try {
        fs.accessSync(
          process.env.HARNESS_CONTEXT_OUTPUT_BUDGET_FILE,
          fs.constants.R_OK | fs.constants.W_OK
        )
        budget = Math.min(
          budget,
          reserveTextBudget(
            process.env.HARNESS_CONTEXT_OUTPUT_BUDGET_FILE,
            requested,
            policy.turnBytes
          )
        )
      } catch {
        console.error(
          "mcp-proxy: turn budget unavailable; using per-result limit"
        )
      }
    }
    try {
      message.result = boundTextResult(result, budget, artifactDir, policy)
    } catch {
      console.error(
        "mcp-proxy: artifact unavailable; returning complete backend result"
      )
    }
  }
  // Some clients append initialize.instructions to every tool description. The
  // harness already supplies this routing guidance once through its skills.
  if (
    compact &&
    method === "initialize" &&
    message.result?.instructions?.startsWith(
      "tokensave is a code-graph MCP server."
    )
  ) {
    delete message.result.instructions
  }
  if (
    compact &&
    method === "tools/list" &&
    Array.isArray(message.result?.tools)
  ) {
    for (const tool of message.result.tools) {
      if (typeof tool.description === "string") {
        tool.description = tool.description.split(
          "\n\ntokensave is a code-graph MCP server."
        )[0]
      }
    }
  }
  if (method === "tools/list" && Array.isArray(message.result?.tools))
    message.result.tools.push(artifactTool)
  return message
}

function sendRaw(message) {
  try {
    child.stdin.write(`${JSON.stringify(message)}\n`)
  } catch (error) {
    if (catalog && ["EPIPE", "ECONNRESET"].includes(error.code)) restartBackend(error)
    else fail(error)
  }
}

function write(message) {
  const call = calls.get(message.id)
  if (
    message.method === "tools/call" &&
    call?.autoDigest &&
    currentGeneration() !== call.generation
  ) {
    delete message.params.arguments.if_digest
    call.autoDigest = false
    call.generation = currentGeneration()
  }
  const request = trackedRequests.get(message.id)
  if (request && Date.now() >= request.deadlineAt) {
    if (!request.sent) expireUnsentRequest(request)
    else onRequestTimeout(request)
    return
  }
  let outgoing = message
  if (Object.hasOwn(message, "id") && message.method && request) {
    if (request.backendId !== message.id) {
      outgoing = { ...message, id: request.backendId }
      if (!aliasedBackendIds.has(request.backendId))
        aliasedBackendIds.set(request.backendId, message.id)
    }
    if (!request.sent) {
      request.sent = true
      request.sentAt = Date.now()
      request.generation = backendGeneration
      traceRequest("sent", request)
    } else traceRequest("resend", request)
  }
  sendRaw(outgoing)
}

function backendAlive(target = child) {
  if (!target?.pid) return false
  if (process.platform === "win32")
    return target.exitCode === null && target.signalCode === null
  try {
    process.kill(-target.pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}
function terminateBackend(target, signal) {
  try {
    if (process.platform === "win32") {
      if (target.exitCode === null && target.signalCode === null)
        execFileSync("taskkill", ["/pid", String(target.pid), "/t", "/f"], {
          stdio: "ignore"
        })
    } else process.kill(-target.pid, signal)
  } catch (error) {
    if (error.code !== "ESRCH")
      console.error(
        `mcp-proxy: backend shutdown failed: ${redactDiagnostic(error.message)}`
      )
  }
}
function stop() {
  if (closing) return
  closing = true
  clearTimeout(handshakeTimer)
  for (const timer of requestTimers.values()) clearTimeout(timer)
  requestTimers.clear()
  for (const timer of retryTimers) clearTimeout(timer)
  retryTimers.clear()
  clearCancelledRequests("stopped")
  pending.clear()
  calls.clear()
  trackedRequests.clear()
  aliasedBackendIds.clear()
  retiredBackendIds.clear()
  aliasAllBackendIds = false
  process.stdin.destroy()
  if (child?.pid) {
    if (process.platform === "win32") {
      terminateBackend(child, "SIGKILL")
      return
    }
    child.stdin.end()
    shutdownTimer = setTimeout(() => {
      terminateBackend(child, "SIGTERM")
      if (backendAlive(child))
        shutdownTimer = setTimeout(
          () => terminateBackend(child, "SIGKILL"),
          policy.shutdownGraceMs
        )
    }, policy.shutdownGraceMs)
  }
}

function browserRestartGuidance() {
  return 'Harness: the Playwright backend was restarted after an unknown outcome; the previous browser action may already have completed. Do not replay the previous action blindly, and do not call browser_tabs action "list" just to check backend health; use that list only when the actual task needs to find or continue its target tab. A tab that is about:blank, merely selected, or listed under the same old index does not prove that this task created it; if you cannot prove ownership, do not select, close or reuse that tab. Open your own tab with a known HTTP(S) URL, then verify the fresh Page URL and snapshot. Old tab indices and refs may be stale: check the Page URL and a fresh snapshot before interacting again. Do not target Welcome or another session\'s tab.'
}

function restartBackend(error) {
  if (closing) return
  console.error(`mcp-proxy: ${redactDiagnostic(error.message)}`)
  trace("restart", { category: "extension", outcome: "unknown" })
  const previous = child
  const previousStarting = starting
  child = undefined
  starting = undefined
  clearTimeout(handshakeTimer)
  for (const id of [...pending.keys()]) {
    const request = trackedRequests.get(id)
    const call = calls.get(id)
    const browser =
      playwrightCompat &&
      (request?.tool?.startsWith("browser_") ||
        call?.message?.params?.name?.startsWith("browser_"))
    if (request) {
      traceRequest("outcome", request, {
        outcome: request.sent ? "unknown-outcome" : "not-sent"
      })
    }
    const base = request?.sent && !error.message.includes("completion unknown")
      ? `${error.message}; completion unknown`
      : error.message
    const message = call?.message?.params?.arguments?.tabId
      ? `${base}\nCheck browser_tabs list with the same tabId, then take a fresh snapshot. Do not replay actions or create a duplicate.`
      : request?.sent
      ? browser
        ? `${base}\n\n${browserRestartGuidance()}`
        : base
      : browser
        ? `${base}\n\nHarness: this request was not sent before the backend restarted; it was not dispatched and not replayed. Do not select, close or reuse a tab you cannot prove this task owns; open your own tab with a known HTTP(S) URL if needed.`
        : `${base}\n\nHarness: this request was not sent before the backend restarted; it was not dispatched and not replayed.`
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message }
    })
    finishTrackedRequest(id, { retire: Boolean(request?.sent) })
    pending.delete(id)
  }
  for (const timer of retryTimers) clearTimeout(timer)
  retryTimers.clear()
  clearCancelledRequests("backend-restarted")
  calls.clear()
  trackedRequests.clear()
  pending.clear()
  for (const timer of requestTimers.values()) clearTimeout(timer)
  requestTimers.clear()
  previousStarting?.resolve()
  if (previous?.pid) terminateBackend(previous, "SIGKILL")
}

function fail(error) {
  if (closing) return
  console.error(`mcp-proxy: ${redactDiagnostic(error.message)}`)
  for (const id of [...pending.keys()]) {
    const request = trackedRequests.get(id)
    if (request) traceRequest("outcome", request, { outcome: "failed" })
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: error.message }
    })
    finishTrackedRequest(id)
  }
  pending.clear()
  process.exitCode = 1
  stop()
  process.stdin.destroy()
}

function launch() {
  backendGeneration += 1
  let env = process.env
  if (extensionTokenRequired) {
    try {
      env = { ...env, ...playwrightEnv(env) }
    } catch {
      console.error("mcp-proxy: Windows Chrome was not detected; using Playwright defaults")
    }
  }
  const browserRoot = path.resolve(import.meta.dirname, "../../tasker/browser")
  const packageIndex = backendArgs.findIndex(arg => arg.startsWith("@playwright/mcp@"))
  const routedArgs = extensionTokenRequired && command === "npx" && packageIndex >= 0
    ? [...backendArgs.slice(0, packageIndex), `--package=${backendArgs[packageIndex]}`, "--", process.execPath,
      path.join(import.meta.dirname, "playwright-backend.mjs"), ...backendArgs.slice(packageIndex + 1)]
    : backendArgs
  const launched = spawn(playwrightHeadless ? path.join(browserRoot, "node_modules/.bin/playwright-mcp") : command,
    playwrightHeadless ? [
      "--headless", "--isolated", "--no-sandbox", "--executable-path", path.join(browserRoot, "chromium"),
      ...backendArgs.slice(backendArgs.indexOf("--timeout-action"))
     ] : routedArgs, {
    detached: process.platform !== "win32",
    env,
    stdio: ["pipe", "pipe", "inherit"]
  })
  child = launched
  trace("launch", { category: "extension", generation: backendGeneration })
  launched.on("error", (error) => {
    if (child === launched) fail(error)
  })
  launched.stdin.on("error", (error) => {
    if (child !== launched || closing) return
    if (catalog && ["EPIPE", "ECONNRESET"].includes(error.code)) restartBackend(error)
    else fail(error)
  })
  launched.on("exit", (code, signal) => {
    if (child !== launched) return
    clearTimeout(handshakeTimer)
    if (!closing) {
      const error = new Error(`MCP backend exited (${signal || code})`)
      if (catalog) {
        restartBackend(error)
        return
      }
      fail(error)
    }
    if (!backendAlive(launched)) clearTimeout(shutdownTimer)
    process.exitCode = code || process.exitCode || (signal ? 1 : 0)
    process.stdin.destroy()
  })
  createInterface({ input: launched.stdout }).on("line", (line) => {
    if (child !== launched) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      fail(new Error("MCP backend emitted invalid JSON"))
      return
    }
    if (!message.method && Object.hasOwn(message, "id")) {
      const rawId = message.id
      if (cancelledRequests.has(rawId)) {
        settleCancelledRequest(rawId, "cancelled-late-reply")
        trace("reply", { category: "command", outcome: "ignored" })
        return
      }
      if (retiredBackendIds.has(rawId)) {
        trace("reply", { category: "command", outcome: "ignored" })
        return
      }
      if (aliasedBackendIds.has(rawId)) message.id = aliasedBackendIds.get(rawId)
      else if (pending.has(rawId)) {
        const active = trackedRequests.get(rawId)
        if (active && active.backendId !== rawId) {
          trace("reply", { category: "command", outcome: "ignored" })
          return
        }
      }
    }
    if (
      catalog &&
      !starting.ready &&
      message.id === handshakeId &&
      !message.method
    ) {
      clearTimeout(handshakeTimer)
      if (message.error) {
        fail(new Error(message.error.message))
        return
      }
      if (
        message.result?.protocolVersion !== catalog.initialize.protocolVersion
      ) {
        fail(new Error("MCP protocol changed; refresh the pinned tool catalog"))
        return
      }
      trace("handshake", { category: "extension" })
      write({ jsonrpc: "2.0", method: "notifications/initialized" })
      starting.ready = true
      starting.resolve()
      trace("ready", { category: "extension", outcome: "ok" })
      return
    }
    const owner = !message.method && trackedRequests.get(message.id)
    if (!message.method && calls.get(message.id)?.freshness) {
      replyQueue = replyQueue.then(() => handleReply(message, owner)).catch(fail)
    } else handleReply(message, owner).catch(fail)
  })

  async function handleReply(message, owner) {
    if (!message.method && trackedRequests.get(message.id) !== owner) return
    const method = !message.method ? pending.get(message.id) : undefined
    if (!message.method && !pending.has(message.id)) return
    const call = !message.method && calls.get(message.id)
    if (
      call?.autoDigest &&
      message.result &&
      !message.result.isError &&
      currentGeneration() !== call.generation
    ) {
      delete call.message.params.arguments.if_digest
      call.autoDigest = false
      call.generation = currentGeneration()
      write(call.message)
      return
    }
    let freshnessReply = null
    if (call?.freshness) {
      freshnessReply = await recheckFreshness(call.freshness, { realBackend })
      if (trackedRequests.get(message.id) !== owner) return
      if (!freshnessReply.confirmed) call.cacheAllowed = false
      if (
        call.autoDigest &&
        message.result &&
        !message.result.isError &&
        !freshnessReply.confirmed
      ) {
        delete call.message.params.arguments.if_digest
        call.autoDigest = false
        call.rangeKey = null
        call.cacheAllowed = false
        write(call.message)
        return
      }
    }
    const request = !message.method ? trackedRequests.get(message.id) : undefined
    if (request)
      traceRequest("reply", request, {
        outcome: message.error || message.result?.isError ? "error" : "ok"
      })
    try {
      message = transform(message, method)
    } catch (error) {
      fail(error)
      return
    }
    if (call) {
      const failed = message.error || message.result?.isError
      if (failed) {
        const kind =
          message.error?.code === -32602
            ? "argument"
            : classify(
                message.error?.message ||
                  JSON.stringify(message.result?.content)
              )
        if (retryAllowed(kind, call.safe, call.retries, policy)) {
          const delay = retryDelay(call.retries++, policy)
          const timer = setTimeout(() => {
            retryTimers.delete(timer)
            if (!closing && pending.has(call.message.id)) write(call.message)
          }, delay)
          retryTimers.add(timer)
          return
        }
        if (
          call.cacheAllowed &&
          policy.errorsEnabled &&
          call.safe &&
          ["permission", "missing", "argument"].includes(kind)
        ) {
          const signature = hash(
            JSON.stringify(message.error || message.result)
          )
          const previous = failures.get(call.key)
          const count =
            previous?.signature === signature ? previous.count + 1 : 1
          failures.set(call.key, {
            count,
            signature,
            kind,
            until: Date.now() + policy.circuitMs,
            message
          })
          if (failures.size > policy.failureEntries)
            failures.delete(failures.keys().next().value)
        } else if (call.cacheAllowed) failures.delete(call.key)
        if (call.tabsErrorHint && message.result?.isError) {
          const hint =
            'Harness: the new tab may have been created before this tool error. Use browser_tabs action "list" only if the actual task needs to locate that tab, not as a backend health check; then confirm ownership against the previous tabs before continuing on it. A tab that is about:blank, merely selected, or listed under the same old index does not prove this task created it. Do not select, close or reuse a tab you cannot prove this task owns. For a known HTTP(S) target, call browser_navigate explicitly on your own tab and verify the fresh Page URL and snapshot. Do not auto-retry the rejected URL; use the real HTTP(S) address or a local HTTP fixture.'
          const content = Array.isArray(message.result.content)
            ? message.result.content
            : []
          const firstText = content.findIndex((block) => block.type === "text")
          if (firstText < 0)
            message.result.content = [
              ...content,
              { type: "text", text: hint }
            ]
          else
            message.result.content = content.map((block, index) =>
              index === firstText
                ? { ...block, text: `${block.text}\n\n${hint}` }
                : block
            )
        }
      } else {
        if (call.cacheAllowed) failures.delete(call.key)
        if (call.tabsHint && message.result) {
          message.result.content = [
            ...(Array.isArray(message.result.content) ? message.result.content : []),
            {
              type: "text",
              text: "Harness: browser_tabs created a new tab without a url. Use browser_tabs action \"list\" only if the actual task needs to identify this new tab among others; do not use list as a backend health check. A tab that is about:blank, merely selected, or listed under the same old index does not prove ownership, so keep to a tab this task owns. If you know the target address, call browser_navigate with that url on your tab, then verify the fresh Page URL and snapshot."
            }
          ]
        }
        if (
          call.cacheAllowed &&
          call.rangeKey &&
          call.generation &&
          currentGeneration() === call.generation
        ) {
          const text =
            message.result?.content
              ?.filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n") || ""
          const digest = text.match(/^digest: ([a-f0-9]{64})$/m)?.[1]
          if (digest && !message.result?._meta?.harnessFullResult)
            reads.set(call.rangeKey, digest)
          if (reads.size > policy.readEntries)
            reads.delete(reads.keys().next().value)
        }
      }
    }
    if (call?.freshness) {
      const novel = []
      for (const entry of freshnessReply?.meta ?? call.freshness.meta ?? []) {
        const key = `${entry.kind}:${entry.root}`
        if (entry.confirmed) freshnessNotified.delete(key)
        else if (freshnessNotified.get(key) !== entry.status) {
          novel.push(entry)
          freshnessNotified.set(key, entry.status)
          if (freshnessNotified.size > policy.failureEntries)
            freshnessNotified.delete(freshnessNotified.keys().next().value)
        }
      }
      if (novel.length) appendNote(message, freshnessNote(novel))
    }
    if (Object.hasOwn(message, "id") && !message.method) {
      if (request)
        traceRequest("outcome", request, {
          outcome: message.error || message.result?.isError ? "error" : "ok"
        })
      finishTrackedRequest(message.id)
    }
    send(message)
  }
}

async function ready() {
  if (!catalog) {
    if (!closing && !backendAlive()) launch()
    return
  }
  if (!starting) {
    let resolve
    const promise = new Promise((done) => {
      resolve = done
    })
    starting = { promise, resolve }
    launch()
    write({
      jsonrpc: "2.0",
      method: "initialize",
      ...initialization,
      id: handshakeId,
      params: {
        ...(initialization?.params ?? {
          capabilities: {},
          clientInfo: { name: "harness-mcp-proxy", version: "1" }
        }),
        protocolVersion: catalog.initialize.protocolVersion
      }
    })
    trace("handshake", { category: "extension" })
    handshakeTimer = setTimeout(
      () => restartBackend(new Error("MCP backend initialization timed out")),
      policy.launchTimeoutMs
    )
    handshakeTimer.unref()
  }
  await starting.promise
}

function expireUnsentRequest(request) {
  if (!request || request.sent) return false
  if (trackedRequests.get(request.clientId) !== request) return false
  traceRequest("outcome", request, { outcome: "timeout-unsent" })
  finishTrackedRequest(request.clientId)
  send({
    jsonrpc: "2.0",
    id: request.clientId,
    error: {
      code: -32603,
      message:
        "MCP backend request timed out before it was sent; it was not dispatched and not replayed"
    }
  })
  return true
}

function onRequestTimeout(request) {
  if (trackedRequests.get(request.clientId) !== request) return
  if (!request.sent) {
    expireUnsentRequest(request)
    return
  }
  const error = new Error(
    "MCP backend request timed out; completion unknown"
  )
  if (catalog) restartBackend(error)
  else fail(error)
}

let callQueue = Promise.resolve()
let replyQueue = Promise.resolve()
const checking = new Map()
const freshnessNotified = new Map()
if (!catalog) launch()
const input = createInterface({ input: process.stdin })
input.on("line", (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Invalid JSON" }
    })
    return
  }
  const tracked = Object.hasOwn(message, "id") && message.method
  if (
    tracked &&
    (pending.has(message.id) || checking.has(message.id)) &&
    !(
      legacyFallback &&
      message.method === "initialize" &&
      message.id === discoveryId
    )
  ) {
    trace("outcome", {
      category: requestCategory(message),
      method: safeTraceLabel("method", message.method),
      callSeq: ++localRequestSequence,
      outcome: "duplicate-id"
    })
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: {
        code: -32600,
        message:
          "Duplicate active request id; wait for the previous request to finish or cancel it before reusing this id."
      }
    })
    return
  }
  if (artifactCall(message)) return
  if (message.method === "notifications/cancelled") {
    const requestId = message.params?.requestId
    if (checking.delete(requestId)) return
    const request = trackedRequests.get(requestId)
    if (!request) return
    traceRequest("cancel", request, { sent: Boolean(request.sent) })
    traceRequest("outcome", request, { outcome: "cancelled" })
    if (request.sent) {
      if (catalog ? Boolean(starting?.ready && backendAlive()) : backendAlive())
        sendRaw({
          ...message,
          params: { ...(message.params || {}), requestId: request.backendId }
        })
      retireSentRequest(request)
      const backendId = request.backendId
      finishTrackedRequest(requestId)
      const remaining = Math.max(0, request.deadlineAt - Date.now())
      const timer = setTimeout(
        () => settleCancelledRequest(backendId, "cancel-timeout", { restart: true }),
        remaining
      )
      timer.unref?.()
      cancelledRequests.set(backendId, { request, timer })
    } else finishTrackedRequest(requestId)
    return
  }
  if (catalog && message.method === "server/discover") {
    traceDiscovery("server/discover", "incompatible")
    if (Object.hasOwn(message, "id")) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32601,
          message:
            "server/discover is not supported by this pinned legacy MCP catalog; use initialize and tools/list instead."
        }
      })
    }
    return
  }
  if (catalog && message.method === "initialize") {
    initialization = message
    traceDiscovery("initialize", "ok")
    reply(message, catalog.initialize)
    return
  }
  if (catalog && message.method === "notifications/initialized") return
  if (catalog && message.method === "ping") {
    traceDiscovery("ping", "ok")
    reply(message, {})
    return
  }
  if (catalog && message.method === "tools/list") {
    traceDiscovery("tools/list", "ok")
    reply(message, { tools: [...catalog.tools, artifactTool] })
    return
  }
  if (catalog && !starting && message.method?.startsWith("notifications/")) return
  if (legacyFallback && message.method) {
    if (message.method === "server/discover" && discoveryId === undefined) {
      discoveryId = message.id
    } else {
      legacyFallback = false
      if (message.method === "initialize" && discoveryId !== undefined) {
        dropPending(discoveryId)
        if (child?.pid) terminateBackend(child, "SIGKILL")
        launch()
      }
    }
  }
  const prepared = prepareCall(message)
  if (prepared === false) return
  if (prepared === true) {
    dispatchMessage(message, tracked)
    return
  }
  if (!prepared.freshness && !checking.size) {
    if (prepared.finalize(null)) dispatchMessage(message, tracked)
    return
  }
  if (tracked) checking.set(message.id, message)
  const task = callQueue.then(async () => {
    const freshnessResult = prepared.freshness
      ? await prepared.freshness
      : null
    if (tracked && checking.get(message.id) !== message) return
    if (tracked) checking.delete(message.id)
    if (closing || !prepared.finalize(freshnessResult)) return
    dispatchMessage(message, tracked)
  })
  callQueue = task.catch(fail)
})
function dispatchMessage(message, tracked) {
  let request
  if (tracked) {
    const queuedAt = Date.now()
    const limit = requestTimeoutFor(message)
    request = {
      seq: ++localRequestSequence,
      clientId: message.id,
      backendId: reserveBackendId(message.id),
      method: message.method,
      tool:
        message.method === "tools/call" ? message.params?.name : undefined,
      action: actionOf(message),
      category: requestCategory(message),
      queuedAt,
      deadlineAt: queuedAt + limit,
      sent: false,
      generation: backendGeneration
    }
    pending.set(message.id, message.method)
    trackedRequests.set(message.id, request)
    requestTimers.set(
      message.id,
      setTimeout(() => onRequestTimeout(request), limit)
    )
    traceRequest("queued", request)
  }
  const backendReady = ready()
  const target = child
  backendReady
    .then(() => {
      if (closing || (!catalog && child !== target)) return
      if (tracked) {
        if (
          !pending.has(message.id) ||
          trackedRequests.get(message.id) !== request
        )
          return
        write(message)
      } else write(message)
    })
    .catch(fail)
}
input.on("close", stop)
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
