import fs from "node:fs"
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const files = ["rules/core.md", "opencode/AGENTS.md"]

export const harnessInstructionFiles = files.map((file) => path.join(root, file))
export const harnessInstructionEntries = files.map(
  (file) => `~/.config/harness/repo/${file}`
)

export function canonicalInstructionPath(entry) {
  if (
    typeof entry !== "string" ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(entry) ||
    entry.includes("*")
  )
    return null
  const expanded = entry.startsWith("~/")
    ? path.join(os.homedir(), entry.slice(2))
    : entry
  if (!path.isAbsolute(expanded)) return null
  try {
    return fs.realpathSync(expanded)
  } catch {
    return path.normalize(expanded)
  }
}

const harnessIdentities = new Set(
  harnessInstructionFiles.map((file) => canonicalInstructionPath(file)).filter(Boolean)
)

export function isHarnessInstruction(entry) {
  if (harnessInstructionEntries.includes(entry)) return true
  const identity = canonicalInstructionPath(entry)
  return identity !== null && harnessIdentities.has(identity)
}

export function instructionPath(value) {
  if (typeof value !== "string" || !value) return null
  try {
    const file = value.startsWith("file:") ? fileURLToPath(value)
      : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2))
      : value
    return path.isAbsolute(file) ? path.normalize(file) : null
  } catch {
    return null
  }
}

const managed = new Map(harnessInstructionFiles.flatMap((file, index) =>
  [file, harnessInstructionEntries[index]].map(alias => [instructionPath(alias), file])
))
const comparable = text => text.replace(/\r\n/g, "\n").trimEnd()
const legacySystem = part => part?.type === "text" &&
  (part.text?.startsWith("Harness skill instructions:\n") ||
    part.text?.startsWith("DeepSeek model routing:"))

export function projectHarnessInstructions(parts) {
  if (!Array.isArray(parts)) return parts
  const groups = new Map()
  const removed = new Set()
  for (const [index, part] of parts.entries()) {
    if (legacySystem(part)) {
      removed.add(index)
      continue
    }
    if (part?.type !== "text" || typeof part.text !== "string" ||
        !part.text.startsWith("Instructions from: ")) continue
    const headers = [...part.text.matchAll(/^Instructions from: ([^\r\n]+)\r?\n/gm)]
    const file = managed.get(instructionPath(headers[0]?.[1]))
    const aggregate = headers.length > 1
    if (!file && !headers.some(header => managed.has(instructionPath(header[1])))) continue
    const { text, ...metadata } = part
    const key = JSON.stringify([aggregate ? headers.map(header => header[1]) : file, metadata])
    const body = aggregate ? text : comparable(text.slice(headers[0][0].length))
    const group = groups.get(key) ?? []
    group.push({ index, body, file: aggregate ? null : file })
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    let current = group[0].body
    if (!group.every(item => item.body === current)) {
      if (!group[0].file) continue
      try {
        current = comparable(fs.readFileSync(group[0].file, "utf8"))
      } catch {
        continue
      }
      if (!group.some(item => item.body === current)) continue
    }
    const first = group.find(item => item.body === current).index
    for (const item of group) if (item.index !== first) removed.add(item.index)
  }
  return removed.size ? parts.filter((_, index) => !removed.has(index)) : parts
}

export function projectedTextLines(messages) {
  const lines = new Set()
  for (const message of messages ?? []) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type !== "text" || typeof part.text !== "string") continue
      for (const line of part.text.split("\n")) lines.add(line)
    }
  }
  return lines
}

export function skillBodyDigest(text) {
  return createHash("sha256").update(comparable(text).trimStart()).digest("hex")
}

export function managedSkillVersion(name, base, versions) {
  const key = JSON.stringify([name, base])
  if (versions.has(key)) return versions.get(key)
  let digest = null
  try {
    if (/^[a-zA-Z0-9_-]+$/.test(name)) {
      const directory = path.join(root, "skills", name)
      if (fs.realpathSync(base) === fs.realpathSync(directory)) {
        const source = fs.readFileSync(path.join(directory, "SKILL.md"), "utf8")
        const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
        digest = skillBodyDigest(body)
      }
    }
  } catch { /* Unknown or unavailable source: keep native content. */ }
  versions.set(key, digest)
  return digest
}
