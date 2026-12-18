import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import path from "node:path"
import { loadConfig, readBundledConfig, readConfig, writeConfig } from "../../opencode/config.mjs"
import { contextPolicy } from "../bin/context-policy.mjs"
import {
  configureSubagentAgents,
  researchProfiles,
  subagentProfiles,
  workerProfiles
} from "../../opencode/subagent-routing.mjs"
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

test("installer rejects the removed restore flag", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const envFile = path.join(home, ".env")
  const run = runInstaller(home)

  const rejected = run(directory, "--restore")
  assert.equal(rejected.status, 2)
  assert.match(rejected.stderr, /Использование/)
  assert.equal(fs.existsSync(envFile), false)
})

test("installer creates no .env or backup when env is absent", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const run = runInstaller(home)

  const installed = run(directory)

  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  assert.equal(fs.existsSync(path.join(home, ".env")), false)
  const config = path.join(home, ".config")
  const files = fs.existsSync(config)
    ? fs.readdirSync(config, { recursive: true })
    : []
  assert.equal(
    files.some((file) => path.basename(file).startsWith("env.bak-")),
    false
  )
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

test("installer leaves personal client files and providers to the personal layer", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(
    path.join(directory, "opencode.jsonc"),
    JSON.stringify({
      providers: {
        custom: { models: { "user-model": { name: "user" } } }
      }
    })
  )
  const run = runInstaller(home)

  const installed = run(directory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  assert.equal(fs.existsSync(path.join(directory, "cli.json")), false)
  assert.equal(
    fs.existsSync(path.join(home, ".local/state/opencode/model.json")),
    false
  )
  assert.equal(readBundledConfig().providers, undefined)
  assert.deepEqual(loadConfig(directory).current.providers, {
    custom: { models: { "user-model": { name: "user" } } }
  })

  const checked = run(directory, "--check")
  assert.equal(checked.status, 0, checked.stderr + checked.stdout)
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
  const installed = run()
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  assert.equal(loadConfig(directory).current.model, "user/model")
  assert.deepEqual(loadConfig(directory).current.instructions, [
    "custom.md",
    "~/.config/harness/repo/rules/core.md",
    "~/.config/harness/repo/opencode/AGENTS.md"
  ])
  assert.deepEqual(loadConfig(directory).current.plugins, [
    "./plugins/harness/opencode-go-tuning",
    "custom-plugin"
  ])
  assert.equal(loadConfig(directory).current.compaction.background, false)
  assert.equal(
    loadConfig(directory).current.experimental?.background_compaction,
    undefined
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
  assert.equal(fs.readFileSync(alternative, "utf8"), '{"model":"user/model"}')
})

test("OpenCode installs packages when npm defaults to global mode", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "config")
  fs.mkdirSync(directory, { recursive: true })
  const run = runInstaller(home, { npm_config_global: "true" })

  const installed = run(directory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
})

test("OpenCode installation preserves model selection", (t) => {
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
  assert.equal(configuredConfig.model, "{env:OPENCODE_DEFAULT_MODEL}")
  assert.equal(
    configuredConfig.agents.compaction?.model,
    "opencode-go/deepseek-v4.1-flash#low"
  )
  const configuredCheck = configured(configuredDirectory, "--check")
  assert.equal(
    configuredCheck.status,
    0,
    configuredCheck.stderr + configuredCheck.stdout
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

test("installs native background compaction and migrates the legacy key", (t) => {
  const home = sandbox(t)
  const install = runInstaller(home)

  const fresh = path.join(home, "fresh")
  fs.mkdirSync(fresh, { recursive: true })
  const first = install(fresh)
  assert.equal(first.status, 0, first.stderr + first.stdout)
  assert.equal(loadConfig(fresh).current.compaction.background, false)
  assert.equal(
    loadConfig(fresh).current.experimental?.background_compaction,
    undefined
  )
  assert.equal(readBundledConfig().compaction.background, false)
  assert.equal(
    readBundledConfig().experimental?.background_compaction,
    undefined
  )

  const migrated = path.join(home, "migrated")
  fs.mkdirSync(migrated, { recursive: true })
  const migratedConfig = path.join(migrated, "opencode.jsonc")
  writeConfig(migratedConfig, {
    compaction: { custom: "keep" },
    experimental: { background_compaction: false, custom: true }
  })
  const legacy = fs.readFileSync(migratedConfig, "utf8")
  const check = install(migrated, "--check")
  assert.equal(check.status, 1)
  assert.equal(fs.readFileSync(migratedConfig, "utf8"), legacy)

  const result = install(migrated)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const config = loadConfig(migrated).current
  assert.equal(config.compaction.background, false)
  assert.equal(config.compaction.custom, "keep")
  assert.equal(config.experimental.background_compaction, undefined)
  assert.equal(config.experimental.custom, true)
  const verified = install(migrated, "--check")
  assert.equal(verified.status, 0, verified.stderr + verified.stdout)

  const legacyJsonDirectory = path.join(home, "legacy-json")
  fs.mkdirSync(legacyJsonDirectory, { recursive: true })
  const legacyJson = path.join(legacyJsonDirectory, "opencode.json")
  writeConfig(legacyJson, {
    compaction: { custom: "keep" },
    experimental: { background_compaction: false, custom: true }
  })
  const legacyJsonBefore = fs.readFileSync(legacyJson, "utf8")
  const jsonCheck = install(legacyJsonDirectory, "--check")
  assert.equal(jsonCheck.status, 1)
  assert.equal(fs.readFileSync(legacyJson, "utf8"), legacyJsonBefore)

  const jsonResult = install(legacyJsonDirectory)
  assert.equal(jsonResult.status, 0, jsonResult.stderr + jsonResult.stdout)
  const storedLegacy = readConfig(legacyJson)
  assert.equal(storedLegacy.experimental?.background_compaction, undefined)
  assert.equal(storedLegacy.experimental?.custom, true)
  const jsonConfig = loadConfig(legacyJsonDirectory).current
  assert.equal(jsonConfig.compaction.background, false)
  assert.equal(jsonConfig.compaction.custom, "keep")
  assert.equal(jsonConfig.experimental.background_compaction, undefined)
  assert.equal(jsonConfig.experimental.custom, true)
  const jsonVerified = install(legacyJsonDirectory, "--check")
  assert.equal(jsonVerified.status, 0, jsonVerified.stderr + jsonVerified.stdout)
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

test("clean install reports managed keys, then --check 1 to 0 without writes", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const settings = path.join(directory, "opencode.jsonc")
  const run = runInstaller(home)

  const drift = run(directory, "--check")
  assert.equal(drift.status, 1)
  assert.equal(fs.existsSync(settings), false)
  assert.match(drift.stderr, /instructions/)
  assert.match(drift.stderr, /compaction/)
  assert.match(drift.stderr, /добавление/)

  const installed = run(directory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  const content = fs.readFileSync(settings, "utf8")
  const mtime = fs.statSync(settings, { bigint: true }).mtimeNs

  const firstCheck = run(directory, "--check")
  assert.equal(firstCheck.status, 0, firstCheck.stderr + firstCheck.stdout)
  const secondCheck = run(directory, "--check")
  assert.equal(secondCheck.status, 0, secondCheck.stderr + secondCheck.stdout)
  assert.equal(fs.readFileSync(settings, "utf8"), content)
  assert.equal(fs.statSync(settings, { bigint: true }).mtimeNs, mtime)
})

test("outdated install diagnoses key paths and types without values or writes", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const settings = path.join(directory, "opencode.jsonc")
  const original = `{ // keep user comment
  "model": "user/model-secret-value",
  "experimental": { "background_compaction": false },
  "compaction": { "auto": false },
  "providers": {
    "custom": { "models": { "secret-model": { "name": "user" } } }
  }
}
`
  fs.writeFileSync(settings, original)
  const mtime = fs.statSync(settings, { bigint: true }).mtimeNs
  const run = runInstaller(home)

  const drift = run(directory, "--check")
  assert.equal(drift.status, 1)
  assert.match(drift.stderr, /experimental\.background_compaction — требуется удаление/)
  assert.doesNotMatch(drift.stderr, /OpenCode experimental —/)
  assert.match(drift.stderr, /compaction\.background/)
  assert.match(drift.stderr, /compaction\.auto/)
  assert.match(drift.stderr, /добавление|изменение/)
  assert.doesNotMatch(drift.stderr, /user\/model-secret-value/)
  assert.doesNotMatch(drift.stderr, /secret-model/)
  assert.equal(fs.readFileSync(settings, "utf8"), original)
  assert.equal(fs.statSync(settings, { bigint: true }).mtimeNs, mtime)

  const installed = run(directory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  const configured = readConfig(settings)
  assert.equal(configured.model, "user/model-secret-value")
  assert.equal(configured.experimental, undefined)
  assert.equal(configured.compaction.auto, true)
  assert.equal(configured.compaction.background, false)
  assert.deepEqual(configured.providers, {
    custom: { models: { "secret-model": { name: "user" } } }
  })
  assert.match(fs.readFileSync(settings, "utf8"), /keep user comment/)

  const content = fs.readFileSync(settings, "utf8")
  const installedMtime = fs.statSync(settings, { bigint: true }).mtimeNs
  assert.notEqual(installedMtime, mtime)
  const firstCheck = run(directory, "--check")
  assert.equal(firstCheck.status, 0, firstCheck.stderr + firstCheck.stdout)
  const secondCheck = run(directory, "--check")
  assert.equal(secondCheck.status, 0, secondCheck.stderr + secondCheck.stdout)
  assert.equal(fs.readFileSync(settings, "utf8"), content)
  assert.equal(fs.statSync(settings, { bigint: true }).mtimeNs, installedMtime)
})

test("outdated JSON install diagnoses exact stale key and keeps --check read-only", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const settings = path.join(directory, "opencode.json")
  const original = `${JSON.stringify({
    model: "user/json-model",
    experimental: { background_compaction: false },
    providers: { custom: { models: { "json-model": { name: "user" } } } }
  }, null, 2)}\n`
  fs.writeFileSync(settings, original)
  const originalMtime = fs.statSync(settings, { bigint: true }).mtimeNs
  const run = runInstaller(home)

  const drift = run(directory, "--check")
  assert.equal(drift.status, 1)
  assert.match(drift.stderr, /experimental\.background_compaction — требуется удаление/)
  assert.doesNotMatch(drift.stderr, /OpenCode experimental —/)
  assert.doesNotMatch(drift.stderr, /user\/json-model/)
  assert.equal(fs.readFileSync(settings, "utf8"), original)
  assert.equal(fs.statSync(settings, { bigint: true }).mtimeNs, originalMtime)

  const installed = run(directory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  const configured = readConfig(settings)
  assert.equal(configured.model, "user/json-model")
  assert.equal(configured.experimental, undefined)
  assert.deepEqual(configured.providers, {
    custom: { models: { "json-model": { name: "user" } } }
  })
  const content = fs.readFileSync(settings, "utf8")
  const installedMtime = fs.statSync(settings, { bigint: true }).mtimeNs
  assert.notEqual(installedMtime, originalMtime)
  const checked = run(directory, "--check")
  assert.equal(checked.status, 0, checked.stderr + checked.stdout)
  assert.equal(fs.readFileSync(settings, "utf8"), content)
  assert.equal(fs.statSync(settings, { bigint: true }).mtimeNs, installedMtime)
})

test("installer prints only managed paths and masks on check and install", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const settings = path.join(directory, "opencode.jsonc")
  const secretAgent = "private-agent-name-7f3"
  const secretExperimental = "private-experimental-key-9a2"
  const original = `{
  "agents": { "${secretAgent}": { "disable": true } },
  "experimental": { "background_compaction": { "${secretExperimental}": { "enabled": true } } },
  "compaction": { "auto": false }
}
`
  fs.writeFileSync(settings, original)
  const run = runInstaller(home)

  const drift = run(directory, "--check")
  assert.equal(drift.status, 1)
  assert.match(drift.stderr, /OpenCode experimental\.background_compaction — требуется удаление/)
  assert.match(drift.stderr, /OpenCode compaction\.auto — требуется изменение/)
  assert.match(drift.stderr, /OpenCode agents\.\*\.disable — требуется удаление/)
  assert.doesNotMatch(drift.stderr + drift.stdout, /private-agent-name-7f3|private-experimental-key-9a2/)
  assert.equal(fs.readFileSync(settings, "utf8"), original)

  const installed = run(directory)
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  assert.match(installed.stdout, /OpenCode experimental\.background_compaction — удаление/)
  assert.match(installed.stdout, /OpenCode compaction\.auto — изменение/)
  assert.match(installed.stdout, /OpenCode agents\.\*\.disable — удаление/)
  assert.doesNotMatch(installed.stderr + installed.stdout, /private-agent-name-7f3|private-experimental-key-9a2/)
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
      "tokensave_tokensave_str_replace",
      "ragsave_rag_index"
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
