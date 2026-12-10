import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import path from "node:path"
import { loadConfig, readBundledConfig, readConfig, writeConfig } from "../../opencode/config.mjs"
import { contextPolicy } from "../bin/context-policy.mjs"
import {
  configureModelRouting,
  migrateBundledModels
} from "../../opencode/model-routing.mjs"
import {
  configureSubagentAgents,
  researchProfiles,
  subagentProfiles,
  workerProfiles
} from "../../opencode/subagent-routing.mjs"
import { completedTaskBoundary } from "../../opencode/task-checkpoint.mjs"
import {
  permissionEffect,
  runInstaller,
  runMcpSync,
  sandbox
} from "./opencode-support.mjs"

test("MCP sync rejects removed and unknown client flags without writing", (t) => {
  const directory = sandbox(t)
  const run = runMcpSync(directory, { HOME: directory })
  for (const args of [["--legacy"], ["--unknown"]]) {
    const result = run(...args)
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
  const run = runMcpSync(directory)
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
 "plugins": [
   "custom-plugin",
   "./plugins/harness/qwen-oauth",
   "./plugins/harness/kimi-tuning",
   "opencode-kimi-v2"
 ],
 "commands": {"handoff": {"template": "Personal handoff"}},
 "agents": {"plan": {"disable": true}},
}`
  )
  const before = fs.readFileSync(settings, "utf8")
  const install = runInstaller(home)
  const run = (...args) => install(directory, ...args)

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
  assert.equal(
    seeded.variant["openai/gpt-6-sol"],
    seed.variant["openai/gpt-6-sol"]
  )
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
  const personal =
    '{ // user CLI settings\n "mouse": null,\n "tabs": {"mode": false}\n}\n'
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
  assert.equal(
    freshInstall.status,
    0,
    freshInstall.stderr + freshInstall.stdout
  )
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

test("OpenCode installs packages when npm defaults to global mode", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "config")
  fs.mkdirSync(directory, { recursive: true })
  const run = runInstaller(home, { npm_config_global: "true" })

  const installed = run(directory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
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

test("OpenCode installation leaves model selection to the session", (t) => {
  const home = sandbox(t)
  const fallback = runInstaller(home, { OPENCODE_DEFAULT_MODEL: "" })
  const configured = runInstaller(home, {
    OPENCODE_DEFAULT_MODEL: "custom/model"
  })

  const fallbackDirectory = path.join(home, "fallback")
  fs.mkdirSync(fallbackDirectory, { recursive: true })
  const installed = fallback(fallbackDirectory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  const fallbackConfig = readConfig(
    path.join(fallbackDirectory, "opencode.jsonc")
  )
  assert.equal(fallbackConfig.model, undefined)
  assert.equal(fallbackConfig.agents.compaction?.model, undefined)
  assert.equal(fs.existsSync(path.join(home, ".config/harness/env")), false)
  const fallbackCheck = fallback(fallbackDirectory, "--check")
  assert.equal(
    fallbackCheck.status,
    0,
    fallbackCheck.stderr + fallbackCheck.stdout
  )

  const configuredDirectory = path.join(home, "configured")
  fs.mkdirSync(configuredDirectory, { recursive: true })
  writeConfig(path.join(configuredDirectory, "opencode.jsonc"), {
    model: "{env:OPENCODE_DEFAULT_MODEL}",
    agents: { compaction: { model: "opencode-go/deepseek-v4.1-flash#low" } }
  })
  const kept = configured(configuredDirectory)
  assert.equal(kept.status, 0, kept.stderr + kept.stdout)
  const configuredConfig = readConfig(
    path.join(configuredDirectory, "opencode.jsonc")
  )
  assert.equal(configuredConfig.model, undefined)
  assert.equal(configuredConfig.agents.compaction?.model, undefined)
  const configuredCheck = configured(configuredDirectory, "--check")
  assert.equal(
    configuredCheck.status,
    0,
    configuredCheck.stderr + configuredCheck.stdout
  )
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
  assert.deepEqual(loaded.agents.compaction.model, {
    providerID: "deepseek",
    id: "deepseek-flash"
  })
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
  assert.equal(stale.agents.compaction, undefined)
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
  const defaults = readBundledConfig()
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
  const defaults = readBundledConfig()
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
  const defaults = readBundledConfig()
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
  const config = readBundledConfig()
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
  const config = readBundledConfig()
  for (const id of ["openai"]) {
    const provider = config.providers[id]
    assert.ok(provider, `${id} preset is missing`)
    assert.equal(
      provider.settings?.reasoningEffort,
      "low",
      `${id} must default to low effort`
    )
    assert.equal(
      provider.cost,
      undefined,
      `${id} is billed by plan, not per token`
    )
    for (const [name, model] of Object.entries(provider.models ?? {}))
      assert.equal(
        model.cost,
        undefined,
        `${id}/${name} must not declare a token cost`
      )
  }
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
      "automation_create",
      "browser",
      "opencode_session_move",
      "opencode_worktree_create",
      "tokensave_tokensave_str_replace"
    ])
      assert.equal(permissionEffect(agent, action), "deny", `${id} ${action}`)
    assert.equal(permissionEffect(agent, "context_cache", "*"), "deny", id)
    for (const action of [
      "execute",
      "read",
      "glob",
      "grep",
      "tokensave_tokensave_search",
      "harness_read_artifact",
      "context_cache_restore"
    ])
      assert.equal(permissionEffect(agent, action), "allow", `${id} ${action}`)
  }
})

test("completed task cleanup requires a receipt and observed context growth", () => {
  const model = { providerID: "fixture", id: "model" }
  const assistant = (id, created, input) => ({
    type: "assistant",
    id,
    agent: "build",
    model,
    time: { created },
    finish: "stop",
    tokens: { input, cache: { read: 100 } },
    content: [{ type: "text", text: "answer" }]
  })
  const plan = { id: "task-1", completedAt: 4 }
  const receipt = {
    type: "assistant",
    time: { created: 3 },
    content: [
      {
        type: "tool",
        name: "context_cache",
        state: {
          status: "completed",
          input: { action: "complete" },
          content:
            "Context cache cleared. Plan marked complete: task-1. Other tasks and plan files were preserved."
        }
      }
    ]
  }
  const history = [
    assistant("baseline", 1, 20000),
    { type: "user", time: { created: 2 } },
    receipt,
    assistant("final", 5, 31000),
    { type: "idle", outcome: "succeeded" }
  ]
  assert.equal(completedTaskBoundary(plan, history, 10000), "final")
  assert.equal(completedTaskBoundary(plan, history, 12000), null)
  assert.equal(
    completedTaskBoundary({ ...plan, cancelledAt: 4 }, history, 10000),
    null
  )
  assert.equal(
    completedTaskBoundary(
      plan,
      history.filter((message) => message !== receipt),
      10000
    ),
    null
  )
  assert.equal(
    completedTaskBoundary(plan, [...history, { type: "user" }], 10000),
    null
  )
  assert.equal(completedTaskBoundary(plan, history.slice(1), 10000), null)
})

test("bundled OpenAI defaults expand independently and preserve all four model identities", () => {
  const models = readBundledConfig().providers.openai.models
  for (const id of ["gpt-6-luna","gpt-6-sol","gpt-6.1-sol","gpt-6.1-terra"]) {
    const model = models[id]
    assert.equal(model.name, id)
    assert.equal(model.modelID, id)
    assert.deepEqual(model.limit, { input: 250000, output: 8192 })
    assert.deepEqual(model.capabilities.reasoning, { supported: true, effort: ["low", "high"] })
    assert.deepEqual(model.variants.map(variant => variant.id), ["low", "high"])
    assert.equal(model.settings.body.reasoning.effort, "low")
    for (const variant of model.variants) {
      assert.equal(variant.body.reasoning.effort, variant.id)
      assert.equal(variant.body.max_output_tokens, 8192)
    }
  }
  models["gpt-6-luna"].variants[0].body.reasoning.effort = "changed"
  assert.equal(models["gpt-6-sol"].variants[0].body.reasoning.effort, "low")
  assert.equal(readBundledConfig().providers.openai.models["gpt-6-luna"].variants[0].body.reasoning.effort, "low")
})
