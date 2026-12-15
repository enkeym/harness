import "./env-isolate.mjs"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { harnessEnvFile, loadEnv, opencodeDefaultModel } from "../../bin/env.mjs"
import { contextOutputDir } from "../bin/context-state.mjs"
import { registerSetupOffers } from "../../opencode/setup-offers.mjs"
import {
  applyResearchPermissions,
  mergeResearchPermissions,
  configureAskAgent,
  configureCompactionAgent,
  configureSubagentAgents,
  profileAliases,
  requestedEffortFor,
  researchProfiles,
  researchSessionPermissions,
  routeSubagentLaunch,
  subagentProfiles,
  workerProfiles
} from "../../opencode/subagent-routing.mjs"

const model = (variants) => ({
  providerID: "custom",
  id: "default",
  variants: variants.map((id) => ({ id, settings: { reasoningEffort: id } }))
})

function offerFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-offers-"))
  t.mock.method(os, "homedir", () => home)
  const previousEnvFile = process.env.HARNESS_ENV_FILE
  const previousStateHome = process.env.XDG_STATE_HOME
  process.env.HARNESS_ENV_FILE = path.join(home, ".env")
  process.env.XDG_STATE_HOME = path.join(home, "state")
  t.after(() => {
    if (previousEnvFile === undefined) delete process.env.HARNESS_ENV_FILE
    else process.env.HARNESS_ENV_FILE = previousEnvFile
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  })
  let catalog = []
  async function register(directory, options = {}) {
    let methods
    await registerSetupOffers({
      location: { directory },
      rpc: { register: async (_, handlers) => { methods = handlers } }
    }, {
      envOptions: { env: { HARNESS_ENV_FILE: harnessEnvFile() } },
      listModels: async () => {
        if (typeof catalog === "function") return catalog()
        return catalog
      },
      ...options
    })
    return methods
  }
  function indexed(name) {
    const root = path.join(home, name)
    fs.mkdirSync(path.join(root, ".git"), { recursive: true })
    fs.mkdirSync(path.join(root, ".ragsave"), { recursive: true })
    fs.writeFileSync(path.join(root, ".ragsave/rag.db"), "")
    return root
  }
  return { home, register, indexed, setCatalog: (value) => { catalog = value } }
}

test("claims the map offer once per project and skips existing maps", async (t) => {
  const f = offerFixture(t)
  const root = f.indexed("first")
  const nested = path.join(root, "nested")
  fs.mkdirSync(nested)
  const fromNested = await f.register(nested)
  const fromRoot = await f.register(root)
  const claims = await Promise.all([fromNested.claimImpactMap(), fromRoot.claimImpactMap()])
  assert.equal(claims.filter(({ impactMap }) => impactMap).length, 1)
  assert.equal((await (await f.register(root)).claimImpactMap()).impactMap, false)

  const second = await f.register(f.indexed("second"))
  assert.deepEqual(await second.claimImpactMap(), { impactMap: true })
  const existing = f.indexed("existing")
  fs.mkdirSync(path.join(existing, "docs/links"), { recursive: true })
  assert.equal((await (await f.register(existing)).claimImpactMap()).impactMap, false)
  const legacy = f.indexed("legacy")
  fs.mkdirSync(path.join(legacy, "docs"))
  fs.writeFileSync(path.join(legacy, "docs/implicit-links.md"), "")
  assert.equal((await (await f.register(legacy)).claimImpactMap()).impactMap, false)
  const unindexed = await f.register(path.join(f.home, "unindexed"))
  assert.equal((await unindexed.claimImpactMap()).impactMap, true)
})

test("claims an unindexed project's map while a model offer is waiting for the catalog", async (t) => {
  const f = offerFixture(t)
  const catalog = Promise.withResolvers()
  f.setCatalog(() => catalog.promise)
  const methods = await f.register(f.home)
  let mapOffer
  const modelOffer = methods.claimModel()
  const mapClaim = methods.claimImpactMap().then((result) => { mapOffer = result.impactMap })
  await new Promise(setImmediate)
  const beforeCatalog = mapOffer
  catalog.resolve([])
  await Promise.all([modelOffer, mapClaim])
  assert.equal(beforeCatalog, true)
})

