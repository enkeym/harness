import fs from "node:fs/promises"
import path from "node:path"
import { applyEdits, modify, parse, printParseErrorCode } from "jsonc-parser"
import writeFileAtomic from "write-file-atomic"
import { configDirectory } from "./config.mjs"

export const BUILTIN_THEMES = [
  "aura",
  "ayu",
  "carbonfox",
  "catppuccin",
  "catppuccin-frappe",
  "catppuccin-macchiato",
  "cobalt2",
  "cursor",
  "dracula",
  "everforest",
  "flexoki",
  "github",
  "gruvbox",
  "kanagawa",
  "lucent-orng",
  "material",
  "matrix",
  "mercury",
  "monokai",
  "nightowl",
  "nord",
  "one-dark",
  "opencode",
  "opencode-classic",
  "orng",
  "osaka-jade",
  "palenight",
  "rosepine",
  "solarized",
  "synthwave84",
  "system",
  "tokyonight",
  "vercel",
  "vesper",
  "zenburn"
]

export const cliConfigFile = (env = process.env) =>
  path.join(configDirectory(), "cli.json")

const parseConfig = (text, file) => {
  const errors = []
  const value = parse(text, errors, { allowTrailingComma: true })
  if (errors.length)
    throw new Error(
      `${file}: ${printParseErrorCode(errors[0].error)} at ${errors[0].offset}`
    )
  if (value === undefined || value === null) return {}
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error(`${file}: expected an object`)
  return value
}

const readConfig = async (file) => {
  try {
    return await fs.readFile(file, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return "{}\n"
    throw error
  }
}

const customThemeNames = async (directories) => {
  const names = []
  for (const directory of directories) {
    let entries
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue
      throw error
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".json")) continue
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      names.push(entry.name.slice(0, -".json".length))
    }
  }
  return names
}

export async function themeNames({ file = cliConfigFile(), projectDirectory } = {}) {
  const directories = [path.join(path.dirname(file), "themes")]
  if (projectDirectory)
    directories.push(path.join(projectDirectory, ".opencode", "themes"))
  const custom = await customThemeNames(directories)
  return [...new Set([...BUILTIN_THEMES, ...custom])].sort((left, right) =>
    left.localeCompare(right, undefined, { sensitivity: "base" })
  )
}

export function nextTheme(current, names, direction) {
  if (!names.length) return current
  const index = names.indexOf(current)
  if (index === -1) return names[direction > 0 ? 0 : names.length - 1]
  return names[(index + direction + names.length) % names.length]
}

export async function cycleTheme({
  direction,
  file = cliConfigFile(),
  projectDirectory
} = {}) {
  if (![1, -1].includes(direction))
    throw new Error(`Unknown theme direction: ${direction}`)
  if (process.env.OPENCODE_CLI_CONFIG_CONTENT)
    throw new Error(
      "OPENCODE_CLI_CONFIG_CONTENT перекрывает cli.json; inline-конфиг нельзя изменить из плагина"
    )
  const originalText = await readConfig(file)
  const config = parseConfig(originalText, file)
  const current =
    typeof config.theme?.name === "string" && config.theme.name
      ? config.theme.name
      : "opencode"
  const names = await themeNames({ file, projectDirectory })
  const selected = nextTheme(current, names, direction)
  const updated = applyEdits(
    originalText,
    modify(originalText, ["theme", "name"], selected, {
      formattingOptions: { insertSpaces: true, tabSize: 2 }
    })
  )
  await fs.mkdir(path.dirname(file), { recursive: true })
  await writeFileAtomic(file, updated, { mode: 0o600 })
  return selected
}
