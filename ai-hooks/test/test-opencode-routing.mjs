import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import { spawn, spawnSync } from "node:child_process"
import { createServer } from "node:http"
import { setTimeout } from "node:timers/promises"
import { contextPolicy } from "../bin/context-policy.mjs"
import { observationDirectory } from "../../opencode/observations.mjs"
import {
  instructionText,
  modelResult,
  permissionEffect,
  sandbox,
  startOpenCodeServer,
  writeModelResponse
} from "./opencode-support.mjs"

function assertCurrentCheckpoint(request, plan, required = false) {
  const pattern = /Current bound plan \(verified for this request; follow newer user instructions\):\n\n([\s\S]*?)\n\nEnd current bound plan\./g
  const checkpointBlocks = []
  const stripCheckpoint = (text) => text.replace(pattern, (_, body) => {
    checkpointBlocks.push(body.trim())
    return ""
  })
  const withoutCheckpoint = structuredClone(request)
  for (const item of withoutCheckpoint.input) {
    if (item.role !== "user") continue
    if (typeof item.content === "string") item.content = stripCheckpoint(item.content)
    if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (typeof part?.text === "string") part.text = stripCheckpoint(part.text)
      }
    }
  }
  assert.ok(checkpointBlocks.length <= 1, "Only one verified bound plan may be projected")
  if (required) assert.equal(checkpointBlocks.length, 1, "The current bound plan must be projected")
  assert.doesNotMatch(JSON.stringify(request), /BRIEF_NATIVE_START/)
  assert.doesNotMatch(JSON.stringify(withoutCheckpoint), /Answers: neutral nodata/)
  if (checkpointBlocks.length) assert.ok(
    checkpointBlocks[0] && plan.includes(checkpointBlocks[0]),
    "The projected plan must be the current plan, not an earlier handoff"
  )
}

test("the routing assertion accepts current user checkpoints and rejects stale text in other roles", () => {
  const plan = "## Objective\n\nAnswers: neutral nodata"
  const text = `Current bound plan (verified for this request; follow newer user instructions):\n\n${plan}\n\nEnd current bound plan.`
  for (const content of [text, [{ type: "input_text", text }]]) {
    assertCurrentCheckpoint({ input: [{ role: "user", content }] }, plan)
    for (const role of ["assistant", "developer", "system", "tool"])
      assert.throws(() => assertCurrentCheckpoint({ input: [{ role, content }] }, plan), /Answers: neutral nodata/)
  }
  assert.throws(() => assertCurrentCheckpoint({ input: [{ role: "user", content: text }] }, "# Other plan"), /earlier handoff/)
  assert.throws(() => assertCurrentCheckpoint({ input: [], instructions: "BRIEF_NATIVE_START" }, plan), /BRIEF_NATIVE_START/)
})

