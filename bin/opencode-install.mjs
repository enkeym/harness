import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { isDeepStrictEqual } from "node:util"
import { installShell } from "./shell-install.mjs"
import { harnessLinks, skillLinks, installDefaults, installLink, warnLegacyLinks } from "./install-files.mjs"
import {
  configDirectory,
  loadConfig,
  mergeConfig,
  readBundledConfig,
  writeConfig
} from "../opencode/config.mjs"
import { contextPolicy } from "../ai-hooks/bin/context-policy.mjs"
import { removeLegacySubagentTools } from "../opencode/subagent-routing.mjs"
import {
  canonicalInstructionPath,
  harnessInstructionEntries,
  isHarnessInstruction
} from "../opencode/instructions.mjs"

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

const managedConfigPaths = [
  ["$schema"],
  ["permissions"],
  ["instructions"],
  ["commands"],
  ["tools", "subagent"],
  ["compaction", "auto"],
  ["compaction", "keep", "tokens"],
  ["compaction", "buffer"],
  ["compaction", "background"],
  ["experimental", "background_compaction"],
  ["plugins"],
  ["agents", "plan", "disabled"]
]

function readPath(value, keys) {
  let current = value
  for (const key of keys) {
    if (!isPlainObject(current) || !Object.hasOwn(current, key))
      return { present: false }
    current = current[key]
  }
  return { present: true, value: current }
}

function managedPathChange(current, desired, keys) {
  const before = readPath(current, keys)
  const after = readPath(desired, keys)
  if (!before.present && !after.present) return null
  if (!before.present) return { path: keys.join("."), type: "добавление" }
  if (!after.present) return { path: keys.join("."), type: "удаление" }
  if (isDeepStrictEqual(before.value, after.value)) return null
  return { path: keys.join("."), type: "изменение" }
}

function hasAgentDisable(agents) {
  if (!isPlainObject(agents)) return false
  return Object.values(agents).some(
    (agent) => isPlainObject(agent) && Object.hasOwn(agent, "disable")
  )
}

function managedKeyChanges(current, desired) {
  const changes = []
  for (const keys of managedConfigPaths) {
    const change = managedPathChange(current, desired, keys)
    if (change) changes.push(change)
  }
  if (hasAgentDisable(current.agents))
    changes.push({ path: "agents.*.disable", type: "удаление" })
  return changes
}

const root = path.resolve(import.meta.dirname, "..")
const home = os.homedir()
const directory = configDirectory()
const args = process.argv.slice(2)
const allowed = new Set(["--check", "--uninstall", "--purge"])
if (args.some((arg) => !allowed.has(arg)) || args.includes("--purge") && !args.includes("--uninstall")) {
  console.error("Использование: ./install.sh [--check | --uninstall [--purge]]")
  process.exit(2)
}
const check = args.includes("--check")
const uninstall = args.includes("--uninstall")
const purge = args.includes("--purge")
let drift = 0
if (uninstall) {
  const { uninstallHarness } = await import("./opencode-uninstall.mjs")
  process.exitCode = uninstallHarness({ root, home, check, purge })
  process.exit()
}
const defaults = readBundledConfig()
const { settings, current } = loadConfig(directory)
const desired = structuredClone(mergeConfig(defaults, current))
removeLegacySubagentTools(desired)
const instructions = []
const seenInstructions = new Set()
for (const entry of Array.isArray(current.instructions)
  ? current.instructions
  : []) {
  if (isHarnessInstruction(entry)) continue
  const identity = canonicalInstructionPath(entry) ?? entry
  if (seenInstructions.has(identity)) continue
  seenInstructions.add(identity)
  instructions.push(entry)
}
for (const entry of harnessInstructionEntries) {
  const identity = canonicalInstructionPath(entry) ?? entry
  if (seenInstructions.has(identity)) continue
  seenInstructions.add(identity)
  instructions.push(entry)
}
desired.instructions = instructions
desired.commands = { ...desired.commands }
desired.compaction = {
  ...current.compaction,
  auto: true,
  keep: { tokens: contextPolicy.opencode.keepTokens },
  buffer: contextPolicy.opencode.maxTokens - contextPolicy.opencode.startTokens,
  background: false
}
if (
  desired.experimental &&
  typeof desired.experimental === "object" &&
  !Array.isArray(desired.experimental)
) {
  delete desired.experimental.background_compaction
  if (!Object.keys(desired.experimental).length) delete desired.experimental
}
const retiredHarnessPlugins = new Set([
  "./plugins/harness/qwen-oauth",
  "./plugins/harness/kimi-tuning",
  "opencode-kimi-v2"
])
desired.plugins = [
  ...new Set([
    ...(defaults.plugins ?? []),
    ...(current.plugins ?? []).filter(
      (plugin) => !retiredHarnessPlugins.has(plugin)
    )
  ])
]
for (const agent of Object.values(desired.agents ?? {}))
  if (agent && typeof agent === "object") delete agent.disable
const legacyPlugin = path.join(directory, "plugins/harness.js")
try {
  const stat = fs.lstatSync(legacyPlugin)
  if (
    stat.isSymbolicLink() &&
    fs.realpathSync(legacyPlugin) === path.join(root, "opencode/harness.js")
  ) {
    if (check) {
      console.error("✗ OpenCode legacy plugin entry")
      drift++
    } else fs.unlinkSync(legacyPlugin)
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error
}
if (!isDeepStrictEqual(current, desired) || !fs.existsSync(settings)) {
  const changes = managedKeyChanges(current, desired)
  if (check) {
    if (!changes.length) {
      console.error("✗ OpenCode — требуется обновление настроек")
      drift++
    }
    for (const change of changes) {
      console.error(`✗ OpenCode ${change.path} — требуется ${change.type}`)
      drift++
    }
  } else {
    writeConfig(settings, desired)
    for (const change of changes)
      console.log(`✓ OpenCode ${change.path} — ${change.type}`)
  }
}
const links = [
  [path.join(directory, "plugins/harness"), "opencode"],
  [path.join(directory, "agents/ask.md"), "opencode/agent/ask.md"],
  [path.join(directory, "commands/impact-map.md"), "opencode/commands/impact-map.md"],
  [path.join(directory, "commands/review.md"), "opencode/commands/review.md"],
  ...harnessLinks(home),
  ...skillLinks(root, path.join(directory, "skills"), { shared: true })
]
for (const [target, relative] of links) {
  drift += installLink(target, path.resolve(root, relative), check)
}
warnLegacyLinks(home, root)
drift += installDefaults(
  path.join(home, ".tokensave/config.toml"),
  path.join(root, "tokensave/config.toml"),
  check
)
drift += installShell(home, check)
try {
  execFileSync(
    process.execPath,
    [
      path.join(root, "bin/mcp-sync.mjs"),
      ...(check ? ["--check"] : [])
    ],
    { stdio: "inherit" }
  )
  execFileSync("opencode", ["--version"], { stdio: "inherit" })
} catch {
  drift++
}
if (check) {
  try {
    execFileSync(process.execPath, [path.join(root, "bin/project-identity.mjs")], {
      stdio: "inherit"
    })
  } catch {}
}
process.exitCode = drift ? 1 : 0
