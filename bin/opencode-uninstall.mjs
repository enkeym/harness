import fs from "node:fs"
import path from "node:path"
import {
  configDirectory,
  loadConfig,
  writeConfig
} from "../opencode/config.mjs"
import { isHarnessInstruction } from "../opencode/instructions.mjs"
import { harnessLinks, skillLinks, warnLegacyLinks } from "./install-files.mjs"
import { uninstallShell } from "./shell-install.mjs"
import { harnessEnvFile } from "./env.mjs"

function removeLink(target, expected, check) {
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch (error) {
    if (error.code === "ENOENT") return 0
    throw error
  }
  if (!stat.isSymbolicLink()) {
    console.error(`✗ ${target} — существующий файл сохранён; устраните конфликт вручную`)
    return 1
  }
  const resolved = path.resolve(path.dirname(target), fs.readlinkSync(target))
  if (resolved !== expected) {
    console.error(`✗ ${target} — ссылка не принадлежит harness; сохранена`)
    return 1
  }
  if (check) {
    console.error(`✗ ${target} — требуется удаление`)
    return 1
  }
  fs.unlinkSync(target)
  console.log(`✓ ${target} — удалено`)
  return 0
}

function removeHarnessPlugins(plugins) {
  const removed = new Set([
    "./plugins/harness/qwen-oauth",
    "./plugins/harness/kimi-tuning",
    "./plugins/harness/opencode-go-tuning",
    "opencode-kimi-v2"
  ])
  return Array.isArray(plugins) ? plugins.filter((plugin) => !removed.has(plugin)) : plugins
}

function isHarnessInterpreter(value, names) {
  if (typeof value !== "string" || !value) return false
  if (!value.includes("/")) return names.includes(value)
  if (!path.isAbsolute(value)) return false
  return names.includes(path.basename(value))
}

function expandHomePath(value, home) {
  if (typeof value !== "string") return value
  return value.startsWith("~/") ? path.join(home, value.slice(2)) : value
}

function canonicalHarnessArg(value, { home, root }) {
  const expanded = expandHomePath(value, home)
  if (typeof expanded !== "string" || !path.isAbsolute(expanded)) return expanded
  const normalized = path.normalize(expanded)
  const aliases = [
    [path.normalize(path.join(home, ".ai-hooks")), "harness/ai-hooks"],
    [path.normalize(path.join(root, "ai-hooks")), "harness/ai-hooks"],
    [path.normalize(path.join(home, ".config/harness/repo")), "harness/repo"],
    [path.normalize(root), "harness/repo"]
  ]
  for (const [prefix, canonical] of aliases) {
    if (normalized === prefix) return canonical
    if (normalized.startsWith(`${prefix}${path.sep}`))
      return `${canonical}${normalized.slice(prefix.length)}`
  }
  return normalized
}

function interpreterMatches(actual, expected, { home, root }) {
  if (actual === expected) return true
  if (typeof actual !== "string" || typeof expected !== "string") return false
  if (!expected.includes("/")) {
    const names = expected === "node" ? ["node", "nodejs"] : [expected]
    return isHarnessInterpreter(actual, names)
  }
  return (
    canonicalHarnessArg(actual, { home, root }) ===
    canonicalHarnessArg(expected, { home, root })
  )
}

function standardCommandMatches(command, definition, name, { home, root }) {
  if (!definition || typeof definition.command !== "string") return false
  const args = Array.isArray(definition.args) ? definition.args : []
  const matches = (expected) => {
    if (command.length !== expected.length) return false
    if (!interpreterMatches(command[0], expected[0], { home, root })) return false
    for (let index = 1; index < command.length; index += 1) {
      if (
        canonicalHarnessArg(command[index], { home, root }) !==
        canonicalHarnessArg(expected[index], { home, root })
      )
        return false
    }
    return true
  }
  if (matches([definition.command, ...args])) return true
  if (name === "playwright") {
    const dockerArgs = [...args]
    dockerArgs.splice(1, 0, "--playwright-headless")
    if (matches([definition.command, ...dockerArgs])) return true
  }
  return false
}

