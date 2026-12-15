import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { contextPolicy } from "../bin/context-policy.mjs"

export function sandbox(t, beforeCleanup = async () => {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-opencode-"))
  t.after(async () => {
    await beforeCleanup()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

export function runInstaller(home, extraEnv = {}) {
  return (configDirectory, ...args) =>
    spawnSync(
      "bash",
      [path.resolve(import.meta.dirname, "../../install.sh"), ...args],
      {
        env: {
          ...process.env,
          HOME: home,
          HARNESS_ENV_FILE: path.join(home, ".env.local"),
          XDG_STATE_HOME: path.join(home, ".local/state"),
          SHELL: "/bin/bash",
          OPENCODE_CONFIG_DIR: configDirectory,
          ...extraEnv
        },
        encoding: "utf8",
        timeout: 10000
      }
    )
}

export function instructionText(value) {
  const messages = value.messages ?? value.input ?? []
  const contentText = (message) =>
    typeof message.content === "string"
      ? message.content
      : (message.content ?? []).map((part) => part?.text ?? "").join("\n")
  return [
    value.instructions ?? "",
    ...messages
      .filter(
        (message) => message.role === "system" || message.role === "developer"
      )
      .map(contentText),
    ...messages
      .filter(
        (message) =>
          message.role === "user" &&
          JSON.stringify(message.content).includes(
            "Harness skill instructions:"
          )
      )
      .map(contentText)
  ].join("\n")
}

export function runMcpSync(directory, extraEnv = {}) {
  const home = extraEnv.HOME ?? directory
  return (...args) =>
    spawnSync(
      process.execPath,
      [path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs"), ...args],
      {
        env: {
          ...process.env,
          OPENCODE_CONFIG_DIR: directory,
          HARNESS_ENV_FILE: path.join(home, ".env.local"),
          ...extraEnv
        },
        encoding: "utf8"
      }
    )
}

export function runNodeModule(script, { cwd, env, timeout = 10000 }) {
  return spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { cwd, encoding: "utf8", timeout, env }
  )
}

export function indexedProject(parent, name) {
  const project = path.join(parent, name)
  fs.mkdirSync(project)
  assert.equal(spawnSync("git", ["init", "-q", project]).status, 0)
  for (const [folder, file] of [
    [".tokensave", "tokensave.db"],
    [".ragsave", "rag.db"]
  ]) {
    fs.mkdirSync(path.join(project, folder))
    fs.writeFileSync(path.join(project, folder, file), "")
  }
  return project
}

export function modelResult(id, item, usage) {
  return {
    id,
    object: "response",
    created_at: 1,
    status: "completed",
    model: "model",
    output: [item],
    usage
  }
}

export function writeModelResponse(
  response,
  { stream, item, result, status }
) {
  if (!stream) {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify(result))
    return
  }
  const call = item.type === "function_call"
  const part = item.content?.[0]
  const events = [
    {
      type: "response.created",
      response: { ...result, status: "in_progress", output: [] }
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: call
        ? { ...item, arguments: "", status: "in_progress" }
        : status
          ? { ...item, status, content: [] }
          : { ...item, content: [] }
    }
  ]
  if (call) {
    events.push({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: item.id,
      delta: item.arguments
    })
  } else {
    events.push(
      {
        type: "response.content_part.added",
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        part: { ...part, text: "" }
      },
      {
        type: "response.output_text.delta",
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        delta: part.text
      },
      {
        type: "response.output_text.done",
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        text: part.text
      },
      {
        type: "response.content_part.done",
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        part
      }
    )
  }
  events.push(
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: result }
  )
  response.writeHead(200, { "content-type": "text/event-stream" })
  response.end(
    events
      .map(
        (value, sequence_number) =>
          `event: ${value.type}\ndata: ${JSON.stringify({ ...value, sequence_number })}\n\n`
      )
      .join("")
  )
}

export async function startOpenCodeServer({
  directory,
  config,
  env = process.env,
  timeout = 20000,
  requestTimeout = 20000
}) {
  const reservation = createServer()
  await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve))
  const port = reservation.address().port
  await new Promise((resolve) => reservation.close(resolve))
  const child = spawn(
    "opencode",
    ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: directory,
      env: {
        ...env,
        OPENCODE_CONFIG_DIR: config,
        XDG_CONFIG_HOME: path.join(directory, "xdg"),
        XDG_DATA_HOME: path.join(directory, "data"),
        XDG_STATE_HOME: path.join(directory, "state")
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  )
  let log = ""
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      log += chunk
    })
  const wait = async (predicate, limit = timeout) => {
    const deadline = Date.now() + limit
    while (child.exitCode === null && Date.now() < deadline) {
      if (await predicate()) return
      await setTimeout(25)
    }
    assert.fail(
      log.replace(/server password \S+/g, "server password [redacted]")
    )
  }
  try {
    await wait(() => /server password \S+/.test(log), 15000)
  } catch (error) {
    child.kill()
    throw error
  }
  const authorization = `Basic ${Buffer.from(`opencode:${log.match(/server password (\S+)/)[1]}`).toString("base64")}`
  const api = async (
    url,
    body,
    method = body === undefined ? "GET" : "POST"
  ) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${url}`, {
      method,
      headers: { authorization, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(requestTimeout)
    })
    assert.ok(
      response.ok,
      response.ok ? url : `${url}: ${response.status}: ${await response.text()}`
    )
    return response.status === 204 ? undefined : response.json()
  }
  return { child, port, authorization, wait, api }
}

export async function installedOpenCodeFixture(
  t,
  {
    respond,
    answer,
    inputTokens,
    summarize,
    pluginSource,
    compaction,
    mcp,
    agents,
    models,
    defaultSubagentModel,
    inheritedDefaultModel = "",
    gitProject = false
  } = {}
) {
  let child
  let server
  const directory = sandbox(t, async () => {
    if (child && child.exitCode === null) {
      const exit = new Promise((resolve) => child.once("exit", resolve))
      child.kill()
      await exit
    }
    server?.closeAllConnections()
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
  })
  if (gitProject) {
    assert.equal(spawnSync("git", ["init", "-q", directory]).status, 0)
    fs.writeFileSync(path.join(directory, ".gitignore"), "/config/\n/xdg/\n/data/\n/state/\n")
  }
  const config = path.join(directory, "config")
  for (const name of ["agents", "plugins"])
    fs.mkdirSync(path.join(config, name), { recursive: true })
  fs.copyFileSync(
    path.resolve(import.meta.dirname, "../../opencode/agent/ask.md"),
    path.join(config, "agents/ask.md")
  )
  const plugin = path.join(config, "plugins/harness")
  fs.mkdirSync(plugin)
  fs.writeFileSync(
    path.join(plugin, "package.json"),
    JSON.stringify({
      name: "harness-a16",
      type: "module",
      exports: { "./server": "./server.mjs" }
    })
  )
  fs.writeFileSync(
    path.join(plugin, "server.mjs"),
    pluginSource ??
      `
