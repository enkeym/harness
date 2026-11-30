import fs from "node:fs"

const sources = {
  core: new URL("../rules/core.md", import.meta.url),
  instructions: new URL("./AGENTS.md", import.meta.url)
}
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
