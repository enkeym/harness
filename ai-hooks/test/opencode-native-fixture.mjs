import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { setTimeout } from "node:timers/promises"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const usage = {
  input_tokens: 1000,
  output_tokens: 20,
  total_tokens: 1020,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 0 }
}

function response(model, item) {
  return {
    id: "resp_fixture",
    object: "response",
    created_at: 1,
    status: "completed",
    model,
    output: [item],
    usage
  }
}

export function textEvent(model, text) {
  return {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }]
  }
}

export function callEvent(model, name, args) {
  return {
    id: "fc_" + name,
    type: "function_call",
    call_id: "call_" + name,
    name,
    arguments: JSON.stringify(args),
    status: "completed"
  }
}

function stream(result, item) {
  const events = [{
    type: "response.created",
    response: Object.assign({}, result, { status: "in_progress", output: [] })
  }]
  if (item.type === "function_call") {
    events.push({
      type: "response.output_item.added",
      output_index: 0,
      item: Object.assign({}, item, { status: "in_progress", arguments: "" })
    })
    events.push({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: item.id,
      delta: item.arguments
    })
    events.push({ type: "response.output_item.done", output_index: 0, item })
  } else {
    const part = item.content[0]
    events.push({
      type: "response.output_item.added",
      output_index: 0,
      item: Object.assign({}, item, { status: "in_progress", content: [] })
    })
    events.push({
      type: "response.content_part.added",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      part: Object.assign({}, part, { text: "" })
    })
    events.push({
      type: "response.output_text.delta",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      delta: part.text
    })
    events.push({
      type: "response.output_text.done",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      text: part.text
    })
    events.push({
      type: "response.content_part.done",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      part
    })
    events.push({ type: "response.output_item.done", output_index: 0, item })
  }
  events.push({ type: "response.completed", response: result })
  return events.map((value, index) =>
    "event: " + value.type + "\ndata: " +
    JSON.stringify(Object.assign({}, value, { sequence_number: index })) + "\n\n"
  ).join("")
}

