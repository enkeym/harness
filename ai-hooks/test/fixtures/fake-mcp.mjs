import fs from "node:fs"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

fs.appendFileSync(process.env.FAKE_MCP_STARTS, "start\n")
if (process.env.FAKE_MCP_PID_FILE)
  fs.appendFileSync(process.env.FAKE_MCP_PID_FILE, `${process.pid}\n`)
const breakOnce = process.env.FAKE_MCP_BREAK_ONCE && fs.readFileSync(process.env.FAKE_MCP_STARTS, "utf8").trim().split("\n").length === 1
const handshakeDelayMs = Number(process.env.FAKE_MCP_HANDSHAKE_DELAY_MS || 0)
const delayIds = new Set((process.env.FAKE_MCP_DELAY_ID || "").split(",").filter(Boolean))
const delayTool = process.env.FAKE_MCP_DELAY_TOOL
const delayMs = Number(process.env.FAKE_MCP_DELAY_MS || 0)
const delayToolMs = Number(process.env.FAKE_MCP_DELAY_TOOL_MS || delayMs)
const duplicateReplyId = process.env.FAKE_MCP_DUPLICATE_REPLY_ID
const duplicateReplyMs = Number(process.env.FAKE_MCP_DUPLICATE_REPLY_MS || 0)
const emptyTabs = process.env.FAKE_MCP_EMPTY_TABS === "1"
const tabs = []
const hangNames = new Set((process.env.FAKE_MCP_HANG_NAMES || "").split(",").filter(Boolean))
const exitNames = new Set((process.env.FAKE_MCP_EXIT_NAMES || "").split(",").filter(Boolean))
const sourceReads = JSON.parse(process.env.FAKE_MCP_SOURCE_READS ?? "null")
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const clientRequests = new Map()
const dualEra = process.env.FAKE_MCP_DUAL_ERA
let firstRequest
if (process.env.FAKE_MCP_DESCENDANT) {
  const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write(''); setInterval(() => {}, 1000)"], { stdio: "inherit" })
  send({ jsonrpc: "2.0", method: "test/descendant", params: { pid: descendant.pid } })
}
if (process.env.FAKE_MCP_STUBBORN) {
  process.on("SIGTERM", () => {})
  setInterval(() => {}, 1000)
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line)
  if (dualEra === "hold" && !request.method && request.id === "discovery-ping") {
    send({ jsonrpc: "2.0", method: "test/discovery_received", params: request.result })
    return
  }
  if (!request.method && clientRequests.has(request.id)) {
    const id = clientRequests.get(request.id)
    clientRequests.delete(request.id)
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(request.result ?? request.error) }] } })
    return
  }
  if (!Object.hasOwn(request, "id")) {
    if (request.method === "notifications/cancelled")
      send({ jsonrpc: "2.0", method: "test/cancelled", params: request.params })
    return
  }
  let result = {}
  firstRequest ??= request.method
  if (dualEra && request.method === "server/discover") {
    if (dualEra === "hold") {
      send({ jsonrpc: "2.0", id: "discovery-ping", method: "ping" })
      return
    }
    result = { modern: true }
  } else if (request.method === "initialize") {
    if (dualEra && firstRequest !== "initialize") {
      send({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: "initialize rejected after modern discovery" }
      })
      return
    }
    if (process.env.FAKE_MCP_INITIALIZE)
      fs.writeFileSync(process.env.FAKE_MCP_INITIALIZE, JSON.stringify(request.params))
    result = {
      protocolVersion:
        process.env.FAKE_MCP_PROTOCOL || request.params.protocolVersion,
      capabilities: {
        tools: { listChanged: true },
        ...(process.env.FAKE_MCP_RESOURCES ? { resources: {} } : {})
      },
      serverInfo: { name: process.env.FAKE_MCP_NAME || "fake", version: "1" },
      instructions:
        "tokensave is a code-graph MCP server. Repeated routing guidance."
    }
  } else if (request.method === "tools/list") {
    result = {
      tools: [
        {
          name: sourceReads ? "tokensave_read" : "read",
          description:
            "Read a bounded range.\n\ntokensave is a code-graph MCP server. Repeated routing guidance.",
          inputSchema: sourceReads
            ? {
                type: "object",
                properties: {
                  file: { type: "string" },
                  mode: { type: "string" },
                  lines: { type: "string" }
                },
                required: ["file", "mode", "lines"]
              }
            : { type: "object" },
          annotations: { readOnlyHint: true }
        }
      ]
    }
  } else if (request.method === "prompts/list") {
    result = { prompts: [] }
  } else if (request.method === "resources/list") {
    result = { resources: [] }
  } else if (request.method === "tools/call") {
    if (process.env.FAKE_MCP_CALLS)
      fs.appendFileSync(process.env.FAKE_MCP_CALLS, `${request.id}:${request.params.name}\n`)
    if (request.params.name === "request_roots") {
      const id = `roots-${request.id}`
      clientRequests.set(id, request.id)
      send({ jsonrpc: "2.0", id, method: "roots/list" })
      return
    }
    if (exitNames.has(request.params.name)) process.exit(7)
    if (breakOnce && request.params.name === "break") {
      send({ jsonrpc: "2.0", method: "test/pipe_closed" })
      process.stdin.destroy()
      try { fs.closeSync(0) } catch {}
      setInterval(() => {}, 1000)
      return
    }
    if (request.params.name === "hang" || hangNames.has(request.params.name)) return
    if (request.params.name === "fail") {
      send({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32602, message: "bad arguments" }
      })
      return
    }
    if (process.env.FAKE_MCP_JSON_ERROR === request.params.name) {
      send({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32602, message: "backend rejected arguments" }
      })
      return
    }
    if (process.env.FAKE_MCP_IS_ERROR === request.params.name) {
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          content: [{ type: "text", text: "backend tool failed" }],
          structuredContent: { failure: true },
          isError: true
        }
      })
      return
    }
    if (request.params.name === "more")
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
    if (emptyTabs && request.params.name === "browser_tabs") {
      const action = request.params.arguments?.action ?? "list"
      if (action === "list") {
        if (!tabs.length) tabs.push({ index: 0, url: "about:blank", current: true })
      } else if (action === "new") {
        const url = request.params.arguments?.url || "about:blank"
        tabs.push({ index: tabs.length, url, current: true })
      }
    }
    const tabLines = emptyTabs && request.params.name === "browser_tabs"
      ? tabs.map(tab => `- ${tab.index}: ${tab.current ? "(current) " : ""}${tab.url}`).join("\n")
      : undefined
    const sourceRead = sourceReads?.[request.params.arguments?.lines]
    result = {
      content: [{ type: "text", text: tabLines ?? (sourceReads ? sourceRead ?? "Unexpected source range" : "file content once") }],
      structuredContent: sourceReads ? undefined : {
        distinctMetadata: 42,
        ...(emptyTabs && request.params.name === "browser_tabs" ? { tabs: tabs.map(tab => ({ ...tab })) } : {}),
        ...(request.params.name.startsWith("browser_") || request.params.name.startsWith("tokensave_")
          ? { arguments: request.params.arguments }
          : {}),
        ...(request.params.name.startsWith("browser_")
          ? {
            tokenPresent: Boolean(process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN),
            chromePath: process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH
          }
          : {})
      },
      isError: Boolean(sourceReads && !sourceRead)
    }
  }
  const reply = () => {
    send({ jsonrpc: "2.0", id: request.id, result })
    if (duplicateReplyId && String(request.id) === duplicateReplyId)
      setTimeout(() => send({ jsonrpc: "2.0", id: request.id, result }), duplicateReplyMs)
  }
  const requestDelayMs = delayIds.has(String(request.id))
    ? delayMs
    : request.params?.name === delayTool
      ? delayToolMs
      : 0
  if (requestDelayMs) setTimeout(reply, requestDelayMs)
  else if (request.method === "initialize" && handshakeDelayMs) setTimeout(reply, handshakeDelayMs)
  else reply()
})
