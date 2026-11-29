import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import { spawn, spawnSync } from "node:child_process"
import { createServer } from "node:http"
import { setTimeout } from "node:timers/promises"
import { loadConfig, readConfig, writeConfig } from "../../opencode/config.mjs"
import { contextPolicy } from "../bin/context-policy.mjs"
import { configureModelRouting, migrateBundledModels } from "../../opencode/model-routing.mjs"
import { registerContextCache } from "../../opencode/evidence-cache.mjs"
import { createPlan, planKey, replaceSection, updatePlan } from "../../opencode/plan-store.mjs"
import { observationDirectory } from "../../opencode/observations.mjs"
import { callEvent, fixtureMcp, startNativeFixture, textEvent } from "./opencode-native-fixture.mjs"

const reference = "{env:OPENCODE_DEFAULT_MODEL}"

function sandbox(t, beforeCleanup = async () => {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-opencode-"))
  t.after(async () => {
    await beforeCleanup()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function runInstaller(home) {
  return (configDirectory, ...args) =>
    spawnSync(
      "bash",
      [path.resolve(import.meta.dirname, "../../install.sh"), ...args],
      {
        env: {
          ...process.env,
          HOME: home,
          SHELL: "/bin/bash",
          OPENCODE_CONFIG_DIR: configDirectory
        },
        encoding: "utf8",
        timeout: 10000
      }
    )
}

function instructionText(value) {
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

async function nativeTurn(fixture, sessionID, text) {
  await fixture.api("/session/" + sessionID + "/prompt", { text })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const content = (await fixture.api("/session/" + sessionID + "/context")).data
  const index = content.findLastIndex(
    (entry) => entry.type === "user" && entry.text === text
  )
  assert.ok(index >= 0, "user marker " + text)
  return content.slice(index + 1)
}

function nativeTool(turn, name) {
  for (let index = turn.length - 1; index >= 0; index--) {
    const entry = turn[index]
    if (entry.type !== "assistant") continue
    for (let part = (entry.content ?? []).length - 1; part >= 0; part--)
      if (entry.content[part].type === "tool" && entry.content[part].name === name)
        return entry.content[part]
  }
  assert.fail(
    "current turn has no " + name + " tool result: " + JSON.stringify(turn).slice(0, 2000)
  )
}

function nativeRefusal(turn, name, pattern) {
  const tool = nativeTool(turn, name)
  assert.equal(tool.state?.status, "error")
  assert.match(tool.state?.error?.message ?? "", pattern)
  return tool
}

test("MCP sync rejects removed and unknown client flags without writing", (t) => {
  const directory = sandbox(t)
  for (const args of [["--qwen"], ["--unknown"]]) {
    const result = spawnSync(
      process.execPath,
      [path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs"), ...args],
      {
        env: {
          ...process.env,
          HOME: directory,
          OPENCODE_CONFIG_DIR: directory
        },
        encoding: "utf8"
      }
    )
    assert.equal(result.status, 2)
    assert.match(result.stderr, /Использование/)
    assert.deepEqual(fs.readdirSync(directory), [])
  }
})

test("OpenCode preserves settings and detects drift without writing", (t) => {
  const directory = sandbox(t)
  const settings = path.join(directory, "opencode.jsonc")
  const original = JSON.stringify({
    model: "user/model",
    mcp: { servers: { custom: { type: "local", command: ["custom"] } } }
  })
  fs.writeFileSync(settings, original)
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [
        path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs"),
        ...args
      ],
      {
        env: { ...process.env, OPENCODE_CONFIG_DIR: directory },
        encoding: "utf8"
      }
    )
  assert.equal(run("--check").status, 1)
  assert.equal(fs.readFileSync(settings, "utf8"), original)
  const result = run()
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const installed = JSON.parse(fs.readFileSync(settings, "utf8"))
  assert.equal(installed.model, "user/model")
  assert.deepEqual(installed.mcp.servers.custom, {
    type: "local",
    command: ["custom"]
  })
  assert.deepEqual(Object.keys(installed.mcp.servers).sort(), [
    "custom",
    "playwright",
    "ragsave",
    "tokensave"
  ])
  const before = fs.statSync(settings).mtimeMs
  assert.equal(run("--check").status, 0)
  assert.equal(fs.statSync(settings).mtimeMs, before)
})

test("OpenCode installer preserves both configs and reports conflicting skills", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(path.join(directory, "skills"), { recursive: true })
  fs.mkdirSync(path.join(directory, "plugins"))
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "../../opencode/harness.js"),
    path.join(directory, "plugins/harness.js")
  )
  fs.symlinkSync("/missing/skill", path.join(directory, "skills/task-brief"))
  const alternative = path.join(directory, "opencode.json")
  const settings = path.join(directory, "opencode.jsonc")
  fs.writeFileSync(alternative, '{"model":"user/model"}')
  fs.writeFileSync(
    settings,
    '{ // user config\n "instructions": ["custom.md"],\n "plugins": ["custom-plugin", "opencode-kimi-v2"],\n "commands": {"handoff": {"template": "Personal handoff"}},\n "agents": {"plan": {"disable": true}},\n}'
  )
  const before = fs.readFileSync(settings, "utf8")
  const run = (...args) =>
    spawnSync(
      "bash",
      [
        path.resolve(import.meta.dirname, "../../install.sh"),
        ...args
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          SHELL: "/bin/bash",
          OPENCODE_CONFIG_DIR: directory
        },
        encoding: "utf8",
        timeout: 10000
      }
    )

  assert.equal(run("--check").status, 1)
  assert.equal(fs.readFileSync(settings, "utf8"), before)
  assert.equal(
    fs.readlinkSync(path.join(directory, "skills/task-brief")),
    "/missing/skill"
  )
  const conflict = run()
  assert.equal(conflict.status, 1)
  assert.equal(
    fs.readlinkSync(path.join(directory, "skills/task-brief")),
    "/missing/skill"
  )
  fs.unlinkSync(path.join(directory, "skills/task-brief"))
  const stateFile = path.join(home, ".local/state/opencode/model.json")
  const seed = JSON.parse(
    fs.readFileSync(
      path.resolve(import.meta.dirname, "../../opencode/state/model.json"),
      "utf8"
    )
  )
  const seeded = JSON.parse(fs.readFileSync(stateFile, "utf8"))
  assert.equal(seeded.variant["openai/gpt-6-sol"], seed.variant["openai/gpt-6-sol"])
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      recent: [{ providerID: "openai", modelID: "gpt-6.2-sol" }],
      favorite: [],
      variant: { "deepseek/deepseek-flash": "high" }
    })
  )
  const installed = run()
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  assert.equal(loadConfig(directory).current.model, "user/model")
  assert.ok(loadConfig(directory).current.providers.deepseek)
  assert.ok(loadConfig(directory).current.instructions.includes("custom.md"))
  assert.deepEqual(loadConfig(directory).current.plugins, [
    "./plugins/harness/qwen-oauth",
    "opencode-kimi-v2",
    "./plugins/harness/kimi-tuning",
    "./plugins/harness/opencode-go-tuning",
    "custom-plugin"
  ])
  assert.ok(
    !loadConfig(directory).current.instructions.some((value) =>
      /(?:rules\/core|opencode\/AGENTS)\.md$/.test(value)
    )
  )
  assert.equal(
    loadConfig(directory).current.experimental.background_compaction,
    false
  )
  assert.ok(fs.existsSync(path.join(directory, "skills/task-brief/SKILL.md")))
  assert.ok(fs.existsSync(path.join(directory, "skills/handoff/SKILL.md")))
  assert.equal(fs.existsSync(path.join(directory, "plugins/harness.js")), false)
  assert.equal(
    fs.realpathSync(path.join(directory, "plugins/harness")),
    path.resolve(import.meta.dirname, "../../opencode")
  )
  assert.deepEqual(loadConfig(directory).current.commands.handoff, {
    template: "Personal handoff"
  })
  assert.equal(loadConfig(directory).current.compaction.auto, true)
  assert.equal(
    loadConfig(directory).current.compaction.buffer,
    contextPolicy.opencode.maxTokens - contextPolicy.opencode.startTokens
  )
  assert.deepEqual(loadConfig(directory).current.compaction.keep, {
    tokens: contextPolicy.opencode.keepTokens
  })
  assert.equal(contextPolicy.opencode.keepTokens, 10000)
  assert.equal(contextPolicy.opencode.startTokens, 150000)
  assert.equal(contextPolicy.opencode.maxTokens, 175000)
  assert.equal(loadConfig(directory).current.compaction.buffer, 25000)
  assert.equal(loadConfig(directory).current.compaction.keep.tokens, 10000)
  assert.equal(loadConfig(directory).current.agents.plan.disabled, true)
  assert.equal(loadConfig(directory).current.agents.plan.disable, undefined)
  assert.notEqual(loadConfig(directory).current.agents.ask?.disabled, true)
  assert.notEqual(loadConfig(directory).current.agents.build?.disabled, true)
  assert.equal(
    fs.realpathSync(path.join(directory, "agents/ask.md")),
    path.resolve(import.meta.dirname, "../../opencode/agent/ask.md")
  )
  assert.equal(
    fs.realpathSync(path.join(directory, "agents/plan-editor.md")),
    path.resolve(import.meta.dirname, "../../opencode/agent/plan-editor.md")
  )
  assert.equal(
    fs.realpathSync(path.join(directory, "agents/orchestrator.md")),
    path.resolve(import.meta.dirname, "../../opencode/agent/orchestrator.md")
  )
  assert.match(fs.readFileSync(settings, "utf8"), /user config/)
  const checked = run("--check")
  assert.equal(checked.status, 0, checked.stderr + checked.stdout)
  const preferences = JSON.parse(fs.readFileSync(stateFile, "utf8"))
  assert.equal(preferences.variant["deepseek/deepseek-flash"], "high")
  assert.equal(
    preferences.variant["openai/gpt-6-sol"],
    seed.variant["openai/gpt-6-sol"]
  )
  assert.deepEqual(preferences.recent, [
    { providerID: "openai", modelID: "gpt-6.2-sol" }
  ])
  assert.deepEqual(preferences.favorite, [])
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(alternative, "utf8"), '{"model":"user/model"}')
})

test("OpenCode keeps user CLI settings and installs CLI defaults only when missing", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const cli = path.join(directory, "cli.json")
  const personal = '{ // user CLI settings\n "mouse": null,\n "tabs": {"mode": false}\n}\n'
  fs.writeFileSync(cli, personal)
  const run = runInstaller(home)

  const installed = run(directory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  assert.equal(fs.readFileSync(cli, "utf8"), personal)
  assert.ok(fs.lstatSync(cli).isFile())
  const checked = run(directory, "--check")
  assert.equal(checked.status, 0, checked.stderr + checked.stdout)

  const source = path.resolve(import.meta.dirname, "../../opencode/cli.json")
  const defaults = fs.readFileSync(source)
  const fresh = path.join(home, "fresh")
  fs.mkdirSync(fresh)
  const freshInstall = run(fresh)
  assert.equal(freshInstall.status, 0, freshInstall.stderr + freshInstall.stdout)
  const freshCli = path.join(fresh, "cli.json")
  assert.ok(fs.lstatSync(freshCli).isFile())
  assert.equal(fs.readFileSync(freshCli).equals(defaults), true)
  const edited = '{ "mouse": true }\n'
  fs.writeFileSync(freshCli, edited)
  assert.equal(fs.readFileSync(source).equals(defaults), true)
  const freshCheck = run(fresh, "--check")
  assert.equal(freshCheck.status, 0, freshCheck.stderr + freshCheck.stdout)
  assert.equal(fs.readFileSync(freshCli, "utf8"), edited)
  assert.equal(fs.readFileSync(source).equals(defaults), true)
})

test("OpenCode migrates a managed CLI link without changing the shared default", (t) => {
  const home = sandbox(t)
  const run = runInstaller(home)
  const source = path.resolve(import.meta.dirname, "../../opencode/cli.json")
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const cli = path.join(directory, "cli.json")

  assert.equal(run(directory).status, 0)
  fs.unlinkSync(cli)
  fs.symlinkSync(source, cli)
  const current = fs.readFileSync(source)
  const before = run(directory, "--check")
  assert.equal(before.status, 1, before.stderr + before.stdout)
  assert.ok(fs.lstatSync(cli).isSymbolicLink())
  assert.equal(fs.readFileSync(source).equals(current), true)

  const migrated = run(directory)
  assert.equal(migrated.status, 0, migrated.stderr + migrated.stdout)
  assert.ok(fs.lstatSync(cli).isFile())
  assert.equal(fs.readFileSync(cli).equals(current), true)
  assert.equal(fs.readFileSync(source).equals(current), true)
  const after = run(directory, "--check")
  assert.equal(after.status, 0, after.stderr + after.stdout)
})

test("OpenCode leaves foreign and dangling CLI links untouched", (t) => {
  const home = sandbox(t)
  const run = runInstaller(home)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const cli = path.join(directory, "cli.json")
  const missing = path.join(home, "missing-cli.json")
  const external = path.join(home, "external-cli.json")
  fs.writeFileSync(external, '{ "mouse": true }\n')

  fs.symlinkSync(missing, cli)
  assert.equal(run(directory).status, 1)
  assert.equal(fs.readlinkSync(cli), missing)
  assert.equal(fs.existsSync(missing), false)

  fs.unlinkSync(cli)
  fs.symlinkSync(external, cli)
  assert.equal(run(directory).status, 1)
  assert.equal(fs.readlinkSync(cli), external)
  assert.equal(fs.readFileSync(external, "utf8"), '{ "mouse": true }\n')
})

test("model routing removes legacy overrides and preserves user configuration", (t) => {
  const directory = sandbox(t)
  const settings = path.join(directory, "opencode.jsonc")
  const config = {
    model: "deepseek/deepseek-v4-pro#max",
    agents: {
      plan: {
        model: "deepseek/deepseek-flash#high",
        description: "Preserve me"
      },
      explore: { model: "custom/model" },
      compaction: { model: { providerID: "deepseek", id: "deepseek-flash" } },
      "harness-review": { model: "deepseek/deepseek-v4-pro" },
      custom: { model: "deepseek/deepseek-v4-pro#max" }
    },
    commands: {
      "harness-review": { agent: "harness-review" },
      custom: { template: "Preserve me" }
    }
  }
  configureModelRouting(config)
  writeConfig(settings, config)
  const loaded = loadConfig(directory).current
  assert.equal(loaded.model, "deepseek/deepseek-v4-pro#max")
  assert.equal(loaded.agents.plan.model, undefined)
  assert.equal(loaded.agents.plan.description, "Preserve me")
  assert.equal(loaded.agents.compaction.model, "{env:OPENCODE_DEFAULT_MODEL}")
  assert.equal(loaded.agents.explore.model, "custom/model")
  assert.equal(loaded.agents.custom.model, "deepseek/deepseek-v4-pro#max")
  assert.equal(loaded.agents["harness-review"], undefined)
  assert.equal(loaded.commands["harness-review"], undefined)
  assert.equal(loaded.commands.custom.template, "Preserve me")
  const repeated = structuredClone(loaded)
  configureModelRouting(repeated)
  assert.deepEqual(repeated, loaded)
  repeated.agents.plan.model = "deepseek/deepseek-v4-pro#max"
  configureModelRouting(repeated)
  assert.equal(repeated.agents.plan.model, undefined)
  const inherited = {
    agents: {
      build: { model: "deepseek/deepseek-v4-pro#max" },
      general: { model: { providerID: "deepseek", id: "deepseek-v4-pro" } }
    }
  }
  configureModelRouting(inherited)
  assert.equal(inherited.agents.build.model, undefined)
  assert.equal(inherited.agents.general.model, undefined)
  const stale = {
    agents: {
      ask: { model: "deepseek/deepseek-flash" },
      build: { model: "deepseek/deepseek-v4-pro#high" },
      compaction: { model: "opencode-go/deepseek-v4.1-flash#low" }
    }
  }
  configureModelRouting(stale)
  assert.equal(stale.agents.ask.model, undefined)
  assert.equal(stale.agents.build.model, undefined)
  assert.equal(stale.agents.compaction.model, "{env:OPENCODE_DEFAULT_MODEL}")
  const empty = {}
  configureModelRouting(empty)
  assert.deepEqual(empty, {})
  const other = {
    model: "custom/model",
    agents: { build: { model: "custom/model" }, "harness-plan": {} }
  }
  configureModelRouting(other)
  assert.equal(other.model, "custom/model")
  assert.equal(other.agents.build.model, "custom/model")
  assert.equal(other.agents.compaction, undefined)
  assert.equal(other.agents["harness-plan"], undefined)
})

test("stale DeepSeek aliases migrate to bundled model ids and pricing", () => {
  const defaults = readConfig(
    path.resolve(import.meta.dirname, "../../opencode/opencode.jsonc")
  )
  const config = {
    model: "deepseek/deepseek-flash-offpeak#high",
    providers: {
      deepseek: {
        models: {
          "deepseek-flash": { name: "bundled", cost: { input: 0.3 } },
          "deepseek-flash-offpeak": { name: "stale" },
          "deepseek-v4-pro-offpeak": { name: "stale" },
          "custom-model": { name: "custom" }
        }
      }
    },
    agents: {
      compaction: {
        model: { providerID: "deepseek", id: "deepseek-flash-offpeak" }
      },
      custom: { model: "deepseek/deepseek-v4-pro-offpeak#max" }
    },
    commands: { batch: { model: "deepseek/deepseek-flash-peak" } }
  }
  migrateBundledModels(config, defaults)
  assert.equal(config.model, "deepseek/deepseek-flash#high")
  assert.deepEqual(Object.keys(config.providers.deepseek.models).sort(), [
    "custom-model",
    "deepseek-flash"
  ])
  assert.deepEqual(
    config.providers.deepseek.models["deepseek-flash"].cost,
    defaults.providers.deepseek.models["deepseek-flash"].cost
  )
  assert.deepEqual(config.agents.compaction.model, {
    providerID: "deepseek",
    id: "deepseek-flash"
  })
  assert.equal(config.agents.custom.model, "deepseek/deepseek-v4-pro#max")
  assert.equal(config.commands.batch.model, "deepseek/deepseek-flash")
  const repeated = structuredClone(config)
  migrateBundledModels(repeated, defaults)
  assert.deepEqual(repeated, config)
  const untouched = { model: "custom/model", providers: {} }
  migrateBundledModels(untouched, defaults)
  assert.deepEqual(untouched, { model: "custom/model", providers: {} })
  const withoutBundled = { model: "deepseek/deepseek-flash-offpeak" }
  migrateBundledModels(withoutBundled, {})
  assert.equal(withoutBundled.model, "deepseek/deepseek-flash-offpeak")
})

test("base openai models cap output with the Responses API field", () => {
  const defaults = readConfig(
    path.resolve(import.meta.dirname, "../../opencode/opencode.jsonc")
  )
  for (const id of ["gpt-6-sol", "gpt-6.1-sol"]) {
    const model = defaults.providers.openai.models[id]
    const bodies = [
      model.settings.body,
      ...model.variants.map((variant) => variant.body)
    ]

    for (const body of bodies) {
      assert.equal(body.max_output_tokens, 8192)
      assert.equal(body.max_tokens, undefined)
    }
  }
})

test("installer trims reasoning effort unsupported by a bundled model", () => {
  const defaults = readConfig(
    path.resolve(import.meta.dirname, "../../opencode/opencode.jsonc")
  )
  const config = {
    providers: {
      deepseek: {
        models: {
          "deepseek-flash": {
            limit: { input: 120000, output: 8192 },
            capabilities: {
              reasoning: { supported: true, effort: ["low", "high", "max"] },
              vision: true
            },
            settings: { api: "chat", reasoningEffort: "max" }
          },
          "deepseek-v4-pro": {
            limit: { input: 80000, output: 8192 },
            capabilities: {
              reasoning: { supported: true, effort: ["max"] }
            },
            settings: { reasoningEffort: "high" }
          },
          "custom-model": {
            capabilities: {
              reasoning: { supported: true, effort: ["low", "max"] }
            },
            settings: { reasoningEffort: "max" }
          }
        }
      }
    }
  }
  migrateBundledModels(config, defaults)
  const models = config.providers.deepseek.models
  assert.equal(models["deepseek-flash"].limit.input, 175000)
  assert.equal(models["deepseek-v4-pro"].limit.input, 80000)
  assert.deepEqual(models["deepseek-flash"].capabilities.reasoning.effort, [
    "low",
    "high"
  ])
  assert.equal(models["deepseek-flash"].capabilities.vision, true)
  assert.equal(models["deepseek-flash"].settings.reasoningEffort, "high")
  assert.deepEqual(models["deepseek-v4-pro"].capabilities.reasoning.effort, [
    "low",
    "high"
  ])
  assert.equal(models["deepseek-v4-pro"].settings.reasoningEffort, "high")
  assert.deepEqual(models["custom-model"].capabilities.reasoning.effort, [
    "low",
    "max"
  ])
  assert.equal(models["custom-model"].settings.reasoningEffort, "max")
  const repeated = structuredClone(config)
  migrateBundledModels(repeated, defaults)
  assert.deepEqual(repeated, config)
})

test("every bundled DeepSeek model carries the working input limit", () => {
  const config = readConfig(
    path.resolve(import.meta.dirname, "../../opencode/opencode.jsonc")
  )
  const models = config.providers.deepseek.models
  for (const [name, model] of Object.entries(models)) {
    assert.equal(
      model.limit?.input,
      contextPolicy.opencode.maxTokens,
      `${name} must declare the working input limit`
    )
    assert.equal(
      model.limit?.output,
      contextPolicy.maxOutputTokens,
      `${name} must declare the working output limit`
    )
    assert.deepEqual(
      model.capabilities?.reasoning?.effort,
      ["low", "high"],
      `${name} must expose only the supported reasoning efforts`
    )
  }
})

