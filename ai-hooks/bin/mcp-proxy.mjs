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
let playwrightContentTab = false
const backendArgs = args.slice(split + 2)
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
        "Operation to perform. Defaults to list when omitted; prefer browser_navigate when the target address is known."
      schema.properties.url.description =
        "URL for a new tab. Use new with url only for an additional tab. For the first HTTP(S) target, call browser_navigate so the extension bootstrap tab is reused, then verify the Page URL and snapshot."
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

function dropPending(id) {
  if (!pending.has(id)) return false
  pending.delete(id)
  clearTimeout(requestTimers.get(id))
  requestTimers.delete(id)
  calls.delete(id)
  return true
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
      : /^[0-9a-f]{40,64}$/i.test(head) ? head : ""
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
  let armsContentTab = false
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
    if (extensionTokenRequired && !playwrightContentTab) {
      const target =
        typeof input.url === "string" && /^https?:\/\//i.test(input.url.trim())
      if (params.name === "browser_tabs" && input.action === "new" && target) {
        params.name = "browser_navigate"
        delete input.action
      }
      armsContentTab =
        params.name === "browser_navigate" ||
        (params.name === "browser_tabs" &&
          (input.action === "new" || input.action === "select"))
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
              'browser_tabs only accepts url with action "new". Use action "new" with this url, or call browser_navigate on the selected tab.'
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
  const indexState = safe
    ? [roots].flat().map((root) => {
        if (typeof root !== "string") return null
        if (params.name?.startsWith("rag_")) return indexFingerprint(root, ".ragsave/rag.db")
        const head = gitHeadIdentity(root)
        const branch = params.arguments?.graph_branch ||
          (head.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : "")
        return indexFingerprint(root, ".tokensave/tokensave.db", branch)
      })
    : null
  const key = hash(
    JSON.stringify(
      normalize([
        command,
        args.slice(split + 2),
        process.cwd(),
        indexState,
        params
      ])
    )
  )
  const previous = failures.get(key)
  if (
    policy.errorsEnabled &&
    safe &&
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
  if (previous?.count >= 2) previous.probing = true
  const heldGeneration = currentGeneration()
  const rangeKey =
    policy.digestsEnabled && heldGeneration && params.name === "tokensave_read"
      ? readKey(params.arguments || {}, indexState)
      : null
  const held = rangeKey && reads.get(rangeKey)
  const autoDigest = Boolean(
    policy.digestsEnabled &&
    heldGeneration &&
    held &&
    !params.arguments?.force &&
    !Object.hasOwn(params.arguments || {}, "if_digest")
  )
  if (autoDigest) params.arguments = { ...params.arguments, if_digest: held }
  calls.set(message.id, {
    message,
    key,
    safe,
    rangeKey,
    autoDigest,
    generation: heldGeneration,
    retries: 0,
    armsContentTab,
    tabsHint:
      playwrightCompat &&
      params.name === "browser_tabs" &&
      params.arguments?.action === "new" &&
      !Object.hasOwn(params.arguments || {}, "url"),
    tabsErrorHint:
      playwrightCompat &&
      params.name === "browser_tabs" &&
      params.arguments?.action === "new" &&
      typeof params.arguments?.url === "string" &&
      params.arguments.url.trim() !== ""
  })
  return true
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
    if (message.result.serverInfo?.name === "tokensave") {
      message.result.instructions = "Use tokensave-routing for indexed structural retrieval."
    } else delete message.result.instructions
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
  try {
    child.stdin.write(`${JSON.stringify(message)}\n`)
  } catch (error) {
    if (catalog && ["EPIPE", "ECONNRESET"].includes(error.code)) restartBackend(error)
    else fail(error)
  }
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
  pending.clear()
  calls.clear()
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

function restartBackend(error) {
  if (closing) return
  console.error(`mcp-proxy: ${redactDiagnostic(error.message)}`)
  const previous = child
  const previousStarting = starting
  child = undefined
  starting = undefined
  playwrightContentTab = false
  clearTimeout(handshakeTimer)
  for (const id of pending.keys()) {
    const call = calls.get(id)
    const browser =
      playwrightCompat &&
      call?.message?.params?.name?.startsWith("browser_")
    send({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: browser
          ? `${error.message}\n\nHarness: the Playwright backend was restarted after an unknown outcome; the previous browser action may already have completed. Call browser_tabs with action "list" first. A tab that is about:blank, merely selected, or listed under the same old index does not prove that this task created it; if you cannot prove ownership, do not select, close or reuse that tab. Open your own tab with a known HTTP(S) URL, then verify the fresh Page URL and snapshot. Old tab indices and refs may be stale: check the Page URL and a fresh snapshot before interacting again, and do not replay the previous action blindly. Do not target Welcome or another session's tab.`
          : error.message
      }
    })
  }
  pending.clear()
  for (const timer of requestTimers.values()) clearTimeout(timer)
  requestTimers.clear()
  for (const timer of retryTimers) clearTimeout(timer)
  retryTimers.clear()
  calls.clear()
  previousStarting?.resolve()
  if (previous?.pid) terminateBackend(previous, "SIGKILL")
}

function fail(error) {
  if (closing) return
  console.error(`mcp-proxy: ${redactDiagnostic(error.message)}`)
  for (const id of pending.keys()) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: error.message }
    })
  }
  pending.clear()
  process.exitCode = 1
  stop()
  process.stdin.destroy()
}