test("offers an available subagent model once and saves only an explicit current choice", async (t) => {
  const f = offerFixture(t)
  const methods = await f.register(f.home)
  assert.deepEqual(await methods.claimModel(), { models: [] })
  const available = { ...model(["low"]), name: "Available" }
  f.setCatalog([available, { ...available, id: "disabled", enabled: false }])
  const reopened = await f.register(f.home)
  const claims = await Promise.all([methods.claimModel(), reopened.claimModel()])
  assert.deepEqual(claims.flatMap(({ models }) => models), [
    { title: "Available", value: "custom/default" }
  ])
  assert.deepEqual(await (await f.register(f.home)).claimModel(), { models: [] })
  assert.equal(fs.existsSync(harnessEnvFile()), false)
  const selected = claims[0].models.length ? methods : reopened
  assert.deepEqual(await selected.saveModel({ value: "custom/disabled" }), { saved: false, applied: false })
  f.setCatalog([])
  assert.deepEqual(await selected.saveModel({ value: "custom/default" }), { saved: false, applied: false })

  fs.mkdirSync(path.dirname(harnessEnvFile()), { recursive: true })
  fs.writeFileSync(harnessEnvFile(), "OTHER_SETTING=value")
  fs.chmodSync(harnessEnvFile(), 0o644)
  f.setCatalog([available])
  const results = await Promise.all([
    selected.saveModel({ value: "custom/default" }),
    selected.saveModel({ value: "custom/default" })
  ])
  assert.equal(results.filter(({ saved }) => saved).length, 1)
  assert.equal(fs.readFileSync(harnessEnvFile(), "utf8"),
    "OTHER_SETTING=value\nOPENCODE_DEFAULT_MODEL=custom/default\n")
  assert.equal(fs.statSync(harnessEnvFile()).mode & 0o777, 0o600)
  assert.deepEqual(await (await f.register(f.home)).claimModel(), { models: [] })
})

function agents() {
  return Object.fromEntries(
    subagentProfiles.map((id) => [
      id,
      {
        id,
        name: id,
        description: `${id} description`,
        mode: "subagent",
        permissions: [{ action: "*", resource: "*", effect: "allow" }]
      }
    ])
  )
}

