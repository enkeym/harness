import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const sources = {
  core: new URL("../rules/core.md", import.meta.url),
  instructions: new URL("./AGENTS.md", import.meta.url)
}
export const instructionsFile = fileURLToPath(sources.instructions)
let cache

const cacheKey = () =>
  Object.values(sources)
    .map((file) => {
      const stat = fs.statSync(file)
      return `${stat.mtimeMs}:${stat.size}`
    })
    .join("|")

export function readInstructions() {
  const key = cacheKey()
  if (cache?.key === key) return cache.value
  const core = fs.readFileSync(sources.core, "utf8").trim()
  if (!core.includes("\n## Skills and hooks\n")) throw new Error("Harness skill routing instructions are missing")
  const instructions = fs.readFileSync(sources.instructions, "utf8").trim()
  const routing = core.split("\n## Skill reminder\n")[0].trim()
  const value = { core, instructions, text: `Harness skill instructions:\n${routing}\n\n${instructions}` }
  cache = { key, value }
  return value
}

export function isHarnessInstructionsBlock(text) {
  if (typeof text !== "string" || !text.startsWith("Instructions from: "))
    return false
  const file = text.slice("Instructions from: ".length).split("\n", 1)[0].trim()
  if (!file) return false
  return (
    path.resolve(file) === instructionsFile ||
    text.includes(readInstructions().instructions)
  )
}
