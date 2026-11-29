import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createServer } from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { readConfig } from "../../opencode/config.mjs"
import { configureModelRouting } from "../../opencode/model-routing.mjs"
import {
  executorConfiguration,
  parseModelReference
} from "../../opencode/executor-config.mjs"
import { registerCompactionRouting } from "../../opencode/compaction-routing.mjs"
import { startNativeFixture, textEvent } from "./opencode-native-fixture.mjs"

const reference = "{env:OPENCODE_DEFAULT_MODEL}"
const repo = path.resolve(import.meta.dirname, "../..")

const summary = [
  "## Objective",
  "- Route native compaction to the executor deployment at low effort.",
  "## Requirements",
  "- (none)",
  "## Decisions",
  "- (none)",
  "## Work State",
  "### Completed",
  "- (none)",
  "### Active",
  "- Continue.",
  "### Blocked",
  "- (none)",
  "## Next Move",
  "1. (none)",
  "## Relevant Files",
  "- (none)",
  "## Important Context",
  "- (none)"
].join("\n")

const providerFor = (providerID, baseURL, models) => ({
  [providerID]: {
    package: "@ai-sdk/openai",
    settings: { baseURL, apiKey: "fixture-key" },
    models
  }
})

const provider = (baseURL, models) => providerFor("fixture", baseURL, models)

const model = modelID => ({
  modelID,
  capabilities: { tools: true },
  limit: { context: 1000000, output: 1000 },
  variants: [
    { id: "high", body: { reasoning_effort: "high" } },
    { id: "low", body: { reasoning_effort: "low" } }
  ]
})

const executorModel = model("executor")
const otherModel = model("other")
const goModel = {
  ...model("deepseek-v4.1-flash"),
  name: "deepseek-v4.1-flash",
  capabilities: {
    tools: true,
    reasoning: { supported: true, effort: ["low", "high"] }
  },
  settings: { api: "chat", reasoningEffort: "low" }
}

const compactionRequest = request =>
  JSON.stringify(request).includes("You MUST use this format for your response")

const hookContext = () => {
  const hooks = new Map()
  return {
    hooks,
    context: {
      session: {
        hook: async (name, handler) => hooks.set(name, handler)
      }
    }
  }
}

test("native compaction resolves the env executor model with low while the root stays high", async t => {
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor#high" },
    config: baseURL => ({
      model: reference,
      agents: {
        build: { model: reference },
        compaction: { model: reference }
      },
      providers: provider(baseURL, { executor: executorModel })
    }),
    handler: input =>
      compactionRequest(input)
        ? textEvent(input.model, summary)
        : textEvent(input.model, "OK")
  })
  const sessionID = (await fixture.api("/session", {
    agent: "build",
    title: "A49 pinned root",
    location: { directory: fixture.directory }
  })).data.id

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A49_ROOT" })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const root = fixture.requests.find(request =>
    JSON.stringify(request).includes("A49_ROOT")
  )
  assert.ok(root, fixture.log())
  assert.equal(root.model, "executor")
  assert.equal(root.reasoning_effort, "high")

  const start = fixture.requests.length
  await fixture.api("/session/" + sessionID + "/compact", {})
  await fixture.wait(() =>
    fixture.requests.slice(start).some(compactionRequest)
  )
  const compaction = fixture.requests.slice(start).find(compactionRequest)
  assert.ok(compaction, fixture.log())
  assert.equal(compaction.model, "executor")
  assert.equal(compaction.reasoning_effort, "low")
  const context = (await fixture.api("/session/" + sessionID + "/context")).data
  const record = context.findLast(entry => entry.type === "compaction")
  assert.deepEqual(record?.model, {
    providerID: "fixture",
    id: "executor",
    variant: "low"
  })
})

