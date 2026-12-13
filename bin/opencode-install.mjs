import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { isDeepStrictEqual } from "node:util"
import { installShell } from "./shell-install.mjs"
import { harnessLinks, skillLinks, installDefaults, installLink } from "./install-files.mjs"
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
import { migrateEnvironment, migrateOpencodeEnv } from "./env-migrate.mjs"

const root = path.resolve(import.meta.dirname, "..")
const home = os.homedir()
const directory = configDirectory()
const args = process.argv.slice(2)
const allowed = new Set(["--check", "--restore", "--uninstall", "--purge"])
if (args.some((arg) => !allowed.has(arg)) || args.includes("--purge") && !args.includes("--uninstall")) {
  console.error("Использование: ./install.sh [--check | --restore | --uninstall [--purge]]")
  process.exit(2)
}
const check = args.includes("--check")
const restore = args.includes("--restore")
const uninstall = args.includes("--uninstall")
const purge = args.includes("--purge")
const migration = migrateEnvironment({ root, home, check })
const opencodeMigration = migrateOpencodeEnv({ root, directory, check })
let drift = migration.drift + opencodeMigration.drift
if (uninstall) {
  const { uninstallHarness } = await import("./opencode-uninstall.mjs")
  const backups = [...migration.backups, ...opencodeMigration.backups]
  process.exitCode = uninstallHarness({ root, home, check, purge, backups }) + drift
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
  buffer: contextPolicy.opencode.maxTokens - contextPolicy.opencode.startTokens
}
desired.experimental = { ...current.experimental, background_compaction: false }
const retiredHarnessPlugins = new Set([
  new URL("../opencode/harness.mjs", import.meta.url).href,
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
if (restore && !check) console.log("✓ Harness восстановлен, старые пути объединены")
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
  if (check) {
    console.error("✗ OpenCode instructions/plugins")
    drift++
  } else {
    writeConfig(settings, desired)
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
