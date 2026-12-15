import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { artifactReaderName } from "../ai-hooks/bin/context-artifact.mjs"
import { contextOutputDir } from "../ai-hooks/bin/context-state.mjs"
import { serializeWrite } from "./local-state.mjs"
import { indexedReadActions } from "./read-results.mjs"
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
      "Default low-effort read-only research for a bounded question, such as locating a definition, direct caller, or source."
  },
  general: {
    name: "General",
    description:
      "Default low-effort worker for a bounded change or check with a clear outcome."
  },
  "explore-high": {
    name: "Explore High",
    description:
      "High-effort read-only research when tracing several paths or testing competing explanations could change a decision."
  },
  "explore-max": {
    name: "Explore Max",
    description:
      "Maximum-effort read-only research for consequential uncertainty requiring deep analysis."
  },
  "general-high": {
    name: "General High",
    description:
      "High-effort worker when implementation or verification spans interactions that could change the result."
  },
  "general-max": {
    name: "General Max",
    description:
      "Maximum-effort worker for difficult implementation or verification with significant consequences."
  }
}

const effortFallback = {
  low: ["low"],
  high: ["high", "low"],
  max: ["max", "high", "low"]
}

const researchReadActions = [
  "execute",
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
  ...indexedReadActions
]

const configDirectories = [
  process.env.OPENCODE_CONFIG_DIR,
  process.env.XDG_CONFIG_HOME &&
    path.join(process.env.XDG_CONFIG_HOME, "opencode"),
  path.join(os.homedir(), ".config/opencode")
].filter(Boolean)

const externalReadRoots = [
  ...new Set(
    [
      os.tmpdir(),
      ...(process.platform !== "win32" ? ["/tmp"] : []),
      fileURLToPath(new URL("..", import.meta.url)),
      contextOutputDir(),
      ...configDirectories.map((directory) => path.join(directory, "skills"))
    ]
      .flatMap((directory) => {
        const resolved = path.resolve(directory)
        if (resolved === path.parse(resolved).root) return []
        try {
          const canonical = fs.realpathSync(resolved)
          return canonical === path.parse(canonical).root
            ? []
            : [resolved, canonical]
        } catch {
          return [resolved]
        }
      })
      .map((directory) => directory.replaceAll("\\", "/"))
  )
]

const externalReadPermissions = [
  { action: "external_directory", resource: "*", effect: "ask" },
  ...externalReadRoots.flatMap((directory) =>
    [directory, directory + "/*"].map((resource) => ({
      action: "external_directory",
      resource,
      effect: "allow"
    }))
  )
]