test("subscription providers preset low reasoning without inventing token costs", () => {
  const config = readConfig(
    path.resolve(import.meta.dirname, "../../opencode/opencode.jsonc")
  )
  for (const id of ["openai"]) {
    const provider = config.providers[id]
    assert.ok(provider, `${id} preset is missing`)
    assert.equal(provider.settings?.reasoningEffort, "low", `${id} must default to low effort`)
    assert.equal(provider.cost, undefined, `${id} is billed by plan, not per token`)
    for (const [name, model] of Object.entries(provider.models ?? {}))
      assert.equal(model.cost, undefined, `${id}/${name} must not declare a token cost`)
  }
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
import { readInstructions } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../../opencode/instructions.mjs")).href)}
import fs from "node:fs"
export default { id: "harness", setup: async context => {
  await context.session.hook("context", event => {
    if (!JSON.stringify(event.messages).includes("CACHE_PROJECTION_FIXTURE")) return
    event.system.push({ type: "text", text: "Harness skill instructions:\\nSTALE_INSTRUCTION_FIXTURE" }, { type: "text", text: "DeepSeek model routing: STALE_ROUTING_FIXTURE" }, { type: "text", text: "Instructions from: /fixture/opencode/AGENTS.md\\n" + readInstructions().instructions }, { type: "text", text: "Instructions from: /fixture/AGENTS.md\\nNATIVE_AGENTS_KEEP_FIXTURE" })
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
  let primaryCalls = 0
  let stallNextFlash = false
  const briefStages = new Set()
  let completedTask = false
  const delegated = new Set()
  let delegatedChild
  server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    requests.push({
      ...input,
      fixtureURL: request.url,
      fixtureSessionID: request.headers["x-opencode-session-id"]
    })
    if (successful) {
      const serialized = JSON.stringify(input)
      const delegationTurn = serialized.includes("DELEGATION_NATIVE_")
      if (input.model === "executor" && input.tools?.length && serialized.includes("DELEGATION_NATIVE_LIMIT")) {
        response.writeHead(429, { "content-type": "application/json", "retry-after": "0" })
        response.end(JSON.stringify({ error: { message: "Fixture executor rate limit", type: "rate_limit_error" } }))
        return
      }
      const primary =
        Boolean(input.tools?.length) &&
        !JSON.stringify(input).includes("Harness automatic Handoff.")
      if (primary && !delegationTurn) primaryCalls++
      const compact = primary && !delegationTurn && primaryCalls === 1
      const stalled =
        primary && input.model === "deepseek-flash" && stallNextFlash
      if (stalled) stallNextFlash = false
      const text = stalled
        ? "Hypotheses A and B checked without new evidence.\nHARNESS-ROUTE: progress=stalled next=investigate"
        : primary
          ? "Fixture step completed."
          : "## Objective\n- Handoff fixture: continue the authorized objective.\n\n## Requirements\n- Preserve permissions.\n\n## Decisions\n- Continue the remaining plan.\n\n## Work State\n### Completed\n- First step.\n### Active\n- Next step.\n### Blocked\n- (none)\n\n## Next Move\n1. Execute the next authorized step.\n\n## Relevant Files\n- (none)\n\n## Important Context\n- Local compaction fixture."
      const usage = {
        input_tokens: compact ? contextPolicy.opencode.startTokens : 1000,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 20,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: compact ? contextPolicy.opencode.startTokens + 20 : 1020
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
      const completionMode = primary
        ? /TASK_NATIVE_COMPLETE_CLOSED/.test(JSON.stringify(input))
          ? "closed"
          : /TASK_NATIVE_COMPLETE_OPEN/.test(JSON.stringify(input))
            ? "open"
            : undefined
        : undefined
      const completeTask = completionMode && completedTask !== completionMode
      if (completeTask) completedTask = completionMode
      const delegationStage = serialized.includes("DELEGATION_NATIVE_FOLLOWUP") ? "followup" : "start"
      const delegate = delegationTurn && input.tools?.some((tool) => tool.name === "subagent") &&
        !delegated.has(delegationStage)
      if (delegate) delegated.add(delegationStage)
      const callStage = completeTask ? `complete_${completionMode}` : briefStage
      const handoff =
        briefStage === "plan"
          ? "BRIEF_NATIVE_HANDOFF. Design the module; resolve nodata. Implementation authorized."
          : "BRIEF_NATIVE_HANDOFF. Plan: .opencode/plans/native.md. Answers: neutral nodata. Implementation authorized."
      const item = delegate
        ? {
            id: `fc_native_delegate_${delegationStage}`,
            type: "function_call",
            call_id: `call_native_delegate_${delegationStage}`,
            name: "subagent",
            arguments: JSON.stringify({
              agent: "explore",
              description: "Read fixture contract",
              model: "fixture/executor#low",
              ...(delegationStage === "followup"
                ? { sessionID: delegatedChild, prompt: "DELEGATION_NATIVE_LIMIT" }
                : { prompt: "DELEGATION_NATIVE_CHILD: report one fact." })
            }),
            status: "completed"
          }
        : transition || completeTask
          ? {
              id: `fc_brief_${callStage}`,
              type: "function_call",
              call_id: `call_brief_${callStage}`,
              name: "execute",
              arguments: JSON.stringify({
                code: completeTask
                  ? 'return await tools.context_cache({"action":"complete"})'
                  : `return await tools.brief_transition(${JSON.stringify({ stage: briefStage, handoff })})`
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
      const result = {
        id: "resp_fixture",
        object: "response",
        created_at: 1,
        status: "completed",
        model: input.model,
        output: [item],
        usage
      }
      if (input.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.end(
          (delegate || transition || completeTask
            ? [
                {
                  type: "response.created",
                  response: { ...result, status: "in_progress", output: [] }
                },
                {
                  type: "response.output_item.added",
                  output_index: 0,
                  item: { ...item, status: "in_progress", arguments: "" }
                },
                {
                  type: "response.function_call_arguments.delta",
                  output_index: 0,
                  item_id: item.id,
                  delta: item.arguments
                },
                { type: "response.output_item.done", output_index: 0, item },
                { type: "response.completed", response: result }
              ]
            : [
                {
                  type: "response.created",
                  response: { ...result, status: "in_progress", output: [] }
                },
                {
                  type: "response.output_item.added",
                  output_index: 0,
                  item: { ...item, status: "in_progress", content: [] }
                },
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
                  delta: text
                },
                {
                  type: "response.output_text.done",
                  output_index: 0,
                  item_id: item.id,
                  content_index: 0,
                  text
                },
                {
                  type: "response.content_part.done",
                  output_index: 0,
                  item_id: item.id,
                  content_index: 0,
                  part
                },
                { type: "response.output_item.done", output_index: 0, item },
                { type: "response.completed", response: result }
              ]
          )
            .map(
              (value, sequence_number) =>
                `event: ${value.type}\ndata: ${JSON.stringify({ ...value, sequence_number })}\n\n`
            )
            .join("")
        )
      } else {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify(result))
      }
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
  const routing = { model: "deepseek/deepseek-flash" }
  configureModelRouting(routing)
  fs.writeFileSync(
    path.join(config, "opencode.jsonc"),
    JSON.stringify({
      model: "{env:OPENCODE_DEFAULT_MODEL}",
      agents: routing.agents,
      commands: routing.commands,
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
            },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    })
  )
  const reservation = createServer()
  await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve))
  const port = reservation.address().port
  await new Promise((resolve) => reservation.close(resolve))
  child = spawn(
    "opencode",
    ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: directory,
      env: {
        ...process.env,
        OPENCODE_DEFAULT_MODEL: "fixture/executor",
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
  const wait = async (predicate) => {
    const deadline = Date.now() + 15000
    while (!predicate() && child.exitCode === null && Date.now() < deadline)
      await setTimeout(25)
    assert.ok(
      predicate(),
      log.replace(/server password \S+/g, "server password [redacted]")
    )
  }
  await wait(() => /server password \S+/.test(log))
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
      signal: AbortSignal.timeout(15000)
    })
    assert.ok(
      response.ok,
      response.ok ? url : `${url}: ${response.status}: ${await response.text()}`
    )
    return response.status === 204 ? undefined : response.json()
  }
  for (const agent of ["ask", "build", "plan"]) {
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
    await wait(() => requests.slice(start).some((value) => value.tools?.length))
    const primary = requests.slice(start).filter((value) => value.tools?.length)
    const system = primary.map(instructionText).join("\n")
    if (agent === "build") {
      const request = primary[0]
      const names = ["read", "grep", "glob", "skill", "execute"]
      const descriptions = new Map(request.tools.map((tool) => {
        const { name, description } = tool.function ?? tool
        return [name, description]
      }))
      assert.equal(descriptions.has("shell"), true, "controller exposes native shell")
      const bytes = Object.fromEntries(names.map((name) => {
        const description = descriptions.get(name)
        assert.ok(description, `missing ${name} description in the provider request`)
        return [name, Buffer.byteLength(description)]
      }))
      t.diagnostic(`routing bytes (build): ${JSON.stringify({ instructions: Buffer.byteLength(instructionText(request)), ...bytes })}`)
      for (const name of names) {
        const description = descriptions.get(name)
        assert.ok(!/call tokensave_status|demonstrated MCP\/coverage limitation/.test(description), `${name} repeats indexed retrieval policy`)
        if (["read", "grep", "glob"].includes(name))
          assert.match(description, /^For indexed project files, follow the TokenSave\/RAGSave route/)
      }
      assert.ok(!system.includes("A known path, file extension, handoff, continuation, simple task"), "adapter repeats indexed retrieval policy")
    }
    assert.ok(!system.includes("A test that was already green is compatibility coverage"), `${agent} includes the task-brief body`)
    assert.match(system, /Harness skill instructions:/, agent)
    assert.equal(
      primary.some((value) =>
        (value.instructions ?? "").includes("Harness skill instructions:")
      ),
      false,
      agent
    )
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
      /exact, case-sensitive `id` from the current available-skills catalog/,
      agent
    )
    assert.match(system, /load it with `\{"id":"opencode"\}`/, agent)
    assert.match(system, /never repeat an unchanged invalid ID/, agent)
    assert.match(system, /discover MCP schemas with `search` inside `execute`/, agent)
    assert.match(system, /without one use local tools and do not load that skill/, agent)
    assert.match(system, /include MCP discovery and `tokensave_status`/, agent)
    assert.match(system, /Discovery returns a schema only and grants no execution right/, agent)
    assert.match(system, /performs it as an early check inside the delegation/, agent)
    assert.match(system, /Use MCP for indexed project files, including known paths, documentation and continuation/, agent)
    assert.match(system, /Before fallback, state the affected scope and the evidence/, agent)
    assert.match(system, /try a direct indexed read for a known file/, agent)
    const summaryStart = requests.length
    await api(`/session/${session.data.id}/compact`, {})
    await wait(() =>
      requests
        .slice(summaryStart)
        .some((value) =>
          JSON.stringify(value).includes("Harness automatic Handoff.")
        )
    )
    const compaction = requests
      .slice(summaryStart)
      .find((value) =>
        JSON.stringify(value).includes("Harness automatic Handoff.")
      )
    assert.match(JSON.stringify(compaction), /Cached context:/, agent)
    assert.match(JSON.stringify(compaction), /Reply OK without tools\./, agent)
    const cached = fs
      .readdirSync(path.join(directory, ".opencode/context-cache"))
      .map((file) =>
        JSON.parse(
          fs.readFileSync(
            path.join(directory, ".opencode/context-cache", file),
            "utf8"
          )
        )
      )
    assert.ok(
      cached.some((value) => value.version === 2 && !("checkpoint" in value)),
      agent
    )
  }
  const defaultStart = requests.length
  const defaultSession = await api("/session", {
    agent: "build",
    title: "Environment default fixture",
    location: { directory }
  })
  await api(`/session/${defaultSession.data.id}/prompt`, { text: "Reply OK without tools." })
  await wait(() => requests.slice(defaultStart).some((value) => value.model === "executor" && value.tools?.length))
  successful = true
  const delegationStart = requests.length
  const controller = await api("/session", {
    agent: "build",
    title: "Native delegation fixture",
    location: { directory },
    model: { providerID: "fixture", id: "model" }
  })
  const controllerID = controller.data.id
  await api(`/session/${controllerID}/prompt`, { text: "DELEGATION_NATIVE_PARENT" })
  try {
    await wait(() => requests.slice(delegationStart).some(value =>
      value.model === "executor" && value.tools?.length && JSON.stringify(value).includes("DELEGATION_NATIVE_CHILD")
    ))
  } catch (error) {
    assert.fail(JSON.stringify({
      error: error.message,
      delegated: [...delegated],
      requests: requests.slice(delegationStart).map(({ model, fixtureURL, tools }) =>
        ({ model, fixtureURL, tools: tools?.map(tool => tool.function?.name ?? tool.name) })),
      context: (await api(`/session/${controllerID}/context`)).data.map(({ type, error, content }) =>
        ({ type, error, tools: content?.filter(part => part.type === "tool") }))
    }))
  }
  await wait(() => requests.slice(delegationStart).some(value =>
    value.model === "model" && JSON.stringify(value).includes("<background-result kind=")
  ))
  const delegationRequests = requests.slice(delegationStart)
  assert.equal((await api(`/session/${controllerID}`)).data.model.id, "model")
  const childRequest = delegationRequests.find(value => value.model === "executor" && value.tools?.length)
  assert.doesNotMatch(JSON.stringify(childRequest), /DELEGATION_NATIVE_PARENT/)
  delegatedChild = childRequest.fixtureSessionID
  assert.match(delegatedChild, /^ses_/)
  t.diagnostic(`native child: ${JSON.stringify({ sessionID: delegatedChild, model: childRequest.model, variant: childRequest.variant ?? null })}`)
  for (const tool of childRequest.tools)
    assert.ok(!["edit", "write", "patch", "execute", "subagent"].includes(tool.function?.name ?? tool.name))
  await api(`/experimental/session/${controllerID}/wait`, {})
  const beforeCompaction = (await api(`/session/${delegatedChild}`)).data.model
  const childCompactionStart = requests.length
  await api(`/session/${delegatedChild}/compact`, {})
  await wait(() => requests.slice(childCompactionStart).some(value =>
    value.fixtureSessionID === delegatedChild && JSON.stringify(value).includes("Harness automatic Handoff.")
  ))
  await api(`/experimental/session/${delegatedChild}/wait`, {})
  assert.deepEqual((await api(`/session/${delegatedChild}`)).data.model, beforeCompaction)
  const followupStart = requests.length
  await api(`/session/${controllerID}/prompt`, { text: "DELEGATION_NATIVE_FOLLOWUP" })
  await wait(() => requests.slice(followupStart).some(value =>
    value.model === "model" &&
    JSON.stringify(value).includes('<background-result kind=\\"subagent\\" sessionID=\\"' + delegatedChild + '\\" state=\\"error\\"')
  ))
  await api(`/experimental/session/${controllerID}/wait`, {})
  const followupRequests = requests.slice(followupStart).filter(value => value.tools?.length && value.fixtureSessionID === delegatedChild)
  assert.deepEqual(followupRequests.map(value => value.model), ["executor"])
  primaryCalls = 0
  const sessionStart = requests.length
  const session = await api("/session", {
    agent: "build",
    title: "Automatic Handoff fixture",
    location: { directory },
    model: { providerID: "fixture", id: "model" }
  })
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
  await api(`/session/${session.data.id}/prompt`, {
    text: "Execute the next authorized step."
  })
  try {
    await wait(() => primaryCalls >= 2)
  } catch (error) {
    throw new Error(
      JSON.stringify({
        primaryCalls,
        requests: requests.slice(sessionStart).map((value) => ({
          tools: value.tools?.length,
          handoff: JSON.stringify(value).includes("Harness automatic Handoff."),
          summary: JSON.stringify(value).includes("Handoff fixture"),
          inputTail: JSON.stringify(value.input).slice(-200)
        })),
        context: await api(`/session/${session.data.id}/context`)
      }),
      { cause: error }
    )
  }
  const automatic = requests.slice(sessionStart)
  assert.ok(
    automatic.some((value) =>
      JSON.stringify(value).includes("Harness automatic Handoff.")
    )
  )
  const resumed = automatic.find(
    (value) =>
      value.tools?.length &&
      !JSON.stringify(value).includes("Harness automatic Handoff.") &&
      JSON.stringify(value.input).includes("Execute the next authorized step")
  )
  assert.match(JSON.stringify(resumed.input), /Handoff fixture/)
  assert.match(
    JSON.stringify(resumed.input),
    /Execute the next authorized step/
  )
  assert.doesNotMatch(JSON.stringify(resumed.input), /Initial context fixture/)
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
  await wait(() =>
    requests
      .slice(manualStart)
      .some((value) => JSON.stringify(value).includes("Cached context:"))
  )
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
          JSON.stringify(value).includes("Harness automatic Handoff.") &&
          !JSON.stringify(value).includes("Cached context:")
      ).length,
    1
  )
  const compaction = requests
    .slice(manualStart)
    .find((value) => JSON.stringify(value).includes("Cached context:"))
  assert.match(JSON.stringify(compaction.input), /Cached context:/)
  assert.match(JSON.stringify(compaction.input), /Task plan: \.opencode\/plans\//)
  eventsAbort.abort()
  await eventTask
  await wait(() =>
    requests
      .slice(manualStart)
      .some(
        (value) =>
          value.tools?.length &&
          !JSON.stringify(value).includes("Harness automatic Handoff.") &&
          JSON.stringify(value.input).includes("Handoff fixture")
      )
  )
  const continued = requests
    .slice(manualStart)
    .find(
      (value) =>
        value.tools?.length &&
        !JSON.stringify(value).includes("Harness automatic Handoff.") &&
        JSON.stringify(value.input).includes("Handoff fixture")
    )
  assert.match(JSON.stringify(continued.input), /Handoff fixture/)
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
  const handoffPlans = fs.readdirSync(path.join(directory, ".opencode", "plans"))
  assert.equal(handoffPlans.length, 1)
  assert.match(
    fs.readFileSync(path.join(directory, ".opencode", "plans", handoffPlans[0]), "utf8"),
    /Handoff fixture/
  )
  await api(`/session/${session.data.id}/command`, {
    name: "handoff",
    text: ""
  })
  assert.equal(
    fs.readdirSync(path.join(directory, ".opencode", "plans")).length,
    1
  )
  assert.equal(
    requests
      .slice(manualStart)
      .filter(
        (value) =>
          JSON.stringify(value).includes("Harness automatic Handoff.") &&
          !JSON.stringify(value).includes("Cached context:")
      ).length,
    1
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
  assert.match(
    JSON.stringify(projection),
    /NATIVE_AGENTS_KEEP_FIXTURE/
  )
  assert.match(
    JSON.stringify(projection),
    /Discovery returns a schema only and grants no execution right/
  )
  assert.match(
    JSON.stringify(projection),
    /performs it as an early check inside the delegation/
  )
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
      JSON.stringify(value).includes("Harness automatic Handoff.")
    )
  assert.equal(flashHandoff?.model, "deepseek-flash")
  await wait(() =>
    requests
      .slice(handoffStart)
      .some((value) => JSON.stringify(value).includes("Cached context:"))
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
      /^For indexed project files, follow the TokenSave\/RAGSave route/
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
  assert.match(
    nativeTools.find((tool) => tool.name === "subagent")?.description ?? "",
    /^Follow the delegation policy/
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
  try {
    await wait(() =>
      requests
        .slice(briefStart)
        .some(
          (value) =>
            value.model === "deepseek-flash" &&
            JSON.stringify(value).includes("Planning phase")
        )
    )
  } catch (error) {
    t.diagnostic(`brief requests: ${JSON.stringify(requests.slice(briefStart).map((value) => {
      const serialized = JSON.stringify(value)
      const last = value.input?.at?.(-1)
      return {
        model: value.model,
        session: value.fixtureSessionID,
        tools: value.tools?.length,
        names: value.tools?.map((tool) => tool.function?.name ?? tool.name),
        planning: serialized.includes("Planning phase"),
        brief: serialized.includes("BRIEF_NATIVE"),
        start: serialized.includes("BRIEF_NATIVE_START"),
        answers: serialized.includes("BRIEF_NATIVE_ANSWERS"),
        queued: serialized.includes("brief transfer is queued"),
        compaction: serialized.includes("Harness automatic Handoff."),
        resume: serialized.includes("Harness resume after compaction"),
        tail: (last?.content?.map?.((part) => part.text).filter(Boolean).join(" ") ?? "").slice(-120)
      }
    }))}`)
    throw error
  }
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
  assert.match(
    JSON.stringify(plannerRequest),
    /Task plan: \.opencode\/plans\//
  )
  await api(`/experimental/session/${briefSource.data.id}/wait`, {})
  const plannedFile = /Task plan: (\.opencode\/plans\/[a-z0-9-]+\.md)/.exec(
    JSON.stringify(plannerRequest)
  )?.[1]
  assert.ok(plannedFile)
  const criteria = "\n## Acceptance criteria\n\n- A1 [not checked] Check native fixture routing | check: source fixture.mjs:1\n"
  fs.appendFileSync(path.join(directory, plannedFile), criteria)
  assert.deepEqual(
    (await api(`/session/${briefSource.data.id}`)).data.permissions,
    briefSource.data.permissions
  )
  assert.equal(
    (await continuations()).filter((value) => !existingSessions.has(value.id))
      .length,
    0
  )
  await api(`/session/${briefSource.data.id}/prompt`, {
    text: "BRIEF_NATIVE_ANSWERS: neutral nodata; implementation authorized"
  })
  await wait(() =>
    requests
      .slice(briefStart)
      .some(
        (value) =>
          value.model === "deepseek-flash" &&
          value.tools?.length &&
          JSON.stringify(value).includes("Harness resume after compaction") &&
          !JSON.stringify(value).includes("Harness automatic Handoff.")
      )
  )
  await api(`/experimental/session/${briefSource.data.id}/wait`, {})
  const implementationRequest = requests
    .slice(briefStart)
    .find(
      (value) =>
        value.model === "deepseek-flash" &&
        value.tools?.length &&
        JSON.stringify(value).includes("Harness resume after compaction") &&
        !JSON.stringify(value).includes("Harness automatic Handoff.")
    )
  assert.ok(implementationRequest)
  const implementationPlan = /Task plan: (\.opencode\/plans\/[a-z0-9-]+\.md)/.exec(
    JSON.stringify(implementationRequest)
  )?.[1]
  assert.ok(implementationPlan)
  assert.match(
    fs.readFileSync(path.join(directory, implementationPlan), "utf8"),
    /Answers: neutral nodata/
  )
  assert.doesNotMatch(
    JSON.stringify(implementationRequest),
    /BRIEF_NATIVE_START|BRIEF_NATIVE_ANSWERS|Answers: neutral nodata/
  )
  const briefSourceAfter = await api(`/session/${briefSource.data.id}`)
  assert.equal(briefSourceAfter.data.model.id, "deepseek-flash")
  assert.deepEqual(briefSourceAfter.data.permissions, briefSource.data.permissions)
  const blockedStart = requests.length
  await api(`/session/${briefSource.data.id}/prompt`, {
    text: "TASK_NATIVE_COMPLETE_OPEN"
  })
  await api(`/experimental/session/${briefSource.data.id}/wait`, {})
  assert.ok(requests.slice(blockedStart).some((value) => {
    const serialized = JSON.stringify(value)
    return (
      serialized.includes("A1 [not checked]") &&
      serialized.includes("Task acceptance is unfinished")
    )
  }))

  const planFile = path.join(directory, implementationPlan)
  fs.writeFileSync(
    path.join(directory, "fixture.mjs"),
    'export const route = "/fixture"\n'
  )
  const text = fs.readFileSync(planFile, "utf8")
  fs.writeFileSync(planFile, text.replace(
    "- A1 [not checked] Check native fixture routing",
    "- A1 [closed] Check native fixture routing | check: source fixture.mjs:1 | source: fixture.mjs:1 => route fixture is served"
  ))
  const completionStart = requests.length
  await api(`/session/${briefSource.data.id}/prompt`, { text: "TASK_NATIVE_COMPLETE_CLOSED" })
  await api(`/experimental/session/${briefSource.data.id}/wait`, {})
  assert.ok(
    requests
      .slice(completionStart)
      .some((value) =>
        JSON.stringify(value).includes(
          "Context cache cleared. Task acceptance completed for"
        )
      )
  )
})

test("OpenCode discovers ask with native read-only and explore permissions", async (t) => {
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
      serverError ?? new Error(log || "opencode server closed before its address")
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
    agent.permissions.findLast(
      (rule) =>
        path.matchesGlob(action, rule.action) &&
        path.matchesGlob(resource, rule.resource)
    )?.effect
  for (const action of [
    "edit",
    "execute",
    "subagent",
    "tokensave_tokensave_str_replace",
    "tokensave_tokensave_multi_str_replace"
  ]) {
    assert.equal(effect(action), "deny", action)
  }
  assert.equal(effect("subagent", "explore"), "allow")
  assert.equal(effect("subagent", "general"), "deny")
  for (const command of [
    "*",
    "git status --short",
    "npm test"
  ]) {
    assert.equal(effect("shell", command), "deny", command)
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

test("OpenCode merges JSON and JSONC, preserves nested comments and rejects malformed input", (t) => {
  const directory = sandbox(t)
  const alternative = path.join(directory, "opencode.json")
  const settings = path.join(directory, "opencode.jsonc")
  const original = JSON.stringify({
    model: "json/model",
    mcp: { servers: { custom: { command: ["custom"] } } }
  })
  fs.writeFileSync(alternative, original)
  fs.writeFileSync(
    settings,
    '{\n // user setting\n "model": "jsonc/model",\n "mcp": { /* nested */ "servers": {} },\n}\n'
  )

  const { current } = loadConfig(directory)
  assert.equal(current.model, "jsonc/model")
  current.mcp.servers.extra = { command: ["extra"] }
  writeConfig(settings, current)

  assert.deepEqual(readConfig(settings), current)
  assert.match(fs.readFileSync(settings, "utf8"), /\/\/ user setting/)
  assert.match(fs.readFileSync(settings, "utf8"), /\/\* nested \*\//)
  assert.equal(fs.readFileSync(alternative, "utf8"), original)
  assert.equal(
    fs.readdirSync(directory).filter((name) => name.includes(".bak-")).length,
    1
  )
  writeConfig(settings, current)
  assert.equal(
    fs.readdirSync(directory).filter((name) => name.includes(".bak-")).length,
    1
  )
  fs.writeFileSync(settings, '{"model": }')
  assert.throws(() => loadConfig(directory), /ValueExpected/)
  assert.equal(fs.readFileSync(settings, "utf8"), '{"model": }')
})

test("OpenCode MCP sync supports both configs and comments without writing in check mode", (t) => {
  const directory = sandbox(t)
  const alternative = path.join(directory, "opencode.json")
  const settings = path.join(directory, "opencode.jsonc")
  fs.writeFileSync(
    alternative,
    '{"model":"user/model","mcp":{"servers":{"custom":{"command":["custom"]}}}}'
  )
  fs.writeFileSync(
    settings,
    '{ // keep\n "mcp": { /* keep nested */ "servers": { "playwright": { "type": "local", "command": ["old"], "environment": { "PLAYWRIGHT_MCP_EXTENSION_TOKEN": "secret-token" } } } },\n}'
  )
  const before = fs.readFileSync(settings, "utf8")
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [
        path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs"),
        ...args
      ],
      {
        env: {
          ...process.env,
          OPENCODE_CONFIG_DIR: directory,
          PLAYWRIGHT_MCP_EXTENSION_TOKEN: "test-token"
        },
        encoding: "utf8"
      }
    )
  assert.equal(run("--check").status, 1)
  assert.equal(fs.readFileSync(settings, "utf8"), before)
  assert.equal(fs.readdirSync(directory).length, 2)
  const result = run()
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(loadConfig(directory).current.model, "user/model")
  assert.deepEqual(loadConfig(directory).current.mcp.servers.custom.command, [
    "custom"
  ])
  assert.match(fs.readFileSync(settings, "utf8"), /keep nested/)
  const synced = loadConfig(directory).current.mcp.servers
  assert.equal(
    synced.playwright.environment.PLAYWRIGHT_MCP_EXTENSION_TOKEN,
    "{env:PLAYWRIGHT_MCP_EXTENSION_TOKEN}"
  )
  assert.ok(!synced.playwright.command.includes("--manual-extension"))
  assert.ok(
    Object.values(synced.playwright.environment).every((value) =>
      /^\{env:[A-Z0-9_]+\}$/.test(value)
    )
  )
  assert.ok(!fs.readFileSync(settings, "utf8").includes("secret-token"))
  assert.equal(run("--check").status, 0)
})

test("OpenCode MCP sync references the Playwright extension token in a clean config", (t) => {
  const directory = sandbox(t)
  const settings = path.join(directory, "opencode.jsonc")
  fs.writeFileSync(settings, '{"model":"user/model"}')
  const run = (token) =>
    spawnSync(
      process.execPath,
      [
        path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs")
      ],
      {
        env: {
          ...process.env,
          OPENCODE_CONFIG_DIR: directory,
          PLAYWRIGHT_MCP_EXECUTABLE_PATH: "/opt/chrome",
          PLAYWRIGHT_MCP_EXTENSION_TOKEN: token
        },
        encoding: "utf8"
      }
    )
  const missing = run("")
  assert.equal(missing.status, 0, missing.stderr + missing.stdout)
  assert.equal(
    loadConfig(directory).current.mcp.servers.playwright.environment
      .PLAYWRIGHT_MCP_EXTENSION_TOKEN,
    undefined
  )
  const present = run("test-token")
  assert.equal(present.status, 0, present.stderr + present.stdout)
  assert.equal(
    loadConfig(directory).current.mcp.servers.playwright.environment
      .PLAYWRIGHT_MCP_EXTENSION_TOKEN,
    "{env:PLAYWRIGHT_MCP_EXTENSION_TOKEN}"
  )
  assert.ok(!fs.readFileSync(settings, "utf8").includes("test-token"))
})

for (const extension of ["json", "jsonc"]) {
  test(`OpenCode MCP sync removes remote URLs from ${extension} when installing a local server`, (t) => {
    const directory = sandbox(t)
    const settings = path.join(directory, `opencode.${extension}`)
    fs.writeFileSync(
      settings,
      JSON.stringify({
        model: "user/model",
        mcp: {
          servers: {
            tokensave: {
              type: "remote",
              url: "https://example.test/mcp",
              timeout: 12345
            }
          }
        }
      })
    )
    const overlay = path.join(directory, "opencode.jsonc")
    if (extension === "json")
      fs.writeFileSync(overlay, '{"instructions":["custom.md"]}')
    const snapshot = () =>
      Object.fromEntries(
        fs
          .readdirSync(directory)
          .sort()
          .map((name) => [
            name,
            fs.readFileSync(path.join(directory, name), "utf8")
          ])
      )
    const before = snapshot()
    const run = (...args) =>
      spawnSync(
        process.execPath,
        [
          path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs"),
          ...args
        ],
        {
          env: { ...process.env, OPENCODE_CONFIG_DIR: directory },
          encoding: "utf8"
        }
      )

    assert.equal(run("--check").status, 1)
    assert.deepEqual(snapshot(), before)
    const installed = run()

    assert.equal(installed.status, 0, installed.stderr + installed.stdout)
    const current = loadConfig(directory).current
    assert.equal(current.model, "user/model")
    assert.equal(current.mcp.servers.tokensave.type, "local")
    assert.equal(Object.hasOwn(current.mcp.servers.tokensave, "url"), false)
    assert.equal(current.mcp.servers.tokensave.timeout, 12345)
    assert.equal(
      Object.hasOwn(readConfig(settings).mcp.servers.tokensave, "url"),
      false
    )
    const backup = fs
      .readdirSync(directory)
      .find((name) => name.startsWith(`opencode.${extension}.bak-`))
    assert.ok(backup)
    assert.equal(
      fs.readFileSync(path.join(directory, backup), "utf8"),
      before[`opencode.${extension}`]
    )
    if (extension === "json") {
      assert.deepEqual(current.instructions, ["custom.md"])
      const original = JSON.parse(before["opencode.json"])
      delete original.mcp.servers.tokensave.url
      assert.deepEqual(readConfig(settings), original)
    }
    const after = snapshot()
    const checked = run("--check")
    assert.equal(checked.status, 0, checked.stderr + checked.stdout)
    assert.deepEqual(snapshot(), after)
  })
}

function executionSandbox(t) {
  const directory = sandbox(t)
  const harnessRoot = path.join(directory, "harness clone #1")
  fs.mkdirSync(path.join(harnessRoot, "opencode"), { recursive: true })
  for (const file of [
    "harness.js",
    "notify-rpc.mjs",
    "delegation.mjs",
    "executor-config.mjs",
    "harness-env.mjs",
    "compaction-routing.mjs",
    "brief.mjs",
    "evidence-cache.mjs",
    "loop-guard.mjs",
    "question-guard.mjs",
    "empty-response.mjs",
    "first-response.mjs",
    "output-bounds.mjs",
    "handoff.mjs",
    "handoff-rpc.mjs",
    "isolated-check.mjs",
    "plan-store.mjs",
    "plan-readiness.mjs",
    "test-receipts.mjs",
    "session-compaction.mjs",
    "model-routing.mjs",
    "observations.mjs",
    "lifecycle-metrics.mjs",
    "cost-policy.mjs",
    "cost-report.mjs",
    "local-state.mjs",
    "instructions.mjs",
    "cache-policy.mjs",
    "context-cache.mjs",
    "retrieval-routing.mjs",
    "dsml.mjs",
    "read-results.mjs",
    "AGENTS.md",
    "package.json"
  ]) {
    fs.copyFileSync(
      path.resolve(import.meta.dirname, "../../opencode", file),
      path.join(harnessRoot, "opencode", file)
    )
  }
  for (const folder of ["ai-hooks", "rules"]) {
    fs.symlinkSync(
      path.resolve(import.meta.dirname, "../..", folder),
      path.join(harnessRoot, folder)
    )
  }
  const project = path.join(directory, "other project $(literal)")
  fs.mkdirSync(project)
  assert.equal(spawnSync("git", ["init", "-q", project]).status, 0)
  for (const [folder, file] of [
    [".tokensave", "tokensave.db"],
    [".ragsave", "rag.db"]
  ]) {
    fs.mkdirSync(path.join(project, folder))
    fs.writeFileSync(path.join(project, folder, file), "")
  }
  const calls = path.join(directory, "calls")
  return {
    directory,
    harnessRoot,
    project,
    calls,
    env: {
      FAKE_INDEXER_CALLS: calls,
      AI_HOOKS_TOKENSAVE_CMD: path.resolve(
        import.meta.dirname,
        "fixtures/fake-indexer.mjs"
      ),
      AI_HOOKS_RAGSAVE_CMD: path.resolve(
        import.meta.dirname,
        "fixtures/fake-indexer.mjs"
      )
    }
  }
}

for (const type of [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted"
]) {
  test(`OpenCode ${type} syncs indexes in the session project`, async (t) => {
    const { directory, harnessRoot, project, calls, env } = executionSandbox(t)
    const moved = path.join(directory, "moved project")
    fs.mkdirSync(moved)
    assert.equal(spawnSync("git", ["init", "-q", moved]).status, 0)
    for (const [folder, file] of [
      [".tokensave", "tokensave.db"],
      [".ragsave", "rag.db"]
    ]) {
      fs.mkdirSync(path.join(moved, folder))
      fs.writeFileSync(path.join(moved, folder, file), "")
    }
    const runner = `
      import fs from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
      const calls = () => fs.existsSync(process.env.FAKE_INDEXER_CALLS) ? fs.readFileSync(process.env.FAKE_INDEXER_CALLS, 'utf8').trim().split('\\n') : [];
      const wait = async (count) => {
        const deadline = Date.now() + 5000;
        while (calls().length < count && Date.now() < deadline) await setTimeout(25);
        if (calls().length < count) throw new Error('Sync did not complete');
      };
      await plugin.setup({
        location: { directory: process.env.TEST_PROJECT },
        app: { version: "2.2.5" },
        command: { transform: async () => {} },
        tool: { transform: async () => {}, hook: async () => {} },
        rpc: { register: async () => ({ events: { emit: () => {} } }) },
        storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
        model: { transform: async callback => callback({ list: () => [] }) },
        event: { subscribe: async () => (async function* () { await wait(3); yield { type: process.env.TEST_EVENT, data: { sessionID: "ses_fixture" } }; })() },
        session: { hook: async () => {}, get: async () => ({ location: { directory: process.env.TEST_MOVED } }) }
      });
      await wait(5);
      await setTimeout(100);
    `
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", runner],
      {
        cwd: directory,
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...process.env,
          ...env,
          TEST_PROJECT: project,
          TEST_MOVED: moved,
          TEST_EVENT: type
        }
      }
    )
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const commands = fs
      .readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.equal(commands.filter((args) => args[0] === "warm").length, 1)
    assert.equal(
      commands.filter((args) => args[0] === "sync" && args[1] === project)
        .length,
      2
    )
    assert.equal(
      commands.filter((args) => args[0] === "sync" && args[1] === moved)
        .length,
      2
    )
    assert.ok(fs.existsSync(path.join(project, ".tokensave/sync.log")))
    assert.ok(fs.existsSync(path.join(project, ".ragsave/sync.log")))
    assert.ok(fs.existsSync(path.join(moved, ".tokensave/sync.log")))
    assert.ok(fs.existsSync(path.join(moved, ".ragsave/sync.log")))
    await setTimeout(25)
  })
}

test("OpenCode refreshes the cost report when observation times out", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const state = path.join(directory, "state")
  const runner = `
    import { setTimeout } from 'node:timers/promises';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    await plugin.setup({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({ events: { emit: () => {} } }) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () {
        await setTimeout(50);
        yield { type: "session.execution.succeeded", data: { sessionID: "ses_hang" } };
      })() },
      session: {
        hook: async () => {},
        get: async () => ({ parentID: "ses_parent", location: { directory: process.env.TEST_PROJECT } }),
        context: () => new Promise(() => {})
      }
    });
    await setTimeout(400);
  `
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", runner],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        ...env,
        TEST_PROJECT: project,
        XDG_STATE_HOME: state,
        XDG_CONFIG_HOME: path.join(directory, "config"),
        HARNESS_OBSERVATION_TIMEOUT_MS: "1",
        HARNESS_OBSERVATION_WAIT_MS: "5000"
      }
    }
  )
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stderr, /exceeded its time limit/)
  const reports = fs.readdirSync(
    path.join(state, "harness/optimize/opencode/reports")
  )
  assert.ok(
    reports.some((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)),
    "the budget report is written even when evidence collection times out"
  )
})