function editor(state) {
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

function routed(state) {
  return Object.fromEntries(
    subagentProfiles.map((id) => [id, state[id].model])
  )
}

const matches = (pattern, value) =>
  pattern === "*" ||
  pattern === value ||
  (pattern.startsWith("*") &&
    pattern.endsWith("*") &&
    value.includes(pattern.slice(1, -1))) ||
  (pattern.endsWith("*") && value.startsWith(pattern.slice(0, -1)))

const effect = (permissions, action, resource = "*") =>
  permissions.findLast(
    (rule) =>
      matches(rule.action, action) &&
      matches(rule.resource, resource)
  )?.effect

test("routes subagent efforts on the default model", () => {
  const state = {
    build: { id: "build", mode: "primary", permissions: [] },
    ask: { id: "ask", mode: "primary", permissions: [] }
  }
  configureSubagentAgents(editor(state), {
    reference: "custom/default",
    models: [model(["low", "high", "max"])]
  })

  const expected = {
    explore: "low",
    general: "low",
    "explore-high": "high",
    "general-high": "high",
    "explore-max": "max",
    "general-max": "max"
  }
  assert.deepEqual(
    routed(state),
    Object.fromEntries(
      Object.entries(expected).map(([id, variant]) => [
        id,
        { providerID: "custom", id: "default", variant }
      ])
    )
  )
  for (const id of subagentProfiles) {
    assert.equal(state[id].mode, "subagent", id)
    assert.ok(state[id].name, id)
  }
  for (const id of researchProfiles) {
    assert.equal(effect(state[id].permissions, "edit"), "deny")
    assert.equal(effect(state[id].permissions, "future_write"), "deny")
    assert.equal(effect(state[id].permissions, "ragsave_rag_index"), "deny")
    assert.equal(effect(state[id].permissions, "read"), "allow")
    assert.match(state[id].description, /Effort: (low|high|max)\.$/)
  }
  for (const id of workerProfiles)
    assert.doesNotMatch(state[id].description, /fallback/)

  for (const [alias, canonical] of Object.entries(profileAliases)) {
    assert.equal(state[alias].hidden, true, alias)
    assert.equal(state[alias].mode, "subagent", alias)
    assert.equal(state[alias].name, state[canonical].name, alias)
    assert.deepEqual(state[alias].model, state[canonical].model, alias)
    assert.equal(requestedEffortFor(alias), requestedEffortFor(canonical), alias)
    assert.equal(effect(state.build.permissions, "subagent", alias), "allow", alias)
  }
  assert.equal(
    effect(state.ask.permissions, "subagent", "harness-explore-high"),
    "allow"
  )
  assert.equal(
    effect(state.ask.permissions, "subagent", "harness-general-high"),
    "deny"
  )
  assert.equal(requestedEffortFor("harness-explore-max"), "max")
})

test("pins compaction and handoff to the default model at low effort and falls back to the session model", () => {
  const state = {
    compaction: {
      id: "compaction",
      mode: "primary",
      model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" }
    }
  }
  assert.equal(
    configureCompactionAgent(editor(state), {
      reference: "custom/default",
      models: [model(["low", "high", "max"])]
    }),
    true
  )
  assert.deepEqual(state.compaction.model, {
    providerID: "custom",
    id: "default",
    variant: "low"
  })

  const fallback = { compaction: { id: "compaction" } }
  configureCompactionAgent(editor(fallback), {
    reference: "custom/default",
    models: [model(["high"])]
  })
  assert.deepEqual(fallback.compaction.model, {
    providerID: "custom",
    id: "default"
  })

  const missing = {
    compaction: {
      id: "compaction",
      model: { providerID: "fixture", id: "session" }
    }
  }
  assert.equal(
    configureCompactionAgent(editor(missing), {
      reference: "custom/missing",
      models: [model(["low"])]
    }),
    false
  )
  assert.equal("model" in missing.compaction, false)

  const unset = {
    compaction: {
      id: "compaction",
      model: { providerID: "fixture", id: "session" }
    }
  }
  assert.equal(
    configureCompactionAgent(editor(unset), { models: [model(["low"])] }),
    false
  )
  assert.equal("model" in unset.compaction, false)

  const empty = {}
  assert.equal(configureCompactionAgent(editor(empty), {}), false)
  assert.equal("compaction" in empty, false)
})

test("pins Ask to the default model without an effort variant and clears unavailable models", () => {
  const permissions = [{ action: "read", resource: "*", effect: "allow" }]
  const state = {
    ask: {
      id: "ask",
      mode: "primary",
      permissions,
      model: { providerID: "stale", id: "old", variant: "max" }
    }
  }
  assert.equal(
    configureAskAgent(editor(state), {
      reference: "custom/default#high",
      models: [model(["low", "high", "max"])]
    }),
    true
  )
  assert.deepEqual(state.ask.model, { providerID: "custom", id: "default" })
  assert.deepEqual(state.ask.permissions, permissions)
  assert.equal(state.ask.mode, "primary")

  const missing = {
    ask: { id: "ask", model: { providerID: "fixture", id: "old" } }
  }
  assert.equal(
    configureAskAgent(editor(missing), {
      reference: "custom/missing",
      models: [model(["low"])]
    }),
    false
  )
  assert.equal("model" in missing.ask, false)

  const unset = {
    ask: { id: "ask", model: { providerID: "fixture", id: "old" } }
  }
  assert.equal(
    configureAskAgent(editor(unset), { models: [model(["low"])] }),
    false
  )
  assert.equal("model" in unset.ask, false)

  const empty = {}
  assert.equal(
    configureAskAgent(editor(empty), {
      reference: "custom/default",
      models: [model(["low"])]
    }),
    false
  )
  assert.equal("ask" in empty, false)
})

test("falls back to supported subagent efforts", () => {
  const state = agents()
  configureSubagentAgents(editor(state), {
    reference: "custom/default",
    models: [model(["high", "low"])]
  })
  assert.equal(state["explore-max"].model.variant, "high")
  assert.equal(state["general-max"].model.variant, "high")
  assert.equal(state["explore-high"].model.variant, "high")
  assert.match(state["explore-max"].description, /fallback/)

  const limited = agents()
  configureSubagentAgents(editor(limited), {
    reference: "custom/default",
    models: [model(["low"])]
  })
  assert.equal(limited["explore-max"].model.variant, "low")
  assert.equal(limited["explore-high"].model.variant, "low")
  assert.match(limited["explore-high"].description, /fallback/)

  const foreign = agents()
  configureSubagentAgents(editor(foreign), {
    reference: "custom/default",
    models: [model(["medium"])]
  })
  assert.equal(foreign.explore.model.variant, undefined)
  assert.match(foreign.explore.description, /default model settings/)

  const missing = agents()
  configureSubagentAgents(editor(missing), {
    reference: "custom/default",
    models: []
  })
  assert.equal(missing.explore.model, undefined)
  assert.match(missing["explore-max"].description, /Configured default model unavailable/)
})

test("defers unset profile models until launch and removes stale profile models", () => {
  const unset = agents()
  unset.general.model = { providerID: "user", id: "configured" }
  unset["general-high"].model = { ...unset.general.model, variant: "low" }
  configureSubagentAgents(editor(unset), {
    reference: undefined,
    models: [
      {
        providerID: "opencode-go",
        id: "deepseek-v4.1-flash",
        variants: [{ id: "low" }, { id: "high" }]
      }
    ]
  })
  assert.equal(unset.explore.model, undefined)
  assert.equal(unset["harness-explore-max"].model, undefined)
  assert.equal(effect(unset["explore-max"].permissions, "edit"), "deny")
  assert.equal(unset.general.model, undefined)
  assert.match(unset["general-high"].description, /parent model family/)
})

test("routes a legacy profile at launch and reports catalog failure", async () => {
  const context = {
    agent: { get: async () => ({ data: { id: "harness-explore-max" } }) },
    session: { get: async () => ({ model: { providerID: "custom", id: "default" } }) }
  }
  const input = { agent: "harness-explore-max" }
  const launch = { sessionID: "parent", input }

  await assert.rejects(routeSubagentLaunch(context, launch, async () => {
    throw new Error("model catalog unavailable")
  }), /model catalog unavailable/)
  assert.equal(launch.input, input)

  await routeSubagentLaunch(context, launch, async () => [model(["high", "low"])])
  assert.deepEqual(launch.input, { ...input, model: "custom/default#high" })
})

test("routes a suffixed reference only when the model is an enabled chat model", () => {
  for (const flags of [{ enabled: false }, { type: "image" }]) {
    const state = agents()
    configureSubagentAgents(editor(state), {
      reference: "custom/default#high",
      models: [{ ...model(["high"]), ...flags }]
    })
    assert.equal(state.explore.model, undefined)
  }
  const suffixed = agents()
  configureSubagentAgents(editor(suffixed), {
    reference: "custom/default#high",
    models: [model(["low", "high", "max"])]
  })
  assert.equal(suffixed["explore-high"].model.id, "default")
  assert.equal(suffixed["explore-high"].model.variant, "high")
  assert.doesNotMatch(JSON.stringify(suffixed), /default#/)
})

test("research sessions keep the closed policy after global rules", async () => {
  const state = agents()
  configureSubagentAgents(editor(state), {
    reference: "custom/default",
    models: [model(["low", "high", "max"])]
  })
  const globalRules = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "shell", resource: "git push *", effect: "ask" }
  ]
  const effective = [
    ...globalRules,
    ...state["explore-high"].permissions,
    ...researchSessionPermissions
  ]

  for (const action of [
    "edit",
    "shell",
    "tokensave_tokensave_create_file",
    "tokensave_tokensave_replace_lines",
    "future_write"
  ])
    assert.equal(effect(effective, action), "deny", action)
  assert.equal(effect(effective, "shell", "git push origin main"), "deny")
  assert.equal(effect(effective, "execute"), "allow")
  assert.equal(effect(effective, "read"), "allow")
  assert.equal(effect(effective, "read", ".env"), "ask")
  assert.equal(effect(effective, "tokensave_tokensave_read"), "allow")
  assert.equal(effect(effective, "tokensave_tokensave_health"), "allow")
  assert.equal(effect(effective, "tokensave_tokensave_node"), "allow")
  assert.equal(effect(effective, "tokensave_tokensave_diagnostics"), "deny")
  assert.equal(effect(effective, "ragsave_rag_search"), "allow")
  assert.equal(effect(effective, "opencode_list_mcp_resources"), "allow")
  assert.equal(effect(effective, "opencode_read_mcp_resource"), "allow")

  const updates = []
  const userRules = [
    { action: "edit", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "ask" },
    { action: "read", resource: "private/*", effect: "ask" },
    { action: "skill", resource: "browser", effect: "ask" },
    { action: "read", resource: "secret/*", effect: "deny" }
  ]
  const context = {
    session: {
      get: async ({ sessionID }) => ({ agent: sessionID, permissions: userRules }),
      update: async (input) => updates.push(input)
    }
  }
  assert.equal(await applyResearchPermissions(context, "explore-max"), true)
  assert.equal(await applyResearchPermissions(context, "harness-explore-max"), true)
  assert.equal(await applyResearchPermissions(context, "general"), false)
  const permissions = updates[0].permissions
  assert.equal(effect(permissions, "edit"), "deny")
  assert.equal(effect(permissions, "shell"), "deny")
  assert.equal(effect(permissions, "skill", "browser"), "deny")
  assert.equal(effect(permissions, "read", "private/file"), "ask")
  assert.equal(effect(permissions, "read", "secret/file"), "deny")
  assert.equal(effect(permissions, "read", "notes/file"), "allow")
  assert.equal(effect(permissions, "context_cache"), "deny")

  assert.equal(await applyResearchPermissions(context, "explore-max"), true)
  assert.deepEqual(updates[1].permissions, permissions)
  assert.deepEqual(updates[2].permissions, permissions)
})

