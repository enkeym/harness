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
import { contextOutputDir } from "../bin/context-state.mjs"
import {
  configureModelRouting,
  migrateBundledModels
} from "../../opencode/model-routing.mjs"
import {
  configureSubagentAgents,
  researchProfiles,
  researchSessionPermissions,
  subagentProfiles,
  workerProfiles
} from "../../opencode/subagent-routing.mjs"
import { observationDirectory } from "../../opencode/observations.mjs"
import { createPlan, recordSteering } from "../../opencode/plan-store.mjs"
import { registerContextCache } from "../../opencode/evidence-cache.mjs"
import {
  completedTaskBoundary,
  taskCheckpoint
} from "../../opencode/task-checkpoint.mjs"
import { cachePolicy } from "../../opencode/cache-policy.mjs"
import { boundToolResult } from "../../opencode/output-bounds.mjs"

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
  for (const args of [["--legacy"], ["--unknown"]]) {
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
      [path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs"), ...args],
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
  const run = (...args) =>
    spawnSync(
      "bash",
      [path.resolve(import.meta.dirname, "../../install.sh"), ...args],
      {
        env: {
          ...process.env,
          HOME: home,
          XDG_STATE_HOME: path.join(home, ".local/state"),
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
        /Choose the child profile by its task, independently of the parent model and effort/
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
            /^Use bounded native search\/read for exact text and paths; use TokenSave for structural impact and RAGSave for semantic retrieval when indexed\./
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
    assert.match(system, /load `tokensave-routing`/, agent)
    assert.match(system, /without an index, use local tools/i, agent)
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
      /^Use bounded native search\/read for exact text and paths; use TokenSave for structural impact and RAGSave for semantic retrieval when indexed\./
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
    agent.permissions.findLast(
      (rule) =>
        path.matchesGlob(action, rule.action) &&
        path.matchesGlob(resource, rule.resource)
    )?.effect
  for (const action of [
    "edit",
    "tokensave_tokensave_str_replace",
    "tokensave_tokensave_multi_str_replace",
    "tokensave_tokensave_create_file",
    "tokensave_tokensave_delete_symbol",
    "tokensave_tokensave_rename",
    "tokensave_tokensave_replace_lines"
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
      [path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs"), ...args],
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
      [path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs")],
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
        [path.resolve(import.meta.dirname, "../../bin/mcp-sync.mjs"), ...args],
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
    "brief-edits.mjs",
    "evidence-cache.mjs",
    "loop-guard.mjs",
    "question-guard.mjs",
    "empty-response.mjs",
    "first-response.mjs",
    "output-bounds.mjs",
    "handoff.mjs",
    "handoff-rpc.mjs",
    "plan-store.mjs",
    "session-compaction.mjs",
    "task-checkpoint.mjs",
    "model-routing.mjs",
    "subagent-routing.mjs",
    "subagent-profiles.mjs",
    "setup-offers.mjs",
    "setup-offers-rpc.mjs",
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
    "state-retention.mjs",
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
        const deadline = performance.now() + 5000;
        while (calls().length < count && performance.now() < deadline) await setTimeout(25);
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
        event: { subscribe: async () => (async function* () {
          await wait(3);
          const type = process.env.TEST_EVENT;
          if (type === "session.execution.succeeded") {
            yield { type, data: { sessionID: "ses_research" } };
            yield { type, data: { sessionID: "ses_research_alias" } };
            yield { type, data: { sessionID: "ses_fixture" } };
          }
          yield { type, data: { sessionID: "ses_fixture" } };
        })() },
        session: { hook: async () => {}, get: async ({ sessionID }) =>
          sessionID === "ses_fixture"
            ? { location: { directory: process.env.TEST_MOVED } }
            : {
                agent: sessionID === "ses_research" ? "explore" : "harness-explore-high",
                parentID: "ses_fixture",
                location: { directory: process.env.TEST_PROJECT }
              }
        }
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
      commands.filter((args) => args[0] === "sync" && args[1] === moved).length,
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
  test(
    automatic
      ? "OpenCode refreshes the cost report when opted-in observation times out"
      : "OpenCode skips automatic observations by default",
    async (t) => {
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
        assert.equal(
          fs.existsSync(path.join(state, "harness/optimize/opencode/reports")),
          false
        )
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
    }
  )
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
    commands.filter((args) => args[0] === "sync" && args[1] === project).length,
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
    assert.match(JSON.stringify(native.messages), /Harness skill instructions:/);
    assert.doesNotMatch(JSON.stringify(native.messages), /handoff instruction/);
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
      assert.match(JSON.stringify(event.messages), /Harness skill instructions:/);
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

test("OpenCode refreshes subagent routing when its model catalog becomes available", (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import assert from 'node:assert/strict';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const model = { providerID: "custom", id: "selected" };
    const models = [];
    const snapshots = [];
    const drained = Promise.withResolvers();
    let transform;
    const rebuild = () => {
      transform({ get: () => undefined, update(id, change) {
        const draft = {};
        change(draft);
        if (id === "explore-high") snapshots.push(draft.model);
      } });
    };
    const location = { directory: process.env.TEST_PROJECT };
    const cleanup = await plugin.setup({
      location,
      app: { version: "2.4.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({}) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async () => {}, list: async () => [...models] },
      agent: {
        transform: async callback => { transform = callback; rebuild(); },
        reload: async () => rebuild()
      },
      event: { subscribe: async ({ types }) => (async function* () {
        if (types.includes("model.updated")) {
          models.push(model);
          yield { type: "model.updated", data: {}, location };
          models.length = 0;
          yield { type: "model.updated", data: {}, location };
        }
        drained.resolve();
      })() },
      session: { hook: async () => {} }
    });
    await drained.promise;
    cleanup();
    assert.deepEqual(snapshots, [undefined, model, undefined]);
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
        OPENCODE_DEFAULT_MODEL: "custom/selected"
      }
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
      { type: "session.model.selected", data: { sessionID: "ses_custom", agent: "build", model: { providerID: "custom", id: "custom-1", variant: "high" } } },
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

test("OpenCode shares event claims without losing a plugin instance's compaction resume", async (t) => {
  const { directory, harnessRoot, project, env } = executionSandbox(t)
  const runner = `
    import fs from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    import plugin from ${JSON.stringify(pathToFileURL(path.join(harnessRoot, "opencode/harness.js")).href)};
    const calls = () => fs.existsSync(process.env.FAKE_INDEXER_CALLS) ? fs.readFileSync(process.env.FAKE_INDEXER_CALLS, 'utf8').trim().split('\\n').filter(Boolean) : [];
    let release;
    const gate = new Promise(resolve => { release = resolve });
    const compactions = Promise.withResolvers();
    let subscribers = 0;
    const hooks = new Map();
    const context = (register = async () => {}) => ({
      location: { directory: process.env.TEST_PROJECT },
      app: { version: "2.2.5" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      rpc: { register: async () => ({}) },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: { transform: async callback => callback({ list: () => [] }) },
      event: { subscribe: async () => (async function* () {
        await gate;
        yield { id: "evt_compaction", type: "session.compaction.ended", data: { sessionID: "ses_fixture", reason: "manual", text: "Summary." } };
        if (++subscribers === 2) compactions.resolve();
        yield { id: "evt_shared", type: process.env.TEST_EVENT, data: { sessionID: "ses_fixture" } };
      })() },
      session: {
        hook: register,
        context: async () => [],
        get: async () => ({ location: { directory: process.env.TEST_PROJECT } })
      }
    });
    const stopFirst = await plugin.setup(context());
    const stopSecond = await plugin.setup(context(async (name, hook) => {
      hooks.set(name, [...(hooks.get(name) ?? []), hook]);
    }));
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
    const projection = { sessionID: "ses_fixture", agent: "build", messages: [], system: [], tools: {}, options: {} };
    for (const hook of hooks.get("compaction")) await hook({ ...projection });
    release();
    await compactions.promise;
    for (const hook of hooks.get("context")) await hook(projection);
    const resumed = JSON.stringify(projection.messages).includes("Harness resume after compaction:");
    await settle(2);
    await setTimeout(300);
    process.stdout.write(JSON.stringify({ startup, total: calls().length, resumed }));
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
  const { startup, total, resumed } = JSON.parse(result.stdout)
  assert.ok(
    startup >= 4,
    `both instances synced their project first, saw ${startup}`
  )
  assert.equal(total, 2)
  assert.equal(resumed, true)
})

function checkpointFixture(t) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "harness-checkpoint-")
  )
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
      hook: async (name, callback) => {
        hooks.set(name, callback)
      },
      context: async () => [
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              name: "execute",
              state: {
                status: "completed",
                content: [
                  {
                    type: "text",
                    text: `file: fixture.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n1\tfirst\n2\tsecond\n3\tthird`
                  }
                ]
              }
            }
          ]
        }
      ],
      prompt: async (value) => {
        prompts.push(value)
      },
      wait: async () => {},
      get: async () => ({
        location: { directory },
        model: { providerID: "fixture", id: "model" }
      })
    },
    tool: {
      transform: async (edit) =>
        edit({ add: (value) => tools.set(value.name, value) }),
      hook: async () => {}
    }
  }
  const plan = async (
    rows,
    { stage = "implementation", complete = false } = {}
  ) => {
    const value = await createPlan(context, {
      sessionID: "source",
      directory,
      objective: "Checkpoint fixture",
      stage
    })
    fs.appendFileSync(value.file, `\n## Checks\n\n${rows.join("\n")}\n`)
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
  return {
    context,
    directory,
    stored,
    prompts,
    tools,
    hooks,
    plan,
    cache,
    file
  }
}

test("A1 auto compaction keeps one plan and cache reference", async (t) => {
  const f = checkpointFixture(t)
  await f.plan(["- [x] OLD-STAGE-SHOULD-NOT-REPEAT", "- [ ] NEW-RESULT-OPEN"])
  const reference = await f.cache()
  const noisy = `${reference}\nOld summary: OLD-STAGE-SHOULD-NOT-REPEAT\nlog: 120 earlier lines`
  const checkpoint = await taskCheckpoint(f.context, "source", noisy)
  const repeated = await taskCheckpoint(f.context, "source", noisy)

  assert.ok(checkpoint)
  assert.match(checkpoint.summary, /Task plan: \.opencode\/plans\//)
  assert.match(
    checkpoint.summary,
    /Cached context: \.opencode\/context-cache\//
  )
  assert.equal((checkpoint.summary.match(/Task plan:/g) ?? []).length, 1)
  assert.equal((checkpoint.summary.match(/Cached context:/g) ?? []).length, 1)
  assert.match(checkpoint.summary, /continue the first unfinished step/)
  assert.doesNotMatch(checkpoint.summary, /OLD-STAGE-SHOULD-NOT-REPEAT/)
  assert.doesNotMatch(checkpoint.summary, /Old summary|earlier lines/)
  assert.doesNotMatch(checkpoint.summary, /Fixture step completed|## Objective/)
  assert.ok(checkpoint.summary.length <= cachePolicy.taskCheckpointChars)
  assert.equal(repeated.summary, checkpoint.summary)
})

test("auto compaction keeps the current user request and drops completed steering", async (t) => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- Push the verified change."])
  const old = "Extract the predicate."
  const current = "Push the verified change."
  await recordSteering(f.context, "source", old, plan.id)
  const history = [{ type: "user", text: old, time: { created: 1 } }]
  f.context.session.context = async () => history

  assert.equal((await taskCheckpoint(f.context, "source")).instruction, old)

  history.push({ type: "idle", outcome: "succeeded", time: { created: 2 } })
  assert.equal((await taskCheckpoint(f.context, "source")).instruction, "")

  history.push({ type: "user", text: current, time: { created: 3 } })
  assert.equal((await taskCheckpoint(f.context, "source")).instruction, current)
  assert.equal((await taskCheckpoint(f.context, "source")).instruction, current)
})

test("auto compaction uses the live session directory and preserves long steering", async (t) => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- Verify the result."])
  const moved = sandbox(t)
  f.context.session.get = async () => ({ location: { directory: moved } })
  const text = "New requirement. "
    .repeat(cachePolicy.taskCheckpointChars)
    .trimEnd()
  f.context.session.context = async () => [{ type: "user", text }]

  const checkpoint = await taskCheckpoint(f.context, "source")
  assert.ok(checkpoint.summary.startsWith(`Task plan: ${plan.file}\n`))
  assert.equal(checkpoint.instruction, text)
})

async function installedOpenCodeFixture(
  t,
  {
    respond,
    answer,
    summarize,
    pluginSource,
    compaction,
    mcp,
    agents,
    models,
    defaultSubagentModel,
    researchExecute = false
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
    const usage = {
      input_tokens: primary && auto ? contextPolicy.opencode.startTokens : 1000,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 20,
      total_tokens:
        primary && auto ? contextPolicy.opencode.startTokens + 20 : 1020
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
    const result = {
      id: "resp_a16",
      object: "response",
      created_at: 1,
      status: "completed",
      model: "model",
      output: [item],
      usage
    }
    if (input.stream) {
      response.writeHead(200, { "content-type": "text/event-stream" })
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
          }
        )
      }
      events.push(
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: result }
      )
      response.end(
        events
          .map(
            (value, sequence_number) =>
              `event: ${value.type}\ndata: ${JSON.stringify({ ...value, sequence_number })}\n\n`
          )
          .join("")
      )
      return
    }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify(result))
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
  const reservation = createServer()
  await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve))
  const port = reservation.address().port
  await new Promise((resolve) => reservation.close(resolve))
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  child = spawn(
    "opencode",
    ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: directory,
      env: {
        ...env,
        ...(defaultSubagentModel !== undefined && {
          OPENCODE_DEFAULT_MODEL: defaultSubagentModel
        }),
        HARNESS_EXPLORE_EXECUTE: researchExecute ? "1" : "0",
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
  const wait = async (predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout
    while (child.exitCode === null && Date.now() < deadline) {
      if (await predicate()) return
      await setTimeout(25)
    }
    assert.fail(
      log.replace(/server password \S+/g, "server password [redacted]")
    )
  }
  await wait(() => /server password \S+/.test(log), 15000)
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
      signal: AbortSignal.timeout(20000)
    })
    assert.ok(
      response.ok,
      response.ok ? url : `${url}: ${response.status}: ${await response.text()}`
    )
    return response.status === 204 ? undefined : response.json()
  }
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

for (const fixedDefault of [false, true])
  test(`installed OpenCode routes subagent effort without changing the parent (default model ${fixedDefault ? "set" : "unset"})`, async (t) => {
    const fixtureModel = (id, efforts) => ({
      modelID: id,
      settings: { api: "chat" },
      limit: { context: 1000000, output: 1000 },
      variants: efforts.map((id) => ({
        id,
        body: { reasoning: { effort: id } }
      }))
    })
    let pending
    const { api, session, requests } = await installedOpenCodeFixture(t, {
      compaction: { auto: false },
      agents: {
        "general-high": { model: "fixture/model#low" },
        "harness-general-max": { model: "fixture/high-only#high" }
      },
      models: {
        model: fixtureModel("model", ["low", "high", "max"]),
        "high-only": fixtureModel("high-only", ["high"]),
        worker: fixtureModel("worker", ["low", "high", "max"])
      },
      defaultSubagentModel: fixedDefault ? "fixture/worker" : "",
      answer(input) {
        if (!pending || !input.tools?.some(({ name }) => name === "subagent"))
          return "Fixture step complete."
        const args = pending
        pending = undefined
        return { name: "subagent", args }
      }
    })
    const parent = (variant, id = "model") =>
      session(`Parent ${id} ${variant}`, undefined, {
        model: { providerID: "fixture", id, variant }
      })
    const high = await parent("high")
    const low = await parent("low")
    const highOnly = await parent("high", "high-only")
    let exploreSession
    const cases = [
      {
        title: "explore under high",
        parentID: high,
        parentEffort: "high",
        agent: "explore",
        effort: "low"
      },
      {
        title: "explore-high under low",
        parentID: low,
        parentEffort: "low",
        agent: "explore-high",
        effort: "high"
      },
      {
        title: "research alias under low",
        parentID: low,
        parentEffort: "low",
        agent: "harness-explore-high",
        effort: "high"
      },
      {
        title: "explore-max",
        parentID: low,
        parentEffort: "low",
        agent: "explore-max",
        effort: "max"
      },
      {
        title: "explore under high-only parent",
        parentID: highOnly,
        parentEffort: "high",
        agent: "explore",
        effort: fixedDefault ? "low" : "default",
        modelID: "high-only"
      },
      {
        title: "explicit tool model",
        parentID: low,
        parentEffort: "low",
        agent: "explore",
        effort: "low",
        model: "fixture/model#high"
      },
      {
        title: "explicit tool model without a variant",
        parentID: low,
        parentEffort: "low",
        agent: "explore-high",
        effort: "high",
        model: "fixture/model"
      },
      {
        title: "general under high",
        parentID: high,
        parentEffort: "high",
        agent: "general",
        effort: "low"
      },
      {
        title: "configured profile model",
        parentID: high,
        parentEffort: "high",
        agent: "general-high",
        effort: "high"
      },
      {
        title: "general-max",
        parentID: low,
        parentEffort: "low",
        agent: "general-max",
        effort: "max"
      },
      {
        title: "alias of a configured profile",
        parentID: high,
        parentEffort: "high",
        agent: "harness-general-high",
        effort: "high"
      },
      {
        title: "alias with its own configured model",
        parentID: low,
        parentEffort: "low",
        agent: "harness-general-max",
        effort: "max"
      },
      {
        title: "continued explore",
        parentID: high,
        parentEffort: "high",
        agent: "explore",
        effort: "low",
        resume: true
      }
    ]
    for (const {
      title,
      parentID,
      parentEffort,
      agent,
      effort,
      modelID = "model",
      model,
      resume
    } of cases) {
      await t.test(title, async () => {
        if (resume)
          await api(`/session/${parentID}/model`, {
            model: {
              providerID: "fixture",
              id: "high-only",
              variant: parentEffort
            }
          })
        const {
          data: { model: parentModel }
        } = await api(`/session/${parentID}`)
        const children = `/session?parentID=${parentID}`
        const { data: before } = await api(children)
        const childPrompt = `Child task: ${title}.`
        const start = requests.length
        pending = {
          agent,
          description: title,
          prompt: childPrompt,
          ...(model && { model }),
          ...(resume && { sessionID: exploreSession })
        }

        await api(`/session/${parentID}/prompt`, { text: `Run ${title}.` })
        await api(`/experimental/session/${parentID}/wait`, {})

        const { data: after } = await api(children)
        const child = resume
          ? after.find(({ id }) => id === exploreSession)
          : after.find(({ id }) => !before.some((session) => session.id === id))
        assert.equal(after.length, before.length + (resume ? 0 : 1))
        assert.ok(child, `Missing child session for ${title}`)
        if (title === cases[0].title) exploreSession = child.id
        const { data: messages } = await api(
          `/session/${child.id}/message?order=asc&limit=100`
        )
        const turns = messages.filter(({ type }) => type === "assistant")
        const wire = requests.slice(start)
        const childWire = wire.filter(({ input }) =>
          input.input.some(
            (item) =>
              item.role === "user" && JSON.stringify(item).includes(childPrompt)
          )
        )
        assert.equal(childWire.length, 1)
        assert.equal(wire[0].model, parentModel.id)
        assert.equal(wire[0].input.reasoning?.effort, parentEffort)
        const { data: parentState } = await api(`/session/${parentID}`)
        assert.deepEqual(parentState.model, parentModel)
        assert.deepEqual(
          {
            session: child.model,
            assistant: turns.at(-1)?.model,
            wire: {
              id: childWire[0].model,
              effort: childWire[0].input.reasoning?.effort
            }
          },
          {
            session: {
              providerID: "fixture",
              id: fixedDefault ? "worker" : modelID,
              variant: effort
            },
            assistant: {
              providerID: "fixture",
              id: fixedDefault ? "worker" : modelID,
              variant: effort
            },
            wire: {
              id: fixedDefault ? "worker" : modelID,
              effort: effort === "default" ? undefined : effort
            }
          }
        )
        assert.equal(turns.length, resume ? 2 : 1)
      })
    }
  })

test("installed OpenCode simple turns carry no research overhead", async (t) => {
  const { directory, api, session, requests } = await installedOpenCodeFixture(
    t,
    {
      compaction: { auto: false },
      answer: () => "102"
    }
  )
  const id = await session("Simple question", undefined, { agent: "ask" })
  await api(`/session/${id}/prompt`, { text: "What is 51 plus 51?" })
  await api(`/experimental/session/${id}/wait`, {})
  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].primary, true)
  assert.doesNotMatch(
    JSON.stringify(requests[0].input),
    /Harness research:|Harness resume after compaction:/
  )
  const replies = data.filter((message) => message.type === "assistant")
  assert.equal(replies.length, 1)
  assert.deepEqual(
    replies[0].content
      .filter((part) => part.type === "text")
      .map((part) => part.text),
    ["102"]
  )
  assert.equal(
    data.some((message) => ["compaction", "synthetic"].includes(message.type)),
    false
  )
  assert.equal(
    fs.existsSync(path.join(directory, ".opencode", "context-cache")),
    false
  )
})

test("installed OpenCode verified empty terminal is handled once", async (t) => {
  const notice = "Harness empty response guard:"
  const attempts = []
  const { directory, api, session, wait, requests } =
    await installedOpenCodeFixture(t, {
      compaction: { auto: false },
      answer(input) {
        const projection = JSON.stringify(input.input)
        const task = [...projection.matchAll(/EMPTY_TERMINAL_(\w+)/g)].at(
          -1
        )?.[1]
        if (task === "CONTROL") {
          return input.input.some(
            (item) => item.type === "function_call_output"
          )
            ? "Inspection complete."
            : {
                name: "read",
                args: { path: path.join(directory, "control.txt") }
              }
        }
        if (task === "FIRST" || task === "SECOND" || task === "PERSISTENT") {
          const previous = attempts.filter(
            (value) => value.task === task
          ).length
          attempts.push({ task, continued: projection.includes(notice) })
          return previous && task !== "PERSISTENT" ? `Recovered ${task}.` : " "
        }
        return " "
      }
    })
  fs.writeFileSync(path.join(directory, "control.txt"), "Control input.\n")
  const id = await session("Empty terminal recovery", undefined, {
    agent: "ask"
  })
  for (const task of ["FIRST", "SECOND"]) {
    await api(`/session/${id}/prompt`, { text: `EMPTY_TERMINAL_${task}` })
    await api(`/experimental/session/${id}/wait`, {})
    const history = async () =>
      (await api(`/session/${id}/message?order=asc&limit=100`)).data
    const initial = (await history()).find(
      (message) =>
        message.type === "assistant" &&
        message.finish === "stop" &&
        !message.content.some(
          (part) => part.type === "text" && part.text.trim()
        )
    )
    assert.ok(initial, task)
    await wait(async () =>
      (await history()).some(
        (message) =>
          message.type === "assistant" &&
          message.content.some(
            (part) => part.type === "text" && part.text === `Recovered ${task}.`
          )
      )
    )
    await api(`/experimental/session/${id}/wait`, {})
    assert.equal(
      attempts.filter((value) => value.task === task).length,
      2,
      task
    )
    assert.equal(
      attempts.findLast((value) => value.task === task).continued,
      true,
      task
    )
  }

  const control = await session("Normal tool call before answer", undefined, {
    agent: "ask"
  })
  const start = requests.length
  await api(`/session/${control}/prompt`, { text: "EMPTY_TERMINAL_CONTROL" })
  await api(`/experimental/session/${control}/wait`, {})
  assert.equal(requests.length - start, 2)
  assert.ok(
    requests
      .slice(start)
      .every((request) => !JSON.stringify(request.input).includes(notice))
  )

  const persistent = await session("Repeated empty stop", undefined, {
    agent: "ask"
  })
  await api(`/session/${persistent}/prompt`, {
    text: "EMPTY_TERMINAL_PERSISTENT"
  })
  await wait(
    () => attempts.filter(({ task }) => task === "PERSISTENT").length >= 2
  )
  await api(`/experimental/session/${persistent}/wait`, {})
  await wait(async () => {
    const inbox = await api(`/session/${persistent}/inbox`)
    return /OpenCode завершил ход без ответа и после повторной попытки/.test(
      JSON.stringify(inbox.data)
    )
  })
  assert.equal(attempts.filter(({ task }) => task === "PERSISTENT").length, 2)
})

test("installed OpenCode recovers each independent late subagent result once", async (t) => {
  const attempts = []
  const notice = "Harness empty response guard:"
  const initial = "The initial work is complete."
  const { api, session, wait } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      const projection = JSON.stringify(input.input)
      const result = [...projection.matchAll(/LATE_SUBAGENT_(\d+)/g)].at(
        -1
      )?.[1]
      if (!result) return initial
      attempts.push(result)
      return projection.lastIndexOf(notice) >
        projection.lastIndexOf(`LATE_SUBAGENT_${result}`)
        ? `Applied result ${result}.`
        : " "
    }
  })
  const id = await session("Late subagent results")
  const history = async () =>
    (await api(`/session/${id}/message?order=asc&limit=100`)).data
  await api(`/session/${id}/prompt`, { text: "Finish the initial work." })
  await api(`/experimental/session/${id}/wait`, {})

  for (const result of [1, 2]) {
    await api(`/session/${id}/synthetic`, {
      text: `LATE_SUBAGENT_${result}`,
      metadata: { source: "subagent" }
    })
    await wait(async () =>
      (await history()).some(
        ({ type, content }) =>
          type === "assistant" &&
          content.some((part) => part.text === `Applied result ${result}.`)
      )
    )
    await api(`/experimental/session/${id}/wait`, {})
  }

  assert.deepEqual(attempts, ["1", "1", "2", "2"])
  const replies = (await history()).flatMap(({ type, content }) =>
    type === "assistant"
      ? content
          .filter(({ type, text }) => type === "text" && text.trim())
          .map(({ text }) => text)
      : []
  )
  assert.deepEqual(replies, [initial, "Applied result 1.", "Applied result 2."])
})

test("installed OpenCode reads a webfetch preview artifact without MCP or an index", async (t) => {
  const text = "aя🌿".repeat(1500)
  let preview
  let readback
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer({ input }) {
      const output = input.findLast(
        ({ type }) => type === "function_call_output"
      )
      if (output) {
        readback = output.output
        return "Artifact read."
      }
      const file = /full_result=([^;]+);/.exec(preview)[1]
      return { name: "harness_read_artifact", args: { path: file, full: true } }
    }
  })
  for (const index of [".tokensave", ".ragsave"])
    assert.equal(fs.existsSync(path.join(directory, index)), false)
  const event = {
    tool: "webfetch",
    status: "completed",
    result: { content: [{ type: "text", text }] }
  }
  boundToolResult(event, {
    dir: contextOutputDir(path.join(directory, "state"))
  })
  preview = event.result.content.at(-1).text
  assert.match(preview, /harness_read_artifact/)
  const id = await session("Read a webfetch artifact", undefined, {
    agent: "explore"
  })

  await api(`/session/${id}/prompt`, { text: preview })
  await api(`/experimental/session/${id}/wait`, {})

  assert.ok(
    JSON.stringify(readback)?.includes(text),
    `artifact read was incomplete: ${JSON.stringify(readback)?.slice(-300)}`
  )
})