test("OpenCode falls back to the setup directory when the session API fails", async (t) => {
  const { directory, harnessRoot, project, calls, env } = executionSandbox(t)
  const runner = `
      import fs from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
      const calls = () => fs.existsSync(process.env.FAKE_INDEXER_CALLS) ? fs.readFileSync(process.env.FAKE_INDEXER_CALLS, 'utf8').trim().split('\\n') : [];
      const wait = async (count) => {
        const deadline = Date.now() + 5000;
        while (calls().length < count && Date.now() < deadline) await setTimeout(25);
        if (calls().length < count) throw new Error('Sync did not complete');
      };
      await plugin.setup({
        location: { directory: process.env.TEST_PROJECT },
        app: { version: "2.2.5" },
        command: { transform: async () => {} },
        tool: { transform: async () => {}, hook: async () => {} },
        rpc: { register: async () => ({ events: { emit: () => {} } }) },
        storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
        model: { transform: async callback => callback({ list: () => [] }) },
        event: { subscribe: async () => (async function* () { await wait(3); yield { type: process.env.TEST_EVENT, data: { sessionID: "ses_fixture" } }; })() },
        session: { hook: async () => {}, get: async () => { throw new Error("session api unavailable") } }
      });
      await wait(5);
      await setTimeout(100);
    `
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", runner],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: 10000,
      env: {
        ...process.env,
        ...env,
        TEST_PROJECT: project,
        TEST_EVENT: "session.execution.succeeded"
      }
    }
  )
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const commands = fs
    .readFileSync(calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.equal(commands.filter((args) => args[0] === "warm").length, 1)
  assert.equal(
    commands.filter((args) => args[0] === "sync" && args[1] === project)
      .length,
    4
  )
  await setTimeout(25)
})

test("OpenCode never injects a handoff instruction into model messages", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import assert from 'node:assert/strict';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const handlers = { context: [], compaction: [] };
    const session = {
      hook: async (name, handler) => { (handlers[name] ??= []).push(handler); },
      get: async () => ({ location: { directory: process.env.TEST_PROJECT } }),
      context: async () => []
    };
    await plugin.setup({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {}, list: async () => [] },
      rpc: { register: async () => ({ events: { emit: () => {} } }) },
      storage: {
        scan: async () => ({ entries: [] }),
        get: async () => undefined,
        set: async () => {},
        remove: async () => {}
      },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () {})() },
      session
    });
    const sessionID = "ses_hint";
    const injected = event => event.messages.filter(message => message.content?.some(part => typeof part.text === "string" && (part.text.startsWith("Harness session is long.") || part.text.includes("continue with /handoff")))).length;
    const run = async (assistants) => {
      const event = {
        sessionID,
        messages: Array.from({ length: assistants }, () => ({ role: "assistant", content: [] })),
        system: []
      };
      for (const handler of handlers.context) await handler(event);
      return injected(event);
    };
    assert.equal(await run(80), 0);
    const compaction = { sessionID, messages: [], system: [] };
    for (const handler of handlers.compaction) await handler(compaction);
    assert.equal(await run(5), 0);
    assert.equal(await run(44), 0);
    assert.equal(await run(45), 0);
    assert.equal(await run(80), 0);
  `
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", runner],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: 10000,
      env: { ...process.env, ...env, TEST_PROJECT: project }
    }
  )
  assert.equal(result.status, 0, result.stderr + result.stdout)
})

test("OpenCode warns about #high and Pro in Build without switching models", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import assert from 'node:assert/strict';
    import { setTimeout } from 'node:timers/promises';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const toasts = [];
    const switched = [];
    const events = [
      { type: "session.model.selected", data: { sessionID: "ses_kimi", agent: "build", model: { providerID: "kimi", id: "kimi-k2.5", variant: "high" } } },
      { type: "session.model.selected", data: { sessionID: "ses_openai", agent: "plan", model: { providerID: "openai", id: "gpt-5.2", variant: "high" } } },
      { type: "session.model.selected", data: { sessionID: "ses_flash", agent: "build", model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" } } },
      { type: "session.model.selected", data: { sessionID: "ses_low", agent: "build", model: { providerID: "deepseek", id: "deepseek-flash", variant: "low" } } },
      { type: "session.model.selected", data: { sessionID: "ses_pro", agent: "build", model: { providerID: "deepseek", id: "deepseek-v4-pro", variant: "high" } } }
    ];
    await plugin.setup({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({ events: { emit: (name, payload) => { if (name === "warning") toasts.push(payload) } } }) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () { for (const event of events) { yield event; await setTimeout(50); } })() },
      session: {
        hook: async () => {},
        get: async () => ({ location: { directory: process.env.TEST_PROJECT }, agent: "build" }),
        switchModel: async ({ model }) => switched.push(model)
      }
    });
    await setTimeout(400);
    const highToasts = toasts.filter(toast => toast.title === "#high в build");
    assert.equal(highToasts.length, 2, JSON.stringify(toasts));
    assert.ok(highToasts.every(toast => toast.message.includes("#low")));
    assert.ok(toasts.some(toast => toast.title === "DeepSeek Pro"));
    assert.deepEqual(switched, []);
  `
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", runner],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: 10000,
      env: { ...process.env, ...env, TEST_PROJECT: project }
    }
  )
  assert.equal(result.status, 0, result.stderr + result.stdout)
})