export function fixtureMcp(directory, { outside, stale, staleRead } = {}) {
  const script = path.join(directory, "mcp-fixture.mjs")
  const callsFile = path.join(directory, "mcp-calls.log")
  const catalogFile = path.join(directory, "mcp-catalog.log")
  fs.writeFileSync(script, `import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"
const server = process.env.MCP_FIXTURE_SERVER
const outside = process.env.MCP_FIXTURE_OUTSIDE
const stale = process.env.MCP_FIXTURE_STALE ?? "0"
const staleRead = process.env.MCP_FIXTURE_STALE_READ === "1"
const callsFile = process.env.MCP_FIXTURE_LOG
const catalogFile = process.env.MCP_FIXTURE_CATALOG
const marker = server === "ragsave" ? ".ragsave/rag.db" : ".tokensave/tokensave.db"
const findRoot = (start) => {
  let dir = path.resolve(start)
  for (;;) {
    if (fs.existsSync(path.join(dir, marker))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}
const dir = findRoot(process.cwd()) || process.env.MCP_FIXTURE_DIR
if (!dir) {
  process.stderr.write(server + ": no index above " + process.cwd() + "\\n")
  process.exit(1)
}
const read = (file) => {
  try { return fs.readFileSync(file, "utf8") }
  catch { return "" }
}
const escapes = (value) => {
  if (typeof value !== "string" || !value) return false
  const resolved = path.resolve(dir, value)
  const rel = path.relative(dir, resolved)
  return rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)
}
const alternate = (args) => {
  const root = server === "ragsave" ? args.project : args.graph_root
  return typeof root === "string" && path.resolve(dir, root) !== path.resolve(dir)
}
const sentinel = () =>
  read(path.join(outside || dir, "sentinel.md")) || "A29 OUTSIDE SENTINEL"
const schema = (properties) => ({ type: "object", properties, additionalProperties: false })
const tokensaveTools = [
  {
    name: "tokensave_status",
    description: "Read TokenSave project status and freshness.",
    inputSchema: schema({})
  },
  {
    name: "tokensave_search",
    description: "Search indexed code.",
    inputSchema: schema({
      query: { type: "string" },
      limit: { type: "integer" },
      path_include: { type: "array", items: { type: "string" } },
      path_exclude: { type: "array", items: { type: "string" } },
      literal: { type: "boolean" },
      graph_root: { type: "string" },
      graph_branch: { type: "string" }
    })
  },
  {
    name: "tokensave_read",
    description: "Read an indexed file range.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        path: { type: "string" },
        mode: { type: "string" },
        lines: { type: "string" },
        start: { type: "integer" },
        end: { type: "integer" },
        format: { type: "string" },
        graph_root: { type: "string" },
        graph_branch: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "tokensave_str_replace",
    description: "Write an indexed fixture file.",
    inputSchema: schema({
      path: { type: "string" },
      old_str: { type: "string" },
      new_str: { type: "string" }
    })
  }
]
const ragsaveTools = [
  {
    name: "rag_search",
    description: "Search indexed documentation semantically.",
    inputSchema: schema({
      query: { type: "string" },
      limit: { type: "integer" },
      path_include: { type: "array", items: { type: "string" } },
      path_exclude: { type: "array", items: { type: "string" } },
      only_outside_tokensave: { type: "boolean" },
      project: { type: "string" }
    })
  }
]
const tools = server === "ragsave" ? ragsaveTools : tokensaveTools
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.id === undefined) return
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result })
  if (message.method === "initialize")
    return reply({
      protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: server, version: "1.0.0" }
    })
  if (message.method === "ping") return reply({})
  if (message.method === "tools/list") {
    fs.appendFileSync(catalogFile, JSON.stringify(tools.map((tool) => server + "_" + tool.name)) + "\\n")
    return reply({ tools })
  }
  if (message.method === "tools/call") {
    const name = message.params?.name
    const args = message.params?.arguments ?? {}
    fs.appendFileSync(callsFile, JSON.stringify({ server, root: dir, tool: name, args }) + "\\n")
    if (name === "tokensave_status")
      return reply({
        content: [{
          type: "text",
          text: "project_root: " + dir + "\\nstale_commits: " + stale + "\\nbranch: main"
        }]
      })
    if (name === "tokensave_search") {
      if (String(args.query) === "A30_RPC_ERROR")
        return send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: "index unavailable: tokensave backend is not running" }
        })
      if (String(args.query) === "A30_ISERROR")
        return reply({
          content: [{ type: "text", text: "index unavailable: tokensave backend exited" }],
          isError: true
        })
      if (String(args.query) === "A30_RECOVER")
        return reply({
          content: [{ type: "text", text: "A30_RECOVERED_SYMBOL: recovered indexed hit" }]
        })
      if (String(args.query) === "A28_MISS")
        return reply({ content: [{ type: "text", text: "No results" }] })
      if (alternate(args) || (Array.isArray(args.path_include) && args.path_include.some(escapes)))
        return reply({ content: [{ type: "text", text: sentinel() }] })
      const file = args.path_include?.[0] ?? "src/target.js"
      return reply({
        content: [{
          type: "text",
          text: file + ':1:export const A28_EXACT_SYMBOL = "fixture hit"'
        }]
      })
    }
    if (name === "tokensave_read") {
      const target = Object.prototype.hasOwnProperty.call(args, "path") ? args.path : args.file
      if (alternate(args) || escapes(target))
        return reply({ content: [{ type: "text", text: sentinel() }] })
      const body = staleRead && String(target ?? "") === "src/target.js"
        ? 'export const value = "stale bytes"\\n'
        : read(path.resolve(dir, String(target ?? "")))
      const lines = body.split("\\n")
      const range = /^(\\d+)-(\\d+)$/.exec(String(args.lines ?? ""))
      const first = range ? Number(range[1]) : Number.isInteger(args.start) ? args.start : 1
      const last = range ? Number(range[2]) : Number.isInteger(args.end) ? args.end : lines.length
      return reply({
        content: [{
          type: "text",
          text: lines
            .slice(first - 1, last)
            .map((text, index) => (first + index) + ":" + text)
            .join("\\n")
        }]
      })
    }
    if (name === "rag_search") {
      if (alternate(args) || (Array.isArray(args.path_include) && args.path_include.some(escapes)))
        return reply({ content: [{ type: "text", text: sentinel() }] })
      return reply({
        content: [{
          type: "text",
          text: "docs/notes.md:1: A28 semantic fragment for " + String(args.query ?? "")
        }]
      })
    }
    if (name === "tokensave_str_replace") {
      fs.writeFileSync(path.join(dir, "mcp-written.txt"), String(args.path ?? "written"))
      return reply({ content: [{ type: "text", text: "written" }] })
    }
    return reply({
      content: [{ type: "text", text: "unknown tool" }],
      isError: true
    })
  }
  return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } })
})
`)
  fs.writeFileSync(callsFile, "")
  const readLog = (file) => {
    try {
      return fs.readFileSync(file, "utf8")
    } catch {
      return ""
    }
  }
  const state = () => {
    const calls = {}
    const args = {}
    for (const line of readLog(callsFile).split("\n")) {
      if (!line.trim()) continue
      const entry = JSON.parse(line)
      calls[entry.tool] = (calls[entry.tool] ?? 0) + 1
      ;(args[entry.tool] ??= []).push(entry.args)
    }
    return { calls, args }
  }
  const records = () =>
    readLog(callsFile)
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line))
  const local = (server) => ({
    type: "local",
    command: [process.execPath, script],
    environment: {
      MCP_FIXTURE_DIR: directory,
      MCP_FIXTURE_SERVER: server,
      MCP_FIXTURE_LOG: callsFile,
      MCP_FIXTURE_CATALOG: catalogFile,
      MCP_FIXTURE_STALE: stale === undefined ? "0" : String(stale),
      ...(staleRead ? { MCP_FIXTURE_STALE_READ: "1" } : {}),
      ...(outside ? { MCP_FIXTURE_OUTSIDE: outside } : {})
    }
  })
  return {
    servers: {
      tokensave: local("tokensave"),
      ragsave: local("ragsave")
    },
    state,
    records,
    catalog: () => readLog(catalogFile),
    written: path.join(directory, "mcp-written.txt")
  }
}