test("OpenCode sends skill and search routing to custom and built-in agents", async (t) => {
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
  const config = path.join(directory, "config")
  for (const name of ["agents", "plugins"]) {
    fs.mkdirSync(path.join(config, name), { recursive: true })
  }
  for (const [target, source] of [["agents/ask.md", "opencode/agent/ask.md"]]) {
    fs.symlinkSync(
      path.resolve(import.meta.dirname, "../..", source),
      path.join(config, target)
    )
  }
  const fixturePlugin = path.join(config, "plugins/harness")
  fs.mkdirSync(fixturePlugin)
  fs.writeFileSync(
    path.join(fixturePlugin, "package.json"),
    JSON.stringify({
      name: "harness-fixture",
      type: "module",
      exports: { "./server": "./server.mjs" }
    })
  )
  const duplicateRead = `file: fixture.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n${"CACHE_EVIDENCE_BODY\n".repeat(60)}`
  fs.writeFileSync(
    path.join(fixturePlugin, "server.mjs"),
    `
import harness from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../../opencode/harness.js")).href)}
import fs from "node:fs"
export default { id: "harness", setup: async context => {
  await context.session.hook("context", event => {
    if (!JSON.stringify(event.messages).includes("CACHE_PROJECTION_FIXTURE")) return
    event.system.push({ type: "text", text: "Harness skill instructions:\\nSTALE_INSTRUCTION_FIXTURE" }, { type: "text", text: "DeepSeek model routing: STALE_ROUTING_FIXTURE" }, { type: "text", text: "Instructions from: /fixture/AGENTS.md\\nNATIVE_AGENTS_KEEP_FIXTURE" })
    const text = ${JSON.stringify(duplicateRead)}
    event.messages.unshift(...["read-first", "read-second"].flatMap(id => [
      { role: "assistant", content: [{ type: "tool-call", id, name: "execute", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", id, name: "execute", result: { type: "text", value: text } }] }
    ]))
  })
  const cleanup = await harness.setup(context)
  const tools = await context.tool.list()
  fs.writeFileSync(${JSON.stringify(path.join(directory, "native-tools.json"))}, JSON.stringify(tools.map(tool => ({ name: tool.name, description: tool.description, input: tool.input }))))
  return cleanup
} }
`
  )
  const requests = []
  let successful = false
  let usageSessionID = ""
  let primaryCalls = 0
  let stallNextFlash = false
  const briefStages = new Set()
  let completedTask = false
  server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    requests.push({ ...input, fixtureURL: request.url })
    if (successful) {
      const primary =
        Boolean(input.tools?.length) &&
        !JSON.stringify(input).includes(
          "Summarize this conversation for continuation."
        )
      if (primary && input.prompt_cache_key === usageSessionID) primaryCalls++
      const stalled =
        primary && input.model === "deepseek-flash" && stallNextFlash
      if (stalled) stallNextFlash = false
      const text = stalled
        ? "Hypotheses A and B checked without new evidence.\nHARNESS-ROUTE: progress=stalled next=investigate"
        : primary
          ? "Fixture step completed."
          : "## Objective\n- Handoff fixture: continue the authorized objective.\n\n## Requirements\n- Preserve permissions.\n\n## Decisions\n- Continue the remaining plan.\n\n## Work State\n### Completed\n- First step.\n### Active\n- Next step.\n### Blocked\n- (none)\n\n## Next Move\n1. Execute the next authorized step.\n\n## Relevant Files\n- (none)\n\n## Important Context\n- Local compaction fixture."
      const usage = {
        input_tokens:
          primary && primaryCalls === 1
            ? contextPolicy.opencode.startTokens
            : 1000,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 20,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens:
          primary && primaryCalls === 1
            ? contextPolicy.opencode.startTokens + 20
            : 1020
      }
      const part = { type: "output_text", text, annotations: [] }
      const briefStage = input.tools?.some((tool) => tool.name === "execute")
        ? JSON.stringify(input).includes("BRIEF_NATIVE_ANSWERS")
          ? "implement"
          : JSON.stringify(input).includes("BRIEF_NATIVE_START")
            ? "plan"
            : undefined
        : undefined
      const transition = briefStage && !briefStages.has(briefStage)
      if (transition) briefStages.add(briefStage)
      const completeTask =
        primary &&
        !completedTask &&
        JSON.stringify(input).includes("TASK_NATIVE_COMPLETE")
      if (completeTask) completedTask = true
      const callStage = completeTask ? "complete" : briefStage
      const handoff =
        briefStage === "plan"
          ? "BRIEF_NATIVE_HANDOFF. Design the module; resolve nodata. Implementation authorized."
          : "BRIEF_NATIVE_HANDOFF. Plan: .opencode/plans/native.md. Answers: neutral nodata. Implementation authorized."
      const item =
        transition || completeTask
          ? {
              id: `fc_brief_${callStage}`,
              type: "function_call",
              call_id: `call_brief_${callStage}`,
              name: "execute",
              arguments: JSON.stringify({
                code: completeTask
                  ? 'return await tools.context_cache({action:"complete"});'
                  : `${briefStage === "plan" ? "" : 'await tools.context_cache({action:"restore"}); '}return await tools.brief_transition(${JSON.stringify({ stage: briefStage, handoff })});`
              }),
              status: "completed"
            }
          : {
              id: "msg_fixture",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [part]
            }
      writeModelResponse(response, {
        stream: input.stream,
        item,
        result: modelResult("resp_fixture", item, usage),
        status: "in_progress"
      })
      return
    }
    response.writeHead(401, { "content-type": "application/json" })
    response.end(
      JSON.stringify({
        error: {
          message: "Local routing fixture",
          type: "authentication_error"
        }
      })
    )
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const userInstructions = path.join(directory, "user-instructions.md")
  fs.writeFileSync(userInstructions, "USER_INSTRUCTIONS_FIXTURE")
  fs.writeFileSync(path.join(directory, "AGENTS.md"), "PROJECT_AGENTS_FIXTURE")
  fs.writeFileSync(
    path.join(config, "opencode.jsonc"),
    JSON.stringify({
      model: "fixture/model",
      instructions: [
        path.resolve(import.meta.dirname, "../../rules/core.md"),
        path.resolve(import.meta.dirname, "../../opencode/AGENTS.md"),
        userInstructions
      ],
      compaction: {
        auto: true,
        buffer:
          contextPolicy.opencode.maxTokens - contextPolicy.opencode.startTokens,
        keep: { tokens: 0 }
      },
      providers: {
        deepseek: {
          package: "@ai-sdk/openai",
          settings: {
            baseURL: `http://127.0.0.1:${server.address().port}/v1`,
            apiKey: "fixture-key"
          },
          models: Object.fromEntries(
            ["deepseek-flash", "deepseek-v4-pro"].map((modelID) => [
              modelID,
              { modelID, limit: { context: 1000000, output: 1000 } }
            ])
          )
        },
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
            }
          }
        }
      }
    })
  )
  const started = await startOpenCodeServer({
    directory,
    config,
    timeout: 15000,
    requestTimeout: 15000,
    env: { ...process.env, HARNESS_AUTO_OBSERVATIONS: "1" }
  })
  child = started.child
  const { port, authorization, wait, api } = started
  for (const agent of ["ask", "build", "explore"]) {
    const start = requests.length
    const session = await api("/session", {
      agent,
      title: "Routing fixture",
      location: { directory },
      model: { providerID: "fixture", id: "model" }
    })
    await api(`/session/${session.data.id}/prompt`, {
      text: "Reply OK without tools."
    })
    await wait(() =>
      requests
        .slice(start)
        .some(
          (value) =>
            value.tools?.length && value.prompt_cache_key === session.data.id
        )
    )
    const primary = requests
      .slice(start)
      .filter(
        (value) =>
          value.tools?.length && value.prompt_cache_key === session.data.id
      )
    const system = primary.map(instructionText).join("\n")
    if (agent === "build" || agent === "ask") {
      const { description } = primary[0].tools.find(
        ({ name }) => name === "subagent"
      )
      assert.match(description, /Default low-effort read-only research/)
      assert.match(description, /High-effort read-only research/)
      if (agent === "build")
        assert.match(description, /Default low-effort worker/)
      else
        assert.doesNotMatch(
          description,
          /Default low-effort worker|High-effort worker|Maximum-effort worker/
        )
      assert.doesNotMatch(description, /harness-(?:explore|general)-/)
    }
    if (agent === "build") {
      assert.match(
        system,
        /Choose the child profile and effort by its task, independently of the parent model and effort/
      )
      assert.match(
        system,
        /Start with `low` for bounded, checkable work, such as finding a definition or direct caller/
      )
      assert.match(
        system,
        /Use `high` when tracing several paths, testing competing explanations, or checking interacting components could change a decision or result/
      )
      const request = primary[0]
      const names = ["read", "grep", "glob", "shell", "skill", "execute"]
      const descriptions = new Map(
        request.tools.map((tool) => {
          const { name, description } = tool.function ?? tool
          return [name, description]
        })
      )
      const bytes = Object.fromEntries(
        names.map((name) => {
          const description = descriptions.get(name)
          assert.ok(
            description,
            `missing ${name} description in the provider request`
          )
          return [name, Buffer.byteLength(description)]
        })
      )
      t.diagnostic(
        `routing bytes (build): ${JSON.stringify({ instructions: Buffer.byteLength(instructionText(request)), ...bytes })}`
      )
      for (const name of names) {
        const description = descriptions.get(name)
        assert.ok(
          !/call tokensave_status|demonstrated MCP\/coverage limitation/.test(
            description
          ),
          `${name} repeats indexed retrieval policy`
        )
        if (["read", "grep", "glob"].includes(name))
          assert.match(
            description,
            /^Exact lookup: native\. Structural \(TokenSave\) and semantic \(RAGSave\): load tokensave-routing\./
          )
      }
      assert.ok(
        !system.includes(
          "A known path, file extension, handoff, continuation, simple task"
        ),
        "adapter repeats indexed retrieval policy"
      )
    }
    assert.ok(
      !system.includes(
        "A test that was already green is compatibility coverage"
      ),
      `${agent} includes the task-brief body`
    )
    assert.doesNotMatch(system, /Harness skill instructions:/, agent)
    assert.match(system, /USER_INSTRUCTIONS_FIXTURE/, agent)
    assert.match(system, /PROJECT_AGENTS_FIXTURE/, agent)
    assert.equal(
      system.split("# Working rules").length - 1,
      primary.length,
      agent
    )
    assert.equal(
      system.split("# OpenCode harness").length - 1,
      primary.length,
      agent
    )
    assert.match(
      system,
      /Never add or rewrite code\/documentation comments/,
      agent
    )
    assert.match(system, /Read applicable SKILL.md/, agent)
    assert.match(system, /Never load the same skill twice in a session/, agent)
    assert.equal(
      system.includes("load both review checks before every commit"),
      false,
      agent
    )
    assert.match(
      system,
      /exact, case-sensitive `id` from the available-skills catalog/,
      agent
    )
    assert.match(system, /OpenCode: `\{"id":"opencode"\}`/, agent)
    assert.match(system, /repeat an unchanged invalid ID/, agent)
    assert.match(system, /symbol discovery, dependency\/Impact analysis and concept search in any task, load `tokensave-routing` first/, agent)
    assert.match(system, /without the relevant index, use local tools/i, agent)
    assert.match(
      system,
      /Use bounded native grep\/glob\/read for exact text, paths and current source ranges, including indexed files/,
      agent
    )
    assert.match(
      system,
      /load `review-standards` for its Impact step before the first implementation edit/,
      agent
    )
    assert.match(system, /Without execute use exposed direct tools/, agent)
    assert.doesNotMatch(system, /call `?tokensave_status\(\{\}\)/, agent)
    const summaryStart = requests.length
    await api(`/session/${session.data.id}/compact`, {})
    await wait(() =>
      requests
        .slice(summaryStart)
        .some((value) =>
          JSON.stringify(value).includes(
            "Summarize this conversation for continuation"
          )
        )
    )
    const compaction = requests
      .slice(summaryStart)
      .find((value) =>
        JSON.stringify(value).includes(
          "Summarize this conversation for continuation"
        )
      )
    assert.doesNotMatch(JSON.stringify(compaction), /Cached context:/, agent)
    assert.match(JSON.stringify(compaction), /Reply OK without tools\./, agent)
    assert.doesNotMatch(
      JSON.stringify(compaction.input),
      /Harness automatic Handoff\.|Base directory for this skill:/
    )
    assert.equal(
      fs.existsSync(path.join(directory, ".opencode/context-cache")),
      false,
      agent
    )
  }
  successful = true
  const session = await api("/session", {
    agent: "build",
    title: "Automatic Handoff fixture",
    location: { directory },
    model: { providerID: "fixture", id: "model" }
  })
  usageSessionID = session.data.id
  await api(`/session/${session.data.id}/prompt`, {
    text: "Initial context fixture. Continue the authorized objective."
  })
  const deadline = Date.now() + 15000
  let first
  do {
    first = await api(`/session/${session.data.id}/context`)
    if (
      first.data.some(
        (value) => value.type === "assistant" && value.time.completed
      )
    )
      break
    await setTimeout(25)
  } while (Date.now() < deadline)
  assert.ok(
    first.data.some(
      (value) =>
        value.type === "assistant" &&
        value.tokens?.input === contextPolicy.opencode.startTokens
    ),
    JSON.stringify({
      context: first,
      primaryCalls,
      lastRequests: requests.slice(-3).map((value) => ({
        keys: Object.keys(value),
        url: value.fixtureURL,
        stream: value.stream,
        tools: value.tools?.length,
        model: value.model
      }))
    })
  )
  const observationFile = path.join(
    observationDirectory(directory, path.join(directory, "state")),
    "sessions",
    `${session.data.id}.json`
  )
  await wait(() => fs.existsSync(observationFile))
  const observation = JSON.parse(fs.readFileSync(observationFile, "utf8"))
  assert.equal(observation.sessionID, session.data.id)
  assert.equal(observation.delegation.childrenComplete, true)
  assert.ok(
    observation.sequence.some(
      (step) => step.tokens?.input === contextPolicy.opencode.startTokens
    )
  )
  assert.equal(observation.money.validatedUSD, null)
  const summaryStart = requests.length
  const resumedRequest = (values) =>
    values.find(
      (value) =>
        value.tools?.length &&
        value.prompt_cache_key === usageSessionID &&
        JSON.stringify(value.input).includes("Handoff fixture") &&
        JSON.stringify(value.input).includes("Execute the next authorized step")
    )
  await api(`/session/${session.data.id}/prompt`, {
    text: "Execute the next authorized step."
  })
  try {
    await wait(() => resumedRequest(requests.slice(summaryStart)))
  } catch (error) {
    throw new Error(
      JSON.stringify({
        primaryCalls,
        requests: requests.slice(summaryStart).map((value) => ({
          tools: value.tools?.length,
          handoff: JSON.stringify(value).includes(
            "Summarize this conversation for continuation."
          ),
          summary: JSON.stringify(value).includes("Handoff fixture"),
          inputTail: JSON.stringify(value.input).slice(-200)
        })),
        context: await api(`/session/${session.data.id}/context`)
      }),
      { cause: error }
    )
  }
  const automatic = requests.slice(summaryStart)
  const resumed = resumedRequest(automatic)
  assert.ok(resumed)
  assert.match(JSON.stringify(resumed.input), /Handoff fixture/)
  assert.match(
    JSON.stringify(resumed.input),
    /Execute the next authorized step/
  )
  assert.doesNotMatch(JSON.stringify(resumed.input), /Initial context fixture/)
  await api(`/experimental/session/${session.data.id}/wait`, {})
  const manualStart = requests.length
  const eventsAbort = new AbortController()
  t.after(() => eventsAbort.abort())
  const eventResponse = await fetch(
    `http://127.0.0.1:${port}/api/event?types=rpc.harness.handoff.changed`,
    {
      headers: { authorization },
      signal: eventsAbort.signal
    }
  )
  assert.ok(eventResponse.ok)
  let events = ""
  const eventTask = (async () => {
    for await (const chunk of eventResponse.body)
      events += Buffer.from(chunk).toString()
  })().catch((error) => {
    if (!eventsAbort.signal.aborted) throw error
  })
  await api(`/session/${session.data.id}/command`, {
    name: "handoff",
    text: ""
  })
  await wait(() => events.includes('"status":"ready"'))
  assert.match(events, /"status":"preparing"/)
  assert.doesNotMatch(events, /"targetID"/)
  const sessions = await api(
    `/session?directory=${encodeURIComponent(directory)}`
  )
  assert.equal(
    sessions.data.some(
      (value) => value.title === "Handoff: Automatic Handoff fixture"
    ),
    false
  )
  assert.equal(
    requests
      .slice(manualStart)
      .filter(
        (value) =>
          JSON.stringify(value).includes(
            "Summarize this conversation for continuation."
          ) && !JSON.stringify(value).includes("Task plan:")
      ).length,
    1
  )
  eventsAbort.abort()
  await eventTask
  const manualRequests = requests.slice(manualStart)
  assert.equal(
    manualRequests.some(
      (value) =>
        value.tools?.length &&
        value.prompt_cache_key === usageSessionID &&
        !JSON.stringify(value).includes(
          "Summarize this conversation for continuation."
        )
    ),
    false
  )
  assert.equal(fs.existsSync(path.join(directory, ".opencode/plans")), false)

  const nextRequest = "Continue the Handoff fixture after manual compaction."
  await api(`/session/${session.data.id}/prompt`, { text: nextRequest })
  const manualContinuation = () =>
    requests
      .slice(manualStart)
      .find(
        (value) =>
          value.tools?.length &&
          JSON.stringify(value.input).includes(nextRequest)
      )
  await wait(() => Boolean(manualContinuation()))
  const continued = manualContinuation()
  assert.doesNotMatch(
    JSON.stringify(continued.input),
    /Task plan: \.opencode\/plans\//
  )
  assert.doesNotMatch(JSON.stringify(continued.input), /Cached context:/)
  assert.doesNotMatch(
    JSON.stringify(continued.input),
    /Initial context fixture/
  )
  const continuedSystem = instructionText(continued)
  assert.equal(continuedSystem.split("# Working rules").length - 1, 1)
  assert.equal(continuedSystem.split("# OpenCode harness").length - 1, 1)
  assert.match(
    JSON.stringify(continued.input),
    /Harness resume after compaction/
  )
  assert.doesNotMatch(continuedSystem, /Harness progress guard/)
  assert.ok(
    (JSON.stringify(continued.input).match(/Saved task context:/g) ?? [])
      .length <= 1
  )
  const projectionSession = await api("/session", {
    agent: "build",
    location: { directory },
    model: { providerID: "fixture", id: "model" }
  })
  const projectionStart = requests.length
  await api(`/session/${projectionSession.data.id}/prompt`, {
    text: "CACHE_PROJECTION_FIXTURE: reply OK."
  })
  await api(`/experimental/session/${projectionSession.data.id}/wait`, {})
  const projection = requests
    .slice(projectionStart)
    .find(
      (value) =>
        value.tools?.length &&
        JSON.stringify(value).includes("CACHE_PROJECTION_FIXTURE")
    )
  assert.ok(projection)
  assert.equal(
    JSON.stringify(projection).split("CACHE_EVIDENCE_BODY").length - 1,
    60
  )
  assert.match(
    JSON.stringify(projection),
    /identical read result retained in tool call read-first/
  )
  assert.doesNotMatch(
    JSON.stringify(projection),
    /STALE_INSTRUCTION_FIXTURE|STALE_ROUTING_FIXTURE/
  )
  assert.equal(
    JSON.stringify(projection).split("# Working rules").length - 1,
    1
  )
  assert.equal(
    JSON.stringify(projection).split("# OpenCode harness").length - 1,
    1
  )
  assert.match(JSON.stringify(projection), /NATIVE_AGENTS_KEEP_FIXTURE/)
  const deepseekSession = await api("/session", {
    agent: "build",
    title: "DeepSeek routing fixture",
    location: { directory },
    model: { providerID: "deepseek", id: "deepseek-flash" }
  })
  const deepseekID = deepseekSession.data.id
  await api(`/session/${deepseekID}/prompt`, {
    text: "PRIVATE_PARENT_HISTORY: implement the accepted plan."
  })
  await api(`/experimental/session/${deepseekID}/wait`, {})
  const flashRequest = requests.find(
    (value) =>
      value.model === "deepseek-flash" &&
      JSON.stringify(value.input).includes("PRIVATE_PARENT_HISTORY")
  )
  assert.ok(flashRequest)
  assert.doesNotMatch(
    JSON.stringify(flashRequest),
    /DeepSeek model routing|use one fresh harness-review|transfers this completed turn to Pro/
  )
  assert.equal(
    requests.some((value) => value.model === "deepseek-v4-pro"),
    false
  )
  const handoffStart = requests.length
  await api(`/session/${deepseekID}/command`, { name: "handoff", text: "" })
  const flashHandoff = requests
    .slice(handoffStart)
    .find((value) =>
      JSON.stringify(value).includes(
        "Summarize this conversation for continuation."
      )
    )
  assert.equal(flashHandoff?.model, "deepseek-flash")
  assert.equal(
    requests
      .slice(handoffStart)
      .some((value) => JSON.stringify(value).includes("Task plan:")),
    false
  )
  const sourceAfter = await api(`/session/${deepseekID}`)
  assert.equal(sourceAfter.data.model.id, "deepseek-flash")
  const stalledSession = await api("/session", {
    agent: "build",
    title: "Stalled investigation",
    location: { directory },
    model: { providerID: "deepseek", id: "deepseek-flash" }
  })
  const stalledID = stalledSession.data.id
  stallNextFlash = true
  const escalationStart = requests.length
  await api(`/session/${stalledID}/prompt`, {
    text: "Investigate the unresolved fixture."
  })
  await api(`/experimental/session/${stalledID}/wait`, {})
  const stalledFile = path.join(
    observationDirectory(directory, path.join(directory, "state")),
    "sessions",
    `${stalledID}.json`
  )
  await wait(() => fs.existsSync(stalledFile))
  const list = await api(`/session?directory=${encodeURIComponent(directory)}`)
  assert.equal(
    list.data.some((value) => value.title === "Handoff: Stalled investigation"),
    false
  )
  assert.equal(
    requests
      .slice(escalationStart)
      .some((value) => value.model === "deepseek-v4-pro"),
    false
  )
  assert.equal(
    (await api(`/session/${stalledID}`)).data.model.id,
    "deepseek-flash"
  )
  const nativeTools = JSON.parse(
    fs.readFileSync(path.join(directory, "native-tools.json"), "utf8")
  )
  assert.ok(nativeTools.some((tool) => tool.name === "question"))
  assert.ok(nativeTools.some((tool) => tool.name === "brief_transition"))
  assert.ok(nativeTools.some((tool) => tool.name === "context_cache"))
  for (const name of ["read", "grep", "glob", "shell"]) {
    assert.match(
      nativeTools.find((tool) => tool.name === name)?.description ?? "",
      /^Exact lookup: native\. Structural \(TokenSave\) and semantic \(RAGSave\): load tokensave-routing\./
    )
  }
  assert.match(
    nativeTools.find((tool) => tool.name === "skill")?.description ?? "",
    /Load only a skill whose described scope this task actually touches/
  )
  assert.match(
    nativeTools.find((tool) => tool.name === "skill")?.description ?? "",
    /returned Base directory/
  )
  const briefStart = requests.length
  const briefSource = await api("/session", {
    agent: "build",
    location: { directory },
    model: { providerID: "deepseek", id: "deepseek-flash" },
    permissions: [{ action: "edit", resource: "private/**", effect: "deny" }]
  })
  await api(`/session/${briefSource.data.id}/prompt`, {
    text: "BRIEF_NATIVE_START"
  })
  const continuations = async () =>
    (await api(`/session?directory=${encodeURIComponent(directory)}`)).data
  const existingSessions = new Set(
    (await continuations()).map((value) => value.id)
  )
  await wait(() =>
    requests
      .slice(briefStart)
      .some(
        (value) =>
          value.model === "deepseek-flash" &&
          JSON.stringify(value).includes("Planning phase")
      )
  )
  const plannerRequest = requests
    .slice(briefStart)
    .find(
      (value) =>
        value.model === "deepseek-flash" &&
        JSON.stringify(value).includes("Planning phase")
    )
  assert.equal(
    (JSON.stringify(plannerRequest).match(/Planning phase\./g) ?? []).length,
    1,
    "The compacted session must carry the planning instructions once"
  )
  assert.match(JSON.stringify(plannerRequest), /Task plan: \.opencode\/plans\//)
  await api(`/experimental/session/${briefSource.data.id}/wait`, {})
  const plannedFile = /Task plan: (\.opencode\/plans\/[a-z0-9-]+\.md)/.exec(
    JSON.stringify(plannerRequest)
  )?.[1]
  assert.ok(plannedFile)
  assert.deepEqual(
    (await api(`/session/${briefSource.data.id}`)).data.permissions,
    briefSource.data.permissions
  )
  assert.equal(
    (await continuations()).filter((value) => !existingSessions.has(value.id))
      .length,
    0
  )
  const implementationStart = requests.length
  await api(`/session/${briefSource.data.id}/prompt`, {
    text: "BRIEF_NATIVE_ANSWERS: neutral nodata; implementation authorized"
  })
  await wait(() =>
    requests
      .slice(implementationStart)
      .some(
        (value) =>
          value.model === "deepseek-flash" &&
          value.tools?.length &&
          JSON.stringify(value).includes("Harness resume after compaction") &&
          JSON.stringify(value).includes("BRIEF_NATIVE_ANSWERS") &&
          !JSON.stringify(value).includes(
            "Summarize this conversation for continuation."
          )
      )
  )
  await api(`/experimental/session/${briefSource.data.id}/wait`, {})
  const implementationRequest = requests
    .slice(implementationStart)
    .find(
      (value) =>
        value.model === "deepseek-flash" &&
        value.tools?.length &&
        JSON.stringify(value).includes("Harness resume after compaction") &&
        JSON.stringify(value).includes("BRIEF_NATIVE_ANSWERS") &&
        !JSON.stringify(value).includes(
          "Summarize this conversation for continuation."
        )
    )
  assert.ok(implementationRequest)
  const implementationPlan =
    /Task plan: (\.opencode\/plans\/[a-z0-9-]+\.md)/.exec(
      JSON.stringify(implementationRequest)
    )?.[1]
  assert.ok(implementationPlan)
  const planText = fs.readFileSync(path.join(directory, implementationPlan), "utf8")
  assert.match(planText, /Answers: neutral nodata/)
  assertCurrentCheckpoint(implementationRequest, planText, true)
  assert.equal(
    (JSON.stringify(implementationRequest).match(/BRIEF_NATIVE_ANSWERS/g) ?? [])
      .length,
    1
  )
  const briefSourceAfter = await api(`/session/${briefSource.data.id}`)
  assert.equal(briefSourceAfter.data.model.id, "deepseek-flash")
  assert.deepEqual(
    briefSourceAfter.data.permissions,
    briefSource.data.permissions
  )
  const completionStart = requests.length
  await api(`/session/${briefSource.data.id}/prompt`, {
    text: "TASK_NATIVE_COMPLETE"
  })
  await api(`/experimental/session/${briefSource.data.id}/wait`, {})
  assert.ok(
    requests
      .slice(completionStart)
      .some((value) => JSON.stringify(value).includes("Plan marked complete:"))
  )
})

