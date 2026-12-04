import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  applyResearchPermissions,
  configureSubagentAgents,
  profileAliases,
  requestedEffortFor,
  researchProfiles,
  researchSessionPermissions,
  subagentProfiles,
  workerProfiles
} from "../../opencode/subagent-routing.mjs"
import { bundledDefaultModel } from "../../opencode/model-routing.mjs"

const model = (variants) => ({
  providerID: "custom",
  id: "default",
  variants: variants.map((id) => ({ id, settings: { reasoningEffort: id } }))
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
      (rule.action === "*" || rule.action === action) &&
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
  assert.deepEqual(missing.explore.model, {
    providerID: "custom",
    id: "default"
  })
  assert.match(missing["explore-max"].description, /default model settings/)
})

test("handles unset and suffixed subagent model references", () => {
  const unset = agents()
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
  assert.equal(unset.explore.model.providerID, "opencode-go")
  assert.equal(unset.explore.model.id, "deepseek-v4.1-flash")
  assert.equal(unset.explore.model.variant, "low")
  assert.ok(bundledDefaultModel.endsWith("deepseek-v4.1-flash"))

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
  assert.equal(effect(effective, "read"), "allow")
  assert.equal(effect(effective, "read", ".env.local"), "ask")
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