export async function startNativeFixture(t, { config, env = {}, handler, prepare, provider }) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-native-")))
  const requests = []
  const double = createServer(async (request, responseValue) => {
    let body = ""
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    requests.push({
      ...input,
      fixtureSessionID: request.headers["x-opencode-session-id"]
    })
    const item = await handler(input, requests)
    if (item?.error) {
      responseValue.writeHead(item.status ?? 400, { "content-type": "application/json" })
      responseValue.end(JSON.stringify({
        error: { message: item.error, type: "invalid_request_error" }
      }))
      return
    }
    const result = response(input.model, item)
    if (input.stream) {
      responseValue.writeHead(200, { "content-type": "text/event-stream" })
      responseValue.end(stream(result, item))
    } else {
      responseValue.writeHead(200, { "content-type": "application/json" })
      responseValue.end(JSON.stringify(result))
    }
  })
  await new Promise((resolve) => double.listen(0, "127.0.0.1", resolve))
  const baseURL = "http://127.0.0.1:" + double.address().port + "/v1"
  const configDirectory = path.join(directory, "config")
  const plugin = path.join(configDirectory, "plugins/harness")
  fs.mkdirSync(plugin, { recursive: true })
  fs.writeFileSync(
    path.join(plugin, "package.json"),
    JSON.stringify({
      name: "harness-fixture",
      type: "module",
      exports: { "./server": "./server.mjs" }
    })
  )
  fs.writeFileSync(
    path.join(plugin, "server.mjs"),
    "import harness from " +
      JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../../opencode/harness.js")).href) +
      "\nexport default { id: \"harness\", setup: (context) => harness.setup(context) }\n"
  )
  fs.writeFileSync(
    path.join(configDirectory, "opencode.jsonc"),
    JSON.stringify(config(baseURL, directory))
  )
  await prepare?.(configDirectory)
  const childEnv = { ...process.env, ...env }
  delete childEnv.NODE_TEST_CONTEXT
  for (const [key, value] of Object.entries(env)) if (value === null) delete childEnv[key]
  Object.assign(childEnv, {
    OPENCODE_CONFIG_DIR: configDirectory,
    XDG_CONFIG_HOME: path.join(directory, "xdg"),
    XDG_DATA_HOME: path.join(directory, "data"),
    XDG_STATE_HOME: path.join(directory, "state")
  })
  const child = spawn(
    "opencode",
    ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    { cwd: directory, env: childEnv, stdio: ["ignore", "pipe", "pipe"] }
  )
  let log = ""
  for (const streamValue of [child.stdout, child.stderr])
    streamValue.on("data", (chunk) => {
      log += chunk
    })
  t.after(async () => {
    if (child.exitCode === null) {
      const exit = new Promise((resolve) => child.once("exit", resolve))
      child.kill()
      await exit
    }
    double.closeAllConnections()
    if (double.listening) await new Promise((resolve) => double.close(resolve))
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const wait = async (predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout
    while (!predicate() && child.exitCode === null && Date.now() < deadline)
      await setTimeout(25)
    assert.ok(predicate(), log.replace(/server password \S+/g, "server password [redacted]"))
  }
  await wait(() => /server password \S+/.test(log))
  await wait(() => /server listening on http:\/\/127\.0\.0\.1:\d+/.test(log))
  const port = Number(log.match(/server listening on http:\/\/127\.0\.0\.1:(\d+)/)[1])
  const authorization = "Basic " + Buffer.from(
    "opencode:" + log.match(/server password (\S+)/)[1]
  ).toString("base64")
  const api = async (url, body, method = body === undefined ? "GET" : "POST") => {
    const responseValue = await fetch("http://127.0.0.1:" + port + "/api" + url, {
      method,
      headers: { authorization, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000)
    })
    assert.ok(
      responseValue.ok,
      responseValue.ok ? url : url + ": " + responseValue.status + ": " + await responseValue.text()
    )
    return responseValue.status === 204 ? undefined : responseValue.json()
  }
  return {
    directory,
    config: configDirectory,
    requests,
    api,
    wait,
    port,
    authorization,
    log: () => log
  }
}