test("a no pin compaction keeps the env deployment without a direct request", async t => {
  let directCalls = 0
  const direct = createServer((request, response) => {
    directCalls++
    request.resume()
    response.writeHead(500, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { message: "direct provider must not be used" } }))
  })
  await new Promise(resolve => direct.listen(0, "127.0.0.1", resolve))
  t.after(() => direct.close())
  const directURL = `http://127.0.0.1:${direct.address().port}/v1`

  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "opencode-go/deepseek-v4.1-flash" },
    config: baseURL => ({
      model: reference,
      agents: {
        build: { model: reference },
        compaction: { model: reference }
      },
      providers: {
        "opencode-go": {
          package: "@ai-sdk/openai",
          activation: "enabled",
          settings: { baseURL, apiKey: "fixture-key" },
          models: { "deepseek-v4.1-flash": goModel }
        },
        deepseek: {
          package: "@ai-sdk/openai",
          settings: { baseURL: directURL, apiKey: "fixture-key" },
          models: {
            "deepseek-flash": {
              modelID: "deepseek-flash",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: input =>
      compactionRequest(input)
        ? textEvent(input.model, summary)
        : textEvent(input.model, "OK")
  })
  const sessionID = (await fixture.api("/session", {
    agent: "build",
    title: "A49 no pin",
    location: { directory: fixture.directory }
  })).data.id

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A49_NO_PIN" })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const start = fixture.requests.length
  await fixture.api("/session/" + sessionID + "/compact", {})
  await fixture.wait(() =>
    fixture.requests.slice(start).some(compactionRequest)
  )
  const compaction = fixture.requests.slice(start).find(compactionRequest)
  assert.ok(compaction, fixture.log())
  assert.equal(compaction.model, "deepseek-v4.1-flash")
  assert.equal(compaction.reasoning_effort, "low")
  assert.ok(fixture.requests.every(request => request.model === "deepseek-v4.1-flash"))
  const context = (await fixture.api("/session/" + sessionID + "/context")).data
  const record = context.findLast(entry => entry.type === "compaction")
  assert.deepEqual(record?.model, {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    variant: "low"
  })
  assert.equal(directCalls, 0)
})

test("an explicit non executor compactor is not intercepted", async t => {
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: baseURL => ({
      model: reference,
      agents: { compaction: { model: "fixture/other" } },
      providers: provider(baseURL, {
        executor: executorModel,
        other: otherModel
      })
    }),
    handler: input =>
      compactionRequest(input)
        ? textEvent(input.model, summary)
        : textEvent(input.model, "OK")
  })
  const sessionID = (await fixture.api("/session", {
    agent: "build",
    title: "A49 explicit compactor",
    location: { directory: fixture.directory }
  })).data.id

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A49_EXPLICIT" })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const start = fixture.requests.length
  await fixture.api("/session/" + sessionID + "/compact", {})
  await fixture.wait(() =>
    fixture.requests.slice(start).some(compactionRequest)
  )
  const compaction = fixture.requests.slice(start).find(compactionRequest)
  assert.ok(compaction, fixture.log())
  assert.equal(compaction.model, "other")
  assert.notEqual(compaction.reasoning_effort, "low")
})