test("subagents inherit explicitly approved parent paths and restrictions", async () => {
  const updates = []
  const stored = new Map()
  const parent = { permissions: [
    { action: "external_directory", resource: "/approved/*", effect: "allow" },
    { action: "external_directory", resource: "/approved/private/*", effect: "deny" },
    { action: "read", resource: "secret/*", effect: "deny" }
  ] }
  const context = {
    storage: { get: async key => stored.get(key), set: async (key, value) => stored.set(key, value) },
    session: {
      get: async ({ sessionID }) => sessionID === "parent" ? parent :
        { parentID: "parent", agent: sessionID, permissions: [] },
      update: async input => updates.push(input)
    }
  }
  for (const agent of [...subagentProfiles, ...Object.keys(profileAliases)]) {
    await applyResearchPermissions(context, agent)
    const rules = updates.at(-1).permissions
    assert.equal(effect(rules, "external_directory", "/approved/source"), "allow", agent)
    assert.equal(effect(rules, "external_directory", "/approved/private/source"), "deny", agent)
    assert.equal(effect(rules, "read", "secret/file"), "deny", agent)
    if (agent.includes("explore")) assert.equal(effect(rules, "shell"), "deny")
  }
})

test("revoked inherited approval is not retained by continued children", async () => {
  const stored = new Map()
  const parent = { permissions: [{ action: "external_directory", resource: "/approved/*", effect: "allow" }] }
  const child = { parentID: "parent", agent: "explore", permissions: [
    { action: "read", resource: "private/*", effect: "deny" }
  ] }
  const context = {
    storage: { get: async key => stored.get(key), set: async (key, value) => stored.set(key, value) },
    session: { get: async ({ sessionID }) => sessionID === "parent" ? parent : child,
      update: async ({ permissions }) => { child.permissions = permissions } }
  }
  await applyResearchPermissions(context, "child")
  assert.equal(effect(child.permissions, "external_directory", "/approved/file"), "allow")
  parent.permissions = []
  await applyResearchPermissions(context, "child")
  assert.equal(effect(child.permissions, "external_directory", "/approved/file"), "ask")
  assert.equal(effect(child.permissions, "read", "private/file"), "deny")
  assert.equal(effect(child.permissions, "execute"), "allow")
})

