import { parseModelReference } from "./executor-config.mjs"

export async function registerCompactionRouting(context, env = process.env) {
  const value = env.OPENCODE_DEFAULT_MODEL?.trim()
  const model = value ? parseModelReference(value) : null
  if (!model) return
  await context.session.hook("experimental.model.resolve", (event) => {
    if (event?.kind !== "compaction") return
    if (!event.model) return
    if (event.model.providerID !== model.providerID || event.model.id !== model.id) return
    event.model = { ...event.model, variant: "low" }
  })
}