test("installed OpenCode necessary research remains unrestricted", async (t) => {
  const files = Array.from({ length: 61 }, (_, index) => `finding-${index}.txt`)
  const roles = ["ask", "build", "explore"]
  const steps = new Map(roles.map((role) => [role, []]))
  const final = "Research complete: all 61 separate findings checked."
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      const marker = input.input.find(
        (item) =>
          item.role === "user" && /A4_RESEARCH:\w+/.test(JSON.stringify(item))
      )
      const role = JSON.stringify(marker)?.match(/A4_RESEARCH:(\w+)/)?.[1]
      const calls = steps.get(role)
      if (!calls || calls.length > files.length) return final
      const next = files[calls.length]
      calls.push(input.tools.map((tool) => tool.name).sort())
      return next
        ? { name: "read", args: { path: path.join(directory, next) } }
        : final
    }
  })
  for (const file of files)
    fs.writeFileSync(path.join(directory, file), `${file}: proof\n`)

  const parentID = await session("Research parent")
  for (const role of roles) {
    const id =
      role === "explore"
        ? await session("Read-only research", researchSessionPermissions, {
            agent: role,
            parentID
          })
        : await session(`Research in ${role}`, undefined, { agent: role })
    await api(`/session/${id}/prompt`, { text: `A4_RESEARCH:${role}` })
    await api(`/experimental/session/${id}/wait`, {})

    const { data } = await api(`/session/${id}/message?order=asc&limit=200`)
    const readParts = data
      .flatMap((message) => message.content ?? [])
      .filter((part) => part.type === "tool" && part.name === "read")
    assert.equal(readParts.length, files.length, role)
    for (const [index, part] of readParts.entries()) {
      assert.equal(part.state.status, "completed", `${role}: ${files[index]}`)
      assert.ok(
        JSON.stringify(part.state.content).includes(`${files[index]}: proof`)
      )
    }
    assert.ok(
      data.some(
        (message) =>
          message.type === "assistant" &&
          message.content?.some(
            (part) => part.type === "text" && part.text.includes(final)
          )
      ),
      role
    )
    assert.equal(
      data.some((message) => message.type === "compaction"),
      false,
      role
    )
    const [initialCatalog, ...laterCatalogs] = steps.get(role)
    assert.equal(laterCatalogs.length, files.length, role)
    assert.ok(initialCatalog.includes("read"), role)
    assert.equal(initialCatalog.includes("shell"), role !== "explore", role)
    for (const catalog of laterCatalogs)
      assert.deepEqual(catalog, initialCatalog, role)
  }
})