for (const agent of ["explore", "general"]) {
  test(`inherited approval stays attributable after a failed ${agent} permission update`, async () => {
    const stored = new Map()
    const grant = { action: "external_directory", resource: "/parent/*", effect: "allow" }
    const ownGrant = { action: "external_directory", resource: "/own/*", effect: "allow" }
    const restriction = { action: "read", resource: "private/*", effect: "deny" }
    const parent = { permissions: [grant, ownGrant] }
    const child = { parentID: "parent", agent, permissions: [ownGrant, restriction] }
    let failStorage = true
    let updateFailure
    const context = {
      storage: {
        get: async key => stored.get(key),
        set: async (key, value) => {
          if (failStorage) throw new Error("storage unavailable")
          stored.set(key, value)
        }
      },
      session: {
        get: async ({ sessionID }) => sessionID === "parent" ? parent : child,
        update: async ({ permissions }) => {
          if (updateFailure === "before") throw new Error("session update failed")
          child.permissions = permissions
          if (updateFailure === "after") throw new Error("session acknowledgement failed")
        }
      }
    }

    await assert.rejects(applyResearchPermissions(context, "child"), /storage unavailable/)
    assert.deepEqual(child.permissions, [ownGrant, restriction])

    failStorage = false
    await applyResearchPermissions(context, "child")
    assert.equal(effect(child.permissions, "external_directory", "/parent/file"), "allow")

    parent.permissions = [{ ...grant, resource: "/new-parent/*" }]
    updateFailure = "before"
    await assert.rejects(applyResearchPermissions(context, "child"), /session update failed/)
    assert.equal(effect(child.permissions, "external_directory", "/parent/file"), "allow")

    updateFailure = "after"
    await assert.rejects(applyResearchPermissions(context, "child"), /session acknowledgement failed/)
    assert.equal(effect(child.permissions, "external_directory", "/new-parent/file"), "allow")

    updateFailure = undefined
    parent.permissions = []
    failStorage = true
    await assert.rejects(applyResearchPermissions(context, "child"), /storage unavailable/)
    const fallback = agent === "explore" ? "ask" : undefined
    assert.equal(effect(child.permissions, "external_directory", "/parent/file"), fallback)
    assert.equal(effect(child.permissions, "external_directory", "/new-parent/file"), fallback)

    failStorage = false
    await applyResearchPermissions(context, "child")
    assert.equal(effect(child.permissions, "external_directory", "/own/file"), "allow")
    assert.equal(effect(child.permissions, "read", "private/file"), "deny")
  })
}

