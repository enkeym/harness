import path from "node:path"
import { resolveEnv } from "../bin/env.mjs"
import { artifactReaderName } from "../ai-hooks/bin/context-artifact.mjs"
import {
  canonicalProfile,
  profileAliases,
  profileEffort,
  requestedEffortFor,
  researchProfiles,
  subagentProfiles,
  workerProfiles
} from "./subagent-profiles.mjs"

export {
  canonicalProfile,
  profileAliases,
  profileEffort,
  requestedEffortFor,
  researchProfiles,
  subagentProfiles,
  workerProfiles
} from "./subagent-profiles.mjs"

const profileDefaults = {
  explore: {
    name: "Explore",
    description:
      "Research subagent: searches and reads code or sources without editing."
  },
  general: {
    name: "General",
    description: "Worker subagent: researches and executes multi-step work."
  },
  "explore-high": {
    name: "Explore High",
    description:
      "High-effort research subagent: path, symbol and documentation lookup."
  },
  "explore-max": {
    name: "Explore Max",
    description:
      "Maximum-effort research subagent for ambiguous or consequential investigation."
  },
  "general-high": {
    name: "General High",
    description:
      "High-effort worker subagent: nontrivial implementation and multi-component checks."
  },
  "general-max": {
    name: "General Max",
    description:
      "Maximum-effort worker subagent for the hardest implementation or verification."
  }
}

const effortFallback = {
  low: ["low"],
  high: ["high", "low"],
  max: ["max", "high", "low"]
}

const researchReadActions = [
  "read",
  "grep",
  "glob",
  "webfetch",
  "websearch",
  "skill",
  artifactReaderName,
  "list_mcp_resources",
  "read_mcp_resource",
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
  "context_cache_restore",
  "tokensave_tokensave_read",
  "tokensave_tokensave_search",
  "tokensave_tokensave_branch_search",
  "tokensave_tokensave_status",
  "tokensave_tokensave_context",
  "tokensave_tokensave_body",
  "tokensave_tokensave_callers",
  "tokensave_tokensave_callees",
  "tokensave_tokensave_impact",
  "tokensave_tokensave_files",
  "tokensave_tokensave_more",
  "tokensave_tokensave_diff",
  "tokensave_tokensave_branch_diff",
  "tokensave_tokensave_log",
  "tokensave_harness_read_result",
  ...[
    "ambiguous_calls", "annotations", "by_qualified_name", "call_chain", "callers_for",
    "circular", "complexity", "config", "constructors", "coupling", "dead_code",
    "dependencies", "dependency_depth", "derives", "diagnose",
    "distribution", "doc", "doc_coverage", "dsm", "entities", "field_sites",
    "file_dependents", "find_exact_symbol", "gini", "god_class", "health", "hotspots",
    "implementations", "impls", "imports", "inheritance_depth", "largest", "module_api",
    "node", "port_order", "port_status", "rank", "recursion", "redundancy", "runtime",
    "signature", "signature_search", "similar", "simplify_scan", "test_coverage",
    "test_map", "test_risk", "todos", "type_hierarchy", "unsafe_patterns", "unused_imports"
  ].map(name => `tokensave_tokensave_${name}`),
  "ragsave_rag_search",
  "ragsave_rag_status"
]

const researchReadPermissions = [
  { action: "*", resource: "*", effect: "deny" },
  ...researchReadActions.map((action) => ({
    action,
    resource: "*",
    effect: "allow"
  }))
]
const researchReadRestrictions = [
  { action: "skill", resource: "browser", effect: "deny" },
  { action: "read", resource: "*.env*", effect: "ask" }
]
export const researchSessionPermissions = [
  ...researchReadPermissions,
  ...researchReadRestrictions
]

const samePermission = (left, right) =>
  left.action === right.action &&
  left.resource === right.resource &&
  left.effect === right.effect

export function mergeResearchPermissions(existing = []) {
  const rules = Array.isArray(existing) ? existing : []
  const user = rules.filter(
    (rule) =>
      !researchSessionPermissions.some((policy) =>
        samePermission(policy, rule)
      )
  )
  return [
    ...user.filter((rule) => rule.effect === "allow"),
    ...researchReadPermissions,
    ...user.filter((rule) => rule.effect === "ask").flatMap((rule) =>
      researchReadActions
        .filter((action) => path.matchesGlob(action, rule.action))
        .map((action) => ({ ...rule, action }))
    ),
    ...researchReadRestrictions,
    ...user.filter((rule) => rule.effect === "deny")
  ]
}