test("installed OpenCode explore uses the shared research context", async (t) => {
  const { api, session, requests } = await installedOpenCodeFixture(t, {
    compaction: { auto: false }
  })
  const parentID = await session("Research parent")
  const childID = await session("Research", researchSessionPermissions, {
    agent: "explore",
    parentID
  })
  await api(`/session/${childID}/prompt`, { text: "SHARED_RESEARCH_CONTEXT" })
  await api(`/experimental/session/${childID}/wait`, {})

  const childRequest = requests.find(({ input }) =>
    JSON.stringify(input.input).includes("SHARED_RESEARCH_CONTEXT")
  )
  assert.ok(childRequest?.primary)
  assert.doesNotMatch(
    JSON.stringify(childRequest.input),
    /Research progress \[number\]/
  )
})

test("installed OpenCode research action prompt points to an observed result and a verified cause advances the assigned action", async (t) => {
  const readsBeforePrompt = 8
  const source = "evidence.mjs"
  const researchFiles = Array.from(
    { length: readsBeforePrompt - 1 },
    (_, index) => `context-${index}.mjs`
  ).concat(source)
  const command =
    'node --test --test-name-pattern "reproduces stale label" research.test.mjs'
  const steps = new Map()
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      const request = input.input.findLast((item) => item.role === "user")
      const role = JSON.stringify(request)?.match(/RESEARCH_ACTION:(\w+)/)?.[1]
      if (!role) return "Simple answer."
      const requests = steps.get(role) ?? []
      steps.set(role, requests)
      const step = requests.length
      const guidance = input.input.find(
        (item) =>
          item.role === "developer" &&
          item.content.includes("Harness research:")
      )?.content
      requests.push(guidance)
      if (step < readsBeforePrompt)
        return {
          name: "read",
          args: { path: path.join(directory, researchFiles[step]) }
        }
      if (step === readsBeforePrompt && guidance) {
        return role === "build"
          ? { name: "shell", args: { command } }
          : {
              name: "read",
              args: { path: path.join(directory, "research.test.mjs") }
            }
      }
      const lastResult = input.input.findLast(
        (item) => item.type === "function_call_output"
      )
      const afterReproduction = step - readsBeforePrompt - 1
      if (
        role === "build" &&
        afterReproduction >= 0 &&
        afterReproduction < readsBeforePrompt &&
        (afterReproduction > 0 ||
          JSON.stringify(lastResult)?.includes("ERR_ASSERTION"))
      ) {
        return {
          name: "read",
          args: { path: path.join(directory, researchFiles[afterReproduction]) }
        }
      }
      if (role === "build" && step === 2 * readsBeforePrompt + 1 && guidance) {
        return {
          name: "edit",
          args: {
            path: path.join(directory, source),
            oldString: "export const key = () => 'shared'",
            newString: "export const key = (label) => label"
          }
        }
      }
      return "The shared key omits the label variant."
    }
  })
  for (const [index, file] of researchFiles.entries()) {
    const text =
      file === source
        ? "export const key = () => 'shared'\n"
        : `export const context = ${index}\n`
    fs.writeFileSync(path.join(directory, file), text)
  }
  fs.writeFileSync(
    path.join(directory, "research.test.mjs"),
    `import assert from "node:assert/strict"
import { test } from "node:test"
import { key } from "./${source}"
test("reproduces stale label", () => assert.notEqual(key("a"), key("b")))
`
  )

  const parentID = await session("Research parent")
  for (const role of ["ask", "explore", "build"]) {
    const id =
      role === "explore"
        ? await session("Read-only research", researchSessionPermissions, {
            agent: role,
            parentID
          })
        : await session(`Research in ${role}`, undefined, { agent: role })
    await api(`/session/${id}/prompt`, { text: `RESEARCH_ACTION:${role}` })
    await api(`/experimental/session/${id}/wait`, {})
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const calls = data
      .flatMap((message) => message.content ?? [])
      .filter((part) => part.type === "tool")
    const guidance = steps.get(role)
    assert.ok(
      guidance.slice(0, readsBeforePrompt).every((text) => text === undefined),
      role
    )
    assert.match(guidance[readsBeforePrompt] ?? "", /Harness research:/, role)
    assert.ok(
      guidance[readsBeforePrompt].includes(calls[readsBeforePrompt - 1].id),
      role
    )
    if (role === "build") {
      const afterRed = 2 * readsBeforePrompt + 1
      assert.ok(
        guidance
          .slice(readsBeforePrompt + 1, afterRed)
          .every((text) => text === undefined)
      )
      assert.match(guidance[afterRed] ?? "", /Harness research:/)
      const researchPrompt = guidance[afterRed]
        .split("\n")
        .find((text) => text.startsWith("Harness research:"))
      assert.doesNotMatch(researchPrompt, /run the focused reproduction/)
      const testCall = calls[readsBeforePrompt]
      const edit = calls[afterRed]
      assert.equal(testCall?.state.status, "completed")
      assert.equal(testCall.name, "shell")
      assert.equal(testCall.state.input.command, command)
      assert.match(JSON.stringify(testCall.state.content), /ERR_ASSERTION/)
      assert.equal(edit?.name, "edit")
      assert.equal(edit.state.status, "completed", JSON.stringify(edit.state))
      assert.match(
        fs.readFileSync(path.join(directory, source), "utf8"),
        /key = \(label\) => label/
      )
      assert.equal(
        fs.existsSync(path.join(directory, ".opencode/plans")),
        false
      )
    } else {
      assert.ok(
        guidance
          .slice(readsBeforePrompt + 1)
          .every((text) => text === undefined),
        role
      )
      assert.match(guidance[readsBeforePrompt], /answer/)
      assert.ok(
        calls.every((part) => part.name === "read"),
        role
      )
      assert.equal(calls.length, readsBeforePrompt + 1, role)
      assert.match(
        JSON.stringify(calls.at(-1).state.content),
        /reproduces stale label/,
        role
      )
    }
    assert.match(
      JSON.stringify(data.at(-2)?.content ?? data),
      /The shared key omits the label variant/,
      role
    )
  }
})