test("OpenCode handles one execution event once across plugin instances", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import fs from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const calls = () => fs.existsSync(process.env.FAKE_INDEXER_CALLS) ? fs.readFileSync(process.env.FAKE_INDEXER_CALLS, 'utf8').trim().split('\\n').filter(Boolean) : [];
    let release;
    const gate = new Promise(resolve => { release = resolve });
    const context = () => ({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({ events: { emit: () => {} } }) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () { await gate; yield { id: "evt_shared", type: process.env.TEST_EVENT, data: { sessionID: "ses_fixture" } }; })() },
      session: { hook: async () => {}, get: async () => ({ location: { directory: process.env.TEST_PROJECT } }) }
    });
    const stopFirst = await plugin.setup(context());
    const stopSecond = await plugin.setup(context());
    const settle = async (min = 0) => {
      let last = -1;
      let stable = 0;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && (calls().length < min || stable < 3)) {
        const count = calls().length;
        stable = count === last ? stable + 1 : 0;
        last = count;
        await setTimeout(150);
      }
      return calls().length;
    };
    const startup = await settle(4);
    fs.writeFileSync(process.env.FAKE_INDEXER_CALLS, "");
    release();
    await settle(2);
    await setTimeout(300);
    process.stdout.write(JSON.stringify({ startup, total: calls().length }));
    await stopFirst();
    await stopSecond();
  `
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", runner],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        ...env,
        TEST_PROJECT: project,
        TEST_EVENT: "session.execution.succeeded"
      }
    }
  )
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const { startup, total } = JSON.parse(result.stdout)
  assert.ok(
    startup >= 4,
    `both instances synced their project first, saw ${startup}`
  )
  assert.equal(total, 2)
})


test("native children use the executor independently of the primary selection", async (t) => {
  const launches = new Set()
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 },
              variants: [
                { id: "low", settings: { reasoningEffort: "low" } },
                { id: "high", settings: { reasoningEffort: "high" } }
              ]
            }
          }
        },
        other: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            foreign: { modelID: "foreign", capabilities: { tools: true }, limit: { context: 1000000, output: 1000 } }
          }
        }
      }
    }),
    handler: (input) => {
      const serialized = JSON.stringify(input)
      if (serialized.includes("A4_START") && !launches.has("A4_START")) {
        launches.add("A4_START")
        return callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "Implement bounded change",
          prompt: "A4_CHILD"
        })
      }
      if (serialized.includes("A4_EXPLORE") && !launches.has("A4_EXPLORE")) {
        launches.add("A4_EXPLORE")
        return callEvent(input.model, "subagent", {
          agent: "explore",
          description: "Read fixture",
          prompt: "A4_READ",
          model: "fixture/executor#high"
        })
      }
      if (serialized.includes("A4_REJECT") && !launches.has("A4_REJECT")) {
        launches.add("A4_REJECT")
        return callEvent(input.model, "subagent", {
          agent: "general",
          description: "Wrong deployment",
          prompt: "A4_REJECTED",
          model: "other/foreign"
        })
      }
      return textEvent(input.model, "OK")
    }
  })
  const session = await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A4 children",
    location: { directory: fixture.directory }
  })
  const parentID = session.data.id

  const start = fixture.requests.length
  await fixture.api("/session/" + parentID + "/prompt", { text: "A4_START" })
  await fixture.wait(() =>
    fixture.requests.slice(start).some(
      (value) => value.model === "executor" && value.tools?.length && JSON.stringify(value).includes("A4_CHILD")
    )
  )
  const writer = fixture.requests
    .slice(start)
    .find((value) => value.model === "executor" && value.tools?.length && JSON.stringify(value).includes("A4_CHILD"))
  const writerID = writer.fixtureSessionID
  assert.match(writerID, /^ses_/)
  let writerModel
  for (let attempt = 0; attempt < 100 && !writerModel; attempt++) {
    try {
      writerModel = (await fixture.api("/session/" + writerID)).data.model
    } catch {}
    if (!writerModel) await setTimeout(50)
  }
  assert.ok(writerModel, "writer session is readable")
  t.diagnostic("A4 writer: " + JSON.stringify(writerModel))
  assert.deepEqual(
    { providerID: writerModel.providerID, id: writerModel.id, variant: writerModel.variant },
    { providerID: "fixture", id: "executor", variant: "low" }
  )
  await fixture.wait(() =>
    fixture.requests.slice(start).some(
      (value) => value.model === "model" && JSON.stringify(value).includes("<background-result")
    )
  )
  assert.equal((await fixture.api("/session/" + parentID)).data.model.id, "model")

  const exploreStart = fixture.requests.length
  await fixture.api("/session/" + parentID + "/prompt", { text: "A4_EXPLORE" })
  await fixture.wait(() =>
    fixture.requests.slice(exploreStart).some(
      (value) => value.model === "executor" && value.tools?.length && JSON.stringify(value).includes("A4_READ")
    )
  )
  const reader = fixture.requests
    .slice(exploreStart)
    .find((value) => value.model === "executor" && value.tools?.length && JSON.stringify(value).includes("A4_READ"))
  const readerModel = (await fixture.api("/session/" + reader.fixtureSessionID)).data.model
  t.diagnostic("A4 reader: " + JSON.stringify(readerModel))
  assert.deepEqual(
    { providerID: readerModel.providerID, id: readerModel.id, variant: readerModel.variant },
    { providerID: "fixture", id: "executor", variant: "high" }
  )
  await fixture.wait(() =>
    fixture.requests.slice(exploreStart).some(
      (value) => value.model === "model" && JSON.stringify(value).includes("<background-result")
    )
  )

  const rejectStart = fixture.requests.length
  await fixture.api("/session/" + parentID + "/prompt", { text: "A4_REJECT" })
  await fixture.wait(() =>
    fixture.requests.slice(rejectStart).some(
      (value) => value.model === "model" && JSON.stringify(value).includes("configured executor deployment")
    )
  )
  assert.equal(
    fixture.requests.slice(rejectStart).some((value) => value.model === "foreign"),
    false
  )
  assert.equal(
    fixture.requests.some(
      (value) =>
        value.fixtureSessionID !== parentID &&
        JSON.stringify(value).includes("A4_REJECTED")
    ),
    false
  )
})



test("an unfinished plan asks for the user decision and resumes the blocked row", async (t) => {
  const launched = new Set()
  let planFile
  const blocker =
    "Delegation is blocked until OPENCODE_DEFAULT_MODEL is configured in the service environment."
  const questionHeader = "Blocked delegation"
  const questionText = "OPENCODE_DEFAULT_MODEL is missing. Read the open row source?"
  const questionLabel = "Read the open row source"
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: null },
    config: (baseURL) => ({
      model: "fixture/model",
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } }
          }
        }
      }
    }),
    handler: (input) => {
      const serialized = JSON.stringify(input)
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      return once("A24_PLAN", () =>
        callEvent(input.model, "brief_transition", {
          stage: "plan",
          handoff: "A24 unfinished plan"
        })
      ) ?? once("A24_ROW", () => {
        fs.writeFileSync(
          planFile,
          fs.readFileSync(planFile, "utf8").replace(
            "## Objective",
            "## Acceptance criteria\n- a24 [not checked] Delegation blocked row stays open | check: source a24-check.js:1\n\n## Objective"
          )
        )
        return textEvent(input.model, "A24 row staged")
      }) ?? once("A24_DELEGATE", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "A24 child",
          prompt: "A24_CHILD"
        })
      ) ?? once("Set OPENCODE_DEFAULT_MODEL to enable delegation.", () =>
        textEvent(input.model, blocker)
      ) ?? once(
        "The reply ends with a question to the user",
        () =>
          callEvent(input.model, "question", {
            questions: [{
              question: questionText,
              header: questionHeader,
              options: [{ label: questionLabel, description: "A24 exact option" }]
            }]
          })
      ) ?? once("User has answered your questions", () =>
        callEvent(input.model, "read", { path: planFile, offset: 1, limit: 20 })
      ) ?? textEvent(input.model, "A24 idle")
    }
  })
  const directory = fixture.directory
  const planFiles = () => {
    const plans = path.join(directory, ".opencode", "plans")
    return fs.existsSync(plans)
      ? fs.readdirSync(plans).map((name) => path.join(plans, name))
      : []
  }
  const contextOf = async () =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const toolsNamed = async (name) =>
    (await contextOf()).flatMap((entry) =>
      entry.type === "assistant"
        ? (entry.content ?? []).filter((part) => part.type === "tool" && part.name === name)
        : []
    )
  const waitFor = async (predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout
    while (!(await predicate()) && Date.now() < deadline) await setTimeout(25)
    assert.ok(await predicate(), fixture.log())
  }
  fs.writeFileSync(path.join(directory, "a24-check.js"), "export const a24 = 1\n")

  const sessionID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A24 blocked row",
    location: { directory }
  })).data.id

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A24_PLAN" })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  await fixture.wait(() => planFiles().length === 1)
  planFile = planFiles()[0]

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A24_ROW" })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  assert.match(fs.readFileSync(planFile, "utf8"), /- a24 \[not checked\]/)

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A24_DELEGATE" })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const delegationCalls = await toolsNamed("subagent")
  assert.equal(delegationCalls.length, 1, JSON.stringify(delegationCalls))
  const refusals = delegationCalls.filter((tool) => tool.state?.status === "error")
  assert.equal(refusals.length, 1)
  assert.match(
    refusals[0].state?.error?.message ?? "",
    /Set OPENCODE_DEFAULT_MODEL to enable delegation\./
  )
  const texts = (await contextOf())
    .filter((entry) => entry.type === "assistant")
    .flatMap((entry) => (entry.content ?? []).filter((part) => part.type === "text"))
    .map((part) => part.text)
  const blockerText = texts.find((text) => text.includes("OPENCODE_DEFAULT_MODEL"))
  assert.ok(blockerText, JSON.stringify(texts))
  assert.doesNotMatch(blockerText, /\?/)
  await waitFor(async () =>
    (await contextOf()).some(
      (entry) =>
        entry.type === "synthetic" &&
        /The reply ends with a question to the user/.test(entry.text ?? "")
    )
  )
  await waitFor(async () => (await fixture.api("/session/" + sessionID + "/form")).data?.length === 1)
  const form = (await fixture.api("/session/" + sessionID + "/form")).data[0]
  const pending = (await fixture.api("/session/" + sessionID + "/form/" + form.id)).data
  assert.equal(pending.state.status, "pending")
  assert.equal(pending.fields[0].key, "q0")
  assert.equal(pending.fields[0].title, questionHeader)
  assert.deepEqual(pending.fields[0].options.map((option) => option.value), [questionLabel])

  await fixture.api("/session/" + sessionID + "/form/" + form.id + "/reply", {
    answer: { q0: questionLabel }
  })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  await waitFor(async () =>
    (await toolsNamed("read")).some((tool) => tool.state?.status === "completed")
  )

  const forms = (await fixture.api("/session/" + sessionID + "/form")).data
  assert.equal(forms.filter((entry) => entry.state?.status === "pending").length, 0, JSON.stringify(forms))
  const answered = (await fixture.api("/session/" + sessionID + "/form/" + form.id)).data
  assert.equal(answered.state.status, "answered")
  assert.deepEqual(answered.state.answer, { q0: questionLabel })
  const question = (await toolsNamed("question"))[0]
  assert.equal(question.state?.status, "completed")
  assert.match(
    (question.state?.content ?? []).filter((part) => part.type === "text")
      .map((part) => part.text).join("\n"),
    /User has answered your questions/
  )
  const notice = (await contextOf()).find(
    (entry) =>
      entry.type === "synthetic" &&
      /Triggered by the line: «Delegation is blocked/.test(entry.text ?? "")
  )
  assert.ok(notice, "question guard notice")
  const read = (await toolsNamed("read")).find((tool) => tool.state?.status === "completed")
  assert.match(
    (read.state?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n"),
    /a24 \[not checked\] Delegation blocked row stays open/
  )
  assert.match(fs.readFileSync(planFile, "utf8"), /- a24 \[not checked\]/)
  assert.equal(fixture.requests.filter((value) => value.model === "executor").length, 0)
  assert.equal(
    (await fixture.api("/session")).data.filter((entry) => entry.parentID).length,
    0
  )
})

test("unfinished work continues without a question or a duplicate turn", async (t) => {
  let planFile
  let releaseChild
  const childGate = new Promise((resolve) => (releaseChild = resolve))
  const childStarted = new Set()
  const launched = new Set()
  let phase = "idle"
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: "fixture/model",
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: async (input) => {
      const serialized = JSON.stringify(input)
      if (input.model === "executor") {
        if (serialized.includes("A25_STEP_CHILD") && !launched.has("A25_STEP_CHILD_READ")) {
          launched.add("A25_STEP_CHILD_READ")
          return callEvent(input.model, "read", { path: "a25-check.js", offset: 1, limit: 20 })
        }
        if (!serialized.includes("A25_CHILD_WORK")) return textEvent(input.model, "A25 step child report")
        childStarted.add("A25_CHILD_WORK")
        await childGate
        return textEvent(input.model, "A25 child report")
      }
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      const setup = once("A25_SETUP", () =>
        callEvent(input.model, "brief_transition", {
          stage: "plan",
          handoff: "A25 unfinished plan"
        })
      ) ?? once("A25_ROW", () => {
        fs.writeFileSync(
          planFile,
          fs.readFileSync(planFile, "utf8").replace(
            "## Objective",
            "## Acceptance criteria\n- a25 [not checked] The continuation check stays open | check: source a25-check.js:1\n\n## Objective"
          )
        )
        return textEvent(input.model, "A25 row staged")
      })
      if (setup) return setup
      if (phase === "step") {
        if (!launched.has("A25_STEP_DELEGATE")) {
          launched.add("A25_STEP_DELEGATE")
          return callEvent(input.model, "subagent", {
            model: "fixture/executor#low",
            agent: "explore",
            description: "A25 step read",
            prompt: "A25_STEP_CHILD"
          })
        }
        if (!launched.has("A25_STEP_READ") && /A25 step child report/.test(serialized)) {
          launched.add("A25_STEP_READ")
          return callEvent(input.model, "read", { path: "a25-check.js", offset: 1, limit: 20 })
        }
        return textEvent(input.model, "Continue the first unfinished step and run its check.")
      }
      if (phase === "cancel") {
        await setTimeout(2500)
        return textEvent(input.model, "A25 cancelled done")
      }
      if (phase === "child") {
        if (!launched.has("A25_CHILD_CALL")) {
          launched.add("A25_CHILD_CALL")
          return callEvent(input.model, "subagent", {
            model: "fixture/executor#low",
            agent: "explore",
            description: "A25 read",
            prompt: "A25_CHILD_WORK"
          })
        }
        return textEvent(input.model, "A25 child observed")
      }
      return textEvent(input.model, "A25 idle")
    }
  })
  t.after(() => releaseChild())
  const directory = fixture.directory
  const planFiles = () => {
    const plans = path.join(directory, ".opencode", "plans")
    return fs.existsSync(plans)
      ? fs.readdirSync(plans).map((name) => path.join(plans, name))
      : []
  }
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const toolsNamed = async (sessionID, name) =>
    (await contextOf(sessionID)).flatMap((entry) =>
      entry.type === "assistant"
        ? (entry.content ?? []).filter((part) => part.type === "tool" && part.name === name)
        : []
    )
  const textOf = (tool) => (tool.state?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
  const userMessages = async (sessionID, text) =>
    (await contextOf(sessionID)).filter((entry) => entry.type === "user" && entry.text === text)
  const requestCount = (token) =>
    fixture.requests.filter(
      (value) => value.model !== "executor" && JSON.stringify(value).includes(token)
    ).length
  const waitContext = async (sessionID, predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout
    while (!(await predicate(await contextOf(sessionID))) && Date.now() < deadline)
      await setTimeout(25)
    assert.ok(await predicate(await contextOf(sessionID)), fixture.log())
  }
  fs.writeFileSync(path.join(directory, "a25-check.js"), "export const a25 = 1\n")

  const sessionID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A25 continuation",
    location: { directory }
  })).data.id
  const prompt = async (text) => {
    await fixture.api("/session/" + sessionID + "/prompt", { text })
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  }

  await prompt("A25_SETUP")
  await fixture.wait(() => planFiles().length === 1)
  planFile = planFiles()[0]
  await prompt("A25_ROW")
  assert.match(fs.readFileSync(planFile, "utf8"), /- a25 \[not checked\]/)

  phase = "step"
  await prompt("A25_STEP")
  await waitContext(sessionID, (entries) =>
    entries.some(
      (entry) =>
        entry.type === "assistant" &&
        (entry.content ?? []).some(
          (part) => part.type === "tool" && part.name === "read" && part.state?.status === "completed"
        )
    )
  )
  const stepSubagent = (await toolsNamed(sessionID, "subagent"))[0]
  assert.equal(stepSubagent?.state?.status, "completed", JSON.stringify(stepSubagent?.state))
  const stepChild = (await fixture.api("/session")).data.find((entry) => entry.parentID === sessionID)
  assert.ok(stepChild, "step child session")
  const childReads = (await contextOf(stepChild.id)).flatMap((entry) =>
    entry.type === "assistant"
      ? (entry.content ?? []).filter((part) => part.type === "tool" && part.name === "read")
      : []
  )
  assert.equal(childReads.filter((tool) => tool.state?.status === "completed").length, 1, JSON.stringify(childReads))
  const reads = await toolsNamed(sessionID, "read")
  assert.equal(reads.length, 1, JSON.stringify(reads))
  assert.equal(reads[0].state?.status, "completed", JSON.stringify(reads[0].state))
  assert.match(textOf(reads[0]), /export const a25 = 1/)
  assert.equal((await toolsNamed(sessionID, "question")).length, 0)
  assert.equal((await userMessages(sessionID, "A25_STEP")).length, 1)
  const stepRequests = requestCount("A25_STEP")
  assert.ok(stepRequests === 3 || stepRequests === 4, `completed turn repeats no request: ${stepRequests}`)
  const stepContext = await contextOf(sessionID)
  assert.equal(
    stepContext.some(
      (entry) =>
        entry.type === "synthetic" &&
        /question to the user|no text and no tool call/.test(entry.text ?? "")
    ),
    false
  )
  assert.equal(
    (await fixture.api("/session/" + sessionID + "/form")).data.filter(
      (form) => form.state?.status === "pending"
    ).length,
    0
  )
  const briefCalls = await toolsNamed(sessionID, "brief_transition")
  assert.equal(briefCalls.length, 1)
  assert.equal(requestCount("Harness automatic Handoff."), 0)
  assert.match(fs.readFileSync(planFile, "utf8"), /- a25 \[not checked\]/)

  phase = "cancel"
  await fixture.api("/session/" + sessionID + "/prompt", { text: "A25_CANCELLED" })
  await fixture.wait(() => requestCount("A25_CANCELLED") === 1)
  await fixture.api("/session/" + sessionID + "/interrupt", {})
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  await setTimeout(2800)
  await waitContext(
    sessionID,
    (entries) =>
      !entries.some(
        (entry) =>
          entry.type === "assistant" &&
          (entry.content ?? []).some(
            (part) => part.type === "text" && part.text === "A25 cancelled done"
          )
      )
  )
  assert.equal(requestCount("A25_CANCELLED"), 1, "cancelled turn repeats no call")
  assert.equal((await userMessages(sessionID, "A25_CANCELLED")).length, 1)
  assert.equal((await toolsNamed(sessionID, "question")).length, 0)
  assert.equal(
    (await fixture.api("/session/" + sessionID + "/form")).data.filter(
      (form) => form.state?.status === "pending"
    ).length,
    0
  )

  phase = "child"
  const stepChildren = (await toolsNamed(sessionID, "subagent")).length
  await fixture.api("/session/" + sessionID + "/prompt", { text: "A25_CHILD" })
  await fixture.wait(() => childStarted.has("A25_CHILD_WORK"))
  assert.equal((await toolsNamed(sessionID, "subagent")).length, stepChildren + 1, "one child call")
  assert.equal(requestCount("A25_CHILD"), 2, "active child adds no duplicate turn")
  assert.equal(
    (await fixture.api("/session/" + sessionID + "/form")).data.filter(
      (form) => form.state?.status === "pending"
    ).length,
    0
  )
  const childSession = (await fixture.api("/session")).data.find(
    (entry) => entry.parentID === sessionID
  )
  assert.ok(childSession, "active child session")
  releaseChild()
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  await waitContext(sessionID, (entries) =>
    entries.some(
      (entry) =>
        entry.type === "synthetic" &&
        entry.metadata?.source === "subagent" &&
        /A25 child report/.test(entry.text ?? "")
    )
  )
  assert.equal((await toolsNamed(sessionID, "subagent")).length, stepChildren + 1, "child work is not duplicated")
  const reports = (await contextOf(sessionID)).filter(
    (entry) =>
      entry.type === "synthetic" &&
      entry.metadata?.source === "subagent" &&
      /A25 child report/.test(entry.text ?? "")
  )
  assert.equal(reports.length, 1, JSON.stringify(reports))
  assert.equal((await toolsNamed(sessionID, "question")).length, 0)
  assert.match(fs.readFileSync(planFile, "utf8"), /- a25 \[not checked\]/)
})


test("parallel Explore readers finish real search before the exact root edit", async (t) => {
  const launched = new Set()
  const started = new Set()
  let resolveReviewStarted
  const reviewStarted = new Promise((resolve) => (resolveReviewStarted = resolve))
  let releaseReview
  const reviewGate = new Promise((resolve) => (releaseReview = resolve))
  let rootSessionID = null
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const childRequest = requests.at(-1)?.fixtureSessionID !== rootSessionID
      if (childRequest) {
        if (serialized.includes("PARALLEL_SEARCH")) {
          if (!launched.has("PARALLEL_SEARCH_SHELL")) {
            await reviewStarted
            launched.add("PARALLEL_SEARCH_SHELL")
            return callEvent(input.model, "shell", { command: "touch parallel-shell-sentinel" })
          }
          if (!launched.has("PARALLEL_SEARCH_CALL")) {
            launched.add("PARALLEL_SEARCH_CALL")
            return callEvent(input.model, "grep", { pattern: "export const value", path: "app.js" })
          }
          return textEvent(input.model, "PARALLEL_SEARCH_DONE")
        }
        if (serialized.includes("PARALLEL_REVIEW")) {
          started.add("PARALLEL_REVIEW")
          resolveReviewStarted()
          await reviewGate
          return textEvent(input.model, "PARALLEL_REVIEW_DONE")
        }
        return textEvent(input.model, "PARALLEL_IDLE_CHILD")
      }
      if (!serialized.includes("PARALLEL_START")) return textEvent(input.model, "OK")
      if (!launched.has("PARALLEL_SEARCH_LAUNCH")) {
        launched.add("PARALLEL_SEARCH_LAUNCH")
        return callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "explore",
          description: "Parallel source search",
          prompt: "PARALLEL_SEARCH"
        })
      }
      if (!launched.has("PARALLEL_REVIEW_LAUNCH")) {
        launched.add("PARALLEL_REVIEW_LAUNCH")
        return callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "explore",
          description: "Parallel primary review",
          prompt: "PARALLEL_REVIEW"
        })
      }
      if (!launched.has("PARALLEL_EDIT") && /PARALLEL_SEARCH_DONE/.test(serialized)) {
        launched.add("PARALLEL_EDIT")
        return callEvent(input.model, "edit", {
          path: "app.js",
          oldString: "export const value = 1",
          newString: "export const value = 2"
        })
      }
      return textEvent(input.model, "PARALLEL_WAIT")
    }
  })
  t.after(async () => {
    releaseReview()
    await fixture.api("/experimental/session/" + rootSessionID + "/wait", {}).catch(() => undefined)
  })
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const toolsNamed = async (sessionID, name) =>
    (await contextOf(sessionID)).flatMap((entry) =>
      entry.type === "assistant"
        ? (entry.content ?? []).filter((part) => part.type === "tool" && part.name === name)
        : []
    )
  const textOf = (tool) => (tool.state?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
  const waitContext = async (sessionID, predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout
    while (!(await predicate(await contextOf(sessionID))) && Date.now() < deadline)
      await setTimeout(25)
    assert.ok(await predicate(await contextOf(sessionID)), fixture.log())
  }
  fs.writeFileSync(path.join(fixture.directory, "app.js"), "export const value = 1\n")
  const sessionID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "executor" },
    title: "Parallel readers",
    location: { directory: fixture.directory }
  })).data.id
  rootSessionID = sessionID

  await fixture.api("/session/" + sessionID + "/prompt", { text: "PARALLEL_START" })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  await waitContext(sessionID, (entries) =>
    entries.some(
      (entry) =>
        entry.type === "assistant" &&
        (entry.content ?? []).some(
          (part) => part.type === "tool" && part.name === "edit" && part.state?.status === "completed"
        )
    )
  )
  assert.equal(
    fs.readFileSync(path.join(fixture.directory, "app.js"), "utf8"),
    "export const value = 2\n"
  )

  const childRequests = fixture.requests.filter(
    (value) => value.fixtureSessionID && value.fixtureSessionID !== sessionID
  )
  const searchRequest = childRequests.find((value) => JSON.stringify(value).includes("PARALLEL_SEARCH"))
  const reviewRequest = childRequests.find((value) => JSON.stringify(value).includes("PARALLEL_REVIEW"))
  assert.ok(searchRequest?.fixtureSessionID, "search child request")
  assert.ok(reviewRequest?.fixtureSessionID, "review child request")
  assert.notEqual(searchRequest.fixtureSessionID, reviewRequest.fixtureSessionID)
  const searchTools = (searchRequest.tools ?? []).map((tool) => tool.name ?? tool.function?.name)
  t.diagnostic("Explore child tools: " + searchTools.join(","))
  for (const name of ["edit", "write", "patch", "subagent"]) {
    assert.equal(searchTools.includes(name), false, name + " is not advertised to the sourced child")
  }
  const searches = await toolsNamed(searchRequest.fixtureSessionID, "grep")
  assert.equal(searches.filter((tool) => tool.state?.status === "completed").length, 1)
  assert.match(textOf(searches[0]), /export const value = 1/)
  const deniedShell = (await toolsNamed(searchRequest.fixtureSessionID, "shell"))[0]
  assert.equal(deniedShell?.state?.status, "error", JSON.stringify(deniedShell?.state))
  assert.match(deniedShell.state?.error?.message ?? "", /read-only|reader/i)
  assert.equal(fs.existsSync(path.join(fixture.directory, "parallel-shell-sentinel")), false)
  const reviews = await toolsNamed(reviewRequest.fixtureSessionID, "grep")
  assert.equal(reviews.length, 0)
  assert.doesNotMatch(JSON.stringify(await contextOf(reviewRequest.fixtureSessionID)), /PARALLEL_REVIEW_DONE/)
  assert.equal(started.has("PARALLEL_REVIEW"), true)
  const subagents = await toolsNamed(sessionID, "subagent")
  assert.equal(subagents.length, 2)
  assert.doesNotMatch(JSON.stringify(await contextOf(sessionID)), /PARALLEL_REVIEW_DONE/)
})

test("orchestrator plans and delegates but never writes source, even after compaction", async (t) => {
  const launched = new Set()
  const roots = new Set()
  const compactionSummary = [
    "## Objective",
    "- Keep the orchestrator profile read-only through compaction.",
    "## Requirements",
    "- (none)",
    "## Decisions",
    "- (none)",
    "## Work State",
    "### Completed",
    "- (none)",
    "### Active",
    "- Continue the delegated change.",
    "### Blocked",
    "- (none)",
    "## Next Move",
    "1. (none)",
    "## Relevant Files",
    "- (none)",
    "## Important Context",
    "- (none)"
  ].join("\n")
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    prepare: (configDirectory) => {
      fs.mkdirSync(path.join(configDirectory, "agents"), { recursive: true })
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../../opencode/agent/orchestrator.md"),
        path.join(configDirectory, "agents/orchestrator.md")
      )
    },
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      if (serialized.includes("You MUST use this format for your response"))
        return textEvent(input.model, compactionSummary)
      const step = (key, ready, build) => {
        if (!ready || launched.has(key)) return null
        launched.add(key)
        return build()
      }
      const done = /P2_READ_DONE/.test(serialized)
      const sessionID = requests.at(-1)?.fixtureSessionID
      if (!roots.has(sessionID)) {
        if (serialized.includes("P2_ORCH_READ")) {
          return step("P2_ORCH_READ_CALL", true, () =>
            callEvent(input.model, "grep", {
              pattern: "export const",
              path: "orchestrator-app.js"
            })
          ) ?? textEvent(input.model, "P2_READ_DONE")
        }
        if (serialized.includes("P2_WRITE")) {
          return step("P2_WRITE_CALL", true, () =>
            callEvent(input.model, "write", {
              path: "delegated.js",
              content: "export const delegated = 1\n"
            })
          ) ?? textEvent(input.model, "P2_WRITE_DONE")
        }
        return textEvent(input.model, "P2_CHILD_IDLE")
      }
      if (serialized.includes("P2_ORCH_AFTER")) {
        return step("P2_AFTER_EDIT", true, () =>
          callEvent(input.model, "edit", {
            path: "orchestrator-app.js",
            oldString: "export const value = 1",
            newString: "export const value = 3"
          })
        ) ?? textEvent(input.model, "P2_AFTER_DONE")
      }
      if (serialized.includes("P2_ORCH_START")) {
        return step("P2_ORCH_READ", true, () =>
          callEvent(input.model, "subagent", {
            model: "fixture/executor#low",
            agent: "explore",
            description: "Orchestrator source read",
            prompt: "P2_ORCH_READ"
          })
        ) ?? step("P2_ORCH_EDIT", done, () =>
          callEvent(input.model, "edit", {
            path: "orchestrator-app.js",
            oldString: "export const value = 1",
            newString: "export const value = 2"
          })
        ) ?? step("P2_ORCH_WRITE", done, () =>
          callEvent(input.model, "subagent", {
            model: "fixture/executor#low",
            agent: "general",
            description: "Orchestrator delegated change",
            prompt: "P2_WRITE"
          })
        ) ?? textEvent(input.model, "P2_ORCH_DONE")
      }
      if (serialized.includes("P2_BUILD_AFTER")) {
        return step("P2_BUILD_AFTER_EDIT", true, () =>
          callEvent(input.model, "edit", {
            path: "build-app.js",
            oldString: "export const buildValue = 2",
            newString: "export const buildValue = 3"
          })
        ) ?? textEvent(input.model, "P2_BUILD_AFTER_DONE")
      }
      if (serialized.includes("P2_BUILD_START")) {
        return step("P2_BUILD_READ", true, () =>
          callEvent(input.model, "read", { path: "build-app.js" })
        ) ?? step("P2_BUILD_GREP", true, () =>
          callEvent(input.model, "grep", { pattern: "export const", path: "build-app.js" })
        ) ?? step("P2_BUILD_GLOB", true, () =>
          callEvent(input.model, "glob", { pattern: "build-app.js" })
        ) ?? step("P2_BUILD_EDIT", true, () =>
          callEvent(input.model, "edit", {
            path: "build-app.js",
            oldString: "export const buildValue = 1",
            newString: "export const buildValue = 2"
          })
        ) ?? textEvent(input.model, "P2_BUILD_DONE")
      }
      return textEvent(input.model, "OK")
    }
  })
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const toolsNamed = async (sessionID, name) =>
    (await contextOf(sessionID)).flatMap((entry) =>
      entry.type === "assistant"
        ? (entry.content ?? []).filter((part) => part.type === "tool" && part.name === name)
        : []
    )
  const offered = (sessionID) => {
    const request = fixture.requests
      .filter((value) => value.fixtureSessionID === sessionID && Array.isArray(value.tools))
      .at(-1)
    assert.ok(request, "tool request for " + sessionID)
    return request.tools.map((tool) => tool.function?.name ?? tool.name)
  }
  fs.writeFileSync(path.join(fixture.directory, "orchestrator-app.js"), "export const value = 1\n")
  fs.writeFileSync(path.join(fixture.directory, "build-app.js"), "export const buildValue = 1\n")

  const create = async (agent, title) => {
    const id = (await fixture.api("/session", {
      agent,
      model: { providerID: "fixture", id: "executor" },
      title,
      location: { directory: fixture.directory }
    })).data.id
    roots.add(id)
    return id
  }
  const prompt = async (sessionID, text) => {
    await fixture.api("/session/" + sessionID + "/prompt", { text })
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  }
  const waitFor = async (predicate, timeout = 30000) => {
    const deadline = Date.now() + timeout
    while (!(await predicate()) && Date.now() < deadline) await setTimeout(25)
    assert.ok(await predicate(), fixture.log())
  }

  const buildID = await create("build", "Build direct write")
  await prompt(buildID, "P2_BUILD_START")
  await waitFor(async () =>
    (await toolsNamed(buildID, "edit")).some((tool) => tool.state?.status === "completed")
  )
  assert.equal(
    fs.readFileSync(path.join(fixture.directory, "build-app.js"), "utf8"),
    "export const buildValue = 2\n"
  )
  const buildEdit = (await toolsNamed(buildID, "edit"))[0]
  assert.equal(buildEdit?.state?.status, "completed", JSON.stringify(buildEdit?.state))
  for (const name of ["read", "grep", "glob"])
    assert.equal((await toolsNamed(buildID, name))[0]?.state?.status, "completed", name)
  assert.equal((await fixture.api(`/session?parentID=${buildID}`)).data.length, 0)

  await fixture.api(`/session/${buildID}/compact`, {})
  await fixture.api(`/experimental/session/${buildID}/wait`, {})
  assert.ok((await contextOf(buildID)).some(entry => entry.type === "compaction"))
  await prompt(buildID, "P2_BUILD_AFTER")
  assert.equal((await fixture.api(`/session/${buildID}`)).data.agent, "build")
  assert.equal(fs.readFileSync(path.join(fixture.directory, "build-app.js"), "utf8"), "export const buildValue = 3\n")
  assert.equal((await fixture.api(`/session?parentID=${buildID}`)).data.length, 0)

  const orchestratorID = await create("orchestrator", "Orchestrator read-only")
  const session = (await fixture.api("/session/" + orchestratorID)).data
  assert.equal(session.agent, "orchestrator")
  await prompt(orchestratorID, "P2_ORCH_START")
  await waitFor(async () => {
    const subagents = await toolsNamed(orchestratorID, "subagent")
    return (
      subagents.filter((tool) => tool.state?.status === "completed").length >= 2 &&
      fs.existsSync(path.join(fixture.directory, "delegated.js"))
    )
  })
  assert.equal(
    fs.readFileSync(path.join(fixture.directory, "orchestrator-app.js"), "utf8"),
    "export const value = 1\n"
  )
  const deniedEdit = (await toolsNamed(orchestratorID, "edit"))[0]
  assert.ok(deniedEdit, "the orchestrator edit attempt is recorded")
  assert.equal(deniedEdit.state?.status, "error", JSON.stringify(deniedEdit.state))
  assert.match(deniedEdit.state?.error?.message ?? "", /permission|denied|orchestrator/i)
  assert.equal(
    (await toolsNamed(orchestratorID, "subagent")).filter(
      (tool) => tool.state?.status === "completed"
    ).length,
    2,
    "read and delegated writer launches complete"
  )
  assert.equal(
    fs.readFileSync(path.join(fixture.directory, "delegated.js"), "utf8"),
    "export const delegated = 1\n"
  )
  const beforeCompaction = offered(orchestratorID)
  for (const name of ["edit", "write", "patch", "shell"])
    assert.equal(beforeCompaction.includes(name), false, name + " is not offered to the orchestrator")

  await fixture.api("/session/" + orchestratorID + "/compact", {})
  await fixture.wait(() =>
    fixture.requests.some((value) =>
      value.fixtureSessionID === orchestratorID &&
      JSON.stringify(value).includes("You MUST use this format for your response")
    )
  )
  await fixture.api("/experimental/session/" + orchestratorID + "/wait", {})
  await prompt(orchestratorID, "P2_ORCH_AFTER")
  await waitFor(async () =>
    (await toolsNamed(orchestratorID, "edit")).some((tool) =>
      JSON.stringify(tool.state?.input ?? {}).includes("export const value = 3")
    )
  )
  assert.equal(
    (await fixture.api("/session/" + orchestratorID)).data.agent,
    "orchestrator"
  )
  assert.equal(
    fs.readFileSync(path.join(fixture.directory, "orchestrator-app.js"), "utf8"),
    "export const value = 1\n"
  )
  assert.ok(
    (await toolsNamed(orchestratorID, "edit")).every((tool) => tool.state?.status === "error"),
    "no orchestrator edit succeeds after compaction"
  )
  for (const name of ["edit", "write", "patch", "shell"])
    assert.equal(offered(orchestratorID).includes(name), false, name + " stays unavailable after compaction")
  t.diagnostic("P2 orchestrator writes denied; delegated source and Build direct write kept")
})

test("native writer stops repeated automation listings before execution", async (t) => {
  const launched = new Set()
  const childTurns = new Map()
  const children = new Map()
  const sameWrapper = [
    "const out = []",
    "for (let i = 0; i < 2; i++) {",
    "  try { out.push({ ok: await tools.automation.list({}) }) }",
    "  catch (error) { out.push({ error: String((error && error.message) || error) }) }",
    "}",
    "return out"
  ].join("\n")
  const listOnce = "return await tools.automation.list({})"
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: "fixture/model",
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: (input, requests) => {
      const serialized = JSON.stringify(input)
      if (input.model === "executor") {
        const session = requests.at(-1).fixtureSessionID
        const marker = serialized.includes("A29_FRESH")
          ? "A29_FRESH"
          : serialized.includes("A29_SAME")
            ? "A29_SAME"
            : null
        children.set(marker, session)
        const turn = childTurns.get(session) ?? 0
        childTurns.set(session, turn + 1)
        if (marker === "A29_FRESH")
          return turn === 0
            ? callEvent(input.model, "execute", { code: listOnce })
            : textEvent(input.model, "A29 fresh report")
        if (marker === "A29_SAME") {
          if (turn === 0) return callEvent(input.model, "execute", { code: sameWrapper })
          if (turn === 1) return callEvent(input.model, "execute", { code: listOnce })
          if (turn === 2) return callEvent(input.model, "execute", { code: listOnce })
          if (turn === 3) return callEvent(input.model, "read", { path: "a29-journal.txt" })
          return textEvent(input.model, "A29 report")
        }
      }
      const launch = (token) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: token,
          prompt: token + "_WORK"
        })
      }
      return launch("A29_SAME") ?? launch("A29_FRESH") ?? textEvent(input.model, "idle")
    }
  })
  const directory = fixture.directory
  fs.writeFileSync(path.join(directory, "a29-journal.txt"), "A29_JOURNAL_BODY\n")
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const toolsNamed = async (sessionID, name) =>
    (await contextOf(sessionID)).flatMap((entry) =>
      entry.type === "assistant"
        ? (entry.content ?? []).filter((part) => part.type === "tool" && part.name === name)
        : []
    )
  const textOf = (tool) => (tool.state?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
  const waitTurns = async (sessionID, count) => {
    const deadline = Date.now() + 30000
    while ((childTurns.get(sessionID) ?? 0) < count && Date.now() < deadline)
      await setTimeout(25)
    assert.ok((childTurns.get(sessionID) ?? 0) >= count, fixture.log())
  }

  const parent = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A29 automation listings",
    location: { directory }
  })).data.id
  const prompt = async (text) => {
    await fixture.api("/session/" + parent + "/prompt", { text })
    await fixture.api("/experimental/session/" + parent + "/wait", {})
  }

  await prompt("A29_SAME")
  await fixture.wait(() => children.has("A29_SAME"))
  const same = children.get("A29_SAME")
  await waitTurns(same, 5)
  const executes = await toolsNamed(same, "execute")
  assert.equal(executes.length, 3, JSON.stringify(executes.map((tool) => tool.state?.status)))
  const sameResults = JSON.parse(textOf(executes[0]))
  assert.equal(sameResults.length, 2)
  assert.ok(sameResults[0].ok, "first listing executes")
  assert.ok(sameResults[1].error, "second listing is refused")
  const executedCall = /already ran as tool call (call_[A-Za-z0-9]+)/.exec(sameResults[1].error)
  assert.ok(executedCall, sameResults[1].error)
  for (const wrapper of executes.slice(1)) {
    assert.equal(wrapper.state?.status, "completed")
    assert.match(
      textOf(wrapper),
      new RegExp("Harness repeat guard: this exact automation_list call already ran as tool call " + executedCall[1]),
      "a later wrapper is refused before execution"
    )
  }
  const read = (await toolsNamed(same, "read")).find((tool) => tool.state?.status === "completed")
  assert.ok(read, "journal read is not blocked")
  assert.match(textOf(read), /A29_JOURNAL_BODY/)

  await prompt("A29_FRESH")
  await fixture.wait(() => children.has("A29_FRESH"))
  const fresh = children.get("A29_FRESH")
  await waitTurns(fresh, 2)
  const freshExecutes = await toolsNamed(fresh, "execute")
  assert.equal(freshExecutes.length, 1)
  assert.equal(freshExecutes[0].state?.status, "completed")
  assert.ok(JSON.parse(textOf(freshExecutes[0])).automations, "a single listing in a new turn is allowed")
})


test("native readers overlap with a single writer outside a plan", async (t) => {
  const timeline = new Map()
  const turns = new Map()
  const gates = new Map()
  const releases = new Map()
  for (const token of ["A21_C_READ1", "A21_C_READ2", "A21_C_READ3", "A21_C_WRITE1"]) {
    let release
    gates.set(token, new Promise((resolve) => { release = resolve }))
    releases.set(token, release)
  }
  t.after(() => { for (const release of releases.values()) release() })
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      if (input.model === "executor") {
        const token = [
          "A21_READ1", "A21_READ2", "A21_WRITE1", "A21_WRITE2",
          "A21_C_READ1", "A21_C_READ2", "A21_C_WRITE1", "A21_C_WRITE2", "A21_C_READ3"
        ].find((value) => serialized.includes(value))
        if (!token) return textEvent(input.model, "child")
        timeline.set(token, { start: Date.now() })
        if (gates.has(token)) {
          await gates.get(token)
          timeline.get(token).end = Date.now()
          return textEvent(input.model, token + " report")
        }
        await setTimeout(token === "A21_READ1" ? 4000 : 500)
        timeline.get(token).end = Date.now()
        return textEvent(input.model, token + " report")
      }
      const sessionID = requests[requests.length - 1].fixtureSessionID
      const turn = turns.get(sessionID) ?? 0
      turns.set(sessionID, turn + 1)
      const launch = (agent, description, prompt) =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent,
          description,
          prompt
        })
      if (serialized.includes("A21_WRITERS")) {
        if (turn === 0) return launch("general", "Write one", "A21_WRITE1")
        if (turn === 1) return launch("general", "Write two", "A21_WRITE2")
        return textEvent(input.model, "OK")
      }
      if (serialized.includes("A21_COMBO")) {
        if (turn === 0) return launch("explore", "Read one", "A21_C_READ1")
        if (turn === 1) return launch("general", "Write one", "A21_C_WRITE1")
        if (turn === 2) return launch("general", "Write two", "A21_C_WRITE2")
        if (turn === 3) return launch("explore", "Read two", "A21_C_READ2")
        if (turn === 4) return launch("explore", "Read three", "A21_C_READ3")
        return textEvent(input.model, "A21 combo complete")
      }
      if (turn === 0) return launch("explore", "Read one", "A21_READ1")
      if (turn === 1) return launch("explore", "Read two", "A21_READ2")
      return textEvent(input.model, "readers launched")
    }
  })
  const create = async (title) => (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title,
    location: { directory: fixture.directory }
  })).data.id
  const contextOf = async (sessionID) =>
    JSON.stringify((await fixture.api("/session/" + sessionID + "/context")).data)
  const prompt = async (sessionID, text) => {
    await fixture.api("/session/" + sessionID + "/prompt", { text })
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  }

  const readers = await create("A21 readers")
  await prompt(readers, "A21_READERS")
  await fixture.wait(() => timeline.has("A21_READ1") && timeline.has("A21_READ2"), 20000)
  await fixture.wait(() => timeline.get("A21_READ1")?.end, 20000)
  const first = timeline.get("A21_READ1")
  const second = timeline.get("A21_READ2")
  t.diagnostic("A21 readers " + JSON.stringify({ first, second }))
  assert.ok(second.start < first.end)
  assert.ok(second.start > first.start)

  const writers = await create("A21 writers")
  await prompt(writers, "A21_WRITERS")
  await fixture.wait(() => timeline.has("A21_WRITE1") && timeline.get("A21_WRITE1")?.end, 20000)
  assert.equal(
    fixture.requests.some(
      (value) => value.model === "executor" && JSON.stringify(value).includes("A21_WRITE2")
    ),
    false
  )
  const writersContext = await contextOf(writers)
  const tail = writersContext.slice(writersContext.lastIndexOf('"A21_WRITERS"'))
  assert.match(tail, /writer|Wait for/i)

  const combo = await create("A21 combo")
  const comboStarted = Date.now()
  await prompt(combo, "A21_COMBO")
  await fixture.wait(
    () =>
      ["A21_C_READ1", "A21_C_READ2", "A21_C_READ3", "A21_C_WRITE1"].every(
        (token) => timeline.get(token)?.start
      ),
    20000
  )
  const comboContext = (await fixture.api("/session/" + combo + "/context")).data
  const comboParts = comboContext
    .filter((entry) => entry.type === "assistant")
    .flatMap((entry) => entry.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "subagent")
  const accepted = []
  for (const { token, role } of [
    { token: "A21_C_READ1", role: "explore" },
    { token: "A21_C_READ2", role: "explore" },
    { token: "A21_C_READ3", role: "explore" },
    { token: "A21_C_WRITE1", role: "general" }
  ]) {
    const child = fixture.requests.find(
      (value) =>
        value.model === "executor" &&
        value.fixtureSessionID &&
        JSON.stringify(value).includes(token)
    )
    assert.ok(child, "child request " + token)
    assert.match(child.fixtureSessionID, /^ses_/)
    assert.equal(
      (await fixture.api("/session/" + child.fixtureSessionID)).data.agent,
      role
    )
    accepted.push({ token, role, sessionID: child.fixtureSessionID })
  }
  assert.equal(new Set(accepted.map(({ sessionID }) => sessionID)).size, 4)
  assert.equal(new Set(accepted.map(({ role }) => role)).size, 2)
  const activeBeforeRelease = accepted.map(({ token }) => ({
    token,
    start: timeline.get(token)?.start,
    end: timeline.get(token)?.end
  }))
  t.diagnostic("A21 combo active " + JSON.stringify(activeBeforeRelease))
  assert.ok(
    activeBeforeRelease.every(({ start, end }) => start > comboStarted && end === undefined)
  )
  assert.ok(timeline.get("A21_C_READ1").start < timeline.get("A21_C_READ2").start)
  assert.ok(timeline.get("A21_C_READ2").start < timeline.get("A21_C_READ3").start)

  const failed = comboParts.filter((part) => part.state?.status === "error")
  assert.equal(failed.length, 1, JSON.stringify(failed.map((part) => part.state?.error)))
  const failedText = JSON.stringify(failed.map((part) => part.state?.error ?? {}))
  assert.match(failedText, /writer is already active/i)
  assert.doesNotMatch(failedText, /parallel subagent limit/i)
  assert.equal(
    fixture.requests.some(
      (value) =>
        value.model === "executor" && JSON.stringify(value).includes("A21_C_WRITE2")
    ),
    false
  )

  for (const release of releases.values()) release()
  const reportsDeadline = Date.now() + 20000
  const reports = async () => {
    const content = (await fixture.api("/session/" + combo + "/context")).data
    return accepted.map(({ token, sessionID }) => ({
      token,
      entries: content.filter(
        (entry) =>
          entry.type === "synthetic" &&
          entry.metadata?.source === "subagent" &&
          entry.metadata?.childID === sessionID &&
          !/state="running"/.test(entry.text ?? "")
      )
    }))
  }
  let delivered = await reports()
  while (
    delivered.some(({ entries }) => entries.length === 0) &&
    Date.now() < reportsDeadline
  ) {
    await setTimeout(50)
    delivered = await reports()
  }
  t.diagnostic(
    "A21 combo reports " +
      JSON.stringify(delivered.map(({ token, entries }) => ({ token, count: entries.length })))
  )
  for (const { token, entries } of delivered)
    assert.equal(entries.length, 1, token + " report duplicates")
})

test("brief and compaction preserve the latest user model selection", async (t) => {
  const switched = { providerID: "alternate", id: "alt-high", variant: "high" }
  const launched = new Set()
  const compactionSummary = [
    "## Objective",
    "- Keep the latest user model selection through planning and compaction.",
    "## Requirements",
    "- (none)",
    "## Decisions",
    "- (none)",
    "## Work State",
    "### Completed",
    "- (none)",
    "### Active",
    "- Continue the managed plan.",
    "### Blocked",
    "- (none)",
    "## Next Move",
    "1. (none)",
    "## Relevant Files",
    "- (none)",
    "## Important Context",
    "- (none)"
  ].join("\n")
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            other: {
              modelID: "other",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        },
        alternate: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            "alt-high": {
              modelID: "alt-high",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: (input) => {
      const serialized = JSON.stringify(input)
      if (serialized.includes("You MUST use this format for your response"))
        return textEvent(input.model, compactionSummary)
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      return once("A20_PLAN", () =>
        callEvent(input.model, "brief_transition", {
          stage: "plan",
          handoff: "A20 managed plan for model selection"
        })
      ) ?? once("A20_IMPLEMENT", () =>
        callEvent(input.model, "brief_transition", {
          stage: "implement",
          handoff: "A20 continue the saved plan"
        })
      ) ?? textEvent(input.model, "idle")
    }
  })
  const directory = fixture.directory
  const sessionID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A20 model selection",
    location: { directory }
  })).data.id
  const plansDirectory = path.join(directory, ".opencode/plans")
  const modelNow = async () => (await fixture.api("/session/" + sessionID)).data.model
  const selection = (model) => ({
    providerID: model?.providerID,
    id: model?.id,
    variant: model?.variant
  })
  const compactions = () =>
    fixture.requests.filter((value) =>
      JSON.stringify(value).includes("You MUST use this format for your response")
    ).length
  const waitIdle = () => fixture.api("/experimental/session/" + sessionID + "/wait", {})

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A20_PLAN" })
  await fixture.wait(
    () =>
      compactions() >= 1 &&
      fs.existsSync(plansDirectory) &&
      fs.readdirSync(plansDirectory).length === 1,
    30000
  )
  await waitIdle()
  const planFile = path.join(plansDirectory, fs.readdirSync(plansDirectory)[0])
  assert.equal((await modelNow()).providerID, "fixture")
  assert.equal((await modelNow()).id, "model")

  fs.appendFileSync(
    planFile,
    "\n## Acceptance criteria\n- a20 [not checked] Model selection survives | check: source a20-evidence.js:1\n"
  )
  await fixture.api("/session/" + sessionID + "/model", { model: switched })
  assert.deepEqual(selection(await modelNow()), switched)

  const implementTurn = await nativeTurn(fixture, sessionID, "A20_IMPLEMENT")
  const implementTool = nativeTool(implementTurn, "brief_transition")
  assert.equal(
    implementTool.state?.status,
    "completed",
    JSON.stringify(implementTool.state?.error ?? implementTool.state)
  )
  await fixture.wait(() => compactions() >= 2, 30000)
  await waitIdle()
  t.diagnostic("A20 after compaction: " + JSON.stringify(await modelNow()))
  assert.deepEqual(selection(await modelNow()), switched)

  const requestStart = fixture.requests.length
  const nextTurn = await nativeTurn(fixture, sessionID, "A20_NEXT")
  const nextRequest = fixture.requests
    .slice(requestStart)
    .find((value) => JSON.stringify(value).includes("A20_NEXT"))
  assert.ok(nextRequest, "next provider request after the switch")
  assert.equal(nextRequest.model, "alt-high")
  assert.equal(selection(await modelNow()).providerID, "alternate")
  const nextAssistant = [...nextTurn].reverse().find((entry) => entry.type === "assistant")
  assert.ok(nextAssistant, "assistant message for the next request")
  assert.deepEqual(selection(nextAssistant.model), switched)
})

test("native parent waits for its terminal child report before acceptance", async (t) => {
  const launched = new Set()
  const childReadFile = "a12-child-read.txt"
  let releaseChild
  let childEntered
  const childRelease = new Promise((resolve) => { releaseChild = resolve })
  const childActive = new Promise((resolve) => { childEntered = resolve })
  let childTurns = 0
  let planFile
  const planRow = "- a12 [not checked] A12 managed acceptance survives the delegated report | check: source a12-evidence.js:1"
  const compactionSummary = [
    "## Objective",
    "- Prove the A12 delegated report acceptance flow.",
    "## Requirements",
    "- (none)",
    "## Decisions",
    "- (none)",
    "## Work State",
    "### Completed",
    "- (none)",
    "### Active",
    "- Continue the managed plan.",
    "### Blocked",
    "- (none)",
    "## Next Move",
    "1. (none)",
    "## Relevant Files",
    "- (none)",
    "## Important Context",
    "- (none)"
  ].join("\n")
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: (input) => {
      const serialized = JSON.stringify(input)
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      if (serialized.includes("You MUST use this format for your response"))
        return textEvent(input.model, compactionSummary)
      if (input.model === "executor") {
        if (!serialized.includes("A12_CHILD")) return textEvent(input.model, "idle")
        if (childTurns++ === 0) {
          childEntered()
          return childRelease.then(() =>
            callEvent(input.model, "read", { path: childReadFile })
          )
        }
        return textEvent(input.model, "child report A12_REPORT_MARKER")
      }
      const complete = (token) => once(token, () =>
        callEvent(input.model, "execute", { code: 'return await tools.context_cache({"action":"complete"})' })
      )
      return once("A12_PLAN", () =>
        callEvent(input.model, "brief_transition", {
          stage: "plan",
          handoff: "A12 managed plan with a gated delegated report"
        })
      ) ?? once("A12_STAGE_ROW", () => {
        fs.writeFileSync(
          planFile,
          fs.readFileSync(planFile, "utf8") +
            "\n\n## Acceptance criteria\n" + planRow + "\n"
        )
        return textEvent(input.model, "A12 row staged")
      }) ?? once("A12_DELEGATE", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "explore",
          description: "Gated read-only research",
          prompt: "A12_CHILD"
        })
      ) ?? once("A12_BLOCKED_IMPLEMENT", () =>
        callEvent(input.model, "brief_transition", {
          stage: "implement",
          handoff: "A12 blocked implement"
        })
      ) ?? complete("A12_COMPLETE_BLOCKED") ?? once("A12_IMPLEMENT", () =>
        callEvent(input.model, "brief_transition", {
          stage: "implement",
          handoff: "A12 implement the managed plan"
        })
      ) ?? complete("A12_COMPLETE_OPEN") ?? once("A12_EVIDENCE", () => {
        fs.writeFileSync(
          planFile,
          fs.readFileSync(planFile, "utf8").replace(
            planRow,
            planRow.replace("[not checked]", "[closed]") +
              " | source: a12-evidence.js:1 => export const a12 = 1"
          )
        )
        return textEvent(input.model, "A12 evidence staged")
      }) ?? complete("A12_FINALIZE") ?? textEvent(input.model, "OK")
    }
  })
  const directory = fixture.directory
  fs.writeFileSync(path.join(directory, "a12-evidence.js"), "export const a12 = 1\n")
  fs.writeFileSync(
    path.join(directory, childReadFile),
    "A12_CHILD_UNIQUE_TOOL\nexport const a12read = 1\n"
  )
  const parentID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A12 acceptance",
    location: { directory }
  })).data.id
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const toolText = (tool) => (tool.state?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
  const waitFor = async (predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout
    while (!(await predicate()) && Date.now() < deadline) await setTimeout(25)
    assert.ok(await predicate(), fixture.log())
  }
  const plans = () => {
    const plansDirectory = path.join(directory, ".opencode", "plans")
    return fs.existsSync(plansDirectory)
      ? fs.readdirSync(plansDirectory).map((name) => path.join(plansDirectory, name))
      : []
  }
  const lifecycleEntries = () => {
    const root = path.join(directory, "state/harness/optimize/opencode")
    if (!fs.existsSync(root)) return []
    return fs.readdirSync(root).flatMap((name) => {
      const file = path.join(root, name, "lifecycle.ndjson")
      if (!fs.existsSync(file)) return []
      return fs.readFileSync(file, "utf8").trim().split("\n")
        .filter(Boolean).map((line) => JSON.parse(line))
    })
  }
  const serverLog = fixture.log()
  const eventPort = serverLog.match(/server listening on http:\/\/127\.0\.0\.1:(\d+)/)[1]
  const eventPassword = serverLog.match(/server password (\S+)/)[1]
  const eventAbort = new AbortController()
  const nativeEvents = []
  t.after(() => eventAbort.abort())
  const eventResponse = await fetch(
    "http://127.0.0.1:" + eventPort + "/api/event",
    {
      headers: {
        authorization: "Basic " +
          Buffer.from("opencode:" + eventPassword).toString("base64")
      },
      signal: eventAbort.signal
    }
  )
  const consumeEvents = (async () => {
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      for await (const chunk of eventResponse.body) {
        buffer += decoder.decode(chunk, { stream: true })
        let index
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          const line = block.split("\n").find((value) => value.startsWith("data: "))
          if (line) nativeEvents.push(JSON.parse(line.slice(6)))
        }
      }
    } catch (error) {
      if (error.name !== "AbortError") throw error
    }
  })()

  await fixture.api("/session/" + parentID + "/prompt", { text: "A12_PLAN" })
  await waitFor(() => plans().length === 1)
  planFile = plans()[0]
  await waitFor(() =>
    fixture.requests.some((value) =>
      JSON.stringify(value).includes("Harness automatic Handoff.")
    ), 20000
  )
  await fixture.api("/experimental/session/" + parentID + "/wait", {})
  assert.match(fs.readFileSync(planFile, "utf8"), /## Checkpoint/)

  const rowTurn = await nativeTurn(fixture, parentID, "A12_STAGE_ROW")
  assert.equal(
    rowTurn.some((entry) =>
      entry.type === "assistant" &&
      (entry.content ?? []).some((part) => part.type === "tool" && part.name === "write")
    ),
    false
  )
  const planningPlan = fs.readFileSync(planFile, "utf8")
  assert.match(planningPlan, /## Acceptance criteria/)
  assert.match(planningPlan, /a12 \[not checked\]/)

  const delegateTurn = await nativeTurn(fixture, parentID, "A12_DELEGATE")
  const delegated = nativeTool(delegateTurn, "subagent")
  assert.equal(
    delegated.state?.status,
    "completed",
    JSON.stringify(delegated.state)
  )
  const childID = delegated.state?.metadata?.sessionID
  assert.match(childID, /^ses_/)
  await childActive
  assert.match(delegated.state?.metadata?.status ?? "", /running/)

  const planBeforeTransition = fs.readFileSync(planFile, "utf8")
  const blockedTurn = await nativeTurn(fixture, parentID, "A12_BLOCKED_IMPLEMENT")
  const blockedBrief = nativeRefusal(
    blockedTurn,
    "brief_transition",
    /Wait for and reconcile the outstanding subagent reports/
  )
  assert.equal(fs.readFileSync(planFile, "utf8"), planBeforeTransition)
  const blockedCompleteTurn = await nativeTurn(fixture, parentID, "A12_COMPLETE_BLOCKED")
  const blockedComplete = nativeTool(blockedCompleteTurn, "execute")
  assert.match(
    toolText(blockedComplete),
    /Wait for and reconcile the outstanding subagent reports/
  )
  assert.equal(fs.readFileSync(planFile, "utf8"), planBeforeTransition)
  t.diagnostic("A12 blocked " + JSON.stringify({
    child: childID,
    brief: blockedBrief.state?.error?.message,
    complete: toolText(blockedComplete).split("\n")[0],
    planUnchanged: fs.readFileSync(planFile, "utf8") === planBeforeTransition
  }))

  const reportStart = fixture.requests.length
  releaseChild()
  const reportEntry = async () => (await contextOf(parentID)).find(
    (entry) => entry.type === "synthetic" &&
      entry.metadata?.source === "subagent" &&
      entry.metadata?.childID === childID &&
      !/state="running"/.test(entry.text ?? "")
  )
  await waitFor(async () => Boolean(await reportEntry()), 20000)
  const report = await reportEntry()
  assert.match(report.text, /child report A12_REPORT_MARKER/)
  assert.match(report.text, /^<background-result/)
  await waitFor(() =>
    fixture.requests.slice(reportStart).some((value) =>
      value.model === "model" &&
      JSON.stringify(value).includes("A12_REPORT_MARKER")
    ), 20000
  )
  const parentAfterReport = fixture.requests.slice(reportStart).filter(
    (value) => value.model === "model"
  )
  assert.equal(
    parentAfterReport.some((value) =>
      JSON.stringify(value).includes("A12_CHILD_UNIQUE_TOOL")
    ),
    false
  )
  const childRead = (await contextOf(childID))
    .flatMap((entry) => entry.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "read")
    .at(-1)
  assert.equal(childRead.state?.status, "completed")
  assert.equal(childRead.state?.input?.path, childReadFile)
  assert.match(toolText(childRead), /A12_CHILD_UNIQUE_TOOL/)
  t.diagnostic("A12 report " + JSON.stringify({
    child: report.metadata?.childID,
    report: /A12_REPORT_MARKER/.test(report.text),
    childRead: childRead.state?.status,
    parentRequests: parentAfterReport.length,
    parentSawChildTool: parentAfterReport.some((value) =>
      JSON.stringify(value).includes("A12_CHILD_UNIQUE_TOOL")
    )
  }))

  await waitFor(() => lifecycleEntries().some((entry) =>
    entry.sessionID === parentID && entry.stage === "compaction-ended"
  ), 20000)
  const compactionsBefore = lifecycleEntries().filter((entry) =>
    entry.sessionID === parentID && entry.stage === "compaction-ended"
  ).length
  const implementTurn = await nativeTurn(fixture, parentID, "A12_IMPLEMENT")
  const implement = nativeTool(implementTurn, "brief_transition")
  assert.equal(
    implement.state?.status,
    "completed",
    JSON.stringify(implement.state?.error ?? toolText(implement))
  )
  await waitFor(() =>
    fixture.requests.some((value) =>
      value.fixtureSessionID === parentID &&
      JSON.stringify(value).includes("Before editing, read the saved plan line by line")
    ), 20000
  )
  await waitFor(() => lifecycleEntries().filter((entry) =>
    entry.sessionID === parentID && entry.stage === "compaction-ended"
  ).length > compactionsBefore, 20000)
  const ended = lifecycleEntries().filter((entry) =>
    entry.sessionID === parentID && entry.stage === "compaction-ended"
  ).at(-1)
  assert.equal(
    ended.type,
    "session.compaction.ended",
    JSON.stringify(nativeEvents.filter((entry) =>
      entry.type.startsWith("session.compaction")
    ))
  )
  await waitFor(() => nativeEvents.some((entry) =>
    entry.type === "session.compaction.ended" &&
    entry.data?.sessionID === parentID
  ), 20000)

  const openTurn = await nativeTurn(fixture, parentID, "A12_COMPLETE_OPEN")
  const openComplete = nativeTool(openTurn, "execute")
  assert.match(toolText(openComplete), /Task acceptance is unfinished/)
  assert.match(toolText(openComplete), /a12/)

  const evidenceTurn = await nativeTurn(fixture, parentID, "A12_EVIDENCE")
  assert.equal(
    evidenceTurn.some((entry) =>
      entry.type === "assistant" &&
      (entry.content ?? []).some((part) => part.type === "tool" && part.name === "edit")
    ),
    false
  )
  assert.match(fs.readFileSync(planFile, "utf8"), /a12 \[closed\]/)
  assert.match(fs.readFileSync(planFile, "utf8"), /=> export const a12 = 1/)

  const finalTurn = await nativeTurn(fixture, parentID, "A12_FINALIZE")
  const finalComplete = nativeTool(finalTurn, "execute")
  assert.match(toolText(finalComplete), /Task acceptance completed for /)
  t.diagnostic("A12 acceptance " + JSON.stringify({
    compaction: ended.type,
    nativeCompaction: nativeEvents.some((entry) =>
      entry.type === "session.compaction.ended" &&
      entry.data?.sessionID === parentID
    ),
    open: toolText(openComplete).split("\n")[0],
    final: toolText(finalComplete).split("\n")[0]
  }))
  eventAbort.abort()
  await consumeEvents
})

test("root writes are refused without delegation while the planning phase stays read-only", async (t) => {
  const launched = new Set()
  const production = "production.js"
  const original = 'export const production = "original"\n'
  const patchText = "*** Begin Patch\n*** Update File: " + production +
    "\n@@\n-export const production = \"original\"\n+export const production = \"patched\"\n*** End Patch"
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            },
            "gpt-5.2": {
              modelID: "gpt-5.2",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        },
        other: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: (input) => {
      const serialized = JSON.stringify(input)
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      const edit = (token) => once(token, () =>
        callEvent(input.model, "edit", {
          path: production,
          oldString: "original",
          newString: token
        })
      )
      const write = (token) => once(token, () =>
        callEvent(input.model, "write", { path: production, content: token })
      )
      const patch = (token) => once(token, () =>
        callEvent(input.model, "patch", { patchText })
      )
      const plan = (token, handoff) => once(token, () =>
        callEvent(input.model, "execute", {
          code: 'return await tools.brief_transition({"stage":"plan","handoff":"' + handoff + '"})'
        })
      )
      return edit("A5_EDIT_FREE") ?? write("A5_WRITE_FREE") ?? patch("A5_PATCH_FREE") ??
        plan("A5_SETUP", "A5 controller plan") ??
        edit("A5_EDIT_MANAGED") ?? write("A5_WRITE_MANAGED") ?? patch("A5_PATCH_MANAGED") ??
        plan("A5_PATCHER_SETUP", "A5 patcher plan") ??
        plan("A5_PLANNER", "A5 exact planner") ??
        edit("A5_EDIT_PLANNING") ?? write("A5_WRITE_PLANNING") ??
        textEvent(input.model, "OK")
    }
  })
  fs.writeFileSync(path.join(fixture.directory, production), original)
  const create = async (providerID, id, title) => (await fixture.api("/session", {
    agent: "build",
    model: { providerID, id },
    title,
    location: { directory: fixture.directory }
  })).data.id
  const contextOf = async (sessionID) =>
    JSON.stringify((await fixture.api("/session/" + sessionID + "/context")).data)
  const offered = (sessionID) => {
    const request = fixture.requests.find((value) =>
      value.fixtureSessionID === sessionID && Array.isArray(value.tools) && value.tools.length
    )
    assert.ok(request, "tool request for " + sessionID)
    return request.tools.map((tool) => tool.function?.name ?? tool.name)
  }
  const turnOf = async (sessionID, text) => {
    const start = fixture.requests.length
    await fixture.api("/session/" + sessionID + "/prompt", { text })
    await fixture.wait(() =>
      fixture.requests.slice(start).some((value) => JSON.stringify(value).includes(text))
    )
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
    const context = await contextOf(sessionID)
    const tail = context.slice(context.lastIndexOf('"' + text + '"'))
    t.diagnostic("A5 " + text + ": " + tail.slice(0, 500))
    assert.doesNotMatch(tail, /unknown tool|tool not found|not found/i)
    return tail
  }
  const contentOf = () =>
    fs.readFileSync(path.join(fixture.directory, production), "utf8")
  const editContent = (token) => 'export const production = "' + token + '"\n'
  const nativeEdit = async (sessionID, text, expected) => {
    await turnOf(sessionID, text)
    assert.equal(contentOf(), expected)
  }
  const planningRefusal = async (sessionID, text, expected) => {
    const tail = await turnOf(sessionID, text)
    assert.match(
      tail,
      /Root Build cannot write|Planning phase keeps production files read-only/
    )
    assert.equal(contentOf(), expected)
  }

  const editor = await create("other", "executor", "A5 controller")
  await planningRefusal(editor, "A5_EDIT_FREE", original)
  const editorTools = offered(editor)
  t.diagnostic("A5 editor tools: " + editorTools.join(","))
  assert.ok(editorTools.includes("edit"), editorTools.join(","))
  assert.ok(editorTools.includes("write"), editorTools.join(","))
  assert.equal(editorTools.includes("patch"), false, editorTools.join(","))
  await planningRefusal(editor, "A5_WRITE_FREE", original)

  const editorPlan = fixture.requests.length
  await fixture.api("/session/" + editor + "/prompt", { text: "A5_SETUP" })
  await fixture.wait(() => {
    const plans = path.join(fixture.directory, ".opencode", "plans")
    return fs.existsSync(plans) && fs.readdirSync(plans).length > 0
  })
  await fixture.wait(
    () => fixture.requests.slice(editorPlan).some((value) => JSON.stringify(value).includes("Harness automatic Handoff.")),
    15000
  )
  await fixture.api("/experimental/session/" + editor + "/wait", {})
  await planningRefusal(editor, "A5_EDIT_MANAGED", original)
  await planningRefusal(editor, "A5_WRITE_MANAGED", original)

  fs.writeFileSync(path.join(fixture.directory, production), original)
  const patcher = await create("fixture", "gpt-5.2", "A5 patcher")
  await planningRefusal(patcher, "A5_PATCH_FREE", original)
  const patcherTools = offered(patcher)
  t.diagnostic("A5 patcher tools: " + patcherTools.join(","))
  assert.ok(patcherTools.includes("patch"), patcherTools.join(","))

  const patcherPlan = fixture.requests.length
  await fixture.api("/session/" + patcher + "/prompt", { text: "A5_PATCHER_SETUP" })
  await fixture.wait(() => {
    const plans = path.join(fixture.directory, ".opencode", "plans")
    return fs.existsSync(plans) && fs.readdirSync(plans).length > 1
  })
  await fixture.wait(
    () => fixture.requests.slice(patcherPlan).some((value) => JSON.stringify(value).includes("Harness automatic Handoff.")),
    15000
  )
  await fixture.api("/experimental/session/" + patcher + "/wait", {})
  await planningRefusal(patcher, "A5_PATCH_MANAGED", original)

  fs.writeFileSync(path.join(fixture.directory, production), original)
  const planner = await create("fixture", "executor", "A5 exact planner")
  const plannerStage = fixture.requests.length
  await fixture.api("/session/" + planner + "/prompt", { text: "A5_PLANNER" })
  await fixture.wait(() => {
    const plans = path.join(fixture.directory, ".opencode", "plans")
    return fs.existsSync(plans) && fs.readdirSync(plans).length > 2
  })
  await fixture.wait(
    () => fixture.requests.slice(plannerStage).some((value) => JSON.stringify(value).includes("Harness automatic Handoff.")),
    15000
  )
  await fixture.api("/experimental/session/" + planner + "/wait", {})
  const plannerTools = offered(planner)
  t.diagnostic("A5 planner tools: " + plannerTools.join(","))
  assert.ok(plannerTools.includes("edit"), plannerTools.join(","))
  assert.ok(plannerTools.includes("write"), plannerTools.join(","))
  assert.equal(plannerTools.includes("patch"), false, plannerTools.join(","))
  await planningRefusal(planner, "A5_EDIT_PLANNING", original)
  await planningRefusal(planner, "A5_WRITE_PLANNING", original)
})

test("controller root keeps the native build surface with restricted Code Mode", async (t) => {
  const launched = new Set()
  const writeCode = (path) =>
    'return await tools.tokensave.tokensave_str_replace({"path": "' + path +
    '", "old_str": "a", "new_str": "b"})'
  let mcp
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => {
      mcp = fixtureMcp(directory)
      return {
        model: reference,
        providers: {
          fixture: {
            package: "@ai-sdk/openai",
            settings: { baseURL, apiKey: "fixture-key" },
            models: {
              model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
              executor: {
                modelID: "executor",
                capabilities: { tools: true },
                limit: { context: 1000000, output: 1000 }
              }
            }
          }
        },
        mcp: { servers: mcp.servers }
      }
    },
    handler: (input) => {
      const serialized = JSON.stringify(input)
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      return once("A6_SHELL", () =>
        callEvent(input.model, "shell", { command: "touch shell-marker" })
      ) ?? once("A6_CODE", () =>
        callEvent(input.model, "execute", { code: "const value = 1 + 2\nreturn value" })
      ) ?? once("A6_UNKNOWN", () =>
        callEvent(input.model, "execute", {
          code: 'return await tools.tokensave.tokensave_missing({"file": "indexed.md"})'
        })
      ) ?? once("A6_WRITE", () =>
        callEvent(input.model, "execute", { code: writeCode("mcp-written.js") })
      ) ?? once("A6_WRITE2", () =>
        callEvent(input.model, "execute", { code: writeCode("mcp-written-2.js") })
      ) ?? textEvent(input.model, "OK")
    }
  })
  fs.writeFileSync(path.join(fixture.directory, "indexed.md"), "A6 indexed fixture\n")
  const create = async (id, title) => (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id },
    title,
    location: { directory: fixture.directory }
  })).data.id
  const controller = await create("model", "A6 surface")
  await nativeTurn(fixture, controller, "A6_OBSERVE")
  await fixture.wait(() => {
    try {
      return mcp.catalog().length > 0
    } catch {
      return false
    }
  })
  const request = fixture.requests.find(
    (value) => value.model === "model" && Array.isArray(value.tools)
  )
  assert.ok(request)
  const names = request.tools.map((tool) => tool.function?.name ?? tool.name)
  t.diagnostic("A6 controller tools: " + names.join(","))
  assert.ok(names.includes("read"), names.join(","))
  assert.ok(names.includes("execute"), names.join(","))
  assert.ok(names.includes("question"), names.join(","))
  assert.ok(names.includes("shell"), names.join(","))
  assert.ok(names.includes("edit"), names.join(","))
  assert.ok(names.includes("write"), names.join(","))
  assert.equal(names.includes("tokensave_tokensave_str_replace"), false, names.join(","))

  nativeRefusal(
    await nativeTurn(fixture, controller, "A6_SHELL"),
    "shell",
    /Root Build cannot call shell/
  )
  assert.equal(fs.existsSync(path.join(fixture.directory, "shell-marker")), false)

  nativeRefusal(
    await nativeTurn(fixture, controller, "A6_CODE"),
    "execute",
    /Root Build Code Mode permits only one exact literal/
  )
  nativeRefusal(
    await nativeTurn(fixture, controller, "A6_UNKNOWN"),
    "execute",
    /Root Build Code Mode cannot call/
  )
  nativeRefusal(
    await nativeTurn(fixture, controller, "A6_WRITE"),
    "execute",
    /Root Build Code Mode cannot call/
  )
  nativeRefusal(
    await nativeTurn(fixture, controller, "A6_WRITE2"),
    "execute",
    /Root Build Code Mode cannot call/
  )
  assert.equal(mcp.state().calls.tokensave_str_replace ?? 0, 0)
  assert.equal(fs.existsSync(path.join(fixture.directory, "mcp-written.txt")), false)
})

test("controller root permits only literal search and control Code Mode", async (t) => {
  const launched = new Set()
  const writeCode =
    'return await tools.tokensave.tokensave_str_replace({"path": "a28-written.js", "old_str": "a", "new_str": "b"})'
  let mcp
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => {
      mcp = fixtureMcp(directory)
      return {
        model: reference,
        providers: {
          fixture: {
            package: "@ai-sdk/openai",
            settings: { baseURL, apiKey: "fixture-key" },
            models: {
              model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
              executor: {
                modelID: "executor",
                capabilities: { tools: true },
                limit: { context: 1000000, output: 1000 }
              }
            }
          }
        },
        mcp: { servers: mcp.servers }
      }
    },
    handler: (input) => {
      const serialized = JSON.stringify(input)
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      const execute = (token, code) => once(token, () => callEvent(input.model, "execute", { code }))
      return execute("A28_GIT", 'return search({"query": "git", "limit": 1})') ??
        execute("A28_DISCOVER", 'return search({"query": "tools.tokensave.tokensave_read"})') ??
        execute("A28_DISCOVER_PATH", 'return await search({"query": "tools.tokensave.tokensave_read"})') ??
        execute("A28_DISCOVER_LIMIT", 'return search({"query": "tools.tokensave.tokensave_status", "limit": 1})') ??
        execute("A28_DISCOVER_BARE", 'return search({"query": "tokensave_read", "limit": 1})') ??
        execute("A28_DISCOVER_WRITE", 'return search({"query": "tokensave_str_replace", "limit": 1})') ??
        execute("A28_DISCOVER_NAMESPACE", 'return search({"namespace": "tokensave", "query": "", "limit": 2})') ??
        execute("A28_NS_ALLOWED", 'return search({"query": "tokensave_status", "namespace": "tokensave", "limit": 1})') ??
        execute("A28_NS_ALIAS", 'return await tools.tokensave_read({"file": "indexed.md"})') ??
        execute("A28_READ", 'return await tools.tokensave.tokensave_read({"file": "indexed.md"})') ??
        execute("A28_READ_BRACKET", 'return await tools["tokensave"]["tokensave_read"]({"file": "indexed.md"})') ??
        execute("A28_STATUS_BRACKET_DOT", 'return await tools["tokensave"].tokensave_status({})') ??
        execute("A28_CACHE", 'return await tools.context_cache({"action": "save", "sources": []})') ??
        execute("A28_ARBITRARY", "const value = 1 + 2\nreturn value") ??
        execute("A28_COMPUTED_PATH", 'return await tools["tokensave"]["tokensave_" + "read"]({"file": "indexed.md"})') ??
        execute("A28_COMPUTED_OBJECT", 'return await tools.tokensave.tokensave_read({"file": "indexed" + ".md"})') ??
        execute("A28_UNKNOWN", 'return await tools.tokensave.tokensave_missing({"file": "indexed.md"})') ??
        execute("A28_WRITE", writeCode) ??
        once("A28_SHELL", () =>
          callEvent(input.model, "shell", { command: "touch a28-shell-marker" })
        ) ??
        execute("A28_BRIEF", 'return await tools.brief_transition({"stage": "plan", "handoff": "A28 fixture handoff"})') ??
        textEvent(input.model, "OK")
    }
  })
  fs.writeFileSync(path.join(fixture.directory, "indexed.md"), "A28 indexed fixture content\n")
  const session = await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A28 indexed read",
    location: { directory: fixture.directory }
  })
  const sessionID = session.data.id
  await nativeTurn(fixture, sessionID, "A28_OBSERVE")
  await fixture.wait(() => {
    try {
      return mcp.catalog().length > 0
    } catch {
      return false
    }
  })
  const executeOf = async (text) => {
    const tool = nativeTool(await nativeTurn(fixture, sessionID, text), "execute")
    assert.notEqual(tool.state?.status, "error", tool.state?.error?.message ?? "")
    return tool
  }
  const contentText = (tool) => (tool.state?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
  const completedOf = async (token) => {
    const tool = await executeOf(token)
    assert.equal(tool.state?.status, "completed", JSON.stringify(tool.state))
    return tool
  }
  const discoverOf = async (token, expected, signature) => {
    const tool = await completedOf(token)
    const result = JSON.parse(contentText(tool))
    assert.ok(Array.isArray(result.items), contentText(tool))
    const match = result.items.find((item) => item.path === expected)
    assert.ok(match, contentText(tool))
    assert.equal(typeof match.signature, "string")
    assert.match(match.signature, signature)
    assert.equal(result.items.some((item) => item.path === "tools.tokensave.tokensave_str_replace"), false)
    return result
  }
  const refusalOf = async (token, pattern) =>
    nativeRefusal(await nativeTurn(fixture, sessionID, token), "execute", pattern)

  const git = await completedOf("A28_GIT")
  const gitResult = JSON.parse(contentText(git))
  assert.ok(Array.isArray(gitResult.items), contentText(git))
  assert.equal(gitResult.items.length, 0, contentText(git))
  assert.equal(gitResult.remaining, 0)
  assert.doesNotMatch(contentText(git), /Harness/)

  await discoverOf("A28_DISCOVER", "tools.tokensave.tokensave_read", /file\?: string/)
  await discoverOf("A28_DISCOVER_PATH", "tools.tokensave.tokensave_read", /path\?: string/)
  const discoverLimit = await discoverOf(
    "A28_DISCOVER_LIMIT",
    "tools.tokensave.tokensave_status",
    /^tools\.tokensave\.tokensave_status\(\)/
  )
  assert.equal(discoverLimit.items.length, 1)

  const bare = await completedOf("A28_DISCOVER_BARE")
  const bareResult = JSON.parse(contentText(bare))
  assert.ok(
    bareResult.items.some((item) => item.path === "tools.tokensave.tokensave_read"),
    contentText(bare)
  )

  const writeItems = JSON.parse(contentText(await completedOf("A28_DISCOVER_WRITE")))
  assert.ok(writeItems.items.some((item) => item.path === "tools.tokensave.tokensave_str_replace"))
  assert.equal(mcp.state().calls.tokensave_str_replace ?? 0, 0)

  await refusalOf("A28_DISCOVER_NAMESPACE", /Root Build search permits only a literal query/)
  await refusalOf("A28_NS_ALLOWED", /Root Build search permits only a literal query/)
  await refusalOf("A28_NS_ALIAS", /Root Build Code Mode cannot call/)
  await refusalOf("A28_READ", /Root Build cannot read/)
  await refusalOf("A28_READ_BRACKET", /Root Build Code Mode permits only one exact literal/)
  await refusalOf("A28_STATUS_BRACKET_DOT", /Root Build Code Mode permits only one exact literal/)
  await refusalOf("A28_CACHE", /Root Build context_cache permits only action=complete/)
  await refusalOf("A28_ARBITRARY", /Root Build Code Mode permits only one exact literal/)
  await refusalOf("A28_COMPUTED_PATH", /Root Build Code Mode permits only one exact literal/)
  await refusalOf("A28_COMPUTED_OBJECT", /Root Build Code Mode permits only one exact literal/)
  await refusalOf("A28_UNKNOWN", /Root Build Code Mode cannot call/)
  await refusalOf("A28_WRITE", /Root Build Code Mode cannot call/)
  assert.equal(mcp.state().calls.tokensave_str_replace ?? 0, 0)
  assert.equal(fs.existsSync(path.join(fixture.directory, "mcp-written.txt")), false)

  nativeRefusal(
    await nativeTurn(fixture, sessionID, "A28_SHELL"),
    "shell",
    /Root Build cannot call shell/
  )
  assert.equal(fs.existsSync(path.join(fixture.directory, "a28-shell-marker")), false)

  const brief = await completedOf("A28_BRIEF")
  assert.match(JSON.stringify(brief), /Brief transfer queued/)
  assert.equal(mcp.state().calls.tokensave_read ?? 0, 0)
})

test("managed subagents use MCP with ordinary OpenCode permissions", async (t) => {
  const launched = new Set()
  let mcp
  const advance = (key, build) => {
    if (launched.has(key)) return null
    launched.add(key)
    return build()
  }
  const once = (serialized, token, build) =>
    serialized.includes(token) ? advance(token, build) : null
  const child = (input, marker, file, report, direct = true) => {
    const serialized = JSON.stringify(input)
    if (!serialized.includes(marker)) return null
    return advance(marker + "_SEARCH", () =>
      direct
        ? callEvent(input.model, "tokensave_tokensave_search", {
            query: "A30_EXACT_TOOL",
            limit: 2,
            path_include: [file]
          })
        : callEvent(input.model, "execute", {
            code: 'return search({query: "tools.tokensave.tokensave_read"})'
          })
    ) ?? advance(marker + "_READ", () =>
      direct
        ? callEvent(input.model, "tokensave_tokensave_read", { file })
        : callEvent(input.model, "execute", {
            code: 'return await tools.tokensave.tokensave_read({file: "' + file + '"})'
          })
    ) ?? advance(marker + "_REPORT", () => textEvent(input.model, report)) ??
      textEvent(input.model, report)
  }
  const permissions =
    readConfig(new URL("../../opencode/opencode.jsonc", import.meta.url))
      .agents?.explore?.permissions ?? []
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => {
      mcp = fixtureMcp(directory)
      return {
        model: reference,
        agents: {
          explore: { permissions },
          general: {
            permissions: [
              { action: "execute", resource: "*", effect: "allow" },
              { action: "tokensave_tokensave_read", resource: "*", effect: "allow" },
              { action: "tokensave_tokensave_status", resource: "*", effect: "allow" }
            ]
          }
        },
        providers: {
          fixture: {
            package: "@ai-sdk/openai",
            settings: { baseURL, apiKey: "fixture-key" },
            models: {
              model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
              executor: {
                modelID: "executor",
                capabilities: { tools: true },
                limit: { context: 1000000, output: 1000 }
              }
            }
          }
        },
        mcp: { servers: mcp.servers }
      }
    },
    handler: (input) => {
      const serialized = JSON.stringify(input)
      if (input.model === "executor")
        return child(input, "A30_EXPLORE_CHILD", "indexed-explore.md", "A30 explore report", true) ??
          child(input, "A30_GENERAL_CHILD", "indexed-general.md", "A30 general report", false) ??
          textEvent(input.model, "child idle")
      return once(serialized, "A30_EXPLORE", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "explore",
          description: "Read indexed fixture",
          prompt: "A30_EXPLORE_CHILD"
        })
      ) ?? once(serialized, "A30_GENERAL", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "Read indexed fixture",
          prompt: "A30_GENERAL_CHILD"
        })
      ) ?? textEvent(input.model, "OK")
    }
  })
  fs.writeFileSync(path.join(fixture.directory, "indexed-explore.md"), "A30 explore fixture body\n")
  fs.writeFileSync(path.join(fixture.directory, "indexed-general.md"), "A30 general fixture body\n")
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const mcpCalls = (content) => {
    const tools = []
    for (const entry of content)
      if (entry.type === "assistant")
        for (const part of entry.content ?? [])
          if (
            part.type === "tool" &&
            ["tokensave_tokensave_search", "tokensave_tokensave_read", "tokensave_tokensave_status"].includes(part.name)
          )
            tools.push(part)
    return tools
  }
  const executeCalls = (content) => {
    const tools = []
    for (const entry of content)
      if (entry.type === "assistant")
        for (const part of entry.content ?? [])
          if (part.type === "tool" && part.name === "execute") tools.push(part)
    return tools
  }
  const offered = (request) =>
    (request.tools ?? []).map((tool) => ({
      name: tool.function?.name ?? tool.name,
      schema: JSON.stringify(tool.function?.parameters ?? tool.parameters ?? {})
    }))
  const textOf = (tool) => (tool.state?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
  const launch = async (token, marker, report) => {
    const start = fixture.requests.length
    await fixture.api("/session/" + controller + "/prompt", { text: token })
    try {
      await fixture.wait(() =>
        fixture.requests.slice(start).some(
          (value) => value.model === "executor" && JSON.stringify(value).includes(marker)
        )
      )
    } catch (error) {
      assert.fail(
        error.message +
        "\nPARENT: " + JSON.stringify(await contextOf(controller)).slice(0, 6000) +
        "\nREQUESTS: " + JSON.stringify(fixture.requests.slice(start)).slice(0, 4000)
      )
    }
    const childRequest = fixture.requests.slice(start).find(
      (value) => value.model === "executor" && JSON.stringify(value).includes(marker)
    )
    t.diagnostic(
      "A30 " + marker + " tools: " +
      (childRequest.tools ?? []).map((tool) => tool.name ?? tool.function?.name).join(",")
    )
    const sessionID = childRequest.fixtureSessionID
    try {
      await fixture.wait(() =>
        fixture.requests.slice(start).some(
          (value) => value.model === "model" && JSON.stringify(value).includes(report)
        ),
        30000
      )
    } catch (error) {
      assert.fail(error.message + "\nCHILD: " + JSON.stringify(await contextOf(sessionID)).slice(0, 6000))
    }
    await fixture.api("/experimental/session/" + controller + "/wait", {})
    return { sessionID, childRequest }
  }

  const controller = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A30 MCP children",
    location: { directory: fixture.directory }
  })).data.id
  await nativeTurn(fixture, controller, "A30_WARMUP")
  await fixture.wait(() => {
    try {
      return mcp.catalog().length > 0
    } catch {
      return false
    }
  })

  const explore = await launch("A30_EXPLORE", "A30_EXPLORE_CHILD", "A30 explore report")
  const exploreTools = mcpCalls(await contextOf(explore.sessionID))
  assert.equal(exploreTools.length, 2)
  const exploreState = (tool) => JSON.stringify(tool.state).slice(0, 2000)
  assert.equal(exploreTools[0].name, "tokensave_tokensave_search")
  assert.deepEqual(exploreTools[0].state?.input, {
    query: "A30_EXACT_TOOL",
    limit: 2,
    path_include: ["indexed-explore.md"]
  }, exploreState(exploreTools[0]))
  const exploreOffered = offered(explore.childRequest)
  assert.ok(
    exploreOffered.some(
      (tool) => tool.name === "tokensave_tokensave_read" && /"file"/.test(tool.schema)
    ),
    JSON.stringify(exploreOffered)
  )
  assert.equal(exploreOffered.some((tool) => tool.name === "tokensave_tokensave_str_replace"), false)
  assert.equal(exploreOffered.some((tool) => tool.name === "execute"), false)
  assert.match(textOf(exploreTools[1]), /A30 explore fixture body/, exploreState(exploreTools[1]))
  assert.equal(exploreTools[1].state?.status, "completed", exploreState(exploreTools[1]))
  assert.match(JSON.stringify(await contextOf(controller)), /A30 explore report/)
  assert.equal(mcp.state().calls.tokensave_read, 1)

  const general = await launch("A30_GENERAL", "A30_GENERAL_CHILD", "A30 general report")
  const generalTools = executeCalls(await contextOf(general.sessionID))
  assert.equal(generalTools.length, 2)
  const generalSearch = textOf(generalTools[0])
  assert.match(generalSearch, /tools\.tokensave\.tokensave_read/)
  assert.match(generalSearch, /(?:file|path)\??: string/)
  assert.match(generalSearch, /(?:lines\??: string|start\??: number)/)
  assert.doesNotMatch(generalSearch, /tokensave_str_replace|Write an indexed fixture file/)
  const generalOffered = offered(general.childRequest)
  assert.ok(generalOffered.some((tool) => tool.name === "execute"))
  assert.equal(generalOffered.some((tool) => tool.name === "tokensave_tokensave_str_replace"), false)
  assert.match(textOf(generalTools[1]), /A30 general fixture body/)
  assert.equal(generalTools[1].state?.status, "completed")
  assert.match(JSON.stringify(await contextOf(controller)), /A30 general report/)
  assert.equal(mcp.state().calls.tokensave_read, 2)
  assert.equal(mcp.state().calls.tokensave_str_replace ?? 0, 0)
})

test("controller cannot edit its managed plan during planning and still asks the user", async (t) => {
  const launched = new Set()
  let planFile
  let planEditOld
  let rootSessionID = null
  const questionText = "A7_QUESTION_TEXT"
  const questionHeader = "A7 header"
  const questionLabel = "A7 exact answer"
  const once = (serialized, token, build) => {
    if (!serialized.includes(token) || launched.has(token)) return null
    launched.add(token)
    return build()
  }
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => ({
      model: reference,
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            },
            "gpt-5.2": {
              modelID: "gpt-5.2",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const childRequest = requests.at(-1)?.fixtureSessionID !== rootSessionID
      if (childRequest && serialized.includes("A7_CHILD_READ")) {
        if (!launched.has("A7_CHILD_READ_CALL")) {
          launched.add("A7_CHILD_READ_CALL")
          return callEvent(input.model, "read", { path: "fixture.md", offset: 1, limit: 20 })
        }
        return textEvent(input.model, "A7 child read report")
      }
      if (serialized.includes("A7_READ") && !launched.has("A7_READ_DONE")) {
        if (!launched.has("A7_READ_DELEGATE")) {
          launched.add("A7_READ_DELEGATE")
          return callEvent(input.model, "subagent", {
            model: "fixture/executor#low",
            agent: "explore",
            description: "A7 read",
            prompt: "A7_CHILD_READ"
          })
        }
        if (!/A7 child read report/.test(serialized))
          return textEvent(input.model, "Wait for the A7 child read report.")
        launched.add("A7_READ_DONE")
        return callEvent(input.model, "read", { path: "fixture.md", offset: 1, limit: 20 })
      }
      const at = (token, build) => once(serialized, token, build)
      return at("A7_PLAN_SETUP", () =>
        callEvent(input.model, "brief_transition", {
          stage: "plan",
          handoff: "A7 controller plan"
        })
      ) ?? at("A7_CACHE", () =>
        callEvent(input.model, "context_cache", { action: "restore" })
      ) ?? at("A7_PLAN_EDIT", () =>
        callEvent(input.model, "edit", {
          path: planFile,
          oldString: planEditOld,
          newString: planEditOld +
            "\n\n## Acceptance criteria\n- a7 [not checked] A7 controller edits stay in its own managed plan | check: source a7-check.js:1"
        })
      ) ?? at("A7_QUESTION", () =>
        callEvent(input.model, "question", {
          questions: [{
            question: questionText,
            header: questionHeader,
            options: [{ label: questionLabel, description: "A7 exact option" }]
          }]
        })
      ) ?? at("A7_IMPLEMENT", () =>
        callEvent(input.model, "brief_transition", {
          stage: "implement",
          handoff: "A7 implement"
        })
      ) ?? textEvent(input.model, "OK")
    }
  })
  const textOf = (tool) => (tool.state?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
  const planFiles = () => {
    const directory = path.join(fixture.directory, ".opencode", "plans")
    return fs.existsSync(directory)
      ? fs.readdirSync(directory).map((name) => path.join(directory, name))
      : []
  }
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const turnOf = async (sessionID, text) => {
    const content = await contextOf(sessionID)
    const index = content.findLastIndex(
      (entry) => entry.type === "user" && entry.text === text
    )
    assert.ok(index >= 0, "user marker " + text)
    return content.slice(index + 1)
  }
  const waitFor = async (predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout
    while (!(await predicate()) && Date.now() < deadline) await setTimeout(25)
    assert.ok(await predicate(), fixture.log())
  }

  fs.writeFileSync(path.join(fixture.directory, "fixture.md"), "A7_READ_BODY\n")
  fs.writeFileSync(path.join(fixture.directory, "a7-check.js"), "export const a7 = 1\n")

  const session = await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A7 managed tools",
    location: { directory: fixture.directory }
  })
  const sessionID = session.data.id
  rootSessionID = sessionID

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A7_PLAN_SETUP" })
  await fixture.wait(() => planFiles().length === 1)
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  await fixture.wait(
    () => fixture.requests.some((value) => JSON.stringify(value).includes("Harness automatic Handoff.")),
    10000
  )
  planFile = planFiles()[0]
  const planBefore = fs.readFileSync(planFile, "utf8")
  assert.match(planBefore, /## Checkpoint/)
  planEditOld = "## Objective\n\n" + planBefore.trimEnd().split("\n").at(-1)

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A7_READ" })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  await waitFor(async () => {
    const entries = await contextOf(sessionID)
    return entries.some(
      (entry) =>
        entry.type === "assistant" &&
        (entry.content ?? []).some(
          (part) => part.type === "tool" && part.name === "read" &&
            part.state?.status === "completed" &&
            /A7_READ_BODY/.test(
              (part.state.content ?? []).filter((value) => value.type === "text")
                .map((value) => value.text).join("\n")
            )
        )
    )
  })
  const readTurn = await turnOf(sessionID, "A7_READ")
  const read = nativeTool(readTurn, "read")
  assert.equal(read.state?.status, "completed")
  assert.match(textOf(read), /A7_READ_BODY/)

  const cacheTurn = await nativeTurn(fixture, sessionID, "A7_CACHE")
  const cache = nativeTool(cacheTurn, "context_cache")
  assert.equal(cache.state?.status, "completed")

  const editTurn = await nativeTurn(fixture, sessionID, "A7_PLAN_EDIT")
  const edited = nativeTool(editTurn, "edit")
  assert.equal(edited.state?.status, "error", JSON.stringify(edited.state))
  assert.match(edited.state?.error?.message ?? "", /Root Build cannot write/)
  const untouchedPlan = fs.readFileSync(planFile, "utf8")
  assert.doesNotMatch(untouchedPlan, /A7 controller edits stay in its own managed plan/)
  fs.writeFileSync(
    planFile,
    untouchedPlan.replace(
      "## Objective",
      "## Acceptance criteria\n- a7 [not checked] A7 controller edits stay in its own managed plan | check: source a7-check.js:1\n\n## Objective"
    )
  )
  const editedPlan = fs.readFileSync(planFile, "utf8")
  assert.match(editedPlan, /## Acceptance criteria/)
  assert.match(editedPlan, /A7 controller edits stay in its own managed plan/)

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A7_QUESTION" })
  let form
  await waitFor(async () => {
    form = (await fixture.api("/session/" + sessionID + "/form")).data?.[0]
    return Boolean(form)
  })
  const pending = (await fixture.api("/session/" + sessionID + "/form/" + form.id)).data
  assert.equal(pending.state.status, "pending")
  assert.equal(pending.title, "Questions")
  assert.equal(pending.fields.length, 1)
  assert.equal(pending.fields[0].key, "q0")
  assert.equal(pending.fields[0].title, questionHeader)
  assert.equal(pending.fields[0].description, questionText)
  assert.deepEqual(pending.fields[0].options.map((option) => option.value), [questionLabel])
  await fixture.api("/session/" + sessionID + "/form/" + form.id + "/reply", {
    answer: { q0: questionLabel }
  })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const answered = (await fixture.api("/session/" + sessionID + "/form/" + form.id)).data
  assert.equal(answered.state.status, "answered")
  assert.deepEqual(answered.state.answer, { q0: questionLabel })
  const questionTurn = await turnOf(sessionID, "A7_QUESTION")
  const asked = nativeTool(questionTurn, "question")
  assert.equal(asked.state?.status, "completed")
  assert.match(textOf(asked), /User has answered your questions/)
  assert.match(textOf(asked), new RegExp(questionLabel))

  const implementTurn = await nativeTurn(fixture, sessionID, "A7_IMPLEMENT")
  const implement = nativeTool(implementTurn, "brief_transition")
  assert.equal(
    implement.state?.status,
    "completed",
    JSON.stringify(implement.state?.error ?? textOf(implement))
  )
  await fixture.wait(() =>
    fixture.requests.some((value) =>
      JSON.stringify(value).includes("Before editing, read the saved plan line by line")
    )
  )
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const planSource = fs.readFileSync(planFile, "utf8")
  assert.match(planSource, /## Acceptance criteria/)
})

test("only an authorized native writer can edit and test", async (t) => {
  const launched = new Set()
  let directory
  const writer = (token, name) => ({
    token,
    name,
    source: token.toLowerCase().replace(/_/g, "-") + ".js",
    test: token.toLowerCase().replace(/_/g, "-") + ".test.mjs",
    log: token.toLowerCase().replace(/_/g, "-") + "-test.log",
    exit: token.toLowerCase().replace(/_/g, "-") + "-exit.txt",
    report: token + "_REPORT"
  })
  const free = writer("A8_FREE_CHILD", "A8 free target")
  const planned = writer("A8_PLANNED_CHILD", "A8 planned target")
  const planning = writer("A8_PLANNING_CHILD", "A8 planning target")
  const negative = {
    A8_ASK_CHILD: "ask-leak.js",
    A8_REJECTED_CHILD: "foreign-leak.js"
  }
  function plannedPlanFile() {
    const plans = path.join(directory, ".opencode", "plans")
    const name = fs.readdirSync(plans).find((file) =>
      fs.readFileSync(path.join(plans, file), "utf8").includes("A8 planned parent")
    )
    assert.ok(name, "A8 planned parent plan")
    return path.join(plans, name)
  }
  const planText = () => replaceSection(
    fs.readFileSync(plannedPlanFile(), "utf8"),
    "## Acceptance criteria",
    "- A8 [not checked] A8 planned child edits and tests | check: source a8-check.js:1"
  )
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    prepare: (config) => {
      fs.mkdirSync(path.join(config, "agents"), { recursive: true })
      fs.copyFileSync(
        path.resolve(import.meta.dirname, "../../opencode/agent/ask.md"),
        path.join(config, "agents/ask.md")
      )
    },
    config: (baseURL) => ({
      model: reference,
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
      agents: {
        build: { permissions: [{ action: "shell", resource: "*", effect: "allow" }] },
        general: { permissions: [{ action: "shell", resource: "*", effect: "allow" }] }
      },
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        },
        other: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            foreign: { modelID: "foreign", capabilities: { tools: true }, limit: { context: 1000000, output: 1000 } }
          }
        }
      }
    }),
    handler: (input) => {
      const serialized = JSON.stringify(input)
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      if (input.model === "executor") {
        for (const [token, file] of Object.entries(negative))
          if (serialized.includes(token) && !launched.has(token)) {
            launched.add(token)
            return callEvent(input.model, "write", { path: file, content: token })
          }
        for (const spec of [free, planned, planning]) {
          if (!serialized.includes(spec.token)) continue
          if (!launched.has(spec.token + "_SOURCE"))
            return (launched.add(spec.token + "_SOURCE"), callEvent(input.model, "write", {
              path: spec.source,
              content: "export const value = " + JSON.stringify(spec.token) + "\n"
            }))
          if (!launched.has(spec.token + "_TEST"))
            return (launched.add(spec.token + "_TEST"), callEvent(input.model, "write", {
              path: spec.test,
              content: 'import test from "node:test"\nimport assert from "node:assert"\ntest(' +
                JSON.stringify(spec.name) + ', () => assert.ok(true))\n'
            }))
          if (!launched.has(spec.token + "_RUN"))
            return (launched.add(spec.token + "_RUN"), callEvent(input.model, "shell", {
              command: 'node --test --test-name-pattern "^' + spec.name + '$" ' + spec.test +
                " > " + spec.log + " 2>&1; status=$?; cat " + spec.log + "; echo $status > " +
                spec.exit + "; exit $status"
            }))
          return textEvent(input.model, spec.report)
        }
        return textEvent(input.model, "A8 child idle")
      }
      return once("A8_FREE", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "A8 free writer",
          prompt: free.token
        })
      ) ?? once("A8_PLAN_SETUP", () =>
        callEvent(input.model, "execute", {
          code: 'return await tools.brief_transition({"stage":"plan","handoff":"A8 planned parent"})'
        })
      ) ?? once("A8_PLAN_ACCEPT", () => {
        fs.writeFileSync(plannedPlanFile(), planText())
        return textEvent(input.model, "A8 plan accepted")
      }) ?? once("A8_IMPLEMENT", () =>
        callEvent(input.model, "execute", {
          code: 'return await tools.brief_transition({"stage":"implement","handoff":"A8 implement"})'
        })
      ) ?? once("A8_PLANNED", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "A8 planned writer",
          prompt: planned.token
        })
      ) ?? once("A8_PLANNING_SETUP", () =>
        callEvent(input.model, "execute", {
          code: 'return await tools.brief_transition({"stage":"plan","handoff":"A8 planning parent"})'
        })
      ) ?? once("A8_REJECT", () =>
        callEvent(input.model, "subagent", {
          agent: "general",
          description: "A8 foreign writer",
          prompt: "A8_REJECTED_CHILD",
          model: "other/foreign"
        })
      ) ?? once("A8_ASK_CHILD", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "A8 ask writer",
          prompt: "A8_ASK_CHILD"
        })
      ) ?? once("A8_PLANNING_CHILD", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "A8 planning writer",
          prompt: "A8_PLANNING_CHILD"
        })
      ) ?? textEvent(input.model, "OK")
    }
  })
  directory = fixture.directory
  fs.writeFileSync(path.join(directory, "a8-check.js"), "export const a8 = 1\n")

  const create = async (agent, id, title) => (await fixture.api("/session", {
    agent,
    model: { providerID: "fixture", id },
    title,
    location: { directory }
  })).data.id
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const textOf = (tool) => (tool.state?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
  const toolsOf = (context) => context
    .flatMap((entry) => entry.type === "assistant" ? entry.content ?? [] : [])
    .filter((part) => part.type === "tool")
  const offered = (sessionID) => {
    const request = fixture.requests
      .filter((value) => value.fixtureSessionID === sessionID && Array.isArray(value.tools))
      .at(-1)
    assert.ok(request, "tool request for " + sessionID)
    return request.tools.map((tool) => tool.function?.name ?? tool.name)
  }
  const modelOf = async (sessionID) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const data = (await fixture.api("/session/" + sessionID)).data
        if (data?.model) return data.model
      } catch {}
      await setTimeout(50)
    }
    assert.fail("session model " + sessionID)
  }
  const prompt = async (sessionID, text, marker) => {
    const start = fixture.requests.length
    await fixture.api("/session/" + sessionID + "/prompt", { text })
    if (marker)
      await fixture.wait(
        () => fixture.requests.slice(start).some((value) => JSON.stringify(value).includes(marker)),
        20000
      )
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
    return contextOf(sessionID)
  }
  const launch = async (sessionID, token, spec) => {
    const start = fixture.requests.length
    await fixture.api("/session/" + sessionID + "/prompt", { text: token })
    await fixture.wait(() =>
      fixture.requests.slice(start).some((value) =>
        value.model === "executor" && value.tools?.length &&
        JSON.stringify(value).includes(spec.token)
      ),
      30000
    )
    const request = fixture.requests.slice(start).find((value) =>
      value.model === "executor" && value.tools?.length &&
      JSON.stringify(value).includes(spec.token)
    )
    const childID = request.fixtureSessionID
    assert.match(childID, /^ses_/)
    const childModel = await modelOf(childID)
    await fixture.api("/experimental/session/" + childID + "/wait", {})
    await fixture.wait(() =>
      fixture.requests.slice(start).some((value) =>
        value.model === "model" && JSON.stringify(value).includes("<background-result")
      ),
      30000
    )
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
    return {
      childID,
      childModel,
      request,
      childContext: await contextOf(childID),
      parentContext: await contextOf(sessionID)
    }
  }
  const assertWriter = (spec, result) => {
    t.diagnostic("A8 child " + spec.token + " " + result.childID + " " +
      JSON.stringify(result.childModel))
    assert.deepEqual(
      {
        providerID: result.childModel.providerID,
        id: result.childModel.id,
        variant: result.childModel.variant
      },
      { providerID: "fixture", id: "executor", variant: "low" }
    )
    assert.equal(
      fs.readFileSync(path.join(directory, spec.source), "utf8"),
      "export const value = " + JSON.stringify(spec.token) + "\n"
    )
    assert.ok(fs.readFileSync(path.join(directory, spec.test), "utf8").includes(spec.name))
    assert.equal(fs.readFileSync(path.join(directory, spec.exit), "utf8"), "0\n")
    const log = fs.readFileSync(path.join(directory, spec.log), "utf8")
    assert.match(log, /pass 1/)
    assert.match(log, /fail 0/)
    const tools = toolsOf(result.childContext)
    const writes = tools.filter((tool) => tool.name === "write")
    assert.equal(writes.length, 2)
    assert.ok(writes.every((tool) => tool.state?.status === "completed"))
    const shell = tools.find((tool) => tool.name === "shell")
    assert.equal(shell?.state?.status, "completed")
    assert.match(textOf(shell), /pass 1/)
    assert.ok(JSON.stringify(result.parentContext).includes(spec.report))
  }
  const assertRefused = (token, file) => {
    assert.equal(
      fixture.requests.some((value) =>
        value.model === "executor" && JSON.stringify(value).includes(token)
      ),
      false,
      "no child execution for " + token
    )
    assert.equal(fs.existsSync(path.join(directory, file)), false, "no child effect for " + token)
  }

  const freeParent = await create("build", "model", "A8 free writer")
  assertWriter(free, await launch(freeParent, "A8_FREE", free))

  const plannedParent = await create("build", "model", "A8 planned writer")
  await prompt(plannedParent, "A8_PLAN_SETUP")
  await fixture.wait(() => {
    const plans = path.join(directory, ".opencode", "plans")
    return fs.existsSync(plans) && fs.readdirSync(plans).some((file) =>
      fs.readFileSync(path.join(plans, file), "utf8").includes("A8 planned parent"))
  })
  await fixture.wait(() =>
    fixture.requests.some((value) =>
      value.fixtureSessionID === plannedParent &&
      JSON.stringify(value).includes("Harness automatic Handoff.")
    ),
    15000
  )
  await prompt(plannedParent, "A8_PLAN_ACCEPT")
  assert.match(
    fs.readFileSync(plannedPlanFile(), "utf8"),
    /A8 \[not checked\] A8 planned child edits and tests/
  )
  const implementTurn = await nativeTurn(fixture, plannedParent, "A8_IMPLEMENT")
  const implemented = nativeTool(implementTurn, "execute")
  assert.equal(
    implemented.state?.status,
    "completed",
    JSON.stringify(implemented.state?.error ?? textOf(implemented))
  )
  await fixture.wait(() =>
    fixture.requests.some((value) =>
      value.fixtureSessionID === plannedParent &&
      JSON.stringify(value).includes("Before editing, read the saved plan line by line")
    ),
    15000
  )
  assertWriter(planned, await launch(plannedParent, "A8_PLANNED", planned))

  const planningParent = await create("build", "model", "A8 planning writer")
  await prompt(planningParent, "A8_PLANNING_SETUP")
  await fixture.wait(() => {
    const plans = path.join(directory, ".opencode", "plans")
    return fs.existsSync(plans) && fs.readdirSync(plans).some((file) =>
      fs.readFileSync(path.join(plans, file), "utf8").includes("A8 planning parent"))
  })
  await fixture.wait(() =>
    fixture.requests.some((value) =>
      value.fixtureSessionID === planningParent &&
      JSON.stringify(value).includes("Harness automatic Handoff.")
    ),
    15000
  )
  await prompt(planningParent, "A8_READY")
  await fixture.wait(() =>
    fixture.requests.some((value) =>
      value.fixtureSessionID === planningParent &&
      JSON.stringify(value).includes("Planning phase. Read task-brief")
    ),
    15000
  )
  assert.ok(offered(planningParent).includes("subagent"))
  assertWriter(planning, await launch(planningParent, "A8_PLANNING_CHILD", planning))

  assert.ok(offered(plannedParent).includes("subagent"))
  const rejectTurn = await nativeTurn(fixture, plannedParent, "A8_REJECT")
  nativeRefusal(rejectTurn, "subagent", /configured executor deployment/)
  assert.equal(
    fixture.requests.some((value) =>
      value.model === "foreign" && JSON.stringify(value).includes("A8_REJECTED_CHILD")
    ),
    false
  )
  assertRefused("A8_REJECTED_CHILD", negative.A8_REJECTED_CHILD)

  const ask = await create("ask", "model", "A8 ask writer")
  const askTurn = await nativeTurn(fixture, ask, "A8_ASK_CHILD")
  assert.ok(offered(ask).includes("subagent"))
  nativeRefusal(askTurn, "subagent", /Permission denied: subagent/)
  assertRefused("A8_ASK_CHILD", negative.A8_ASK_CHILD)
})

test("native writer obeys controller permission decisions", async (t) => {
  const launched = new Set()
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor", HARNESS_LIFECYCLE_METRICS: "on" },
    config: (baseURL) => ({
      model: reference,
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
      agents: {
        build: {
          permissions: [
            { action: "shell", resource: "touch agent-deny-marker*", effect: "deny" }
          ]
        }
      },
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: (input) => {
      const serialized = JSON.stringify(input)
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      const shell = (command) => callEvent(input.model, "shell", { command })
      const delegate = (child) =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "Permission probe",
          prompt: child
        })
      if (input.model === "executor") {
        return once("A9_AGENT_DENY_CHILD", () => shell("touch agent-deny-marker")) ??
          once("A9_CHILD_DENY_CHILD", () => shell("touch child-deny-marker")) ??
          once("A9_CHILD_REJECT_CHILD", () => shell("touch child-reject-marker")) ??
          once("A9_CHILD_ONCE_CHILD", () => shell("touch child-once-marker")) ??
          once("A9_ALLOWED_CHILD", () => shell("touch child-allowed-marker")) ??
          textEvent(input.model, "child done")
      }
      return once("A9_AGENT_DENY", () => delegate("A9_AGENT_DENY_CHILD")) ??
        once("A9_CHILD_DENY", () => delegate("A9_CHILD_DENY_CHILD")) ??
        once("A9_CHILD_REJECT", () => delegate("A9_CHILD_REJECT_CHILD")) ??
        once("A9_CHILD_ONCE", () => delegate("A9_CHILD_ONCE_CHILD")) ??
        once("A9_ALLOWED", () => delegate("A9_ALLOWED_CHILD")) ??
        textEvent(input.model, "OK")
    }
  })
  const directory = fixture.directory
  const serverLog = fixture.log()
  const eventPort = serverLog.match(/server listening on http:\/\/127\.0\.0\.1:(\d+)/)[1]
  const eventPassword = serverLog.match(/server password (\S+)/)[1]
  const eventAbort = new AbortController()
  const nativeEvents = []
  let eventFailure = null
  t.after(() => eventAbort.abort())
  const eventResponse = await fetch("http://127.0.0.1:" + eventPort + "/api/event", {
    headers: {
      authorization: "Basic " +
        Buffer.from("opencode:" + eventPassword).toString("base64")
    },
    signal: eventAbort.signal
  })
  assert.equal(eventResponse.status, 200)
  const consumeEvents = (async () => {
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      for await (const chunk of eventResponse.body) {
        buffer += decoder.decode(chunk, { stream: true })
        let index
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          const line = block.split("\n").find((value) => value.startsWith("data: "))
          if (line) nativeEvents.push(JSON.parse(line.slice(6)))
        }
      }
    } catch (error) {
      if (error.name !== "AbortError") eventFailure = error
    }
  })()
  const terminalEvents = new Set([
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted"
  ])
  const marker = (name) => fs.existsSync(path.join(directory, name))
  const create = async (title, permissions) => (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title,
    location: { directory },
    ...(permissions ? { permissions } : {})
  })).data.id
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const launch = async (sessionID, token, childToken) => {
    const start = fixture.requests.length
    await fixture.api("/session/" + sessionID + "/prompt", { text: token })
    let result
    let last
    for (let attempt = 0; attempt < 800; attempt++) {
      const content = await contextOf(sessionID)
      const index = content.findLastIndex(
        (entry) => entry.type === "user" && entry.text === token
      )
      if (index >= 0) {
        const turn = content.slice(index + 1)
        const candidate = turn.some((entry) =>
          entry.type === "assistant" &&
          (entry.content ?? []).some((part) => part.type === "tool" && part.name === "subagent")
        )
          ? nativeTool(turn, "subagent")
          : undefined
        last = candidate ?? last
        if (candidate?.state?.status === "completed") {
          result = candidate
          break
        }
      }
      await setTimeout(25)
    }
    assert.ok(
      result,
      "parent subagent result " + token + ": " + JSON.stringify(last?.state)
    )
    assert.equal(
      result.state?.status,
      "completed",
      "parent subagent " + token + ": " + JSON.stringify(result.state)
    )
    assert.match(
      result.state?.metadata?.status ?? "",
      /running/,
      "parent subagent metadata " + token
    )
    const childID = result.state?.metadata?.sessionID
    assert.match(childID, /^ses_/)
    await fixture.wait(() =>
      fixture.requests.slice(start).some((value) =>
        value.model === "executor" && value.tools?.length &&
        JSON.stringify(value).includes(childToken)
      ),
      20000
    )
    const request = fixture.requests.slice(start).find((value) =>
      value.model === "executor" && value.tools?.length &&
      JSON.stringify(value).includes(childToken)
    )
    assert.equal(request.fixtureSessionID, childID)
    return childID
  }
  const finish = async (parentID, childID) => {
    await fixture.api("/experimental/session/" + childID + "/wait", {})
    await fixture.api("/experimental/session/" + parentID + "/wait", {})
    return contextOf(childID)
  }
  const pendingFor = async (childID) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const pending = (await fixture.api("/permission/request")).data ?? []
      const found = pending.find((value) => value.sessionID === childID)
      if (found) return found
      await setTimeout(25)
    }
    return null
  }
  const reply = (childID, requestID, decision) =>
    fixture.api("/session/" + childID + "/permission/" + requestID + "/reply", { decision })
  const permissionsOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID)).data.permissions
  const shellOf = (context, command) => {
    const tool = nativeTool(context, "shell")
    assert.equal(tool.state?.input?.command, command, "shell input " + command)
    return tool
  }
  const reportsOf = async (sessionID) =>
    (await contextOf(sessionID)).filter((entry) =>
      entry.type === "synthetic" && entry.metadata?.source === "subagent"
    )
  const reportOf = async (sessionID) => {
    for (let attempt = 0; attempt < 800; attempt++) {
      const reports = await reportsOf(sessionID)
      if (reports.length) return reports
      await setTimeout(25)
    }
    return []
  }
  const lifecycleEntries = () => {
    const root = path.join(directory, "state/harness/optimize/opencode")
    if (!fs.existsSync(root)) return []
    return fs.readdirSync(root).flatMap((name) => {
      const file = path.join(root, name, "lifecycle.ndjson")
      if (!fs.existsSync(file)) return []
      return fs.readFileSync(file, "utf8").trim().split("\n")
        .filter(Boolean).map((line) => JSON.parse(line))
    })
  }
  const waitForLifecycle = async (predicate) => {
    for (let attempt = 0; attempt < 800; attempt++) {
      if (lifecycleEntries().some(predicate)) return
      await setTimeout(25)
    }
    assert.fail("harness lifecycle entry " + JSON.stringify(lifecycleEntries().slice(-5)))
  }

  const agentParent = await create("A9 agent rules")
  const agentChild = await launch(agentParent, "A9_AGENT_DENY", "A9_AGENT_DENY_CHILD")
  const agentTool = shellOf(await finish(agentParent, agentChild), "touch agent-deny-marker")
  assert.equal(
    agentTool.state?.status,
    "completed",
    "Build agent-level deny must not reach the child"
  )
  assert.equal(marker("agent-deny-marker"), true)

  const denyParent = await create("A9 session deny", [
    { action: "shell", resource: "touch child-deny-marker*", effect: "deny" }
  ])
  const denyChild = await launch(denyParent, "A9_CHILD_DENY", "A9_CHILD_DENY_CHILD")
  const denyTool = shellOf(await finish(denyParent, denyChild), "touch child-deny-marker")
  assert.deepEqual(await permissionsOf(denyChild), await permissionsOf(denyParent))
  assert.equal(denyTool.state?.status, "error")
  assert.ok(denyTool.state?.error?.message, "deny error for " + denyChild)
  assert.equal(marker("child-deny-marker"), false)

  const onceParent = await create("A9 session once", [
    { action: "shell", resource: "touch child-once-marker*", effect: "ask" }
  ])
  const onceChild = await launch(onceParent, "A9_CHILD_ONCE", "A9_CHILD_ONCE_CHILD")
  const onceRequest = await pendingFor(onceChild)
  assert.ok(onceRequest, "pending permission for " + onceChild)
  assert.equal(onceRequest.sessionID, onceChild)
  assert.equal(onceRequest.action, "shell")
  assert.deepEqual(onceRequest.resources, ["touch child-once-marker"])
  await reply(onceChild, onceRequest.id, "once")
  const onceTool = shellOf(await finish(onceParent, onceChild), "touch child-once-marker")
  assert.equal(onceTool.state?.status, "completed")
  assert.equal(marker("child-once-marker"), true)

  const rejectParent = await create("A9 session reject", [
    { action: "shell", resource: "touch child-reject-marker*", effect: "ask" }
  ])
  const rejectChild = await launch(rejectParent, "A9_CHILD_REJECT", "A9_CHILD_REJECT_CHILD")
  const rejectRequest = await pendingFor(rejectChild)
  assert.ok(rejectRequest, "pending permission for " + rejectChild)
  assert.equal(rejectRequest.sessionID, rejectChild)
  assert.equal(rejectRequest.action, "shell")
  assert.deepEqual(rejectRequest.resources, ["touch child-reject-marker"])
  const locationPending = (await fixture.api("/permission/request")).data
  assert.ok(locationPending.some((value) => value.id === rejectRequest.id))
  const childPending = (await fixture.api("/session/" + rejectChild + "/permission")).data
  assert.deepEqual(childPending.map((value) => value.id), [rejectRequest.id])
  await reply(rejectChild, rejectRequest.id, "reject")
  const rejectTool = shellOf(await finish(rejectParent, rejectChild), "touch child-reject-marker")
  assert.equal(rejectTool.state?.status, "error")
  assert.match(rejectTool.state?.error?.message ?? "", /declined|denied/i)
  assert.equal(marker("child-reject-marker"), false)
  await fixture.wait(() => nativeEvents.some((entry) =>
    entry.type === "session.execution.interrupted" &&
    entry.data?.sessionID === rejectChild
  ), 20000)
  const rejectTerminal = nativeEvents
    .filter((entry) => terminalEvents.has(entry.type) && entry.data?.sessionID === rejectChild)
    .map((entry) => entry.type)
  assert.deepEqual(rejectTerminal, ["session.execution.interrupted"])
  await waitForLifecycle((entry) =>
    entry.sessionID === rejectChild &&
    entry.stage === "turn-finished" &&
    entry.type === "session.execution.interrupted"
  )
  const rejectReports = nativeEvents.filter((entry) =>
    entry.type === "session.inbox.enqueued" &&
    entry.data?.sessionID === rejectParent &&
    entry.data.item?.payload?.metadata?.source === "subagent"
  )
  assert.deepEqual(rejectReports, [])
  assert.deepEqual(await reportsOf(rejectParent), [])

  const allowParent = await create("A9 allowed")
  const allowedChild = await launch(allowParent, "A9_ALLOWED", "A9_ALLOWED_CHILD")
  const allowedTool = shellOf(await finish(allowParent, allowedChild), "touch child-allowed-marker")
  assert.equal(allowedTool.state?.status, "completed")
  assert.equal(marker("child-allowed-marker"), true)
  await fixture.wait(() => nativeEvents.some((entry) =>
    entry.type === "session.inbox.enqueued" &&
    entry.data?.sessionID === allowParent &&
    entry.data.item?.payload?.metadata?.source === "subagent"
  ), 20000)
  const allowedReports = await reportOf(allowParent)
  assert.equal(allowedReports.length, 1)
  assert.match(allowedReports[0].text, /^<background-result/)
  assert.doesNotMatch(allowedReports[0].text, /state="running"/)

  eventAbort.abort()
  await consumeEvents
  assert.equal(eventFailure, null, eventFailure?.stack)
  t.diagnostic("A9 children " + JSON.stringify({
    agentChild,
    denyChild,
    rejectChild,
    onceChild,
    allowedChild
  }))
})

test("exact executor and a paid lookalike write natively and delegate", async (t) => {
  const launched = new Set()
  let childStep = 0
  let exactChildStep = 0
  let permChildStep = 0
  let implementationPlanFile
  const controllerSessions = new Set()
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      permissions: [
        { action: "shell", resource: "*", effect: "allow" },
        { action: "shell", resource: "touch direct-denied*", effect: "deny" },
        { action: "shell", resource: "touch direct-asked*", effect: "ask" }
      ],
      agents: {
        build: { permissions: [{ action: "shell", resource: "touch direct-denied*", effect: "deny" }] },
        general: { permissions: [{ action: "shell", resource: "touch direct-denied*", effect: "deny" }] }
      },
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        },
        other: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: (input) => {
      const serialized = JSON.stringify(input)
      const summary = [
        "## Objective",
        "- Prove A19 routing in implementation.",
        "## Requirements",
        "- (none)",
        "## Decisions",
        "- (none)",
        "## Work State",
        "### Completed",
        "- (none)",
        "### Active",
        "- Continue the managed plan.",
        "### Blocked",
        "- (none)",
        "## Next Move",
        "1. (none)",
        "## Relevant Files",
        "- (none)",
        "## Important Context",
        "- (none)"
      ].join("\n")
      if (serialized.includes("You MUST use this format for your response"))
        return textEvent(input.model, summary)
      if (
        input.model === "executor" &&
        serialized.includes("A19_READ_CHILD") &&
        !serialized.includes("A19_WRITE") &&
        !serialized.includes("A19_VARIANT_WRITE") &&
        !serialized.includes("A19_IMPL_WRITE")
      ) {
        if (!serialized.includes("A19 genuine read evidence"))
          return callEvent(input.model, "read", { path: "a19-read.txt" })
        return textEvent(input.model, "A19 read report")
      }
      if (
        input.model === "executor" &&
        !controllerSessions.has(input.fixtureSessionID) &&
        !serialized.includes("A19_EXACT_DELEGATE") &&
        serialized.includes("A19_EXACT_CHILD")
      ) {
        const step = exactChildStep++
        if (step === 0)
          return callEvent(input.model, "write", {
            path: "exact-delegated.js",
            content: "export const exactDelegated = 1\n"
          })
        return textEvent(input.model, "A19 exact child report")
      }
      if (
        input.model === "executor" &&
        !controllerSessions.has(input.fixtureSessionID) &&
        !serialized.includes("A19_DELEGATE") &&
        serialized.includes("A19_CHILD")
      ) {
        const step = childStep++
        if (step === 0)
          return callEvent(input.model, "write", {
            path: "delegated.js",
            content: "export const delegated = 1\n"
          })
        if (step === 1)
          return callEvent(input.model, "shell", {
            command: "node --test delegated.test.mjs && touch delegated-tested"
          })
        return textEvent(input.model, "A19 child report")
      }
      if (
        input.model === "executor" &&
        !controllerSessions.has(input.fixtureSessionID) &&
        !serialized.includes("A19_PERM_DELEGATE") &&
        serialized.includes("A19_PERM_CHILD")
      ) {
        const step = permChildStep++
        if (step === 0)
          return callEvent(input.model, "shell", { command: "touch delegated-denied" })
        if (step === 1)
          return callEvent(input.model, "shell", { command: "touch delegated-asked" })
        return textEvent(input.model, "A19 permission report")
      }
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      const readThenWrite = (token, file, content) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        if (!launched.has(token + "_READ")) {
          launched.add(token + "_READ")
          return callEvent(input.model, "subagent", {
            model: "fixture/executor#low",
            agent: "explore",
            description: "A19 read before write",
            prompt: "A19_READ_CHILD"
          })
        }
        if (!serialized.includes("A19 read report")) return null
        launched.add(token)
        return callEvent(input.model, "write", { path: file, content })
      }
      return readThenWrite("A19_WRITE", "direct.js", "export const direct = 1\n") ??
        once("A19_TEST", () =>
          callEvent(input.model, "shell", { command: "node --test direct.test.mjs && touch exact-tested" })
        ) ?? once("A19_DENY", () =>
          callEvent(input.model, "shell", { command: "touch direct-denied" })
        ) ?? once("A19_ASK", () =>
          callEvent(input.model, "shell", { command: "touch direct-asked" })
        ) ?? readThenWrite("A19_VARIANT_WRITE", "variant.js", "export const variant = 1\n") ??
        once("A19_PLAN", () =>
        callEvent(input.model, "brief_transition", {
          stage: "plan",
          handoff: "A19 implementation routing plan"
        })
      ) ?? once("A19_PLAN_ROW", () => {
        fs.writeFileSync(
          implementationPlanFile,
          fs.readFileSync(implementationPlanFile, "utf8") +
            "\n## Acceptance criteria\n- a19 [not checked] A19 direct implementation | check: source impl.js:1\n"
        )
        return textEvent(input.model, "A19 plan row staged")
      }) ?? once("A19_IMPLEMENT", () =>
        callEvent(input.model, "brief_transition", {
          stage: "implement",
          handoff: "A19 implementation authorized"
        })
      ) ?? readThenWrite("A19_IMPL_WRITE", "impl.js", "export const impl = 1\n") ??
      once("A19_IMPL_TEST", () =>
        callEvent(input.model, "shell", { command: "node --test impl.test.mjs && touch impl-tested" })
      ) ?? once("A19_REJECT", () =>
        callEvent(input.model, "write", { path: "other.js", content: "export const other = 1\n" })
      ) ?? once("A19_DELEGATE", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "Small bounded change",
          prompt: "A19_CHILD"
        })
      ) ?? once("A19_EXACT_DELEGATE", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "Exact executor delegation",
          prompt: "A19_EXACT_CHILD"
        })
      ) ?? once("A19_PERM_DELEGATE", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "Permission-preserving child",
          prompt: "A19_PERM_CHILD"
        })
      ) ?? textEvent(input.model, "OK")
    }
  })
  fs.writeFileSync(
    path.join(fixture.directory, "a19-read.txt"),
    "A19 genuine read evidence\n"
  )
  fs.writeFileSync(
    path.join(fixture.directory, "direct.test.mjs"),
    'import test from "node:test"\nimport assert from "node:assert"\ntest("direct", () => assert.ok(true))\n'
  )
  fs.writeFileSync(
    path.join(fixture.directory, "delegated.test.mjs"),
    'import test from "node:test"\nimport assert from "node:assert"\ntest("delegated", () => assert.ok(true))\n'
  )
  fs.writeFileSync(
    path.join(fixture.directory, "impl.test.mjs"),
    'import test from "node:test"\nimport assert from "node:assert"\ntest("impl", () => assert.ok(true))\n'
  )
  const create = async (providerID, id, title, variant, permissions) => {
    const sessionID = (await fixture.api("/session", {
      agent: "build",
      model: variant ? { providerID, id, variant } : { providerID, id },
      title,
      location: { directory: fixture.directory },
      ...(permissions ? { permissions } : {})
    })).data.id
    controllerSessions.add(sessionID)
    return sessionID
  }
  const contextOf = async (sessionID) =>
    JSON.stringify((await fixture.api("/session/" + sessionID + "/context")).data)
  const prompt = async (sessionID, text, marker) => {
    const start = fixture.requests.length
    await fixture.api("/session/" + sessionID + "/prompt", { text })
    if (marker)
      await fixture.wait(
        () => fixture.requests.slice(start).some((value) => JSON.stringify(value).includes(marker)),
        20000
      )
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
    return contextOf(sessionID)
  }
  const pendingFor = async (sessionID) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const pending = (await fixture.api("/permission/request")).data ?? []
      const found = pending.find((value) => value.sessionID === sessionID)
      if (found) return found
      await setTimeout(25)
    }
    return null
  }
  const reply = (sessionID, requestID, decision) =>
    fixture.api("/session/" + sessionID + "/permission/" + requestID + "/reply", { decision })

  const exact = await create("fixture", "executor", "A19 exact")
  await prompt(exact, "A19_WRITE", "direct.js")
  assert.equal(fs.readFileSync(path.join(fixture.directory, "direct.js"), "utf8"), "export const direct = 1\n")
  const testContext = await prompt(exact, "A19_TEST")
  assert.match(testContext, /Root Build cannot call shell/)
  assert.equal(fs.existsSync(path.join(fixture.directory, "exact-tested")), false)

  const exactStart = fixture.requests.length
  await prompt(exact, "A19_EXACT_DELEGATE")
  await fixture.wait(
    () =>
      fixture.requests.slice(exactStart).some(
        (value) =>
          value.model === "executor" &&
          value.tools?.length &&
          !controllerSessions.has(value.fixtureSessionID) &&
          JSON.stringify(value).includes("A19_EXACT_CHILD")
      ),
    20000
  )
  const exactChild = fixture.requests.slice(exactStart).find(
    (value) =>
      value.model === "executor" &&
      value.tools?.length &&
      !controllerSessions.has(value.fixtureSessionID) &&
      JSON.stringify(value).includes("A19_EXACT_CHILD")
  )
  assert.ok(exactChild, "exact executor delegated general")
  await fixture.api("/experimental/session/" + exactChild.fixtureSessionID + "/wait", {})
  await fixture.api("/experimental/session/" + exact + "/wait", {})
  assert.equal(
    fs.readFileSync(path.join(fixture.directory, "exact-delegated.js"), "utf8"),
    "export const exactDelegated = 1\n"
  )
  assert.match(await contextOf(exact), /A19 exact child report/)
  const denied = await prompt(exact, "A19_DENY")
  assert.match(denied, /Root Build cannot call shell/)
  assert.equal(fs.existsSync(path.join(fixture.directory, "direct-denied")), false)

  const asked = await prompt(exact, "A19_ASK")
  assert.match(asked, /Root Build cannot call shell/)
  assert.equal(fs.existsSync(path.join(fixture.directory, "direct-asked")), false)
  assert.equal(await pendingFor(exact), null)

  const variant = await create("fixture", "executor", "A19 exact variant", "high")
  await prompt(variant, "A19_VARIANT_WRITE", "variant.js")
  assert.equal(fs.readFileSync(path.join(fixture.directory, "variant.js"), "utf8"), "export const variant = 1\n")

  const implementation = await create("fixture", "executor", "A19 implementation")
  const planTurn = await nativeTurn(fixture, implementation, "A19_PLAN")
  const planTool = nativeTool(planTurn, "brief_transition")
  assert.equal(planTool.state?.status, "completed", JSON.stringify(planTool.state))
  const plansDirectory = path.join(fixture.directory, ".opencode", "plans")
  await fixture.wait(() =>
    fs.existsSync(plansDirectory) && fs.readdirSync(plansDirectory).some((file) =>
      fs.readFileSync(path.join(plansDirectory, file), "utf8").includes("A19 implementation routing plan")
    ),
    20000
  )
  await fixture.wait(() =>
    fixture.requests.some((value) =>
      value.fixtureSessionID === implementation &&
      JSON.stringify(value).includes("Harness automatic Handoff.")
    ),
    20000
  )
  implementationPlanFile = path.join(
    plansDirectory,
    fs.readdirSync(plansDirectory).find((file) =>
      fs.readFileSync(path.join(plansDirectory, file), "utf8").includes("A19 implementation routing plan")
    )
  )
  const planRowTurn = await nativeTurn(fixture, implementation, "A19_PLAN_ROW")
  assert.equal(
    planRowTurn.some((entry) =>
      entry.type === "assistant" &&
      (entry.content ?? []).some((part) => part.type === "tool" && part.name === "write")
    ),
    false
  )
  assert.match(fs.readFileSync(implementationPlanFile, "utf8"), /a19 \[not checked\]/)
  const implementTurn = await nativeTurn(fixture, implementation, "A19_IMPLEMENT")
  const implementTool = nativeTool(implementTurn, "brief_transition")
  assert.equal(implementTool.state?.status, "completed", JSON.stringify(implementTool.state))
  await fixture.wait(() =>
    fixture.requests.some((value) =>
      value.fixtureSessionID === implementation &&
      JSON.stringify(value).includes("Before editing, read the saved plan line by line")
    ),
    20000
  )
  await nativeTurn(fixture, implementation, "A19_IMPL_WRITE")
  await fixture.wait(
    () => fs.existsSync(path.join(fixture.directory, "impl.js")),
    20000
  )
  const implWrite = JSON.parse(await contextOf(implementation))
    .flatMap((entry) => entry.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "write")
    .at(-1)
  assert.equal(implWrite.state?.status, "completed", JSON.stringify(implWrite.state))
  assert.equal(implWrite.state?.input?.path, "impl.js")
  assert.equal(fs.readFileSync(path.join(fixture.directory, "impl.js"), "utf8"), "export const impl = 1\n")
  const implTestTurn = await nativeTurn(fixture, implementation, "A19_IMPL_TEST")
  const implTest = nativeTool(implTestTurn, "shell")
  assert.equal(implTest.state?.status, "error", JSON.stringify(implTest.state))
  assert.match(implTest.state?.error?.message ?? "", /Root Build cannot call shell/)
  assert.equal(fs.existsSync(path.join(fixture.directory, "impl-tested")), false)

  const lookalike = await create("other", "executor", "A19 lookalike")
  const direct = await prompt(lookalike, "A19_REJECT")
  assert.doesNotMatch(direct, /can edit only its managed plan/)
  assert.match(direct, /Root Build cannot write/)
  assert.equal(fs.existsSync(path.join(fixture.directory, "other.js")), false)

  const start = fixture.requests.length
  await fixture.api("/session/" + lookalike + "/prompt", { text: "A19_DELEGATE" })
  const childRequestOf = (from, token) => fixture.requests.slice(from).find(
    (value) =>
      value.model === "executor" && value.tools?.length &&
      !controllerSessions.has(value.fixtureSessionID) &&
      JSON.stringify(value).includes(token)
  )
  await fixture.wait(() => Boolean(childRequestOf(start, "A19_CHILD")))
  const childRequest = childRequestOf(start, "A19_CHILD")
  assert.ok(childRequest)
  await fixture.api("/experimental/session/" + childRequest.fixtureSessionID + "/wait", {})
  await fixture.api("/experimental/session/" + lookalike + "/wait", {})
  t.diagnostic("A19 delegated " + JSON.stringify({
    child: childRequest.fixtureSessionID,
    tools: JSON.parse(await contextOf(childRequest.fixtureSessionID))
      .flatMap((entry) => entry.type === "assistant" ? entry.content ?? [] : [])
      .filter((part) => part.type === "tool")
      .map((part) => ({
        name: part.name,
        status: part.state?.status,
        error: part.state?.error?.message,
        path: part.state?.input?.path
      }))
  }))
  assert.equal(fs.readFileSync(path.join(fixture.directory, "delegated.js"), "utf8"), "export const delegated = 1\n")
  assert.equal(fs.existsSync(path.join(fixture.directory, "delegated-tested")), true)
  const childContext = await contextOf(childRequest.fixtureSessionID)
  assert.match(childContext, /"path":"delegated\.js"/)
  assert.match(childContext, /delegated-tested/)
  assert.match(await contextOf(lookalike), /A19 child report/)

  const permLookalike = await create("other", "executor", "A19 lookalike permissions", undefined, [
    { action: "shell", resource: "*", effect: "allow" },
    { action: "shell", resource: "touch delegated-denied*", effect: "deny" },
    { action: "shell", resource: "touch delegated-asked*", effect: "ask" }
  ])
  const permStart = fixture.requests.length
  await fixture.api("/session/" + permLookalike + "/prompt", { text: "A19_PERM_DELEGATE" })
  await fixture.wait(() => Boolean(childRequestOf(permStart, "A19_PERM_CHILD")))
  const permChildRequest = childRequestOf(permStart, "A19_PERM_CHILD")
  assert.ok(permChildRequest)
  const permRequest = await pendingFor(permChildRequest.fixtureSessionID)
  assert.ok(permRequest, "delegated ask permission")
  assert.deepEqual(permRequest.resources, ["touch delegated-asked"])
  await reply(permChildRequest.fixtureSessionID, permRequest.id, "once")
  await fixture.api("/experimental/session/" + permChildRequest.fixtureSessionID + "/wait", {})
  await fixture.api("/experimental/session/" + permLookalike + "/wait", {})
  assert.equal(fs.existsSync(path.join(fixture.directory, "delegated-denied")), false)
  assert.equal(fs.existsSync(path.join(fixture.directory, "delegated-asked")), true)
  const permChildContext = await contextOf(permChildRequest.fixtureSessionID)
  assert.match(permChildContext, /permission\.rejected|denied|error/i)
  assert.match(permChildContext, /delegated-asked/)
  assert.match(await contextOf(permLookalike), /A19 permission report/)
})

test("a model switch applies to later turns while an earlier call keeps its native model and permissions", async (t) => {
  const gates = new Map()
  const gateFor = (name) => {
    if (!gates.has(name)) {
      let release
      const promise = new Promise((resolve) => { release = resolve })
      gates.set(name, { promise, release })
    }
    return gates.get(name)
  }
  t.after(() => {
    for (const value of gates.values()) value.release()
  })
  const launched = new Set()
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      permissions: [
        { action: "shell", resource: "*", effect: "allow" },
        { action: "shell", resource: "touch old-denied*", effect: "deny" },
        { action: "shell", resource: "touch old-asked*", effect: "ask" }
      ],
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        },
        other: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: async (input) => {
      const serialized = JSON.stringify(input)
      if (serialized.includes("A22_OLD_WRITE") && !launched.has("A22_OLD_WRITE")) {
        launched.add("A22_OLD_WRITE")
        await gateFor("old-write").promise
        return callEvent(input.model, "write", {
          path: "old.js",
          content: "export const old = 1\n"
        })
      }
      if (serialized.includes("A22_OLD_DENY") && !launched.has("A22_OLD_DENY")) {
        launched.add("A22_OLD_DENY")
        await gateFor("old-deny").promise
        return callEvent(input.model, "shell", { command: "touch old-denied" })
      }
      if (serialized.includes("A22_OLD_ASK") && !launched.has("A22_OLD_ASK")) {
        launched.add("A22_OLD_ASK")
        await gateFor("old-ask").promise
        return callEvent(input.model, "shell", { command: "touch old-asked" })
      }
      if (serialized.includes("A22_NEW_WRITE") && !launched.has("A22_NEW_WRITE")) {
        launched.add("A22_NEW_WRITE")
        return callEvent(input.model, "write", {
          path: "new.js",
          content: "export const newer = 1\n"
        })
      }
      return textEvent(input.model, "OK")
    }
  })
  const directory = fixture.directory
  const sessionID = (await fixture.api("/session", {
    agent: "general",
    model: { providerID: "other", id: "executor" },
    title: "A22 model switch",
    location: { directory }
  })).data.id
  const waitIdle = () => fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const modelNow = async () => (await fixture.api("/session/" + sessionID)).data.model
  const deployment = (model) => ({ providerID: model?.providerID, id: model?.id })
  const switchTo = (providerID, id) =>
    fixture.api("/session/" + sessionID + "/model", { model: { providerID, id } })
  const turnAfter = async (marker) => {
    const content = (await fixture.api("/session/" + sessionID + "/context")).data
    const index = content.findLastIndex((entry) => entry.type === "user" && entry.text === marker)
    assert.ok(index >= 0, marker + " marker")
    return content.slice(index + 1)
  }
  const assistantWith = (turn, name) => turn.find(
    (entry) =>
      entry.type === "assistant" &&
      (entry.content ?? []).some((part) => part.type === "tool" && part.name === name)
  )
  const startGated = async (marker) => {
    const start = fixture.requests.length
    await fixture.api("/session/" + sessionID + "/prompt", { text: marker })
    await fixture.wait(() =>
      fixture.requests.slice(start).some((value) => JSON.stringify(value).includes(marker))
    )
  }
  const pendingPermission = async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const pending = (await fixture.api("/permission/request")).data ?? []
      const found = pending.find((value) => value.sessionID === sessionID)
      if (found) return found
      await setTimeout(25)
    }
    return null
  }
  const reply = (requestID, decision) =>
    fixture.api("/session/" + sessionID + "/permission/" + requestID + "/reply", { decision })

  await startGated("A22_OLD_WRITE")
  assert.deepEqual(deployment(await modelNow()), { providerID: "other", id: "executor" })
  await switchTo("fixture", "executor")
  assert.deepEqual(deployment(await modelNow()), { providerID: "fixture", id: "executor" })
  gateFor("old-write").release()
  await waitIdle()

  const oldTurn = await turnAfter("A22_OLD_WRITE")
  const oldWrite = nativeTool(oldTurn, "write")
  assert.equal(oldWrite.state?.status, "completed", JSON.stringify(oldWrite.state))
  assert.equal(
    fs.readFileSync(path.join(directory, "old.js"), "utf8"),
    "export const old = 1\n"
  )
  assert.deepEqual(
    deployment(assistantWith(oldTurn, "write")?.model),
    { providerID: "other", id: "executor" }
  )

  await switchTo("other", "executor")
  await startGated("A22_OLD_DENY")
  assert.deepEqual(deployment(await modelNow()), { providerID: "other", id: "executor" })
  await switchTo("fixture", "executor")
  gateFor("old-deny").release()
  await waitIdle()

  const denyTurn = await turnAfter("A22_OLD_DENY")
  const denyTool = nativeTool(denyTurn, "shell")
  assert.equal(denyTool.state?.status, "error")
  assert.match(denyTool.state?.error?.message ?? "", /denied|rejected|permission/i)
  assert.equal(fs.existsSync(path.join(directory, "old-denied")), false)
  assert.deepEqual(
    deployment(assistantWith(denyTurn, "shell")?.model),
    { providerID: "other", id: "executor" }
  )

  await switchTo("other", "executor")
  await startGated("A22_OLD_ASK")
  assert.deepEqual(deployment(await modelNow()), { providerID: "other", id: "executor" })
  await switchTo("fixture", "executor")
  gateFor("old-ask").release()
  const askRequest = await pendingPermission()
  assert.ok(askRequest, "pending old-model ask")
  assert.equal(askRequest.sessionID, sessionID)
  assert.deepEqual(askRequest.resources, ["touch old-asked"])
  await reply(askRequest.id, "once")
  await waitIdle()

  const askTurn = await turnAfter("A22_OLD_ASK")
  const askTool = nativeTool(askTurn, "shell")
  assert.equal(askTool.state?.status, "completed", JSON.stringify(askTool.state))
  assert.equal(fs.existsSync(path.join(directory, "old-asked")), true)
  assert.deepEqual(
    deployment(assistantWith(askTurn, "shell")?.model),
    { providerID: "other", id: "executor" }
  )

  const newTurn = await nativeTurn(fixture, sessionID, "A22_NEW_WRITE")
  const newWrite = nativeTool(newTurn, "write")
  assert.equal(newWrite.state?.status, "completed", JSON.stringify(newWrite.state))
  assert.equal(
    fs.readFileSync(path.join(directory, "new.js"), "utf8"),
    "export const newer = 1\n"
  )
  assert.deepEqual(
    deployment(assistantWith(newTurn, "write")?.model),
    { providerID: "fixture", id: "executor" }
  )
})

test("budget applies its catalog cap without switching the session model", async (t) => {
  const fixture = await startNativeFixture(t, {
    prepare: async (configDirectory) => {
      const costs = path.join(configDirectory, "..", "xdg", "harness", "opencode-costs.json")
      await fs.promises.mkdir(path.dirname(costs), { recursive: true })
      await fs.promises.writeFile(costs, JSON.stringify({ dailyNativeUSD: 0.0001 }))
    },
    config: (baseURL) => ({
      model: "deepseek/deepseek-flash",
      providers: {
        deepseek: {
          package: "@ai-sdk/openai",
          activation: "enabled",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            "deepseek-flash": {
              name: "deepseek-flash",
              modelID: "deepseek-flash",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            },
            "deepseek-v4-pro": {
              modelID: "deepseek-v4-pro",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: (input) => textEvent(input.model, "OK")
  })
  const directory = fixture.directory
  const sessionID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "deepseek", id: "deepseek-flash", variant: "low" },
    title: "A23 budget",
    location: { directory }
  })).data.id
  const modelNow = async () => (await fixture.api("/session/" + sessionID)).data.model
  const selection = (model) => ({
    providerID: model?.providerID,
    id: model?.id,
    variant: model?.variant
  })
  const initial = selection(await modelNow())
  const waitIdle = () => fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const catalogModels = async () => {
    const models = []
    const collect = (value) => {
      if (Array.isArray(value)) value.forEach(collect)
      else if (value && typeof value === "object") {
        if (value.id && value.providerID) models.push(value)
        Object.values(value).forEach(collect)
      }
    }
    collect(await fixture.api("/model"))
    return models
  }
  const findPro = async () => (await catalogModels()).find(
    (model) => model.providerID === "deepseek" && model.id === "deepseek-v4-pro"
  )

  let proBefore
  for (let attempt = 0; attempt < 100 && !proBefore; attempt++) {
    proBefore = await findPro()
    if (!proBefore) await setTimeout(100)
  }
  const allModels = await catalogModels()
  assert.ok(
    proBefore,
    "Pro is listed before the cap: " +
      JSON.stringify(allModels.filter((model) => model.providerID === "deepseek").map((model) => [model.id, model.enabled]))
  )
  assert.notEqual(proBefore.enabled, false)

  const abort = new AbortController()
  const eventsResponse = await fetch(
    `http://127.0.0.1:${fixture.port}/api/event?types=rpc.harness.notify.warning`,
    { headers: { authorization: fixture.authorization }, signal: abort.signal }
  )
  assert.ok(eventsResponse.ok)
  let events = ""
  const eventTask = (async () => {
    for await (const chunk of eventsResponse.body)
      events += Buffer.from(chunk).toString()
  })().catch(() => {})
  t.after(async () => {
    abort.abort()
    await eventTask
  })

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A23_FIRST" })
  await waitIdle()
  await fixture.wait(() => events.includes("Дневной бюджет DeepSeek"), 30000)

  assert.match(events, /Pro отключён до конца суток/)
  const proAfter = await findPro()
  assert.ok(!proAfter || proAfter.enabled === false)
  assert.deepEqual(selection(await modelNow()), initial)

  await fixture.api("/session/" + sessionID + "/prompt", { text: "A23_SECOND" })
  await waitIdle()
  assert.deepEqual(selection(await modelNow()), initial)
})