function launch() {
  let env = process.env
  if (extensionTokenRequired) {
    try {
      env = { ...env, ...playwrightEnv(env) }
    } catch {
      console.error("mcp-proxy: Windows Chrome was not detected; using Playwright defaults")
    }
  }
  const browserRoot = path.resolve(import.meta.dirname, "../../agent/browser")
  const launched = spawn(playwrightHeadless ? path.join(browserRoot, "node_modules/.bin/playwright-mcp") : command,
    playwrightHeadless ? [
      "--headless", "--isolated", "--no-sandbox", "--executable-path", path.join(browserRoot, "chromium"),
      ...backendArgs.slice(backendArgs.indexOf("--timeout-action"))
    ] : backendArgs, {
    detached: process.platform !== "win32",
    env,
    stdio: ["pipe", "pipe", "inherit"]
  })
  child = launched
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
    if (!closing) fail(new Error(`MCP backend exited (${signal || code})`))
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
      write({ jsonrpc: "2.0", method: "notifications/initialized" })
      starting.ready = true
      starting.resolve()
      return
    }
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
        } else failures.delete(call.key)
        if (call.tabsErrorHint && message.result?.isError) {
          const hint =
            'Harness: the new tab may have been created before this tool error. Run browser_tabs action "list" first, identify the new or selected tab against the previous tabs, then continue on that confirmed tab. For a known HTTP(S) target, call browser_navigate explicitly and verify the fresh Page URL and snapshot. Do not auto-retry the rejected URL; use the real HTTP(S) address or a local HTTP fixture.'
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
        failures.delete(call.key)
        if (call.armsContentTab) playwrightContentTab = true
        if (call.tabsHint && message.result) {
          message.result.content = [
            ...(Array.isArray(message.result.content) ? message.result.content : []),
            {
              type: "text",
              text: "Harness: browser_tabs created a new tab without a url. If you know the target address, call browser_navigate with that url on this tab, then verify the Page URL and snapshot."
            }
          ]
        }
        if (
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
      calls.delete(message.id)
    }
    if (Object.hasOwn(message, "id") && !message.method) {
      pending.delete(message.id)
      clearTimeout(requestTimers.get(message.id))
      requestTimers.delete(message.id)
    }
    send(message)
  })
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
    handshakeTimer = setTimeout(
      () => fail(new Error("MCP backend initialization timed out")),
      Math.max(10000, policy.requestTimeoutMs)
    )
    handshakeTimer.unref()
  }
  await starting.promise
}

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
  if (artifactCall(message)) return
  if (message.method === "notifications/cancelled") {
    if (!dropPending(message.params?.requestId)) return
    if (catalog ? starting?.ready : backendAlive()) write(message)
    return
  }
  if (catalog && message.method === "initialize") {
    initialization = message
    reply(message, catalog.initialize)
    return
  }
  if (catalog && message.method === "notifications/initialized") return
  if (catalog && message.method === "ping") {
    reply(message, {})
    return
  }
  if (catalog && message.method === "tools/list") {
    reply(message, { tools: [...catalog.tools, artifactTool] })
    return
  }
  if (catalog && !starting && message.method?.startsWith("notifications/")) return
  if (!prepareCall(message)) return
  const tracked = Object.hasOwn(message, "id") && message.method
  if (legacyFallback && message.method) {
    if (tracked === "server/discover" && discoveryId === undefined) {
      discoveryId = message.id
    } else {
      legacyFallback = false
      if (tracked === "initialize" && discoveryId !== undefined) {
        dropPending(discoveryId)
        if (child?.pid) terminateBackend(child, "SIGKILL")
        launch()
      }
    }
  }
  if (tracked) pending.set(message.id, message.method)
  const backendReady = ready()
  const target = child
  backendReady
    .then(() => {
      if (closing || (!catalog && child !== target)) return
      if (tracked && !pending.has(message.id)) return
      if (tracked) {
        const browser =
          playwrightCompat && message.params?.name?.startsWith("browser_")
        requestTimers.set(
          message.id,
          setTimeout(() => {
            const error = new Error(
              "MCP backend request timed out; completion unknown"
            )
            if (catalog) restartBackend(error)
            else fail(error)
          }, browser ? policy.browserRequestTimeoutMs : policy.requestTimeoutMs)
        )
      }
      write(message)
    })
    .catch(fail)
})
input.on("close", stop)
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