test("research permissions follow an existing child session by id", async () => {
  for (const agent of ["explore-high", "harness-explore-high"]) {
    const updates = []
    const context = {
      session: {
        get: async () => ({ agent, permissions: [] }),
        update: async (input) => updates.push(input)
      }
    }
    assert.equal(await applyResearchPermissions(context, "ses_existing"), true)
    assert.equal(updates[0].sessionID, "ses_existing")
  }
})

test("all six profiles use the default or parent model independently of parent effort", async () => {
  const parent = { model: { providerID: "custom", id: "parent", variant: "high" } }
  const context = { session: { get: async () => parent } }
  const catalog = [model(["low", "high", "max"]), { ...model(["low", "high", "max"]), id: "parent" }]
  for (const reference of [undefined, "custom/default#high"]) {
    for (const agent of subagentProfiles) {
      const event = { sessionID: "parent", input: { agent } }
      await routeSubagentLaunch(context, event, async () => catalog, () => reference)
      assert.equal(event.input.model, `custom/${reference ? "default" : "parent"}#${requestedEffortFor(agent)}`)
    }
  }
  await assert.rejects(routeSubagentLaunch(context, { sessionID: "parent", input: { agent: "explore" } }, async () => catalog, () => "custom/missing"), /unavailable/)
  assert.equal(parent.model.variant, "high")
})

test("an explicit child model bypasses model fallback", async () => {
  const event = { sessionID: "parent", input: { agent: "explore", model: "custom/explicit#high" } }
  await routeSubagentLaunch({}, event, async () => assert.fail("explicit model must not read the catalog"),
    () => assert.fail("explicit model must not read the configured default"))
  assert.equal(event.input.model, "custom/explicit#high")
})

test("reuse preserves child model and rejects profile change or unrelated child", async () => {
  const child = { parentID: "parent", agent: "explore", model: { providerID: "custom", id: "old", variant: "low" } }
  const context = { session: { get: async ({sessionID}) => sessionID === "child" ? child : {} } }
  const event = { sessionID: "parent", input: { agent: "explore", sessionID: "child", model: "custom/new#max" } }
  await routeSubagentLaunch(context, event, async () => assert.fail("reuse must not resolve a new model"),
    () => assert.fail("reuse must not read the configured default"))
  assert.equal(event.input.model, undefined)
  assert.equal(child.model.variant, "low")
  await assert.rejects(routeSubagentLaunch(context, { ...event, input: { ...event.input, agent: "explore-max" } }, async () => []), /fresh subagent/)
  await assert.rejects(routeSubagentLaunch(context, { ...event, sessionID: "other" }, async () => []), /direct child/)
})

