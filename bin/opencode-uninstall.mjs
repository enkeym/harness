import fs from "node:fs"
import path from "node:path"
import {
  configDirectory,
  loadConfig,
  writeConfig
} from "../opencode/config.mjs"
import { isHarnessInstruction } from "../opencode/instructions.mjs"
import { harnessLinks, skillLinks } from "./install-files.mjs"
import { uninstallShell } from "./shell-install.mjs"
import { harnessEnvFile, legacyEnvFiles } from "./env.mjs"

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
    new URL("../opencode/harness.mjs", import.meta.url).href,
    "./plugins/harness/qwen-oauth",
    "./plugins/harness/kimi-tuning",
    "./plugins/harness/opencode-go-tuning",
    "opencode-kimi-v2"
  ])
  return Array.isArray(plugins) ? plugins.filter((plugin) => !removed.has(plugin)) : plugins
}

function removeHarnessServers(servers, managed) {
  for (const name of managed) {
    const server = servers?.[name]
    if (!server) continue
    const command = Array.isArray(server.command) ? server.command : []
    const harnessCommand = command.some((arg) =>
      typeof arg === "string" &&
      (arg.includes("/.ai-hooks/") || arg.endsWith("/mcp-proxy.mjs") || arg.endsWith("/mcp-serve.sh"))
    )
    if (!harnessCommand) {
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
  purge = false,
  backups = []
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
  const managed = new Set(Object.keys(
    JSON.parse(fs.readFileSync(path.join(root, "mcp/servers.json"), "utf8"))
  ))
  removeHarnessServers(desired.mcp?.servers, managed)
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
    [path.join(directory, "agents/ask.md"), "opencode/agent/ask.md"],
    [path.join(directory, "commands/impact-map.md"), "opencode/commands/impact-map.md"],
    [path.join(directory, "commands/review.md"), "opencode/commands/review.md"],
    ...harnessLinks(home),
    ...skillLinks(root, path.join(directory, "skills"), { shared: true })
  ].sort(([left], [right]) =>
    Number(left === path.join(home, ".config/harness/repo")) -
    Number(right === path.join(home, ".config/harness/repo"))
  )
  for (const [target, relative] of links) {
    drift += removeLink(target, path.resolve(root, relative), check)
  }

  if (purge) {
    const envFile = harnessEnvFile(root)
    if (path.basename(envFile) !== ".env.local") {
      console.error(`✗ ${envFile} — не .env.local; purge остановлен`)
      drift++
    } else {
      const owned = new Set([
        ...backups,
        ...backupsOf(envFile),
        ...legacyEnvFiles(home).flatMap(backupsOf)
      ])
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