test("installed OpenCode research reuses verified results without compaction", async (t) => {
  const { directory, api, session, requests } = await installedOpenCodeFixture(
    t,
    {
      compaction: { auto: false },
      answer(input) {
        if (!JSON.stringify(input.input).includes("CONTINUE_RESEARCH_RANGE"))
          return
        const step = input.input.filter(
          (item) => item.type === "function_call_output"
        ).length
        if (step < 6)
          return {
            name: "read",
            args: { path: path.join(directory, "notes.txt") }
          }
        if (step === 6)
          return {
            name: "read",
            args: {
              path: path.join(directory, "source.txt"),
              offset: 48,
              limit: 9
            }
          }
        if (step === 7)
          return {
            name: "read",
            args: { path: path.join(directory, "source.txt") }
          }
        if (step === 8) {
          const hint = input.input.find(
            (item) =>
              item.role === "developer" &&
              item.content.includes("Harness research:")
          )?.content
          const offset =
            Number(hint?.match(/continue at line (\d+)/i)?.[1]) || 1
          return {
            name: "read",
            args: { path: path.join(directory, "source.txt"), offset, limit: 1 }
          }
        }
        return "Source inspection complete."
      }
    }
  )
  fs.writeFileSync(
    path.join(directory, "notes.txt"),
    "Investigation notes.\n".repeat(40)
  )
  fs.writeFileSync(
    path.join(directory, "source.txt"),
    Array.from(
      { length: 200 },
      (_, index) => `Entry ${index + 1} ${"x".repeat(100)}\n`
    ).join("")
  )

  const id = await session("Continue a truncated read", undefined, {
    agent: "ask"
  })
  await api(`/session/${id}/prompt`, { text: "CONTINUE_RESEARCH_RANGE" })
  await api(`/experimental/session/${id}/wait`, {})
  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  const reads = data
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "read")
  assert.equal(reads.length, 9)
  const preview = reads[7].state.content.map((part) => part.text).join("")
  assert.match(preview, /full_result=.*harness_read_artifact/)
  const visible = [...preview.matchAll(/^(\d+): Entry \d+ x{100}$/gm)]
  assert.ok(visible.length > 1)
  const last = Number(visible.at(-1)[1])
  assert.ok(last >= 48 && last < 56)
  const projection = requests.filter((request) => request.primary)[8].input
    .input
  const outputs = projection.filter(
    (item) => item.type === "function_call_output"
  )
  assert.match(JSON.stringify(outputs[0]), /Investigation notes/)
  assert.match(
    JSON.stringify(outputs[1]),
    /identical read result retained in tool call/
  )
  const hint = projection.find(
    (item) =>
      item.role === "developer" && item.content.includes("Harness research:")
  )?.content
  assert.match(hint ?? "", new RegExp(`lines 1–${last}\\b`))
  assert.match(hint, /full_result/)
  assert.match(
    hint,
    new RegExp(`tool call ${outputs[6].call_id} also shows lines 48–56`)
  )
  assert.equal(reads[8].state.input.offset, 57)
  assert.equal(
    data.some((message) => message.type === "compaction"),
    false
  )
})