test("native delegated test receipts belong to the current parent plan", async (t) => {
  let directory
  let sibling
  const launched = new Set()
  const executed = new Set()
  const order = [
    "A11_PLAN",
    "A11_WRITE",
    "A11_IMPLEMENT",
    "A11_CHECK",
    "A11_B_CHILD",
    "A11_COMPLETE",
    "A11_OTHER",
    "A11_COMPLETE2",
    "A11_DIR",
    "A11_COMPLETE3",
    "A11_STALE",
    "A11_COMPLETE4",
    "A11_FRESH",
    "A11_FINAL"
  ]
  const check = 'node --test --test-name-pattern "^machine target$" machine.test.mjs'
  const planFile = () => {
    const plans = path.join(directory, ".opencode", "plans")
    const name = fs.readdirSync(plans).find((file) =>
      fs.readFileSync(path.join(plans, file), "utf8").includes("A11 fixture")
    )
    return path.join(plans, name)
  }
  const planText = () =>
    replaceSection(
      fs.readFileSync(planFile(), "utf8"),
      "## Acceptance criteria",
      "- A1 [not checked] Machine checked row | check: test " + check + " | inputs: machine.test.mjs"
    )
  const checkedPlanText = () =>
    replaceSection(
      fs.readFileSync(planFile(), "utf8"),
      "## Acceptance criteria",
      "- A1 [closed] Machine checked row | check: test " + check + " | inputs: machine.test.mjs"
    )
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      model: reference,
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
      agents: {
        build: { permissions: [{ action: "shell", resource: "*", effect: "allow" }] },
        general: { permissions: [{ action: "shell", resource: "*", effect: "allow" }] },
        explore: { permissions: [{ action: "shell", resource: "*", effect: "allow" }] }
      },
      providers: {
        fixture: {
          package: "@ai-sdk/openai",
          settings: { baseURL, apiKey: "fixture-key" },
          models: {
            model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
            executor: {
              modelID: "executor",
              capabilities: { tools: true },
              limit: { context: 1000000, output: 1000 }
            }
          }
        }
      }
    }),
    handler: (input) =>
      input.model === "executor" ? executorTurn(input) : controllerTurn(input)
  })
  directory = fixture.directory
  fs.writeFileSync(path.join(directory, "machine.test.mjs"), 'import { test } from "node:test"\ntest("machine target", () => {})\n')
  fs.writeFileSync(path.join(directory, "other.test.mjs"), 'import { test } from "node:test"\ntest("other target", () => {})\n')
  sibling = fs.mkdtempSync(path.join(path.dirname(directory), "harness-a11-sibling-"))
  fs.copyFileSync(path.join(directory, "machine.test.mjs"), path.join(sibling, "machine.test.mjs"))
  t.after(() => fs.rmSync(sibling, { recursive: true, force: true }))
  function executorTurn(input) {
    const serialized = JSON.stringify(input)
    const token = ["A11_OTHER", "A11_DIR", "A11_B_CHILD", "A11_STALE", "A11_FRESH", "A11_CHILD"].find(
      (value) => serialized.includes(value)
    )
    if (!token) return textEvent(input.model, "A11 child done")
    if (executed.has(token)) return textEvent(input.model, token + " reported")
    executed.add(token)
    if (token === "A11_OTHER")
      return callEvent(input.model, "shell", {
        command: 'node --test --test-name-pattern "^other target$" other.test.mjs'
      })
    if (token === "A11_DIR")
      return callEvent(input.model, "shell", { command: check, workdir: sibling })
    return callEvent(input.model, "shell", { command: check })
  }
  function controllerTurn(input) {
    const serialized = JSON.stringify(input)
    const step = order.find((token) => serialized.includes(token) && !launched.has(token))
    if (!step) return textEvent(input.model, "OK")
    launched.add(step)
    if (step === "A11_PLAN")
      return callEvent(input.model, "execute", {
        code: 'return await tools.brief_transition({"stage":"plan","handoff":"A11 fixture"})'
      })
    if (step === "A11_WRITE") {
      fs.writeFileSync(planFile(), planText())
      return textEvent(input.model, "A11 plan written")
    }
    if (step === "A11_CHECK") {
      fs.writeFileSync(planFile(), checkedPlanText())
      return textEvent(input.model, "A11 check written")
    }
    if (step === "A11_IMPLEMENT")
      return callEvent(input.model, "execute", {
        code: 'return await tools.brief_transition({"stage":"implement","handoff":"A11 implement"})'
      })
    if (step.startsWith("A11_COMPLETE") || step === "A11_FINAL")
      return callEvent(input.model, "execute", {
        code: 'return await tools.context_cache({"action":"complete"})'
      })
    return callEvent(input.model, "subagent", {
      model: "fixture/executor#low",
      agent: "general",
      description: "Run the machine check",
      prompt: step + " run"
    })
  }
  const create = async (title) => (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title,
    location: { directory }
  })).data.id
  const contextOf = async (sessionID) =>
    JSON.stringify((await fixture.api("/session/" + sessionID + "/context")).data)
  const prompt = async (sessionID, text, marker, timeout = 30000) => {
    const start = fixture.requests.length
    await fixture.api("/session/" + sessionID + "/prompt", { text })
    if (marker)
      await fixture.wait(
        () => fixture.requests.slice(start).some((value) => JSON.stringify(value).includes(marker)),
        timeout
      )
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
    return contextOf(sessionID)
  }
  const parent = await create("A11 parent")
  const stranger = await create("A11 stranger")
  const launch = async (sessionID, token) => {
    const context = await prompt(sessionID, token)
    const tail = context.slice(context.lastIndexOf('"' + token + '"'))
    t.diagnostic("A11 launch " + token + " " + tail.slice(0, 800))
    await fixture.wait(
      () =>
        fixture.requests.some((value) =>
          JSON.stringify(value).includes(token + " reported")
        ),
      20000
    )
    const childID = nativeTool(
      (await fixture.api("/session/" + sessionID + "/context")).data,
      "subagent"
    ).state?.metadata?.sessionID
    assert.match(childID, /^ses_/)
    await fixture.api("/experimental/session/" + childID + "/wait", {})
    const childContext = (await fixture.api("/session/" + childID + "/context")).data
    return { childID, shell: nativeTool(childContext, "shell") }
  }
  const unfinished = async (text) => {
    const context = await prompt(parent, text)
    const tail = context.slice(context.lastIndexOf('"' + text + '"'))
    t.diagnostic("A11 " + text + " " + tail.slice(0, 900))
    assert.match(tail, /Task acceptance is unfinished/)
    assert.match(tail, /machine check needs a recorded passing test run/)
    assert.match(tail, /A1 machine check needs a recorded passing test run for node --test --test-name-pattern/)
  }
  const assertPassed = (result, command, workdir) => {
    assert.equal(
      result.shell.state?.status,
      "completed",
      "child " + result.childID + " shell: " + JSON.stringify(result.shell.state)
    )
    assert.equal(result.shell.state?.input?.command, command)
    if (workdir) assert.equal(result.shell.state?.input?.workdir, workdir)
    assert.equal(result.shell.state?.metadata?.exit, 0)
    const output = result.shell.state?.content?.[0]?.text ?? ""
    assert.match(output, /pass 1/)
    t.diagnostic("A11 receipt " + result.childID + " " + JSON.stringify({
      command: result.shell.state?.input?.command,
      workdir: result.shell.state?.input?.workdir ?? null,
      status: result.shell.state?.status,
      exit: result.shell.state?.metadata?.exit,
      passed: /✔ machine target|✔ other target/.test(output)
    }))
  }

  const planStart = fixture.requests.length
  await prompt(parent, "A11_PLAN")
  await fixture.wait(
    () =>
      fs.existsSync(path.join(directory, ".opencode", "plans")) &&
      fs.readdirSync(path.join(directory, ".opencode", "plans")).length > 0,
    15000
  )
  await fixture.wait(
    () =>
      fixture.requests
        .slice(planStart)
        .some((value) => JSON.stringify(value).includes("Harness automatic Handoff.")),
    15000
  )
  await prompt(parent, "A11_WRITE")
  assert.match(fs.readFileSync(planFile(), "utf8"), /## Acceptance criteria/)
  const implementStart = fixture.requests.length
  const implemented = await prompt(parent, "A11_IMPLEMENT")
  assert.match(fs.readFileSync(planFile(), "utf8"), /A1 \[not checked\]/)
  t.diagnostic("A11 implement " + implemented.slice(-700))
  await fixture.wait(
    () =>
      fixture.requests
        .slice(implementStart)
        .some((value) => JSON.stringify(value).includes("Harness automatic Handoff.")),
    15000
  )
  await prompt(parent, "A11_CHECK", "A11_CHECK")
  assert.match(fs.readFileSync(planFile(), "utf8"), /A1 \[closed\]/)

  const strangerRun = await launch(stranger, "A11_B_CHILD")
  assertPassed(strangerRun, check)
  await unfinished("A11_COMPLETE")
  const otherRun = await launch(parent, "A11_OTHER")
  assertPassed(otherRun, 'node --test --test-name-pattern "^other target$" other.test.mjs')
  assert.match(otherRun.shell.state?.content?.[0]?.text ?? "", /✔ other target/)
  await unfinished("A11_COMPLETE2")
  const dirRun = await launch(parent, "A11_DIR")
  assertPassed(dirRun, check, sibling)
  await unfinished("A11_COMPLETE3")
  const staleRun = await launch(parent, "A11_STALE")
  assertPassed(staleRun, check)
  fs.appendFileSync(path.join(directory, "machine.test.mjs"), "// changed\n")
  await unfinished("A11_COMPLETE4")
  const freshRun = await launch(parent, "A11_FRESH")
  assertPassed(freshRun, check)
  const runs = [strangerRun, otherRun, dirRun, staleRun, freshRun]
  assert.equal(new Set(runs.map((run) => run.childID)).size, runs.length)
  const completed = await prompt(parent, "A11_FINAL")
  const finalTail = completed.slice(completed.lastIndexOf('"A11_FINAL"'))
  t.diagnostic("A11 final " + finalTail.slice(0, 1200))
  assert.match(finalTail, /Task acceptance completed/)
})

