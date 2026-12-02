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
import {
  configureSubagentAgents,
  researchProfiles,
  subagentProfiles,
  workerProfiles
} from "../../opencode/subagent-routing.mjs"
import { observationDirectory } from "../../opencode/observations.mjs"
import { createPlan, planKey, replaceSection } from "../../opencode/plan-store.mjs"
import { registerContextCache } from "../../opencode/evidence-cache.mjs"
import { taskCheckpoint } from "../../opencode/task-checkpoint.mjs"
import { cachePolicy } from "../../opencode/cache-policy.mjs"

function sandbox(t, beforeCleanup = async () => {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-opencode-"))
  t.after(async () => {
    await beforeCleanup()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function runInstaller(home, extraEnv = {}) {
  return (configDirectory, ...args) =>
    spawnSync(
      "bash",
      [path.resolve(import.meta.dirname, "../../install.sh"), ...args],
      {
        env: {
          ...process.env,
          HOME: home,
          SHELL: "/bin/bash",
          OPENCODE_CONFIG_DIR: configDirectory,
          ...extraEnv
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
  const absoluteHarnessCore = path.resolve(
    import.meta.dirname,
    "../../rules/core.md"
  )
  fs.writeFileSync(
    settings,
    `{ // user config
 "instructions": ${JSON.stringify([
   "custom.md",
   "~/.config/harness/repo/rules/core.md",
   absoluteHarnessCore
 ])},
 "plugins": ["custom-plugin", "opencode-kimi-v2"],
 "commands": {"handoff": {"template": "Personal handoff"}},
 "agents": {"plan": {"disable": true}},
}`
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
  assert.deepEqual(loadConfig(directory).current.instructions, [
    "custom.md",
    "~/.config/harness/repo/rules/core.md",
    "~/.config/harness/repo/opencode/AGENTS.md"
  ])
  assert.deepEqual(loadConfig(directory).current.plugins, [
    "./plugins/harness/qwen-oauth",
    "opencode-kimi-v2",
    "./plugins/harness/kimi-tuning",
    "./plugins/harness/opencode-go-tuning",
    "custom-plugin"
  ])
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

test("OpenCode installs a concrete model when the default variable is missing", (t) => {
  const home = sandbox(t)
  const fallback = runInstaller(home, { OPENCODE_DEFAULT_MODEL: "" })
  const configured = runInstaller(home, { OPENCODE_DEFAULT_MODEL: "custom/model" })

  const fallbackDirectory = path.join(home, "fallback")
  fs.mkdirSync(fallbackDirectory, { recursive: true })
  const installed = fallback(fallbackDirectory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  const fallbackConfig = readConfig(path.join(fallbackDirectory, "opencode.jsonc"))
  assert.equal(fallbackConfig.model, "opencode-go/deepseek-v4.1-flash")
  assert.equal(
    fallbackConfig.agents.compaction.model,
    "opencode-go/deepseek-v4.1-flash#low"
  )
  const fallbackCheck = fallback(fallbackDirectory, "--check")
  assert.equal(fallbackCheck.status, 0, fallbackCheck.stderr + fallbackCheck.stdout)

  const configuredDirectory = path.join(home, "configured")
  fs.mkdirSync(configuredDirectory, { recursive: true })
  const kept = configured(configuredDirectory)
  assert.equal(kept.status, 0, kept.stderr + kept.stdout)
  const configuredConfig = readConfig(path.join(configuredDirectory, "opencode.jsonc"))
  assert.equal(configuredConfig.model, "{env:OPENCODE_DEFAULT_MODEL}")
  assert.equal(
    configuredConfig.agents.compaction.model,
    "{env:OPENCODE_DEFAULT_MODEL}#low"
  )
  const configuredCheck = configured(configuredDirectory, "--check")
  assert.equal(configuredCheck.status, 0, configuredCheck.stderr + configuredCheck.stdout)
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
  assert.equal(loaded.agents.compaction.model, "{env:OPENCODE_DEFAULT_MODEL}#low")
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
  assert.equal(stale.agents.compaction.model, "{env:OPENCODE_DEFAULT_MODEL}#low")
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
        !JSON.stringify(input).includes("Summarize this conversation for continuation.")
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
      const completionMode = primary
        ? /TASK_NATIVE_COMPLETE_CLOSED/.test(JSON.stringify(input))
          ? "closed"
          : /TASK_NATIVE_COMPLETE_OPEN/.test(JSON.stringify(input))
            ? "open"
            : undefined
        : undefined
      const completeTask = completionMode && completedTask !== completionMode
      if (completeTask) completedTask = completionMode
      const callStage = completeTask ? `complete_${completionMode}` : briefStage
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
      const result = {
        id: "resp_fixture",
        object: "response",
        created_at: 1,
        status: "completed",
        model: "model",
        output: [item],
        usage
      }
      if (input.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.end(
          (transition || completeTask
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
        OPENCODE_CONFIG_DIR: config,
        XDG_CONFIG_HOME: path.join(directory, "xdg"),
        XDG_DATA_HOME: path.join(directory, "data"),
        XDG_STATE_HOME: path.join(directory, "state"),
        HARNESS_AUTO_OBSERVATIONS: "1"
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
            value.tools?.length &&
            value.prompt_cache_key === session.data.id
        )
    )
    const primary = requests
      .slice(start)
      .filter(
        (value) =>
          value.tools?.length && value.prompt_cache_key === session.data.id
      )
    const system = primary.map(instructionText).join("\n")
    if (agent === "build") {
      const request = primary[0]
      const names = ["read", "grep", "glob", "shell", "skill", "execute"]
      const descriptions = new Map(request.tools.map((tool) => {
        const { name, description } = tool.function ?? tool
        return [name, description]
      }))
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
    assert.match(system, /load `tokensave-routing`/, agent)
    assert.match(system, /call `tokensave_status\(\{\}\)`/, agent)
    assert.match(system, /verify the returned `project_root`/, agent)
    assert.match(system, /omit `graph_root` and `graph_branch`/, agent)
    assert.match(system, /compare `last_sync_at` with the HEAD commit time/, agent)
    assert.match(system, /Without an index, use local tools/, agent)
    assert.match(system, /Use MCP for indexed project files/, agent)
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
    assert.equal(fs.existsSync(path.join(directory, ".opencode/context-cache")), false, agent)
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
          handoff: JSON.stringify(value).includes("Summarize this conversation for continuation."),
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
          JSON.stringify(value).includes("Summarize this conversation for continuation.") &&
          !JSON.stringify(value).includes("Task plan:")
      ).length,
    1
  )
  eventsAbort.abort()
  await eventTask
  await wait(() =>
    requests
      .slice(manualStart)
      .some(
        (value) =>
          value.tools?.length &&
          !JSON.stringify(value).includes("Summarize this conversation for continuation.") &&
          JSON.stringify(value.input).includes("Handoff fixture")
      )
  )
  const continued = requests
    .slice(manualStart)
    .find(
      (value) =>
        value.tools?.length &&
        !JSON.stringify(value).includes("Summarize this conversation for continuation.") &&
        JSON.stringify(value.input).includes("Handoff fixture")
    )
  assert.match(JSON.stringify(continued.input), /Handoff fixture/)
  assert.match(JSON.stringify(continued.input), /Task plan: \.opencode\/plans\//)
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
          JSON.stringify(value).includes("Summarize this conversation for continuation.") &&
          !JSON.stringify(value).includes("Task plan:")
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
      JSON.stringify(value).includes("Summarize this conversation for continuation.")
    )
  assert.equal(flashHandoff?.model, "deepseek-flash")
  await wait(() =>
    requests
      .slice(handoffStart)
      .some((value) => JSON.stringify(value).includes("Task plan:"))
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
          !JSON.stringify(value).includes("Summarize this conversation for continuation.")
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
        !JSON.stringify(value).includes("Summarize this conversation for continuation.")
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
    /BRIEF_NATIVE_START|Answers: neutral nodata/
  )
  assert.equal(
    (JSON.stringify(implementationRequest).match(/BRIEF_NATIVE_ANSWERS/g) ?? [])
      .length,
    1
  )
  const briefSourceAfter = await api(`/session/${briefSource.data.id}`)
  assert.equal(briefSourceAfter.data.model.id, "deepseek-flash")
  assert.deepEqual(briefSourceAfter.data.permissions, briefSource.data.permissions)
  const blockedStart = requests.length
  await api(`/session/${briefSource.data.id}/prompt`, {
    text: "TASK_NATIVE_COMPLETE_OPEN"
  })
  await api(`/experimental/session/${briefSource.data.id}/wait`, {})
  assert.ok(requests.slice(blockedStart).some((value) =>
    JSON.stringify(value).includes("Task acceptance is unfinished: A1 [not checked]")
  ))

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
          "Task acceptance completed for"
        )
      )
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
    "tokensave_tokensave_str_replace",
    "tokensave_tokensave_multi_str_replace"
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
          HOME: directory,
          OPENCODE_CONFIG_DIR: directory,
          PLAYWRIGHT_MCP_EXTENSION_TOKEN: "test-token",
          PLAYWRIGHT_MCP_EXECUTABLE_PATH: ""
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
    "brief.mjs",
    "build-investigation.mjs",
    "evidence-cache.mjs",
    "loop-guard.mjs",
    "question-guard.mjs",
    "acceptance-consent.mjs",
    "empty-response.mjs",
    "first-response.mjs",
    "output-bounds.mjs",
    "handoff.mjs",
    "handoff-rpc.mjs",
    "plan-store.mjs",
    "test-receipts.mjs",
    "session-compaction.mjs",
    "task-checkpoint.mjs",
    "model-routing.mjs",
    "subagent-routing.mjs",
    "subagent-profiles.mjs",
    "observations.mjs",
    "lifecycle-metrics.mjs",
    "cost-policy.mjs",
    "cost-report.mjs",
    "endpoints.mjs",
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
  for (const folder of ["ai-hooks", "bin", "rules", "opencode/node_modules"]) {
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
        rpc: { register: async () => ({}) },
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

for (const automatic of [false, true]) {
  test(automatic
    ? "OpenCode refreshes the cost report when opted-in observation times out"
    : "OpenCode skips automatic observations by default", async (t) => {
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
      rpc: { register: async () => ({}) },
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
        HARNESS_AUTO_OBSERVATIONS: automatic ? "1" : "0",
        HARNESS_OBSERVATION_TIMEOUT_MS: "1",
        HARNESS_OBSERVATION_WAIT_MS: "5000"
      }
    }
  )
  assert.equal(result.status, 0, result.stderr + result.stdout)
  if (!automatic) {
    assert.doesNotMatch(result.stderr, /exceeded its time limit/)
    assert.equal(fs.existsSync(path.join(state, "harness/optimize/opencode/reports")), false)
    return
  }
  assert.match(result.stderr, /exceeded its time limit/)
  const reports = fs.readdirSync(
    path.join(state, "harness/optimize/opencode/reports")
  )
  assert.ok(
    reports.some((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)),
    "the budget report is written even when evidence collection times out"
  )
})
}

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
        rpc: { register: async () => ({}) },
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
      rpc: { register: async () => ({}) },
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
    const compact = async () => {
      const compaction = {
        sessionID,
        messages: [
          { role: "assistant", content: [{ type: "text", text: "TRANSCRIPT EVIDENCE" }] },
          { role: "user", content: [{ type: "text", text: "Harness skill instructions:\\nleaked" }] }
        ],
        system: [
          { type: "text", text: "COMPACTION SYSTEM" },
          { type: "text", text: "Harness skill instructions:\\nleaked" }
        ]
      };
      for (const handler of handlers.compaction) await handler(compaction);
      return compaction;
    };
    assert.equal(await run(80), 0);
    const native = await compact();
    assert.equal(native.result, undefined);
    assert.match(native.system.at(-1).text, /Summarize this conversation for continuation/);
    assert.doesNotMatch(JSON.stringify(native.messages), /Harness skill instructions|handoff instruction/);
    assert.doesNotMatch(JSON.stringify(native.system), /Harness skill instructions/);
    assert.equal(handlers.generate, undefined);
    assert.equal(handlers["model.request"], undefined);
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

test("compaction injects the continuation prompt into the native request without generate overrides", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import assert from 'node:assert/strict';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const handlers = {};
    const session = {
      hook: async (name, handler) => { (handlers[name] ??= []).push(handler); },
      get: async () => ({ location: { directory: process.env.TEST_PROJECT } }),
      context: async () => [],
      generate: async () => { throw new Error("compaction must use the native request"); }
    };
    await plugin.setup({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {}, list: async () => [] },
      rpc: { register: async () => ({}) },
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
    const compact = async (sessionID) => {
      const event = {
        sessionID,
        agent: "build",
        model: { providerID: "fixture", id: "model" },
        system: [
          { type: "text", text: "COMPACTION SYSTEM PREFIX" },
          { type: "text", text: "Harness skill instructions:\\nleaked" }
        ],
        messages: [
          { role: "assistant", content: [{ type: "text", text: "PREPARED TRANSCRIPT EVIDENCE" }] },
          { role: "user", content: [{ type: "text", text: "Harness skill instructions:\\nleaked" }] }
        ],
        tools: { compaction_tool: { description: "compaction tool" } },
        options: {}
      };
      for (const handler of handlers.compaction) await handler(event);
      return event;
    };
    const [first, second] = await Promise.all([compact("ses_first"), compact("ses_second")]);
    for (const event of [first, second]) {
      assert.equal(event.result, undefined);
      assert.deepEqual(event.system.slice(0, -1), [{ type: "text", text: "COMPACTION SYSTEM PREFIX" }]);
      assert.match(event.system.at(-1).text, /Summarize this conversation for continuation/);
      assert.match(JSON.stringify(event.messages), /PREPARED TRANSCRIPT EVIDENCE/);
      assert.doesNotMatch(JSON.stringify(event.messages), /Harness skill instructions/);
    }
    assert.equal(handlers.generate, undefined);
    assert.equal(handlers["model.request"], undefined);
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

test("OpenCode warns about #high in build for any provider", async (t) => {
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
      rpc: { register: async () => ({}) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () { for (const event of events) { yield event; await setTimeout(50); } })() },
      client: { tui: { showToast: async ({ body }) => toasts.push(body) } },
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
    assert.deepEqual(switched, [{ providerID: "deepseek", id: "deepseek-flash" }]);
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
      rpc: { register: async () => ({}) },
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

function checkpointFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-checkpoint-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const stored = new Map()
  const prompts = []
  const tools = new Map()
  const hooks = new Map()
  const file = path.join(directory, "fixture.mjs")
  fs.writeFileSync(file, "first\nsecond\nthird\n")
  const context = {
    location: { directory },
    storage: {
      get: async (key) => stored.get(key),
      set: async (key, value) => stored.set(key, structuredClone(value)),
      remove: async (key) => stored.delete(key)
    },
    session: {
      hook: async (name, callback) => { hooks.set(name, callback) },
      context: async () => [{
        type: "assistant",
        content: [{
          type: "tool",
          name: "execute",
          state: {
            status: "completed",
            content: [{
              type: "text",
              text: `file: fixture.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n1\tfirst\n2\tsecond\n3\tthird`
            }]
          }
        }]
      }],
      prompt: async (value) => { prompts.push(value) },
      wait: async () => {},
      get: async () => ({
        location: { directory },
        model: { providerID: "fixture", id: "model" }
      })
    },
    tool: {
      transform: async (edit) => edit({ add: (value) => tools.set(value.name, value) }),
      hook: async () => {}
    }
  }
  const plan = async (rows, { stage = "implementation", complete = false } = {}) => {
    const value = await createPlan(context, {
      sessionID: "source",
      directory,
      objective: "Checkpoint fixture",
      stage
    })
    const planFile = stored.get(planKey("source")).file
    fs.writeFileSync(
      planFile,
      replaceSection(
        fs.readFileSync(planFile, "utf8"),
        "## Acceptance criteria",
        rows.join("\n")
      )
    )
    if (complete) {
      await import("../../opencode/plan-store.mjs").then(({ completePlan }) =>
        completePlan(context, "source")
      )
    }
    return value
  }
  const cache = async () => {
    const memory = await registerContextCache(context)
    return memory.prepare("source", await context.session.context())
  }
  return { context, directory, stored, prompts, tools, hooks, plan, cache, file }
}

test("A1 auto compaction keeps one plan and cache reference and the first open criterion", async (t) => {
  const f = checkpointFixture(t)
  await f.plan([
    "- OLD1 [closed] OLD-STAGE-SHOULD-NOT-REPEAT | check: source fixture.mjs:1 | source: fixture.mjs:1 => first",
    "- NEW1 [not checked] NEW-RESULT-OPEN | check: test node --test --test-name-pattern='^A1 ' ai-hooks/test/test-opencode.mjs"
  ])
  const reference = await f.cache()
  const noisy = `${reference}\nOld summary: OLD-STAGE-SHOULD-NOT-REPEAT\nlog: 120 earlier lines`
  const checkpoint = await taskCheckpoint(f.context, "source", noisy)
  const repeated = await taskCheckpoint(f.context, "source", noisy)

  assert.ok(checkpoint)
  assert.equal(checkpoint.first, "NEW1", checkpoint.summary)
  assert.match(checkpoint.summary, /Task plan: \.opencode\/plans\//)
  assert.match(checkpoint.summary, /Cached context: \.opencode\/context-cache\//)
  assert.equal((checkpoint.summary.match(/Task plan:/g) ?? []).length, 1)
  assert.equal((checkpoint.summary.match(/Cached context:/g) ?? []).length, 1)
  assert.match(checkpoint.summary, /First open criterion: NEW1/)
  assert.match(checkpoint.summary, /Next step: run its declared check/)
  assert.doesNotMatch(checkpoint.summary, /OLD-STAGE-SHOULD-NOT-REPEAT/)
  assert.doesNotMatch(checkpoint.summary, /Old summary|earlier lines/)
  assert.doesNotMatch(checkpoint.summary, /Fixture step completed|## Objective/)
  assert.ok(checkpoint.summary.length <= cachePolicy.taskCheckpointChars)
  assert.equal(repeated.summary, checkpoint.summary)
})

async function installedOpenCodeFixture(t, { respond, pluginSource, compaction } = {}) {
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
  for (const name of ["agents", "plugins"]) fs.mkdirSync(path.join(config, name), { recursive: true })
  const plugin = path.join(config, "plugins/harness")
  fs.mkdirSync(plugin)
  fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify({
    name: "harness-a16",
    type: "module",
    exports: { "./server": "./server.mjs" }
  }))
  fs.writeFileSync(path.join(plugin, "server.mjs"), pluginSource ?? `
import harness from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../../opencode/harness.js")).href)}
export default { id: "harness", setup: async context => harness.setup(context) }
`)

  const requests = []
  server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    if (respond) return respond(input, response)
    const handoff = JSON.stringify(input).includes("Summarize this conversation for continuation.")
    const primary = Boolean(input.tools?.length) && !handoff
    const auto = JSON.stringify(input).includes("A16_AUTO")
    const usage = {
      input_tokens: primary && auto ? contextPolicy.opencode.startTokens : 1000,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 20,
      total_tokens: primary && auto ? contextPolicy.opencode.startTokens + 20 : 1020
    }
    requests.push({ handoff, primary, auto, input, usage, model: input.model })
    const text = handoff
      ? "## Objective\n- A16_SUMMARY: finish A16_AUTO_OPEN_CHECK and A16_MANUAL_OPEN_CHECK."
      : primary
        ? "A16 step completed."
        : "## Objective\n- A16 summary."
    const part = { type: "output_text", text, annotations: [] }
    const item = { id: "msg_a16", type: "message", role: "assistant", status: "completed", content: [part] }
    const result = { id: "resp_a16", object: "response", created_at: 1, status: "completed", model: "model", output: [item], usage }
    if (input.stream) {
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end([
        { type: "response.created", response: { ...result, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
        { type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text: "" } },
        { type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: text },
        { type: "response.output_text.done", output_index: 0, item_id: item.id, content_index: 0, text },
        { type: "response.content_part.done", output_index: 0, item_id: item.id, content_index: 0, part },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: result }
      ].map((value, sequence_number) => `event: ${value.type}\ndata: ${JSON.stringify({ ...value, sequence_number })}\n\n`).join(""))
      return
    }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify(result))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  fs.writeFileSync(path.join(config, "opencode.jsonc"), JSON.stringify({
    model: "fixture/model",
    compaction: compaction ?? {
      auto: true,
      buffer: contextPolicy.opencode.maxTokens - contextPolicy.opencode.startTokens,
      keep: { tokens: 0 }
    },
    providers: {
      fixture: {
        package: "@ai-sdk/openai",
        settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture-key" },
        models: { model: { modelID: "model", settings: { api: "chat" }, limit: { context: 1000000, output: 1000 } } }
      }
    }
  }))
  const reservation = createServer()
  await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve))
  const port = reservation.address().port
  await new Promise((resolve) => reservation.close(resolve))
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: directory,
    env: {
      ...env,
      OPENCODE_CONFIG_DIR: config,
      XDG_CONFIG_HOME: path.join(directory, "xdg"),
      XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state")
    },
    stdio: ["ignore", "pipe", "pipe"]
  })
  let log = ""
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { log += chunk })
  const wait = async (predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout
    while (child.exitCode === null && Date.now() < deadline) {
      if (await predicate()) return
      await setTimeout(25)
    }
    assert.fail(log.replace(/server password \S+/g, "server password [redacted]"))
  }
  await wait(() => /server password \S+/.test(log), 15000)
  const authorization = `Basic ${Buffer.from(`opencode:${log.match(/server password (\S+)/)[1]}`).toString("base64")}`
  const api = async (url, body, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`http://127.0.0.1:${port}/api${url}`, {
      method,
      headers: { authorization, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000)
    })
    assert.ok(response.ok, response.ok ? url : `${url}: ${response.status}: ${await response.text()}`)
    return response.status === 204 ? undefined : response.json()
  }
  const session = async (title, permissions) => (await api("/session", {
    agent: "build",
    title,
    location: { directory },
    model: { providerID: "fixture", id: "model" },
    permissions
  })).data.id
  return { directory, api, session, wait, requests }
}

test("installed OpenCode blocks concurrent duplicate managed tests", async (t) => {
  const command = 'node --test --test-name-pattern "^managed overlap$" managed.test.mjs'
  const fromRepo = (name) =>
    JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, `../../opencode/${name}`)).href)
  const pluginSource = `
import fs from "node:fs/promises"
import path from "node:path"
import harness from ${fromRepo("harness.js")}
import { createPlan, readPlan, replaceSection, updatePlan } from ${fromRepo("plan-store.mjs")}
import { testReceiptKey } from ${fromRepo("test-receipts.mjs")}
export default { id: "harness", setup: async context => {
  const teardown = await harness.setup(context)
  await context.session.hook("prompt", async ({ sessionID, prompt }) => {
    if (!prompt.text?.startsWith("A8_")) return
    const directory = context.location.directory
    let plan = await readPlan(context, sessionID)
    if (!plan) {
      plan = await createPlan(context, { sessionID, directory, objective: "Check overlap", stage: "planning" })
      const row = "- A1 [not checked] Check overlap | check: test " + ${JSON.stringify(command)} + " | inputs: managed.test.mjs"
      const text = await fs.readFile(plan.file, "utf8")
      await fs.writeFile(plan.file, replaceSection(text, "## Acceptance criteria", row))
      await updatePlan(context, { sessionID, stage: "implementation", remaining: "Run the managed test" })
    }
    if (prompt.text === "A8_AUDIT") {
      const receipt = await context.storage.get(testReceiptKey(sessionID, plan.id, "A1"))
      await fs.writeFile(path.join(directory, sessionID + ".receipt"), String(Boolean(receipt)))
    }
  })
  return teardown
} }`
  const dispatched = new Set()
  const offered = new Set()
  const { directory, api, session, wait } = await installedOpenCodeFixture(t, {
    pluginSource,
    compaction: { auto: false },
    respond(input, response) {
      for (const tool of input.tools ?? []) offered.add(tool.name)
      const marker = [...JSON.stringify(input).matchAll(/A8_(?:START|DUPLICATE|DENY|RETRY|AUDIT)/g)].at(-1)?.[0]
      const shell = marker && marker !== "A8_AUDIT" && !dispatched.has(marker)
      const item = shell
        ? {
            id: `fc_${marker}`, type: "function_call", call_id: `call_${marker}`,
            name: "shell", status: "completed",
            arguments: JSON.stringify({ command, background: marker === "A8_START" })
          }
        : {
            id: `msg_${marker ?? "fixture"}`, type: "message", role: "assistant", status: "completed",
            content: [{ type: "output_text", text: "Fixture step finished.", annotations: [] }]
          }
      if (shell) dispatched.add(marker)
      const result = {
        id: "resp_a8", object: "response", created_at: 1, status: "completed", model: "model",
        output: [item],
        usage: { input_tokens: 1000, output_tokens: 20, total_tokens: 1020 }
      }
      const events = [
        { type: "response.created", response: { ...result, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: shell
          ? { ...item, arguments: "", status: "in_progress" }
          : { ...item, content: [] } }
      ]
      if (shell)
        events.push({
          type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments
        })
      events.push(
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: result }
      )
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(events.map((event, sequence_number) =>
        `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(""))
    }
  })
  const first = await session("First managed check")
  const second = await session("Second managed check")
  const denied = await session("Permission prompt", [{ action: "shell", resource: "*", effect: "ask" }])
  const marker = name => path.join(directory, name)
  fs.writeFileSync(marker("managed.test.mjs"), `
import fs from "node:fs"
import { test } from "node:test"
import { setTimeout } from "node:timers/promises"
test("managed overlap", async () => {
  fs.appendFileSync("started", process.env.OPENCODE_SESSION_ID + "\\n")
  if (process.env.OPENCODE_SESSION_ID === ${JSON.stringify(first)}) {
    for (let attempt = 0; attempt < 400 && !fs.existsSync("release"); attempt++) await setTimeout(25)
    if (!fs.existsSync("release")) throw new Error("Missing test release")
  }
  fs.appendFileSync("finished", process.env.OPENCODE_SESSION_ID + "\\n")
})
`)
  t.after(() => { if (fs.existsSync(directory)) fs.writeFileSync(marker("release"), "") })
  const starts = () => fs.readFileSync(marker("started"), "utf8").trim().split("\n")
  const prompt = (id, text) => api(`/session/${id}/prompt`, { text })
  const attempt = async (id, name) => {
    const { data } = await api(`/session/${id}/message`)
    const part = data.flatMap(message => message.content ?? []).find(value => value.id === `call_${name}`)
    return part?.state && ["completed", "error"].includes(part.state.status) ? part.state : undefined
  }
  await prompt(first, "A8_START")
  try {
    await wait(async () => fs.existsSync(marker("started")) && await attempt(first, "A8_START"), 5000)
  } catch (error) {
    const { data } = await api(`/session/${first}/message`)
    assert.fail(`${error.message}\nTools: ${[...offered]}\n${JSON.stringify(data.map(({ content, error }) => ({ content, error })))}`)
  }
  await prompt(second, "A8_DUPLICATE")
  await wait(() => attempt(second, "A8_DUPLICATE"))
  assert.deepEqual(starts(), [first], "overlapping managed calls spawned a second test process")
  assert.match(JSON.stringify(await attempt(second, "A8_DUPLICATE")), /managed test is already running/i)
  await prompt(second, "A8_AUDIT")
  await wait(() => fs.existsSync(marker(`${second}.receipt`)))
  assert.equal(fs.readFileSync(marker(`${second}.receipt`), "utf8"), "false")

  fs.writeFileSync(marker("release"), "")
  const { shellID } = (await attempt(first, "A8_START")).metadata
  await wait(async () => (await api(`/shell/${shellID}`)).data.status === "exited")
  assert.ok(fs.existsSync(marker("finished")))
  await prompt(denied, "A8_DENY")
  let permission
  await wait(async () => {
    ;[permission] = (await api(`/session/${denied}/permission`)).data
    return permission
  })
  await api(`/session/${denied}/permission/${permission.id}/reply`, { decision: "reject" })
  await wait(() => attempt(denied, "A8_DENY"))
  await prompt(second, "A8_RETRY")
  await wait(() => attempt(second, "A8_RETRY"))
  assert.deepEqual(starts(), [first, second])
  assert.equal((await attempt(second, "A8_RETRY")).metadata.exit, 0)
  await prompt(second, "A8_AUDIT")
  await wait(() => fs.readFileSync(marker(`${second}.receipt`), "utf8") === "true")
})

test("A16 A17 installed OpenCode resumes once after auto and manual compaction with usage metadata", async (t) => {
  const { directory, api, session, wait, requests } = await installedOpenCodeFixture(t)
  const resumedAfter = (start) => {
    const slice = requests.slice(start)
    const index = slice.findIndex((value) => value.handoff)
    return index === -1 ? null : slice.slice(index + 1).find((value) => value.primary) ?? null
  }
  const compactionMessage = async (sessionID) => {
    const messages = (await api(`/session/${sessionID}/message`)).data
    return messages.find(
      (value) => value.type === "compaction" && value.status === "completed"
    )
  }

  const autoSession = await session("A16 auto")
  const autoStart = requests.length
  await api(`/session/${autoSession}/prompt`, {
    text: "A16_AUTO_STAGE_ONE is closed. A16_AUTO_OPEN_CHECK remains open."
  })
  await wait(() => requests.slice(autoStart).some((value) => value.primary))
  const autoCompactionStart = requests.length
  await api(`/session/${autoSession}/prompt`, {
    text: "A16_AUTO_NEXT_STEP. Continue A16_AUTO_OPEN_CHECK."
  })
  await wait(() => Boolean(resumedAfter(autoCompactionStart)))
  const autoResume = resumedAfter(autoCompactionStart)
  assert.doesNotMatch(JSON.stringify(autoResume.input), /A16_AUTO_STAGE_ONE/)
  assert.match(JSON.stringify(autoResume.input), /A16_SUMMARY|A16_AUTO_OPEN_CHECK/)
  const autoMessage = await compactionMessage(autoSession)
  assert.ok(autoMessage)
  assert.deepEqual(autoMessage.tokens, {
    input: 1000,
    output: 20,
    reasoning: 0,
    cache: { read: 0, write: 0 }
  })
  assert.equal(autoMessage.cost, 0)

  const manualSession = await session("A16 manual")
  const manualPrompt = requests.length
  await api(`/session/${manualSession}/prompt`, {
    text: "A16_MANUAL_STAGE_ONE is closed. A16_MANUAL_OPEN_CHECK remains open."
  })
  await wait(() => requests.slice(manualPrompt).some((value) => value.primary))
  const manualStart = requests.length
  await api(`/session/${manualSession}/command`, { name: "handoff", text: "" })
  await wait(() => Boolean(resumedAfter(manualStart)))
  const manualResume = resumedAfter(manualStart)
  assert.doesNotMatch(JSON.stringify(manualResume.input), /A16_MANUAL_STAGE_ONE/)
  assert.match(JSON.stringify(manualResume.input), /Task plan: \.opencode\/plans\//)
  const manualSlice = requests.slice(manualStart)
  const firstHandoff = manualSlice.findIndex((value) => value.handoff)
  assert.equal(manualSlice.slice(firstHandoff + 1).filter((value) => value.primary).length, 1)
  const manualMessage = await compactionMessage(manualSession)
  assert.ok(manualMessage)
  assert.deepEqual(manualMessage.tokens, {
    input: 1000,
    output: 20,
    reasoning: 0,
    cache: { read: 0, write: 0 }
  })
  assert.equal(manualMessage.cost, 0)

  const compactions = requests.filter((value) => value.handoff)
  assert.ok(compactions.length >= 2)
  assert.ok(compactions.every((value) => value.model === "model"))
  assert.ok(
    compactions.every((value) =>
      JSON.stringify(value.input).includes("Summarize this conversation for continuation.")
    )
  )
  assert.ok(
    compactions.every(
      (value) => !JSON.stringify(value.input).includes("Harness skill instructions")
    )
  )

  const primary = requests.filter((value) => value.primary)
  assert.ok(primary.length >= 3)
  assert.ok(primary.every((value) => value.model === "model"))
  assert.ok(primary.every((value) => value.usage && value.usage.input_tokens_details))
  assert.ok(primary.every((value) => value.usage.input_tokens_details.cached_tokens === 0))
  assert.equal(fs.existsSync(path.join(directory, ".opencode/context-cache")), false)
})

function agentEditor(state) {
  return {
    state,
    get: (id) => state[id],
    list: () => Object.values(state),
    update: (id, apply) => {
      state[id] ??= { id }
      apply(state[id])
    }
  }
}

function subagentState(overrides = {}) {
  return {
    ...Object.fromEntries(
      subagentProfiles.map((id) => [
        id,
        {
          id,
          name: id,
          description: id,
          mode: "subagent",
          permissions: [{ action: "*", resource: "*", effect: "allow" }]
        }
      ])
    ),
    build: {
      id: "build",
      mode: "primary",
      permissions: [{ action: "*", resource: "*", effect: "allow" }]
    },
    ask: {
      id: "ask",
      mode: "primary",
      permissions: [{ action: "*", resource: "*", effect: "allow" }]
    },
    ...overrides
  }
}

function permissionEffect(agent, action, resource = "*") {
  return agent.permissions.findLast(
    (rule) =>
      path.matchesGlob(action, rule.action) &&
      path.matchesGlob(resource, rule.resource)
  )?.effect
}

for (const [label, filename] of [
  ["JSONC", "opencode.jsonc"],
  ["JSON", "opencode.json"]
]) {
  test(`restores subagents on upgrade from ${label}`, (t) => {
    const home = sandbox(t)
    const install = runInstaller(home)
    const directory = path.join(home, "config")
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(
      path.join(directory, filename),
      JSON.stringify({
        tools: { subagent: false, webfetch: false },
        permissions: [{ action: "read", resource: "*.env", effect: "deny" }]
      })
    )

    const result = install(directory)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const installed = loadConfig(directory).current

    assert.equal(installed.tools?.subagent, undefined)
    assert.equal(installed.tools?.webfetch, false)
    assert.deepEqual(installed.permissions, [
      { action: "read", resource: "*.env", effect: "deny" }
    ])

    const check = install(directory, "--check")
    assert.equal(check.status, 0, check.stderr + check.stdout)
  })
}

test("installs subagent profiles idempotently", (t) => {
  const home = sandbox(t)
  const install = runInstaller(home)
  const directory = path.join(home, "config")
  fs.mkdirSync(directory, { recursive: true })

  assert.equal(install(directory).status, 0)
  const first = loadConfig(directory).current
  assert.equal(install(directory).status, 0)
  assert.deepEqual(loadConfig(directory).current, first)
  const check = install(directory, "--check")
  assert.equal(check.status, 0, check.stderr + check.stdout)
})

test("refreshes profiles when the default model changes", (t) => {
  const home = sandbox(t)
  const install = runInstaller(home)
  const directory = path.join(home, "config")
  fs.mkdirSync(directory, { recursive: true })
  assert.equal(install(directory).status, 0)
  const state = subagentState()
  const catalog = (providerID, id, variants) => [
    { providerID, id, variants: variants.map((variant) => ({ id: variant })) }
  ]

  configureSubagentAgents(agentEditor(state), {
    reference: "first/model",
    models: catalog("first", "model", ["low", "high"])
  })
  assert.equal(state["explore-max"].model.providerID, "first")

  configureSubagentAgents(agentEditor(state), {
    reference: "second/model",
    models: catalog("second", "model", ["low", "max"])
  })
  assert.equal(state["explore-max"].model.providerID, "second")
  assert.equal(state["explore-max"].model.variant, "max")
  assert.equal(state["harness-explore-max"].hidden, true)
  assert.deepEqual(
    state["harness-explore-max"].model,
    state["explore-max"].model
  )
})

test("preserves non-subagent model routing", () => {
  const buildModel = { providerID: "user", id: "primary" }
  const compactionModel = { providerID: "user", id: "compact" }
  const customModel = { providerID: "user", id: "custom" }
  const state = subagentState({
    build: {
      id: "build",
      mode: "primary",
      model: buildModel,
      permissions: [{ action: "*", resource: "*", effect: "allow" }]
    },
    compaction: { id: "compaction", mode: "all", model: compactionModel },
    "custom-agent": { id: "custom-agent", mode: "subagent", model: customModel }
  })

  configureSubagentAgents(agentEditor(state), {
    reference: "managed/default",
    models: [
      {
        providerID: "managed",
        id: "default",
        variants: [{ id: "low" }, { id: "high" }, { id: "max" }]
      }
    ]
  })

  assert.deepEqual(state.build.model, buildModel)
  assert.deepEqual(state.compaction.model, compactionModel)
  assert.deepEqual(state["custom-agent"].model, customModel)
})

test("limits subagent roles by parent agent", () => {
  const state = subagentState()
  configureSubagentAgents(agentEditor(state), {
    reference: "managed/default",
    models: [{ providerID: "managed", id: "default", variants: [] }]
  })

  for (const id of subagentProfiles)
    assert.equal(permissionEffect(state.build, "subagent", id), "allow", id)
  assert.equal(permissionEffect(state.build, "subagent", "unknown"), "deny")
  for (const id of researchProfiles)
    assert.equal(permissionEffect(state.ask, "subagent", id), "allow", id)
  for (const id of workerProfiles)
    assert.equal(permissionEffect(state.ask, "subagent", id), "deny", id)
  assert.equal(permissionEffect(state.ask, "subagent", "unknown"), "deny")
})

test("keeps delegated Ask work read only", () => {
  const state = subagentState()
  configureSubagentAgents(agentEditor(state), {
    reference: "managed/default",
    models: [
      {
        providerID: "managed",
        id: "default",
        variants: [{ id: "low" }, { id: "high" }, { id: "max" }]
      }
    ]
  })

  for (const id of researchProfiles) {
    const agent = state[id]
    for (const action of [
      "edit",
      "shell",
      "subagent",
      "execute",
      "automation_create",
      "tokensave_tokensave_str_replace"
    ])
      assert.equal(permissionEffect(agent, action), "deny", `${id} ${action}`)
    assert.equal(permissionEffect(agent, "context_cache", "*"), "deny", id)
    for (const action of ["read", "glob", "grep", "tokensave_tokensave_search", "context_cache_restore"])
      assert.equal(permissionEffect(agent, action), "allow", `${id} ${action}`)
  }
})