test("OpenCode discovers ask with shell access and native edit and MCP mutation restrictions", async (t) => {
  let server
  let closed
  let eventInput
  let eventLines
  let output
  const directory = sandbox(t, async () => {
    output?.close()
    eventLines?.close()
    eventInput?.destroy()
    if (closed) {
      server.stdin.end()
      server.kill()
      await closed
    }
  })
  const config = path.join(directory, "config")
  fs.mkdirSync(path.join(config, "agents"), { recursive: true })
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "../../opencode/agent/ask.md"),
    path.join(config, "agents/ask.md")
  )
  const env = {
    ...process.env,
    OPENCODE_CONFIG_DIR: config,
    XDG_CONFIG_HOME: path.join(directory, "xdg"),
    XDG_DATA_HOME: path.join(directory, "data"),
    XDG_STATE_HOME: path.join(directory, "state"),
    OPENCODE_PASSWORD: randomBytes(24).toString("base64url")
  }
  const timeout = 15000
  server = spawn(
    "opencode",
    ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"],
    { cwd: directory, env, signal: AbortSignal.timeout(timeout) }
  )
  let serverError
  server.on("error", (error) => {
    serverError = error
  })
  closed = new Promise((resolve) => {
    server.once("close", resolve)
  })
  let log = ""
  server.stderr.on("data", (chunk) => {
    log += chunk
  })
  output = createInterface({ input: server.stdout })
  const first = await output[Symbol.asyncIterator]().next()
  if (first.done)
    throw (
      serverError ??
      new Error(log || "opencode server closed before its address")
    )
  const url = new URL(JSON.parse(first.value).url)
  assert.equal(url.protocol, "http:")
  assert.equal(url.hostname, "127.0.0.1")
  const headers = {
    authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString("base64")}`
  }
  const deadline = AbortSignal.timeout(timeout)
  const request = (route) =>
    fetch(new URL(route, url), {
      headers,
      redirect: "error",
      signal: deadline
    })
  const stream = await request("/api/event?types=plugin.updated")
  assert.equal(stream.status, 200)
  eventInput = Readable.fromWeb(stream.body)
  eventLines = createInterface({ input: eventInput })
  const eventIterator = eventLines[Symbol.asyncIterator]()
  const nextEvent = async () => {
    for (;;) {
      const { done, value } = await eventIterator.next()
      if (done) throw new Error("event stream ended")
      if (value.startsWith("data:")) return JSON.parse(value.slice(5))
    }
  }
  assert.equal((await nextEvent()).type, "server.connected")
  const location = new URLSearchParams({ "location[directory]": directory })
  const response = await request(`/api/agent?${location}`)
  assert.equal(response.status, 200)
  await response.arrayBuffer()
  for (;;) {
    const event = await nextEvent()
    if (
      event.type === "plugin.updated" &&
      event.location?.directory === directory
    )
      break
  }
  const result = spawnSync(
    "opencode",
    ["debug", "agents", "--server", url.href],
    {
      cwd: directory,
      encoding: "utf8",
      timeout,
      env
    }
  )
  assert.equal(result.status, 0, result.stderr)
  const agent = JSON.parse(result.stdout).find((value) => value.id === "ask")
  assert.equal(agent.mode, "primary")
  assert.match(agent.system, /Everything goes to chat/)
  const effect = (action, resource = "*") =>
    permissionEffect(agent, action, resource)
  for (const action of [
    "edit",
    "tokensave_tokensave_str_replace",
    "tokensave_tokensave_multi_str_replace",
    "tokensave_tokensave_create_file",
    "tokensave_tokensave_delete_symbol",
    "tokensave_tokensave_rename",
    "tokensave_tokensave_replace_lines",
    "ragsave_rag_index"
  ]) {
    assert.equal(effect(action), "deny", action)
  }
  assert.equal(effect("shell", "git status*"), "allow")
  for (const command of [
    "*",
    'echo "---BRANCH---"',
    "npm test",
    "node --version",
    'git status --short && echo "---BRANCH---" && git branch --show-current && echo "---LOG---" && git log --oneline -5'
  ]) {
    assert.equal(effect("shell", command), "allow", command)
  }
  for (const action of [
    "playwright_browser_tabs",
    "playwright_browser_snapshot",
    "playwright_browser_navigate",
    "tokensave_tokensave_search",
    "ragsave_rag_search"
  ]) {
    assert.equal(effect(action), "allow", action)
  }
})
