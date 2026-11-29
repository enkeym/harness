import { harnessEnvironmentFile } from "./harness-env.mjs"

const executorKey = "OPENCODE_DEFAULT_MODEL"
const modelReference = /^([^/\s#]+)\/([^#\s]+?)(?:#([^/\s#]+))?$/

export function parseModelReference(value) {
  const match = typeof value === "string" && modelReference.exec(value)
  if (!match || match[2].split("/").some(part => !part)) return null
  const [, providerID, id, variant] = match
  return { providerID, id, variant }
}

export function executorConfiguration(env = process.env) {
  const value = env[executorKey]?.trim()
  if (!value)
    return {
      error: `Set ${executorKey} to enable delegation. Add it to ${harnessEnvironmentFile(env)}.`
    }
  const model = parseModelReference(value)
  return model
    ? { model }
    : {
        error: `${executorKey} must use provider/model or provider/model#variant. Set it in ${harnessEnvironmentFile(env)}.`
      }
}