test("installed OpenCode research reuses verified results without compaction through MCP", async (t) => {
  const source = "evidence.mjs"
  const rows = [
    "export const prefix = true",
    "",
    `const input = "${"sample".repeat(90)}"`,
    "export const result = input",
    "export const next = result"
  ]
  const evidence = (start, end, digest) =>
    `file: ${source}\nmode: lines\ndigest: ${digest.repeat(64)}\n\n` +
    rows
      .slice(start - 1, end)
      .map((text, index) => `${start + index}\t${text}\n`)
      .join("")
  const bounded =
    evidence(1, 3, "b") +
    "4\texport const res\n[full_result=/fixture/result.json; bytes=8000; read with harness_read_result(path, offset, bytes)]"
  const readsByRange = {
    "3-4": evidence(3, 4, "a"),
    "1-5": bounded,
    "4-5": evidence(4, 5, "c")
  }
  const observed = new Map()
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    mcp: {
      tokensave: {
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dirname, "fixtures/fake-mcp.mjs")
        ],
        environment: {
          FAKE_MCP_STARTS: "/dev/null",
          FAKE_MCP_SOURCE_READS: JSON.stringify(readsByRange)
        }
      }
    },
    answer(input) {
      const request = input.input.findLast((item) => item.role === "user")
      const [, role, scenario] =
        JSON.stringify(request)?.match(/MCP_RESEARCH:(\w+):(\w+)/) ?? []
      if (!role) return
      const outputs = input.input.filter(
        (item) => item.type === "function_call_output"
      )
      const step = outputs.length
      if (step < 6)
        return {
          name: "read",
          args: { path: path.join(directory, "notes.txt") }
        }
      const hint = input.input
        .find(
          (item) =>
            item.role === "developer" &&
            item.content.includes("Harness research:")
        )
        ?.content?.split("\n")
        .findLast((line) => line.startsWith("Harness research:"))
      if (step === 8)
        observed.set(`${role}:${scenario}`, { hint, outputs: outputs.slice(6) })
      if (step < 8 || (step === 8 && scenario === "overlap")) {
        const next =
          Number(
            hint?.match(/continue the same graph\/range at line (\d+)/)?.[1]
          ) || 1
        const lines =
          step === 8
            ? `${next}-5`
            : step === 7 && scenario === "overlap"
              ? "1-5"
              : "3-4"
        const args = { file: source, mode: "lines", lines }
        return role === "explore"
          ? { name: "tokensave_tokensave_read", args }
          : {
              name: "execute",
              args: {
                code: `return await tools.tokensave.tokensave_read(${JSON.stringify(args)})`
              }
            }
      }
      return "Source inspection complete."
    }
  })
  fs.writeFileSync(path.join(directory, "notes.txt"), "Investigation notes.\n")
  fs.writeFileSync(path.join(directory, source), rows.join("\n") + "\n")

  const parentID = await session("Research parent")
  for (const role of ["explore", "build"]) {
    for (const scenario of ["duplicate", "overlap"]) {
      const key = `${role}:${scenario}`
      const id =
        role === "explore"
          ? await session(key, researchSessionPermissions, {
              agent: role,
              parentID
            })
          : await session(key, undefined, { agent: role })
      await api(`/session/${id}/prompt`, { text: `MCP_RESEARCH:${key}` })
      await api(`/experimental/session/${id}/wait`, {})
      const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
      const calls = data
        .flatMap((message) => message.content ?? [])
        .filter(
          (part) =>
            part.type === "tool" &&
            part.name ===
              (role === "explore" ? "tokensave_tokensave_read" : "execute")
        )
      const { hint, outputs } = observed.get(key) ?? {}
      assert.equal(calls[0]?.state.status, "completed", key)
      assert.equal(
        data.some((message) => message.type === "compaction"),
        false,
        key
      )
      assert.match(
        JSON.stringify(outputs?.[0]),
        /export const result = input/,
        key
      )
      if (scenario === "duplicate") {
        assert.match(
          hint ?? "",
          /Indexed evidence is scoped to the graph used by that call/,
          key
        )
        assert.ok(hint.includes(`(tool call ${outputs[0].call_id})`), hint)
        assert.ok(
          JSON.stringify(outputs[1]).includes(
            `retained in tool call ${outputs[0].call_id}`
          ),
          key
        )
      } else {
        assert.match(
          hint ?? "",
          /continue the same graph\/range at line 4.*full_result/,
          key
        )
        assert.equal(calls.length, 3, key)
        assert.match(
          JSON.stringify(calls[2].state.content),
          /export const next = result/,
          key
        )
      }
    }
  }
})