export async function applyResearchPermissions(context, sessionID, agent) {
  if (!sessionID) return false
  const source = await context.session.get({ sessionID })
  const effective = canonicalProfile(agent ?? source?.agent)
  if (!researchProfiles.includes(effective)) return false
  await context.session.update({
    sessionID,
    permissions: mergeResearchPermissions(source?.permissions)
  })
  return true
}

export const subagentModelEnv = "OPENCODE_DEFAULT_MODEL"

export function subagentModelReference({ env = process.env, ...options } = {}) {
  const { [subagentModelEnv]: configured, ...rest } = env
  return configured?.trim() || resolveEnv(subagentModelEnv, { ...options, env: rest })?.trim()
}

export function parseModelReference(reference) {
  const [providerID, ...rest] = (reference ?? "").split("#")[0].split("/")
  const id = rest.join("/")
  return providerID && id ? { providerID, id } : null
}

export const isSubagentModel = (model) =>
  model.enabled !== false && (!model.type || model.type === "chat")

export function resolveSubagentModel({ reference, models = [], effort }) {
  const base = parseModelReference(reference)
  if (!base) return null
  const candidates = models.filter((model) => model.providerID === base.providerID)
  const model = candidates.find((candidate) => candidate.id === base.id) ??
    candidates.find((candidate) => candidate.modelID === base.id && isSubagentModel(candidate))
  if (!model || !isSubagentModel(model)) return null
  const available = model.variants?.map((variant) => variant.id) ?? []
  const order = effortFallback[effort] ?? []
  const variant = order.find((value) => available.includes(value)) ?? null
  return {
    model: { ...base, id: model.id, ...(variant ? { variant } : {}) },
    variant,
    requested: effort ?? null,
    downgraded: effort !== undefined && variant !== effort
  }
}

function effortNote(description, resolved) {
  const actual = resolved.variant ?? "default model settings"
  const note = resolved.downgraded
    ? `Effort: ${actual} (requested ${resolved.requested}; fallback).`
    : `Effort: ${actual}.`
  return description ? `${description} ${note}` : note
}

export function parentSubagentPermissions(ids) {
  return [
    { action: "subagent", resource: "*", effect: "deny" },
    ...ids.map((id) => ({ action: "subagent", resource: id, effect: "allow" }))
  ]
}

const researchAliases = Object.keys(profileAliases).filter((id) =>
  researchProfiles.includes(profileAliases[id])
)

export function configureSubagentAgents(editor, { reference, models = [] }) {
  const entries = [
    ...subagentProfiles.map((id) => ({ id, canonical: id, hidden: false })),
    ...Object.entries(profileAliases).map(([id, canonical]) => ({
      id,
      canonical,
      hidden: true
    }))
  ]
  for (const { id, canonical, hidden } of entries) {
    const defaults = profileDefaults[canonical]
    const resolved = resolveSubagentModel({
      reference,
      models,
      effort: profileEffort[canonical]
    })
    editor.update(id, (draft) => {
      draft.name ||= defaults.name
      draft.mode = "subagent"
      const description = draft.description || defaults.description
      if (resolved) draft.model = resolved.model
      draft.description = resolved
        ? effortNote(description, resolved)
        : draft.model ? description : `${description} Uses the session model.`
      if (hidden) draft.hidden = true
      if (researchProfiles.includes(canonical))
        draft.permissions = [
          ...(draft.permissions ?? [
            { action: "*", resource: "*", effect: "allow" }
          ]),
          ...researchSessionPermissions
        ]
    })
  }
  const parents = [
    ["build", [...subagentProfiles, ...Object.keys(profileAliases)]],
    ["ask", [...researchProfiles, ...researchAliases]]
  ]
  for (const [id, allowed] of parents) {
    if (!editor.get(id)) continue
    editor.update(id, (draft) => {
      draft.permissions = [
        ...(draft.permissions ?? []),
        ...parentSubagentPermissions(allowed)
      ]
    })
  }
}

export function removeLegacySubagentTools(config) {
  const tools = config.tools
  if (!tools || typeof tools !== "object" || Array.isArray(tools)) return false
  if (tools.subagent !== false) return false
  delete tools.subagent
  if (!Object.keys(tools).length) delete config.tools
  return true
}