import harness from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../../opencode/harness.js")).href)}
export default { id: "harness", setup: async context => harness.setup(context) }
`
  )

  const requests = []
  server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    if (respond) return respond(input, response)
    const handoff = JSON.stringify(input).includes(
      "Summarize this conversation for continuation."
    )
    const primary = Boolean(input.tools?.length) && !handoff
    const auto = JSON.stringify(input).includes("A16_AUTO")
    const tokens = primary ? inputTokens?.(input) ?? (auto ? contextPolicy.opencode.startTokens : 1000) : 1000
    const usage = {
      input_tokens: tokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 20,
      total_tokens: tokens + 20
    }
    requests.push({ handoff, primary, auto, input, usage, model: input.model })
    const answerItem = handoff
      ? (summarize?.(input) ??
        "## Objective\n- A16_SUMMARY: finish A16_AUTO_OPEN_CHECK and A16_MANUAL_OPEN_CHECK.")
      : primary
        ? (answer?.(input) ?? "A16 step completed.")
        : "## Objective\n- A16 summary."
    const call = typeof answerItem === "object"
    const text = call ? "" : answerItem
    const part = { type: "output_text", text, annotations: [] }
    const item = call
      ? {
          id: `fc_fixture_${requests.length}`,
          type: "function_call",
          call_id: `call_fixture_${requests.length}`,
          name: answerItem.name,
          status: "completed",
          arguments: JSON.stringify(answerItem.args)
        }
      : {
          id: "msg_a16",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [part]
        }
    writeModelResponse(response, {
      stream: input.stream,
      item,
      result: modelResult("resp_a16", item, usage)
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  fs.writeFileSync(
    path.join(config, "opencode.jsonc"),
    JSON.stringify({
      model: "fixture/model",
      mcp: mcp && { servers: mcp },
      agents,
      compaction: compaction ?? {
        auto: true,
        buffer:
          contextPolicy.opencode.maxTokens - contextPolicy.opencode.startTokens,
        keep: { tokens: 0 }
      },
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: {
            baseURL: `http://127.0.0.1:${server.address().port}/v1`,
            apiKey: "fixture-key"
          },
          models: {
            model: {
              modelID: "model",
              settings: { api: "chat" },
              limit: { context: 1000000, output: 1000 }
            },
            ...models
          }
        }
      }
    })
  )
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const envFile = path.join(directory, ".env.local")
  if (defaultSubagentModel !== undefined)
    fs.writeFileSync(envFile, `OPENCODE_DEFAULT_MODEL=${defaultSubagentModel}\n`)
  const started = await startOpenCodeServer({
    directory,
    config,
    env: {
      ...env,
      HARNESS_ENV_FILE: envFile,
      HARNESS_AUTOPILOT_ISOLATED_ENV: "",
      OPENCODE_DEFAULT_MODEL: inheritedDefaultModel
    }
  })
  child = started.child
  const { api, wait } = started
  const session = async (title, permissions, options = {}) =>
    (
      await api("/session", {
        agent: "build",
        title,
        location: { directory },
        model: { providerID: "fixture", id: "model" },
        permissions,
        ...options
      })
    ).data.id
  return { directory, api, session, wait, requests }
}

export function permissionEffect(agent, action, resource = "*") {
  return agent.permissions.findLast(
    (rule) =>
      path.matchesGlob(action, rule.action) &&
      path.matchesGlob(resource, rule.resource)
  )?.effect
}
