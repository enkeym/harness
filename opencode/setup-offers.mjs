import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { LEGACY_MAP, mapDirOf } from "../ai-hooks/links-core.mjs"
import { repoRootOr } from "../ai-hooks/state-core.mjs"
import { harnessEnvFile, opencodeDefaultModel, opencodeDefaultModelEnv } from "../bin/env.mjs"
import { defaultStateDirectory } from "./state-retention.mjs"
import setupRpc from "./setup-offers-rpc.mjs"
import { isSubagentModel } from "./subagent-routing.mjs"

export async function registerSetupOffers(context, { envOptions, listModels = async () => [], onModelSaved }) {
  const state = path.join(defaultStateDirectory(), "offers")
  const modelOffer = path.join(state, "subagent-model")
  const envFile = harnessEnvFile(envOptions?.harnessRoot, envOptions?.env)
  const models = async () =>
    (await listModels().catch(() => [])).filter(isSubagentModel).flatMap((model) => {
      const value = `${model.providerID}/${model.id}`
      return /^[\w.@-]+\/[\w.@:/-]+$/.test(value)
        ? [{ title: model.name || model.id, value }]
        : []
    })
  const firstTime = (file) => {
    fs.mkdirSync(state, { recursive: true, mode: 0o700 })
    try {
      fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 })
      return true
    } catch (error) {
      if (error.code === "EEXIST") return false
      throw error
    }
  }
  const canSetModel = () => {
    if ((envOptions?.env ?? process.env).HARNESS_AUTOPILOT_ISOLATED_ENV === "1") return false
    try {
      return !opencodeDefaultModel(envOptions)
    } catch {
      return false
    }
  }
  let offeredModels = []
  await context.rpc.register(setupRpc, {
    claimImpactMap: async () => {
      const root = repoRootOr(context.location.directory)
      const impactMap = !mapDirOf(root) &&
        !fs.existsSync(path.join(root, LEGACY_MAP)) &&
        firstTime(path.join(state, `impact-map-${createHash("sha256").update(root).digest("hex")}`))
      return { impactMap }
    },
    claimModel: async () => {
      let options = []
      if (!fs.existsSync(modelOffer) && canSetModel()) {
        options = await models()
        if (options.length && (!canSetModel() || !firstTime(modelOffer))) options = []
        if (options.length) offeredModels = options
      }

      return { models: options }
    },
    saveModel: async ({ value }) => {
      if (!offeredModels.some((option) => option.value === value) || !canSetModel())
        return { saved: false, applied: false }
      if (!(await models()).some((option) => option.value === value) || !canSetModel())
        return { saved: false, applied: false }

      fs.mkdirSync(path.dirname(envFile), { recursive: true, mode: 0o700 })
      const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = fs.constants
      const file = fs.openSync(envFile, O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_WRONLY, 0o600)
      try {
        if (!fs.fstatSync(file).isFile()) return { saved: false, applied: false }
        fs.fchmodSync(file, 0o600)
        fs.appendFileSync(file, `\n${opencodeDefaultModelEnv}=${value}\n`)
      } finally {
        fs.closeSync(file)
      }
      offeredModels = []
      const applied = await onModelSaved?.() ?? false
      return { saved: true, applied }
    }
  })
}
