import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const files = ["rules/core.md", "opencode/AGENTS.md"]

export const harnessInstructionFiles = files.map((file) => path.join(root, file))
export const harnessInstructionEntries = files.map(
  (file) => `~/.config/harness/repo/${file}`
)
