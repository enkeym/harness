import { deepseekTokenRates } from "./cost-policy.mjs"

const previousBundledInputLimit = 120000
export const bundledDefaultModel = "opencode-go/deepseek-v4.1-flash"
const executorModelReference = "{env:OPENCODE_DEFAULT_MODEL}"

export const deepseekModels = {
  flash: { providerID: "deepseek", id: "deepseek-flash" },
  pro: { providerID: "deepseek", id: "deepseek-v4-pro" }
}

const supportedEffort = (model) => model?.capabilities?.reasoning?.effort

const trimEffort = (model, source) => {
  const supported = supportedEffort(source)
  if (!Array.isArray(supported)) return
  const reasoning = model.capabilities?.reasoning
  if (Array.isArray(reasoning?.effort)) {
    const kept = reasoning.effort.filter((value) => supported.includes(value))
    reasoning.effort = kept.length ? kept : [...supported]
  }
  const effort = model.settings?.reasoningEffort
  if (typeof effort === "string" && !supported.includes(effort))
    model.settings.reasoningEffort = supported.at(-1)
}

export function migrateBundledModels(config, defaults) {
  if (config.model === bundledDefaultModel) config.model = executorModelReference
  const bundled = defaults?.providers?.deepseek?.models
  if (!bundled) return
  const aliases = new Map()
  for (const id of Object.keys(bundled)) {
    aliases.set(`${id}-offpeak`, id)
    aliases.set(`${id}-peak`, id)
  }
  const models = config.providers?.deepseek?.models
  if (models) {
    for (const alias of aliases.keys()) delete models[alias]
    for (const [id, source] of Object.entries(bundled)) {
      if (!models[id] || !source.cost) continue
      models[id] = { ...models[id], cost: structuredClone(source.cost) }
      if (models[id].limit?.input === previousBundledInputLimit && source.limit?.input)
        models[id].limit = { ...models[id].limit, input: source.limit.input }
      trimEffort(models[id], source)
    }
  }
  const retarget = (value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const canonical = value.providerID === "deepseek" ? aliases.get(value.id) : undefined
      return canonical ? { ...value, id: canonical } : value
    }
    if (typeof value !== "string") return value
    const [id, variant] = value.split("#")
    const separator = id.indexOf("/")
    if (separator < 0) return value
    const canonical = aliases.get(id.slice(separator + 1))
    if (!canonical) return value
    return `${id.slice(0, separator)}/${canonical}${variant === undefined ? "" : `#${variant}`}`
  }
  if (config.model) config.model = retarget(config.model)
  for (const group of [config.agents, config.commands]) {
    if (!group || typeof group !== "object") continue
    for (const entry of Object.values(group))
      if (entry && typeof entry === "object" && entry.model !== undefined) entry.model = retarget(entry.model)
  }
}

const bundledModelID = (model) => {
  const id = typeof model === "string" ? model.split("#")[0] : model?.providerID === "deepseek" ? `deepseek/${model.id}` : null
  return id === "deepseek/deepseek-flash" || id === "deepseek/deepseek-v4-pro" ? id : null
}

export function configureModelRouting(config) {
  const specialists = ["harness-brief", "harness-plan", "harness-review", "harness-review-flash"]
  for (const name of specialists) {
    if (config.agents) delete config.agents[name]
    if (config.commands) delete config.commands[name]
  }
  const inherited = ["build", "plan", "general", "explore", "ask", "title", "summary"]
  for (const name of inherited) {
    const agent = config.agents?.[name]
    if (agent && bundledModelID(agent.model)) delete agent.model
  }
  const compaction = config.agents?.compaction
  if (compaction) compaction.model = `${executorModelReference}#low`
}

export function applyDefaultModel(config, configured) {
  if (configured) return config
  if (!config.model || config.model === executorModelReference)
    config.model = bundledDefaultModel
  const compaction = config.agents?.compaction
  if (compaction?.model === `${executorModelReference}#low`)
    compaction.model = `${bundledDefaultModel}#low`
  return config
}