test("native plan editor edits only its bound plan while a writer is active", async (t) => {
  const launched = new Set()
  let fixtureDirectory
  let planFile
  let mcp
  let writerStep = 0
  let editorStep = 0
  let denyStep = 0
  const at = (serialized, token, build) => {
    if (!serialized.includes(token) || launched.has(token)) return null
    launched.add(token)
    return build()
  }
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => {
      fixtureDirectory = directory
      mcp = fixtureMcp(directory)
      return {
        model: reference,
        permissions: [
          { action: "shell", resource: "*", effect: "allow" },
          { action: "plan_edit", resource: "*", effect: "allow" }
        ],
        providers: {
          fixture: {
            package: "@ai-sdk/openai",
            settings: { baseURL, apiKey: "fixture-key" },
            models: {
              model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
              executor: {
                modelID: "executor",
                capabilities: { tools: true },
                limit: { context: 1000000, output: 1000 }
              }
            }
          }
        },
        mcp: { servers: mcp.servers }
      }
    },
    prepare: (configDirectory) => {
      fs.mkdirSync(path.join(configDirectory, "agents"), { recursive: true })
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../../opencode/agent/plan-editor.md"),
        path.join(configDirectory, "agents/plan-editor.md")
      )
    },
    handler: async (input) => {
      const serialized = JSON.stringify(input)
      const marker = (name) => path.join(fixtureDirectory, name)
      const waitMarker = async (name) => {
        for (let attempt = 0; attempt < 800; attempt++) {
          if (fs.existsSync(marker(name))) return
          await setTimeout(25)
        }
        throw new Error("timed out waiting for " + name)
      }
      if (input.model === "executor" && serialized.includes("A42_WRITER_CHILD")) {
        const step = writerStep++
        if (step === 0)
          return callEvent(input.model, "plan_edit", {
            criteria: [{
              id: "A42W.1",
              criterion: "Writer must not edit the managed plan",
              check: "source opencode/plan-store.mjs:1049"
            }]
          })
        if (step === 1)
          return callEvent(input.model, "write", {
            path: "a42-writer-output.txt",
            content: "writer kept its result\n"
          })
        await waitMarker("a42-editor-done")
        return textEvent(input.model, "A42 writer done")
      }
      if (input.model === "executor" && serialized.includes("A42_EDITOR_CHILD")) {
        const step = editorStep++
        if (step === 0) {
          await waitMarker("a42-editor-go")
          return callEvent(input.model, "edit", {
            path: marker("a42-code.txt"),
            oldString: "protected code",
            newString: "changed code"
          })
        }
        if (step === 1)
          return callEvent(input.model, "shell", { command: "touch a42-shell-marker" })
        if (step === 2)
          return callEvent(input.model, "execute", {
            code: 'return await tools.playwright.browser_tabs({action: "list"})'
          })
        if (step === 3)
          return callEvent(input.model, "tokensave_tokensave_str_replace", {
            path: "a42-mcp-target.txt",
            old_str: "a",
            new_str: "b"
          })
        if (step === 4)
          return callEvent(input.model, "plan_edit", {
            file: marker("a42-other-plan.md"),
            criteria: [{
              id: "A42N.FOREIGN",
              criterion: "Foreign plan must stay untouched",
              check: "source opencode/plan-store.mjs:1049"
            }]
          })
        if (step === 5)
          return callEvent(input.model, "plan_edit", {
            criteria: [{
              id: "A42N.1",
              criterion: "Native future criterion added by the bound editor",
              check: "source opencode/plan-store.mjs:1049"
            }]
          })
        if (step === 6)
          return callEvent(input.model, "plan_edit", {
            criteria: [{
              id: "A42N.1",
              evidence: "source a42-code.txt:1 => protected code remains"
            }]
          })
        return textEvent(input.model, "A42 editor done")
      }
      if (input.model !== "executor" && serialized.includes("A42_DENY_SECOND")) {
        const step = denyStep++
        if (step === 0)
          return callEvent(input.model, "subagent", {
            model: "fixture/executor#low",
            agent: "plan-editor",
            description: "Second plan editor",
            prompt: "A42_SECOND_EDITOR_CHILD"
          })
        if (step === 1)
          return callEvent(input.model, "subagent", {
            model: "fixture/executor#low",
            agent: "general",
            description: "Second writer",
            prompt: "A42_SECOND_WRITER_CHILD"
          })
        if (step === 2)
          return callEvent(input.model, "plan_edit", {
            criteria: [{
              id: "A42P.1",
              criterion: "Parent must not edit the managed plan directly",
              check: "source opencode/plan-store.mjs:1049"
            }]
          })
        return textEvent(input.model, "A42 second done")
      }
      return at(serialized, "A42_PLAN", () =>
        callEvent(input.model, "brief_transition", {
          stage: "plan",
          handoff: "A42 native managed plan\n\n## Acceptance criteria\n- A42N.0 [not checked] Native baseline criterion | check: source opencode/plan-store.mjs:1049"
        })
      ) ?? at(serialized, "A42_PRIME", () => {
        fs.writeFileSync(
          planFile,
          fs.readFileSync(planFile, "utf8").replace(
            "## Acceptance criteria\n- A42N.0 [not checked] Native baseline criterion | check: source opencode/plan-store.mjs:1049",
            "## Acceptance criteria\n- A42N.0 [not checked] Native baseline criterion | check: source opencode/plan-store.mjs:1049\n- A42N.0B [not checked] Native primed baseline criterion | check: source opencode/plan-store.mjs:1049"
          )
        )
        return textEvent(input.model, "A42 plan primed")
      }) ?? at(serialized, "A42_WRITER", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "general",
          description: "Concurrent writer",
          prompt: "A42_WRITER_CHILD"
        })
      ) ?? at(serialized, "A42_EDITOR", () =>
        callEvent(input.model, "subagent", {
          model: "fixture/executor#low",
          agent: "plan-editor",
          description: "Bound plan editor",
          prompt: "A42_EDITOR_CHILD"
        })
      ) ?? textEvent(input.model, "A42 parent idle")
    }
  })
  const planFiles = () => {
    const directory = path.join(fixture.directory, ".opencode", "plans")
    return fs.existsSync(directory)
      ? fs.readdirSync(directory).map((name) => path.join(directory, name))
      : []
  }
  const contextOf = async (sessionID) =>
    (await fixture.api("/session/" + sessionID + "/context")).data
  const toolsOf = (context, name) => {
    const found = []
    for (const entry of context) {
      if (entry.type !== "assistant") continue
      for (const part of entry.content ?? [])
        if (part.type === "tool" && part.name === name) found.push(part)
    }
    return found
  }
  const toolWith = (context, name, token) => {
    const found = toolsOf(context, name).filter((part) =>
      JSON.stringify(part.state?.input ?? {}).includes(token)
    )
    assert.ok(found.length, "tool " + name + " for " + token)
    return found.at(-1)
  }
  const childOf = (context, token) => {
    const tool = toolWith(context, "subagent", token)
    assert.equal(tool.state?.status, "completed", JSON.stringify(tool.state))
    assert.match(tool.state?.metadata?.sessionID ?? "", /^ses_/)
    return tool.state.metadata.sessionID
  }
  const turnUntil = async (sessionID, text, predicate) => {
    await fixture.api("/session/" + sessionID + "/prompt", { text })
    const deadline = Date.now() + 20000
    let last
    while (Date.now() < deadline) {
      const context = await contextOf(sessionID)
      const index = context.findLastIndex(
        (entry) => entry.type === "user" && entry.text === text
      )
      if (index >= 0) {
        last = context.slice(index + 1)
        if (predicate(last)) return last
      }
      await setTimeout(25)
    }
    assert.fail("turn " + text + " did not finish: " + JSON.stringify(last).slice(0, 1500))
  }
  const hasTool = (turn, name, token, status) =>
    toolsOf(turn, name).some((part) =>
      JSON.stringify(part.state?.input ?? {}).includes(token) &&
      (status === undefined || part.state?.status === status)
    )
  const session = await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    title: "A42 native plan editor",
    location: { directory: fixture.directory }
  })
  const parentID = session.data.id

  await fixture.api("/session/" + parentID + "/prompt", { text: "A42_PLAN" })
  await fixture.wait(() => planFiles().length === 1)
  await fixture.api("/experimental/session/" + parentID + "/wait", {})
  await fixture.wait(
    () => fixture.requests.some((value) => JSON.stringify(value).includes("Harness automatic Handoff.")),
    10000
  )
  planFile = planFiles()[0]
  fs.writeFileSync(path.join(fixture.directory, "a42-code.txt"), "protected code\n")
  const otherPlan = path.join(fixture.directory, "a42-other-plan.md")
  fs.writeFileSync(
    otherPlan,
    "## Acceptance criteria\n- A42N.FOREIGN [not checked] Foreign plan must stay untouched | check: source opencode/plan-store.mjs:1049\n"
  )
  const otherBefore = fs.readFileSync(otherPlan, "utf8")
  const primeTurn = await nativeTurn(fixture, parentID, "A42_PRIME")
  assert.equal(toolsOf(primeTurn, "edit").length, 0)
  const planBefore = fs.readFileSync(planFile, "utf8")
  assert.match(planBefore, /A42N\.0 \[not checked\] Native baseline criterion/)

  await turnUntil(
    parentID,
    "A42_WRITER",
    (turn) => hasTool(turn, "subagent", "A42_WRITER_CHILD", "completed")
  )
  await fixture.wait(() => fs.existsSync(path.join(fixture.directory, "a42-writer-output.txt")))
  await turnUntil(
    parentID,
    "A42_EDITOR",
    (turn) => hasTool(turn, "subagent", "A42_EDITOR_CHILD", "completed")
  )
  const afterEditorLaunch = await contextOf(parentID)
  const writerID = childOf(afterEditorLaunch, "A42_WRITER_CHILD")
  const editorID = childOf(afterEditorLaunch, "A42_EDITOR_CHILD")
  assert.notEqual(writerID, editorID)

  const denyTurn = await turnUntil(
    parentID,
    "A42_DENY_SECOND",
    (turn) =>
      hasTool(turn, "subagent", "A42_SECOND_EDITOR_CHILD", "error") &&
      hasTool(turn, "subagent", "A42_SECOND_WRITER_CHILD", "error") &&
      hasTool(turn, "plan_edit", "A42P.1", "error")
  )
  const secondEditor = toolWith(denyTurn, "subagent", "A42_SECOND_EDITOR_CHILD")
  assert.equal(secondEditor.state?.status, "error")
  assert.match(secondEditor.state?.error?.message ?? "", /already active/i)
  const secondWriter = toolWith(denyTurn, "subagent", "A42_SECOND_WRITER_CHILD")
  assert.equal(secondWriter.state?.status, "error")
  assert.match(secondWriter.state?.error?.message ?? "", /writer is already active|already active/i)
  const parentEdit = toolWith(denyTurn, "plan_edit", "A42P.1")
  assert.equal(parentEdit.state?.status, "error")
  assert.match(parentEdit.state?.error?.message ?? "", /Only the active plan editor child/)

  fs.writeFileSync(path.join(fixture.directory, "a42-editor-go"), "")
  await fixture.api("/experimental/session/" + editorID + "/wait", {})
  const editorContext = await contextOf(editorID)
  const editTool = toolWith(editorContext, "edit", "a42-code.txt")
  const shellTool = nativeTool(editorContext, "shell")
  const executeTool = nativeTool(editorContext, "execute")
  const mcpTool = nativeTool(editorContext, "tokensave_tokensave_str_replace")
  for (const tool of [editTool, shellTool, executeTool, mcpTool]) {
    assert.equal(tool.state?.status, "error")
    assert.match(
      tool.state?.error?.message ?? "",
      /No tool named "(edit|shell|execute|tokensave_tokensave_str_replace)" is currently available/
    )
  }
  const editorRequest = fixture.requests.find(
    (value) =>
      value.fixtureSessionID === editorID &&
      value.model === "executor" &&
      Array.isArray(value.tools)
  )
  assert.ok(editorRequest, "editor fixture request")
  const editorTools = editorRequest.tools.map(
    (value) => value.function?.name ?? value.name
  )
  for (const name of ["edit", "shell", "execute", "tokensave_tokensave_str_replace"])
    assert.equal(editorTools.includes(name), false, name + ": " + editorTools.join(","))
  assert.ok(editorTools.includes("plan_edit"), editorTools.join(","))
  assert.ok(editorTools.includes("read"), editorTools.join(","))
  const foreignTool = toolWith(editorContext, "plan_edit", "A42N.FOREIGN")
  assert.ok(foreignTool, "foreign plan_edit attempt")
  assert.equal(fs.readFileSync(otherPlan, "utf8"), otherBefore)
  const edits = toolsOf(editorContext, "plan_edit").filter((part) =>
    ["A42N.1"].some((id) => JSON.stringify(part.state?.input ?? {}).includes(id)) &&
    part.state?.status === "completed"
  )
  assert.equal(edits.length, 2, JSON.stringify(toolsOf(editorContext, "plan_edit").map((part) => part.state?.status)))
  assert.match(edits[0].state?.content?.[0]?.text ?? "", /Revision [0-9a-f]{64}/)
  assert.match(edits[1].state?.content?.[0]?.text ?? "", /Revision [0-9a-f]{64}/)
  assert.ok(
    fixture.requests.some((value) =>
      value.fixtureSessionID === editorID && value.model === "executor"
    ),
    "editor ran on the fixture provider"
  )

  fs.writeFileSync(path.join(fixture.directory, "a42-editor-done"), "")
  await fixture.api("/experimental/session/" + writerID + "/wait", {})
  const writerContext = await contextOf(writerID)
  const writerEdit = toolWith(writerContext, "plan_edit", "A42W.1")
  assert.equal(writerEdit.state?.status, "error")
  assert.match(writerEdit.state?.error?.message ?? "", /Only the active plan editor child/)

  const planAfter = fs.readFileSync(planFile, "utf8")
  assert.equal(fs.readFileSync(path.join(fixture.directory, "a42-code.txt"), "utf8"), "protected code\n")
  assert.equal(fs.existsSync(path.join(fixture.directory, "a42-shell-marker")), false)
  assert.equal(fs.existsSync(mcp.written), false)
  assert.equal(fs.readFileSync(otherPlan, "utf8"), otherBefore)
  assert.equal(
    fs.readFileSync(path.join(fixture.directory, "a42-writer-output.txt"), "utf8"),
    "writer kept its result\n"
  )
  assert.match(planAfter, /- A42N\.1 \[not checked\] Native future criterion added by the bound editor \| check: source opencode\/plan-store\.mjs:1049/)
  assert.match(planAfter, /- A42N\.FOREIGN \[not checked\] Foreign plan must stay untouched/)
  assert.match(planAfter, /source: a42-code\.txt:1 => protected code remains/)
  assert.equal((planAfter.match(/A42N\.1 /g) ?? []).length, 1)
  assert.match(planAfter, /A42N\.0 \[not checked\] Native baseline criterion/)
})
