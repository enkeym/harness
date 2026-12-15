#!/usr/bin/env node
import { createInterface } from "node:readline"

const kind = process.argv[2] === "ragsave" ? "ragsave" : "tokensave"
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: "2.0", id, result })
const fail = (id, code, message) =>
  send({ jsonrpc: "2.0", id, error: { code, message } })

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    fail(null, -32700, "Invalid JSON")
    return
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    fail(null, -32600, "Invalid Request")
    return
  }
  const hasId = Object.hasOwn(message, "id") && message.id !== undefined
  switch (message.method) {
    case "initialize":
      if (!hasId) return
      reply(message.id, {
        protocolVersion:
          typeof message.params?.protocolVersion === "string"
            ? message.params.protocolVersion
            : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: kind, version: "0.1.0" }
      })
      return
    case "ping":
      if (hasId) reply(message.id, {})
      return
    case "tools/list":
      if (hasId) reply(message.id, { tools: [] })
      return
    case "resources/list":
      if (hasId) reply(message.id, { resources: [] })
      return
    case "prompts/list":
      if (hasId) reply(message.id, { prompts: [] })
      return
    case "logging/setLevel":
      if (hasId) reply(message.id, {})
      return
    default:
      if (!hasId) return
      fail(
        message.id,
        -32601,
        message.method === "tools/call"
          ? `No ${kind} index exists for this project; indexed tools are unavailable.`
          : "Method not found"
      )
  }
}).on("close", () => process.exit(0))

for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => process.exit(0))