test("installed OpenCode delivers the short review reminder on the next model request", async (t) => {
  const source = "answer.mjs"
  const observed = []
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      const start = input.input.findLastIndex((item) => item.role === "user")
      const lastResult = input.input
        .slice(start + 1)
        .findLast((item) => item.type === "function_call_output")
      observed.push(lastResult)
      if (lastResult) return "Edited the answer."
      const [, answer] = JSON.stringify(input.input[start]).match(
        /Change the answer to ([23])\./
      )
      return {
        name: "edit",
        args: {
          path: path.join(directory, source),
          oldString: `export const answer = ${Number(answer) - 1}`,
          newString: `export const answer = ${answer}`
        }
      }
    }
  })
  const file = path.join(directory, source)
  fs.writeFileSync(file, "export const answer = 1\n")

  const id = await session("Edit source")
  for (const answer of [2, 3]) {
    const before = observed.length
    await api(`/session/${id}/prompt`, {
      text: `Change the answer to ${answer}.`
    })
    await api(`/experimental/session/${id}/wait`, {})

    assert.equal(
      fs.readFileSync(file, "utf8"),
      `export const answer = ${answer}\n`
    )
    assert.equal(observed.length - before, 2)
    assert.equal(observed[before], undefined)
    assert.match(JSON.stringify(observed[before + 1]), /review-pass\.md/)
  }
})

test("experimental Explore Code Mode allows read-only MCP and rejects an unlisted MCP", async (t) => {
  const marker = "EXPLORE_EXECUTE_READ_PROOF"
  const source = `file: source.mjs\nmode: lines\n\n1\t${marker}\n`
  const { directory, api, session, wait } = await installedOpenCodeFixture(t, {
    researchExecute: true,
    compaction: { auto: false },
    mcp: {
      tokensave: {
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dirname, "fixtures/fake-mcp.mjs")
        ],
        environment: {
          FAKE_MCP_STARTS: "/dev/null",
          FAKE_MCP_SOURCE_READS: JSON.stringify({ "1-1": source })
        }
      },
      deniedfixture: {
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dirname, "fixtures/fake-mcp.mjs")
        ],
        environment: { FAKE_MCP_STARTS: "/dev/null" }
      }
    },
    answer(input) {
      if (input.input.some((item) => item.type === "function_call_output"))
        return "Probe finished."
      const user = JSON.stringify(
        input.input.findLast((item) => item.role === "user")
      )
      if (user.includes("DISABLED_PROBE")) {
        assert.ok(
          !input.tools.some(
            (tool) => (tool.function ?? tool).name === "execute"
          )
        )
        assert.ok(
          input.tools.some(
            (tool) =>
              (tool.function ?? tool).name === "tokensave_tokensave_read"
          )
        )
        return "Probe finished."
      }
      const code = user.includes("DENIED_PROBE")
        ? "return await tools.deniedfixture.read({})"
        : 'return await tools.tokensave.tokensave_read({file:"source.mjs",mode:"lines",lines:"1-1"})'
      assert.ok(
        input.tools.some((tool) => (tool.function ?? tool).name === "execute")
      )
      return { name: "execute", args: { code } }
    }
  })
  await wait(async () => {
    const { data } = await api("/mcp")
    return ["tokensave", "deniedfixture"].every((name) =>
      data.some(
        (server) => server.name === name && server.status.status === "connected"
      )
    )
  })
  fs.writeFileSync(path.join(directory, "source.mjs"), marker + "\n")
  const parentID = await session("Explore Code Mode parent")
  for (const agent of [
    "explore",
    "explore-high",
    "explore-max",
    "harness-explore-high",
    "harness-explore-max"
  ]) {
    for (const probe of ["READ_PROBE", "DENIED_PROBE"]) {
      const id = await session(probe, researchSessionPermissions, {
        agent,
        parentID
      })
      await api(`/session/${id}/prompt`, { text: probe })
      await api(`/experimental/session/${id}/wait`, {})
      const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
      const calls = data
        .flatMap((message) => message.content ?? [])
        .filter((part) => part.type === "tool" && part.name === "execute")
      assert.equal(calls.length, 1, agent + ":" + probe)
      const output = JSON.stringify(calls[0].state.content)
      if (probe === "READ_PROBE") {
        assert.equal(calls[0].state.status, "completed")
        assert.match(output, /EXPLORE_EXECUTE_READ_PROOF/)
      } else {
        assert.match(output, /Unknown tool|denied|not allowed|not a function/i)
      }
    }
    const blocked = await session(
      "Explicit Execute denial",
      [
        ...researchSessionPermissions,
        { action: "execute", resource: "*", effect: "deny" }
      ],
      { agent, parentID }
    )
    await api(`/session/${blocked}/prompt`, { text: "DISABLED_PROBE" })
    await api(`/experimental/session/${blocked}/wait`, {})
    const { data } = await api(
      `/session/${blocked}/message?order=asc&limit=100`
    )
    assert.ok(JSON.stringify(data).includes("Probe finished."), agent)
  }
})

test("installed OpenCode resolves a TokenSave read missing its Code Mode namespace", async (t) => {
  const source =
    "file: source.mjs\nmode: lines\n\n     1\texport const answer = 42\n"
  const { api, session, wait } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    mcp: {
      tokensave: {
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dirname, "fixtures/fake-mcp.mjs")
        ],
        environment: {
          FAKE_MCP_STARTS: "/dev/null",
          FAKE_MCP_SOURCE_READS: JSON.stringify({ "1-1": source })
        }
      }
    },
    answer(input) {
      if (input.input.some((item) => item.type === "function_call_output"))
        return "Source inspection complete."
      return {
        name: "execute",
        args: {
          code: 'return await tools.tokensave_read({file:"source.mjs",mode:"lines",lines:"1-1"});\n'
        }
      }
    }
  })

  await wait(async () => {
    const { data } = await api("/mcp")
    return data.some(
      ({ name, status }) =>
        name === "tokensave" && status.status === "connected"
    )
  })

  const readSource = async (permissions) => {
    const id = await session("Read indexed source", permissions)
    await api(`/session/${id}/prompt`, {
      text: "Read the first line of source.mjs."
    })
    await api(`/experimental/session/${id}/wait`, {})
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const calls = data
      .flatMap((message) => message.content ?? [])
      .filter((part) => part.type === "tool" && part.name === "execute")
    assert.equal(calls.length, 1)
    return JSON.stringify(calls[0].state.content)
  }

  assert.match(await readSource(), /export const answer = 42/)
  const denied = await readSource([
    { action: "tokensave_tokensave_read", resource: "*", effect: "deny" }
  ])
  assert.match(denied, /Unknown tool 'tokensave\.tokensave_read'|denied/i)
  assert.doesNotMatch(denied, /export const answer = 42/)
})