test("missing blank or malformed env keeps install and an explicit fixture model working", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-compaction-home-"))
  const xdg = path.join(home, "xdg")
  const config = path.join(home, "opencode")
  const marker = path.join(home, "marker")
  fs.mkdirSync(path.join(xdg, "harness"), { recursive: true })
  fs.mkdirSync(config, { recursive: true })
  fs.writeFileSync(path.join(xdg, "harness", "env"), `touch ${JSON.stringify(marker)}\n`)
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const installerEnv = value => {
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      XDG_STATE_HOME: path.join(home, "state"),
      XDG_DATA_HOME: path.join(home, "data"),
      OPENCODE_CONFIG_DIR: config,
      SHELL: "/bin/bash"
    }
    if (value !== undefined) env.OPENCODE_DEFAULT_MODEL = value
    return env
  }
  const install = (args, value) =>
    spawnSync("bash", [path.join(repo, "install.sh"), ...args], {
      env: installerEnv(value),
      encoding: "utf8",
      timeout: 120000
    })
  const installed = install([], undefined)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  assert.equal(fs.existsSync(marker), false)
  for (const value of [undefined, "", "   ", "executor"]) {
    const checked = install(["--check"], value)
    assert.equal(checked.status, 0, checked.stderr + checked.stdout)
    const env = {
      XDG_CONFIG_HOME: xdg,
      ...(value === undefined ? {} : { OPENCODE_DEFAULT_MODEL: value })
    }
    const configured = executorConfiguration(env)
    assert.equal(configured.model, undefined)
    assert.match(configured.error, /OPENCODE_DEFAULT_MODEL/)
    assert.ok(configured.error.includes(path.join(xdg, "harness", "env")))
  }
  for (const value of [undefined, "", "   ", "executor"])
    await t.test(value === undefined ? "unset" : JSON.stringify(value), async t => {
      const fixture = await startNativeFixture(t, {
        env: { OPENCODE_DEFAULT_MODEL: value === undefined ? null : value },
        config: baseURL => ({
          model: reference,
          agents: { compaction: { model: reference } },
          providers: provider(baseURL, { executor: executorModel })
        }),
        handler: input => textEvent(input.model, "OK")
      })
      const sessionID = (await fixture.api("/session", {
        agent: "build",
        model: { providerID: "fixture", id: "executor" },
        title: "A49 env " + String(value),
        location: { directory: fixture.directory }
      })).data.id
      await fixture.api("/session/" + sessionID + "/prompt", { text: "A49_ENV" })
      await fixture.api("/experimental/session/" + sessionID + "/wait", {})
      const request = fixture.requests.find(entry =>
        JSON.stringify(entry).includes("A49_ENV")
      )
      assert.ok(request, fixture.log())
      assert.equal(request.model, "executor")
      assert.ok(request.tools?.length)
    })
  const source = readConfig(new URL("../../opencode/opencode.jsonc", import.meta.url))
  assert.equal(source.agents.compaction.model, reference)
  const routed = structuredClone(source)
  configureModelRouting(routed)
  assert.equal(routed.agents.compaction.model, reference)
})

test("the source routing sets one plain env reference for compaction", () => {
  const source = readConfig(new URL("../../opencode/opencode.jsonc", import.meta.url))
  assert.equal(source.model, reference)
  assert.equal(source.agents.compaction.model, reference)
  assert.doesNotMatch(source.agents.compaction.model, /#/)
  const routed = { agents: { compaction: {} } }
  configureModelRouting(routed)
  assert.equal(routed.agents.compaction.model, reference)
})

test("the resolve hook registers and changes only the executor compactor to low", async () => {
  const { context, hooks } = hookContext()
  await registerCompactionRouting(context, {
    OPENCODE_DEFAULT_MODEL: "fixture/executor"
  })
  const resolve = hooks.get("experimental.model.resolve")
  assert.ok(resolve)

  const compaction = {
    kind: "compaction",
    model: { providerID: "fixture", id: "executor", variant: "high" }
  }
  await resolve(compaction)
  assert.deepEqual(compaction.model, {
    providerID: "fixture",
    id: "executor",
    variant: "low"
  })

  const primary = {
    kind: "primary",
    model: { providerID: "fixture", id: "executor", variant: "high" }
  }
  await resolve(primary)
  assert.equal(primary.model.variant, "high")

  const other = {
    kind: "compaction",
    model: { providerID: "fixture", id: "other", variant: "high" }
  }
  await resolve(other)
  assert.equal(other.model.id, "other")
  assert.equal(other.model.variant, "high")

  assert.deepEqual(parseModelReference("fixture/executor#high"), {
    providerID: "fixture",
    id: "executor",
    variant: "high"
  })
})

test("a missing env leaves the resolve hook inert", async () => {
  const { context, hooks } = hookContext()
  await registerCompactionRouting(context, {})
  assert.equal(hooks.get("experimental.model.resolve"), undefined)
})