test("setup reads and writes the env file from its supplied environment", async t => {
  const f = offerFixture(t)
  const globalFile = harnessEnvFile()
  fs.mkdirSync(path.dirname(globalFile), { recursive: true })
  fs.writeFileSync(globalFile, "OPENCODE_DEFAULT_MODEL=custom/global\n")
  const file = path.join(f.home, "alternate.env")
  const envOptions = { env: { HARNESS_ENV_FILE: file } }
  f.setCatalog([model(["low"])])
  const methods = await f.register(f.home, { envOptions })

  assert.equal(opencodeDefaultModel(envOptions), undefined)
  assert.equal((await methods.claimModel()).models.length, 1)
  assert.equal((await methods.saveModel({ value: "custom/default" })).saved, true)
  assert.equal(opencodeDefaultModel(envOptions), "custom/default")
  assert.equal(fs.readFileSync(globalFile, "utf8"), "OPENCODE_DEFAULT_MODEL=custom/global\n")
})

test("loadEnv reads the env file named by its supplied environment", (t) => {
  offerFixture(t)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-env-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, "alternate.env")
  fs.writeFileSync(file, "FOO=alternate\nHARNESS_ENV_FILE=" + file + "\nBAR=file\n")
  assert.deepEqual(loadEnv({ harnessRoot: root, env: { HARNESS_ENV_FILE: file, BAR: "process" } }), {
    FOO: "alternate",
    HARNESS_ENV_FILE: file,
    BAR: "process"
  })
})

test("an isolated worker cannot claim or save the default model offer", async t => {
  const f = offerFixture(t)
  const file = path.join(f.home, "isolated.env")
  const envOptions = { env: { HARNESS_ENV_FILE: file, HARNESS_AUTOPILOT_ISOLATED_ENV: "1" } }
  f.setCatalog([model(["low"])])
  const methods = await f.register(f.home, { envOptions })

  assert.deepEqual(await methods.claimModel(), { models: [] })
  assert.deepEqual(await methods.saveModel({ value: "custom/default" }), { saved: false, applied: false })
  assert.equal(fs.existsSync(file), false)
})

test("saving a model reports when the catalog has not refreshed", async t => {
  const f = offerFixture(t)
  f.setCatalog([model(["low"])])
  const methods = await f.register(f.home, { onModelSaved: async () => false })
  await methods.claimModel()

  assert.deepEqual(await methods.saveModel({ value: "custom/default" }), { saved: true, applied: false })
  assert.equal(opencodeDefaultModel(), "custom/default")
})

test("the model reference uses the env file outside an isolated worker", (t) => {
  offerFixture(t)
  const file = harnessEnvFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, "OPENCODE_DEFAULT_MODEL=custom/default\n")

  for (const inherited of ["", "custom/stale"]) {
    assert.equal(opencodeDefaultModel({ env: { HARNESS_ENV_FILE: file, OPENCODE_DEFAULT_MODEL: inherited } }), "custom/default")
  }
  fs.writeFileSync(file, "OTHER_SETTING=value\n")
  assert.equal(opencodeDefaultModel({ env: { HARNESS_ENV_FILE: file, OPENCODE_DEFAULT_MODEL: "custom/stale" } }), undefined)
})

test("an isolated worker never reads the model reference from the host env file", (t) => {
  offerFixture(t)
  const file = harnessEnvFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, "invalid env file\n")
  const env = { HARNESS_AUTOPILOT_ISOLATED_ENV: "1" }

  assert.equal(opencodeDefaultModel({ env }), undefined)
  assert.equal(opencodeDefaultModel({ env: { ...env, OPENCODE_DEFAULT_MODEL: "" } }), undefined)
  assert.equal(opencodeDefaultModel({ env: { ...env, OPENCODE_DEFAULT_MODEL: " custom/profile " } }), "custom/profile")
})

test("unsupported effort is explicit and never silently switches model families", async () => {
  const parent = { model: { providerID: "custom", id: "default", variant: "max" } }
  const context = { session: { get: async () => parent } }
  const event = { sessionID: "parent", input: { agent: "explore-max" } }
  const route = await routeSubagentLaunch(context, event, async () => [model(["low", "high"])])
  assert.equal(event.input.model, "custom/default#high")
  assert.equal(route.requested, "max")
  assert.equal(route.variant, "high")
  assert.equal(route.downgraded, true)
  const other = { session: { get: async () => ({ parentID: "parent", agent: "custom-agent" }) } }
  await assert.rejects(routeSubagentLaunch(other, {sessionID: "parent", input: { agent: "explore", sessionID: "custom" }}, async () => []), /fresh subagent/)
})

