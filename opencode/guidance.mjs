import { randomUUID } from "node:crypto"

const token = (globalThis[Symbol.for("harness.syntheticGuidance.token")] ??= randomUUID())

const partOwner = part => {
  if (part?.type !== "text" || typeof part.text !== "string") return null
  const value = part.metadata?.harnessSyntheticGuidance
  if (!value || typeof value !== "object" || value.token !== token) return null
  return typeof value.owner === "string" && value.owner ? value.owner : null
}

const isSyntheticGuidancePart = part => partOwner(part) !== null

export const isSyntheticGuidanceMessage = message =>
  message?.role === "user" &&
  Array.isArray(message.content) &&
  message.content.length > 0 &&
  message.content.every(isSyntheticGuidancePart)

export function createGuidance(owner) {
  if (typeof owner !== "string" || !owner)
    throw new TypeError("guidance owner must be a non-empty string")
  const metadata = () => ({ harnessSyntheticGuidance: { owner, token } })
  const isOwnPart = part => partOwner(part) === owner
  const removeOwn = parts => {
    let changed = false
    for (let index = parts.length - 1; index >= 0; index--) {
      if (!isOwnPart(parts[index])) continue
      parts.splice(index, 1)
      changed = true
    }
    return changed
  }
  const clearMessages = messages => {
    if (!Array.isArray(messages)) return
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      if (message?.role !== "user" || !Array.isArray(message.content)) continue
      if (!removeOwn(message.content)) continue
      if (!message.content.length) messages.splice(index, 1)
    }
  }
  const clearSystem = system => {
    if (!Array.isArray(system)) return
    removeOwn(system)
  }
  const clear = event => {
    if (!event) return
    clearMessages(event.messages)
    clearSystem(event.system)
  }
  const append = (event, text, { system = false } = {}) => {
    if (!event) return
    if (system) {
      if (!Array.isArray(event.system)) event.system = []
      event.system.push({ type: "text", text, metadata: metadata() })
      return
    }
    if (!Array.isArray(event.messages)) event.messages = []
    event.messages.push({
      role: "user",
      content: [{ type: "text", text, metadata: metadata() }]
    })
  }
  const has = event =>
    (Array.isArray(event?.messages) &&
      event.messages.some(message =>
        message?.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some(isOwnPart))) ||
    (Array.isArray(event?.system) && event.system.some(isOwnPart))
  return { clear, clearSystem, append, has }
}