test("installed OpenCode progress evidence invalidates only proven changed inputs", async (t) => {
  const file = "source.txt"
  const original = `ORIGINAL_KEY ${"x".repeat(600)}\n`
  const corrected = `CORRECTED_KEY ${"x".repeat(600)}\n`
  const hasMarker = (input, marker) =>
    input.input.some(
      (item) => item.role === "user" && JSON.stringify(item).includes(marker)
    )
  const pluginSource = `
import fs from "node:fs/promises"
import path from "node:path"
import harness from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../../opencode/harness.js")).href)}
export default { id: "harness", setup: async context => {
  const teardown = await harness.setup(context)
  let changed = false
  await context.tool.hook("execute.after", async event => {
    const source = path.join(context.location.directory, ${JSON.stringify(file)})
    if (changed || event.tool !== "read" || event.status !== "completed" || event.input.path !== source) return
    changed = true
    await fs.writeFile(source, ${JSON.stringify(corrected)})
  })
  return teardown
} }`
  let steeringRequest
  const { directory, api, session, requests } = await installedOpenCodeFixture(
    t,
    {
      pluginSource,
      compaction: { auto: false },
      answer(input) {
        if (hasMarker(input, "INSPECT_CORRECTED_KEY")) {
          steeringRequest ??= input.input
          return "The corrected key stays in scope."
        }
        if (!hasMarker(input, "INSPECT_ORIGINAL_KEY")) return
        const step = input.input.filter(
          (item) => item.type === "function_call_output"
        ).length
        if (step < 7)
          return {
            name: "read",
            args: { path: path.join(directory, "notes.txt") }
          }
        if (step === 7)
          return { name: "read", args: { path: path.join(directory, file) } }
        const current = input.input.some(
          (item) =>
            item.role === "developer" &&
            item.content.includes("read the changed source again")
        )
        if (step === 8 && current)
          return { name: "read", args: { path: path.join(directory, file) } }
        if (step === 9)
          return {
            name: "read",
            args: { path: path.join(directory, file), offset: 1, limit: 1 }
          }
        return "Source inspection finished."
      }
    }
  )
  fs.writeFileSync(
    path.join(directory, "notes.txt"),
    `UNCHANGED_NOTE ${"n".repeat(600)}\n`
  )
  fs.writeFileSync(path.join(directory, file), original.repeat(20))

  const id = await session("Changed source", undefined, { agent: "ask" })
  await api(`/session/${id}/prompt`, { text: "INSPECT_ORIGINAL_KEY" })
  await api(`/experimental/session/${id}/wait`, {})
  const projection = requests.filter((request) => request.primary)[8].input
    .input
  const results = projection.filter(
    (item) => item.type === "function_call_output"
  )
  assert.match(JSON.stringify(results[0]), /UNCHANGED_NOTE/)
  assert.match(JSON.stringify(results[1]), /identical read result retained/)
  assert.match(JSON.stringify(results.at(-1)), /ORIGINAL_KEY/)
  const guidance = projection.find(
    (item) =>
      item.role === "developer" && item.content.includes("Harness research:")
  )?.content
  assert.ok(
    guidance?.includes("read the changed source again"),
    guidance?.split("\n").at(-1)
  )
  assert.doesNotMatch(guidance, /continue at line/)
  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  const reads = data
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "read")
  assert.equal(reads.length, 10)
  assert.deepEqual(reads[8].state.input, reads[7].state.input)
  const reread = JSON.stringify(reads[8].state.content)
  assert.match(reread, /CORRECTED_KEY/)
  assert.doesNotMatch(reread, /Reuse that result instead of repeating it/)
  assert.match(JSON.stringify(reads.at(-1).state.content), /CORRECTED_KEY/)

  await api(`/session/${id}/prompt`, { text: "INSPECT_CORRECTED_KEY" })
  await api(`/experimental/session/${id}/wait`, {})
  assert.ok(steeringRequest)
  assert.ok(
    !steeringRequest.some(
      (item) =>
        item.role === "developer" && item.content.includes("Harness research:")
    )
  )
})

test("installed OpenCode shared progress survives repeated native compaction", async (t) => {
  const file = "findings.txt"
  const fact = "CONFIRMED_KEY: the label is absent from the shared key."
  const open = "OPEN_CHECK: does the fallback use the same key?"
  const next = "NEXT_ACTION: inspect fallback.txt."
  const { directory, api, session, wait, requests } =
    await installedOpenCodeFixture(t, {
      compaction: { auto: false },
      answer(input) {
        const request = input.input.findLast((item) => item.role === "user")
        if (!JSON.stringify(request)?.includes("INSPECT_SHARED_KEY")) return
        if (!input.input.some((item) => item.type === "function_call_output"))
          return { name: "read", args: { path: path.join(directory, file) } }
        return "Initial inspection complete."
      },
      summarize(input) {
        const projection = JSON.stringify(input.input)
        const retained = [fact, open, next].filter((text) =>
          projection.includes(text)
        )
        return `## Objective\n${retained.map((text) => `- ${text}`).join("\n") || "- No retained findings."}`
      }
    })
  fs.writeFileSync(path.join(directory, file), `${fact}\n`)
  const parentID = await session("Research orchestration")
  const cases = [
    ["build", await session("Build research")],
    ["ask", await session("Ask research", undefined, { agent: "ask" })],
    ["orchestrator", parentID],
    [
      "explore",
      await session("Child research", researchSessionPermissions, {
        agent: "explore",
        parentID
      })
    ]
  ]
  for (const [role, id] of cases) {
    const start = requests.length
    await api(`/session/${id}/prompt`, {
      text: `INSPECT_SHARED_KEY\n${open}\n${next}`
    })
    await api(`/experimental/session/${id}/wait`, {})
    assert.equal(requests.length - start, 2, role)
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const toolStep = data.find((message) =>
      message.content?.some(
        (part) =>
          part.type === "tool" &&
          part.name === "read" &&
          JSON.stringify(part.state.content).includes(fact)
      )
    )
    assert.ok(toolStep, role)
    assert.equal(
      toolStep.content.some((part) => part.type === "text"),
      false,
      role
    )

    await api(`/session/${id}/prompt`, { text: "Checkpoint the inspection." })
    await api(`/experimental/session/${id}/wait`, {})
    for (let count = 1; count <= 2; count++) {
      const before = requests.length
      await api(`/session/${id}/compact`, {})
      const compacted = async () =>
        (await api(`/session/${id}/message`)).data.filter(
          (message) => message.type === "compaction"
        )
      await wait(async () => (await compacted()).length === count)
      await api(`/experimental/session/${id}/wait`, {})
      const compactions = await compacted()
      assert.equal(compactions.length, count, role)
      assert.ok(
        compactions.every((message) => message.status === "completed"),
        JSON.stringify(compactions)
      )
      const request = requests.slice(before).find((value) => value.handoff)
      const projection = JSON.stringify(request?.input)
      assert.match(
        projection ?? "",
        /Cached ranges: findings\.txt:1-1/,
        `${role}, compaction ${count}`
      )
      assert.equal(
        (projection.match(/Cached context:/g) ?? []).length,
        1,
        `${role}, compaction ${count}`
      )
      const summaries = compactions.map((value) => value.summary)
      assert.ok(
        summaries.every((summary) =>
          [fact, open, next].every((text) => summary.includes(text))
        ),
        role
      )

      const resume = requests.length
      await api(`/session/${id}/prompt`, {
        text: `Proceed from checkpoint ${count}.`
      })
      await api(`/experimental/session/${id}/wait`, {})
      assert.equal(requests.length - resume, 1, `${role}, resumed ${count}`)
      const resumed = JSON.stringify(requests[resume].input.input)
      assert.equal(
        (resumed.match(/Harness resume after compaction:/g) ?? []).length,
        1,
        `${role}, resumed ${count}`
      )
      for (const retained of [fact, open, next]) {
        assert.ok(
          resumed.includes(retained),
          `${role}, resumed ${count}: missing ${retained}`
        )
      }
    }
  }
})