test("research external read permits temporary files and installed skills but preserves restrictions", () => {
  const tmp = fs.realpathSync(os.tmpdir()).replaceAll("\\", "/")
  const repo = fs.realpathSync(new URL("../..", import.meta.url)).replaceAll("\\", "/")
  const configSkills = path
    .join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode/skills")
    .replaceAll("\\", "/")
  const artifacts = contextOutputDir().replaceAll("\\", "/")
  const permissions = mergeResearchPermissions()
  for (const resource of [
    tmp + "/opencode/*",
    ...(process.platform !== "win32" ? ["/tmp/opencode/verify/file.mjs"] : []),
    repo + "/skills/review/reference/*",
    configSkills + "/*",
    artifacts + "/*"
  ]) {
    assert.equal(effect(permissions, "external_directory", resource), "allow")
    assert.equal(effect(permissions, "read", resource + "sample.diff"), "allow")
  }
  assert.equal(effect(permissions, "external_directory", "/unrelated/private/*"), "ask")
  assert.equal(
    effect(
      permissions,
      "external_directory",
      path.join(os.homedir(), ".config/opencode/keys") + "/*"
    ),
    "ask"
  )
  for (const action of ["edit", "shell", "subagent", "tokensave_tokensave_create_file", "future_write"])
    assert.equal(effect(permissions, action), "deny")
  assert.equal(effect(permissions, "read", tmp + "/.env"), "ask")
  const user = [
    { action: "external_directory", resource: tmp + "/secret/*", effect: "deny" },
    { action: "external_directory", resource: tmp + "/restricted/*", effect: "ask" },
    { action: "external_directory", resource: "/approved/reference/*", effect: "allow" }
  ]
  const merged = mergeResearchPermissions(user)
  assert.equal(effect(merged, "external_directory", tmp + "/secret/*"), "deny")
  assert.equal(effect(merged, "external_directory", tmp + "/restricted/*"), "ask")
  assert.equal(effect(merged, "external_directory", "/approved/reference/a/*"), "allow")
  assert.deepEqual(mergeResearchPermissions(merged), merged)
})

test("a scoped reviewer tool does not enable shell or override explicit restrictions", () => {
  const action = "autopilot_review"
  const scoped = mergeResearchPermissions([], [action])
  assert.equal(effect(mergeResearchPermissions(), action), "deny")
  assert.equal(effect(scoped, action), "allow")
  assert.equal(effect(scoped, "shell"), "deny")
  assert.deepEqual(mergeResearchPermissions(scoped, [action]), scoped)
  for (const restricted of ["ask", "deny"]) {
    const user = [{ action: "autopilot_*", resource: "*", effect: restricted }]
    assert.equal(effect(mergeResearchPermissions(user, [action]), action), restricted)
  }
})

test("parent profile policy is idempotent and preserves explicit restrictions", () => {
  const state = { build: {permissions:[{action:"subagent",resource:"general-max",effect:"deny"},{action:"subagent",resource:"general-high",effect:"ask"}]}, ask: {permissions:[]} }
  configureSubagentAgents(editor(state), {})
  const first = structuredClone(state.build.permissions)
  configureSubagentAgents(editor(state), {})
  assert.deepEqual(state.build.permissions, first)
  assert.equal(effect(first,"subagent","general-max"),"deny")
  assert.equal(effect(first,"subagent","general-high"),"ask")
  assert.equal(effect(first,"subagent","explore"),"allow")
  assert.equal(effect(state.ask.permissions,"subagent","general"),"deny")
})

test("parent permission merge keeps unrelated ordered rules unchanged", () => {
  const unrelated = [{action:"read",resource:"*",effect:"deny"},{action:"read",resource:"src/*",effect:"allow"}]
  const state={build:{permissions:unrelated},ask:{permissions:[]}}
  configureSubagentAgents(editor(state),{})
  assert.deepEqual(state.build.permissions.filter(rule=>rule.action==="read"),unrelated)
  assert.equal(effect(state.build.permissions,"read","src/file"),"allow")
})