function legacyCommandMatches(command, name, { home, root }) {
  const serve = canonicalHarnessArg(
    path.join(home, ".ai-hooks/bin/mcp-serve.sh"),
    { home, root }
  )
  const canonical = (index) =>
    canonicalHarnessArg(command[index], { home, root })
  if (command.length === 2 && canonical(0) === serve && command[1] === name)
    return true
  if (
    command.length === 3 &&
    isHarnessInterpreter(command[0], ["bash"]) &&
    canonical(1) === serve &&
    command[2] === name
  )
    return true
  return false
}

function harnessServerCommand(server, name, definition, { home, root }) {
  const command = Array.isArray(server.command) ? server.command : []
  if (!command.length) return false
  if (legacyCommandMatches(command, name, { home, root })) return true
  return standardCommandMatches(command, definition, name, { home, root })
}

function removeHarnessServers(servers, definitions, { home, root }) {
  for (const name of Object.keys(definitions)) {
    const server = servers?.[name]
    if (!server) continue
    if (!harnessServerCommand(server, name, definitions[name], { home, root })) {
      console.error(`✗ mcp.${name} — сервер не принадлежит harness; сохранён`)
      continue
    }
    delete servers[name]
  }
}

function removeFile(target, check) {
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch (error) {
    if (error.code === "ENOENT") return 0
    throw error
  }
  if (stat.isSymbolicLink()) {
    console.error(`✗ ${target} — символическая ссылка сохранена; удалите её вручную`)
    return 1
  }
  if (!stat.isFile()) {
    console.error(`✗ ${target} — не обычный файл; сохранён`)
    return 1
  }
  if (check) {
    console.error(`✗ ${target} — требуется удаление`)
    return 1
  }
  fs.unlinkSync(target)
  console.log(`✓ ${target} — удалён`)
  return 0
}

function backupsOf(file) {
  const directory = path.dirname(file)
  const prefix = `${path.basename(file)}.bak-`
  try {
    return fs.readdirSync(directory)
      .filter((name) => name.startsWith(prefix))
      .map((name) => path.join(directory, name))
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
}

export function uninstallHarness({
  root,
  home,
  directory = configDirectory(),
  check = false,
  purge = false
}) {
  let drift = 0
  const { settings, current } = loadConfig(directory)
  const desired = structuredClone(current)

  if (Array.isArray(desired.instructions)) {
    desired.instructions = desired.instructions.filter((entry) => !isHarnessInstruction(entry))
  }
  if (Array.isArray(desired.plugins)) {
    desired.plugins = removeHarnessPlugins(desired.plugins)
  }
  const serverDefinitions = JSON.parse(
    fs.readFileSync(path.join(root, "mcp/servers.json"), "utf8")
  )
  removeHarnessServers(desired.mcp?.servers, serverDefinitions, { home, root })
  if (JSON.stringify(current) !== JSON.stringify(desired)) {
    if (check) {
      drift++
      console.error(`✗ ${settings} — требуется удаление настроек harness`)
    } else {
      writeConfig(settings, desired)
      console.log(`✓ ${settings} — настройки harness удалены`)
    }
  }

  drift += uninstallShell(home, check)
  const links = [
    [path.join(directory, "plugins/harness"), "opencode"],
    [path.join(directory, "plugins/harness.js"), "opencode/harness.js"],
    [path.join(directory, "agents/ask.md"), "opencode/agent/ask.md"],
    [path.join(directory, "commands/impact-map.md"), "opencode/commands/impact-map.md"],
    [path.join(directory, "commands/review.md"), "opencode/commands/review.md"],
    ...harnessLinks(home),
    ...skillLinks(root, path.join(directory, "skills"), { shared: true })
  ].sort(([left], [right]) =>
    Number(left === path.join(home, ".config/harness/repo")) -
    Number(right === path.join(home, ".config/harness/repo"))
  )
  warnLegacyLinks(home, root)
  for (const [target, relative] of links) {
    drift += removeLink(target, path.resolve(root, relative), check)
  }

  if (purge) {
    const envFile = harnessEnvFile(root)
    if (path.basename(envFile) !== ".env") {
      console.error(`✗ ${envFile} — не .env; purge остановлен`)
      drift++
    } else {
      const owned = new Set(backupsOf(envFile))
      for (const target of [envFile, ...owned]) {
        drift += removeFile(target, check)
      }
    }
  }

  if (!check) {
    try {
      fs.rmdirSync(path.join(home, ".config/harness"))
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error
    }
  }
  return drift
}