test("native compaction and manual handoff omit completed steering", async (t) => {
  const moduleUrl = (file) =>
    JSON.stringify(
      pathToFileURL(path.resolve(import.meta.dirname, `../../opencode/${file}`))
        .href
    )
  const pluginSource = `
import harness from ${moduleUrl("harness.js")}
import { createPlan } from ${moduleUrl("plan-store.mjs")}
export default { id: "harness", setup: async context => {
  const teardown = await harness.setup(context)
  await context.session.hook("prompt", async ({ sessionID, prompt }) => {
    if (prompt.text !== "Create the compaction fixture plan") return
    await createPlan(context, {
      sessionID, directory: context.location.directory, objective: "Verify compaction", stage: "implementation"
    })
  })
  return teardown
} }`
  const file = "checkpoint-source.txt"
  const { directory, api, session, wait, requests } =
    await installedOpenCodeFixture(t, {
      pluginSource,
      compaction: { auto: false },
      answer(input) {
        const last = input.input.findLast((item) => item.role === "user")
        if (
          JSON.stringify(last)?.includes("NATIVE_STEERING") &&
          !input.input.some((item) => item.type === "function_call_output")
        )
          return { name: "read", args: { path: path.join(directory, file) } }
      }
    })
  fs.writeFileSync(
    path.join(directory, file),
    "Verified checkpoint evidence.\n"
  )
  const untilIdle = (id) => api(`/experimental/session/${id}/wait`, {})
  const prompt = async (id, text) => {
    await api(`/session/${id}/prompt`, { text })
    await untilIdle(id)
  }
  const prepare = async (name, instruction) => {
    const id = await session(name)
    await prompt(id, "Create the compaction fixture plan")
    await prompt(id, instruction)
    return id
  }
  const summary = async (id) =>
    (await api(`/session/${id}/message`)).data.find(
      (message) =>
        message.type === "compaction" && message.status === "completed"
    )?.summary

  const nativeInstruction =
    "NATIVE_STEERING: use the corrected source and retain this tail."
  const native = await prepare("Native steering", nativeInstruction)
  await api(`/session/${native}/compact`, {})
  await wait(async () => Boolean(await summary(native)))
  const nativeSummary = await summary(native)
  assert.doesNotMatch(nativeSummary, /NATIVE_STEERING/)
  assert.match(nativeSummary, /continue the first unfinished step/)
  assert.match(nativeSummary, /Cached context:/)
  const nativeResume = requests.length
  await prompt(native, "Resume from the checkpoint.")
  const resumedInput = requests
    .slice(nativeResume)
    .find((request) => request.primary)?.input
  const projection = JSON.stringify(
    resumedInput.input.filter((item) => item.role === "user")
  )
  assert.match(projection, /Cached ranges: checkpoint-source\.txt:1-1/)
  assert.equal((projection.match(/Task plan:/g) ?? []).length, 1)
  assert.equal((projection.match(/Cached context:/g) ?? []).length, 1)

  const manualInstruction = "MANUAL_STEERING: run only the corrected check."
  const manual = await prepare("Manual steering", manualInstruction)
  const manualStart = requests.length
  await api(`/session/${manual}/command`, { name: "handoff", text: "" })
  const resumed = () =>
    requests.slice(manualStart).find((request) => request.primary)
  await wait(() => Boolean(resumed()))
  const manualSummary = await summary(manual)
  assert.doesNotMatch(manualSummary, /MANUAL_STEERING/)
  assert.match(manualSummary, /^Task plan: \.opencode\/plans\/.+\.md$/m)
  const {
    data: [continuation]
  } = await api(`/session/${manual}/message?type=user&limit=1&order=desc`)
  assert.match(
    continuation.text,
    /^Harness continuation: continue the active task plan\./
  )
  assert.doesNotMatch(continuation.text, /MANUAL_STEERING/)
  const manualProjection = JSON.stringify(
    resumed().input.input.filter((item) => item.role === "user")
  )
  assert.equal((manualProjection.match(/Task plan:/g) ?? []).length, 1)
})

test("A16 A17 installed OpenCode retains usage metadata and resumes planless work on the next prompt", async (t) => {
  const { directory, api, session, wait, requests } =
    await installedOpenCodeFixture(t, {
      summarize: (input) =>
        JSON.stringify(input).includes("A16_MANUAL")
          ? "## Objective\n- A16_MANUAL_OPEN_CHECK remains open."
          : "## Objective\n- A16_SUMMARY: finish A16_AUTO_OPEN_CHECK."
    })
  const resumedAfter = (start) => {
    const slice = requests.slice(start)
    const index = slice.findIndex((value) => value.handoff)
    return index === -1
      ? null
      : (slice.slice(index + 1).find((value) => value.primary) ?? null)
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
  assert.match(
    JSON.stringify(autoResume.input),
    /A16_SUMMARY|A16_AUTO_OPEN_CHECK/
  )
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
  await api(`/experimental/session/${manualSession}/wait`, {})
  const manualMessage = await compactionMessage(manualSession)
  assert.ok(manualMessage)
  assert.match(manualMessage.summary, /A16_MANUAL_OPEN_CHECK/)
  assert.doesNotMatch(manualMessage.summary, /Task plan:/)
  assert.deepEqual(manualMessage.tokens, autoMessage.tokens)
  assert.equal(manualMessage.cost, autoMessage.cost)
  assert.equal(resumedAfter(manualStart), null)
  assert.equal(fs.existsSync(path.join(directory, ".opencode/plans")), false)

  await api(`/session/${manualSession}/prompt`, {
    text: "Continue the remaining manual check."
  })
  await wait(() => Boolean(resumedAfter(manualStart)))
  const manualResume = resumedAfter(manualStart)
  assert.doesNotMatch(
    JSON.stringify(manualResume.input),
    /A16_MANUAL_STAGE_ONE/
  )
  assert.doesNotMatch(
    JSON.stringify(manualResume.input),
    /Task plan: \.opencode\/plans\//
  )
  assert.match(JSON.stringify(manualResume.input), /A16_MANUAL_OPEN_CHECK/)
  const manualSlice = requests.slice(manualStart)
  const firstHandoff = manualSlice.findIndex((value) => value.handoff)
  assert.equal(
    manualSlice.slice(firstHandoff + 1).filter((value) => value.primary).length,
    1
  )

  const compactions = requests.filter((value) => value.handoff)
  assert.ok(compactions.length >= 2)
  assert.ok(compactions.every((value) => value.model === "model"))
  assert.ok(
    compactions.every((value) =>
      JSON.stringify(value.input).includes(
        "Summarize this conversation for continuation."
      )
    )
  )
  assert.ok(
    compactions.every(
      (value) =>
        !JSON.stringify(value.input).includes("Harness skill instructions")
    )
  )

  const primary = requests.filter((value) => value.primary)
  assert.ok(primary.length >= 3)
  assert.ok(primary.every((value) => value.model === "model"))
  assert.ok(
    primary.every((value) => value.usage && value.usage.input_tokens_details)
  )
  assert.ok(
    primary.every(
      (value) => value.usage.input_tokens_details.cached_tokens === 0
    )
  )
  assert.equal(
    fs.existsSync(path.join(directory, ".opencode/context-cache")),
    false
  )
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
      "browser",
      "opencode_session_move",
      "opencode_worktree_create",
      "tokensave_tokensave_str_replace"
    ])
      assert.equal(permissionEffect(agent, action), "deny", `${id} ${action}`)
    assert.equal(permissionEffect(agent, "context_cache", "*"), "deny", id)
    for (const action of [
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

test("installed Explore profiles read pinned files in system temp outside the project", async (t) => {
  const snapshot = fs.mkdtempSync(
    path.join(os.tmpdir(), "harness-review-snapshot-")
  )
  t.after(() => fs.rmSync(snapshot, { recursive: true, force: true }))
  const file = path.join(snapshot, "pinned.diff")
  const marker = "PINNED_TEMP_DIFF_READ_PROOF"
  fs.writeFileSync(file, marker + "\n")
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      if (input.input.some((item) => item.type === "function_call_output"))
        return "Read complete."
      return { name: "read", args: { path: file } }
    }
  })
  assert.ok(path.relative(directory, snapshot).startsWith(".."))
  const parentID = await session("Pinned review parent")
  for (const agent of [
    "explore",
    "explore-high",
    "explore-max",
    "harness-explore-high",
    "harness-explore-max"
  ]) {
    const id = await session("Pinned diff", researchSessionPermissions, {
      agent,
      parentID
    })
    await api(`/session/${id}/prompt`, {
      text: "Read the assigned pinned diff."
    })
    await api(`/experimental/session/${id}/wait`, {})
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const read = data
      .flatMap((message) => message.content ?? [])
      .find((part) => part.type === "tool" && part.name === "read")
    assert.equal(read?.state.status, "completed", agent)
    assert.match(
      JSON.stringify(read.state.content),
      /PINNED_TEMP_DIFF_READ_PROOF/,
      agent
    )
  }
})