const researchReadPermissions = [
  { action: "*", resource: "*", effect: "deny" },
  ...researchReadActions.map((action) => ({
    action,
    resource: "*",
    effect: "allow"
  })),
  ...externalReadPermissions
]
const researchReadRestrictions = [
  { action: "browser", resource: "*", effect: "deny" },
  { action: "automation_*", resource: "*", effect: "deny" },
  { action: "opencode_session_*", resource: "*", effect: "deny" },
  { action: "opencode_worktree_*", resource: "*", effect: "deny" },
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

export function mergeResearchPermissions(existing = [], extraReadActions = []) {
  const rules = Array.isArray(existing) ? existing : []
  const user = rules.filter(
    (rule) =>
      !researchSessionPermissions.some((policy) =>
        samePermission(policy, rule)
      ) &&
      !(
        rule.effect === "allow" &&
        rule.resource === "*" &&
        extraReadActions.includes(rule.action)
      )
  )
  return [
    ...user.filter(
      (rule) => rule.effect === "allow" && rule.action !== "external_directory"
    ),
    ...researchReadPermissions,
    ...extraReadActions.map((action) => ({
      action,
      resource: "*",
      effect: "allow"
    })),
    ...user.filter(
      (rule) => rule.action === "external_directory" && rule.effect === "allow"
    ),
    ...user
      .filter((rule) => rule.effect === "ask")
      .flatMap((rule) =>
        [...researchReadActions, ...extraReadActions, "external_directory"]
          .filter((action) => path.matchesGlob(action, rule.action))
          .map((action) => ({ ...rule, action }))
      ),
    ...researchReadRestrictions,
    ...user.filter((rule) => rule.effect === "deny")
  ]
}

export const inheritedPermissionKey = (sessionID) =>
  `subagent-inherited-permissions:${sessionID}`
const permissionWrites = new Map()

export async function applyResearchPermissions(
  context,
  sessionID,
  agent,
  extraReadActions = []
) {
  if (!sessionID) return false
  const key = inheritedPermissionKey(sessionID)
  return serializeWrite(permissionWrites, sessionID, async () => {
    const source = await context.session.get({ sessionID })
    const effective = canonicalProfile(agent ?? source?.agent)
    const research = researchProfiles.includes(effective)
    if (!research && !(workerProfiles.includes(effective) && source?.parentID))
      return false
    const parent = source?.parentID
      ? await context.session.get({ sessionID: source.parentID })
      : null
    const previous = (await context.storage?.get(key)) ?? []
    const own = (source?.permissions ?? []).filter(
      (rule) => !previous.some((approval) => samePermission(approval, rule))
    )
    const inherited = (parent?.permissions ?? []).filter(
      (rule) =>
        rule.action !== "subagent" &&
        (rule.effect !== "allow" || rule.action === "external_directory")
    )
    const combined = [
      ...inherited.filter((rule) => rule.effect === "allow"),
      ...own,
      ...inherited.filter((rule) => rule.effect !== "allow")
    ]
    const merged = research
      ? mergeResearchPermissions(combined, parent ? extraReadActions : [])
      : combined
    const permissions = merged.filter(
      (rule, index) =>
        merged.findLastIndex((other) => samePermission(rule, other)) === index
    )
    const injected = permissions.filter(
      (rule) =>
        rule.effect === "allow" &&
        inherited.some((parentRule) => samePermission(parentRule, rule)) &&
        !own.some((existing) => samePermission(existing, rule))
    )
    const added = injected.filter(
      (rule) => !previous.some((existing) => samePermission(existing, rule))
    )
    if (added.length) {
      if (!context.storage)
        throw new Error("Cannot track inherited permissions without storage.")
      await context.storage.set(key, [...previous, ...added])
    }
    await context.session.update({ sessionID, permissions })
    if (
      previous.some(
        (rule) => !injected.some((existing) => samePermission(existing, rule))
      )
    )
      await context.storage.set(key, injected)
    return true
  })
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
  const candidates = models.filter(
    (model) => model.providerID === base.providerID
  )
  const model =
    candidates.find((candidate) => candidate.id === base.id) ??
    candidates.find(
      (candidate) => candidate.modelID === base.id && isSubagentModel(candidate)
    )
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

export async function routeSubagentLaunch(
  context,
  event,
  listModels,
  readReference
) {
  const { agent, sessionID } = event.input ?? {}
  if (!requestedEffortFor(agent) && !sessionID) return
  if (sessionID) {
    const child = await context.session.get({ sessionID })
    if (!requestedEffortFor(agent) && !requestedEffortFor(child?.agent)) return
    if (!child || child.parentID !== event.sessionID)
      throw new Error("Continue only a direct child session.")
    if (agent && canonicalProfile(agent) !== canonicalProfile(child.agent))
      throw new Error(
        "Changing child effort requires a fresh subagent profile."
      )
    const { model, ...input } = event.input
    event.input = input
    return
  }
  if (event.input.model !== undefined) return
  const effort = requestedEffortFor(agent)
  const reference = readReference?.()
  const parent = reference
    ? null
    : await context.session.get({ sessionID: event.sessionID })
  const source =
    reference ||
    (parent?.model?.providerID && parent?.model?.id
      ? `${parent.model.providerID}/${parent.model.id}`
      : null)
  const selected = resolveSubagentModel({
    reference: source,
    models: await listModels(),
    effort
  })
  if (!selected)
    throw new Error(
      `Subagent model unavailable: ${source ?? "parent model unknown"}.`
    )
  const { providerID, id, variant } = selected.model
  event.input = {
    ...event.input,
    model: `${providerID}/${id}${variant && variant !== "default" ? "#" + variant : ""}`
  }
  return selected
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
      if (resolved) {
        draft.model = resolved.model
        draft.description = effortNote(defaults.description, resolved)
      } else {
        delete draft.model
        draft.description = reference
          ? `${defaults.description} Configured default model unavailable; launch will report an error.`
          : `${defaults.description} Uses the parent model family with the profile's effort where supported.`
      }
      if (hidden) draft.hidden = true
      if (researchProfiles.includes(canonical))
        draft.permissions = mergeResearchPermissions(draft.permissions)
    })
  }
  const parents = [
    ["build", [...subagentProfiles, ...Object.keys(profileAliases)]],
    ["ask", [...researchProfiles, ...researchAliases]]
  ]
  for (const [id, allowed] of parents) {
    if (!editor.get(id)) continue
    editor.update(id, (draft) => {
      const managed = parentSubagentPermissions(allowed)
      const existing = (draft.permissions ?? []).filter(
        (rule) => !managed.some((policy) => samePermission(policy, rule))
      )
      const restrictions = existing.filter(
        (rule) => rule.effect !== "allow" && rule.action === "subagent"
      )
      draft.permissions = [
        ...existing.filter((rule) => !restrictions.includes(rule)),
        ...managed,
        ...restrictions
      ]
    })
  }
}

export function configureAskAgent(editor, { reference, models = [] } = {}) {
  if (!editor.get("ask")) return false
  const resolved = resolveSubagentModel({ reference, models })
  editor.update("ask", (draft) => {
    if (resolved) draft.model = resolved.model
    else delete draft.model
  })
  return Boolean(resolved)
}

export function configureCompactionAgent(
  editor,
  { reference, models = [] } = {}
) {
  const resolved = resolveSubagentModel({ reference, models, effort: "low" })
  if (resolved) {
    editor.update("compaction", (draft) => {
      draft.model = resolved.model
    })
    return true
  }
  if (!editor.get("compaction")) return false
  editor.update("compaction", (draft) => {
    delete draft.model
  })
  return false
}

export function removeLegacySubagentTools(config) {
  const tools = config.tools
  if (!tools || typeof tools !== "object" || Array.isArray(tools)) return false
  if (tools.subagent !== false) return false
  delete tools.subagent
  if (!Object.keys(tools).length) delete config.tools
  return true
}
