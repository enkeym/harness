import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import path from "node:path"
import { readConfig, writeConfig } from "../../opencode/config.mjs"
import { runInstaller, sandbox } from "./opencode-support.mjs"

function installed(t) {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const run = runInstaller(home)
  const result = run(directory)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return { home, directory, run }
}

test("uninstall removes harness links, shell bootstrap and OpenCode settings but keeps secrets", (t) => {
  const { home, directory, run } = installed(t)
  const envFile = path.join(home, ".env")
  fs.writeFileSync(envFile, "KEEP_ME=1\n", { mode: 0o600 })

  const result = run(directory, "--uninstall")

  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(fs.existsSync(path.join(home, ".ai-hooks")), false)
  assert.equal(fs.existsSync(path.join(home, ".config/harness/repo")), false)
  assert.equal(fs.existsSync(path.join(home, ".config/harness/bashrc")), false)
  assert.equal(fs.existsSync(path.join(home, ".local/bin/ragsave")), false)
  assert.equal(fs.existsSync(path.join(directory, "plugins/harness")), false)
  assert.equal(fs.existsSync(path.join(directory, "agents/ask.md")), false)
  assert.equal(fs.existsSync(path.join(directory, "commands/review.md")), false)
  const config = readConfig(path.join(directory, "opencode.jsonc"))
  assert.deepEqual(config.instructions ?? [], [])
  assert.deepEqual(config.plugins ?? [], [])
  assert.deepEqual(Object.keys(config.mcp?.servers ?? {}), [])
  assert.doesNotMatch(fs.readFileSync(path.join(home, ".bashrc"), "utf8"), /harness\/bashrc/)
  assert.equal(fs.readFileSync(envFile, "utf8"), "KEEP_ME=1\n")

  const again = run(directory, "--uninstall")
  assert.equal(again.status, 0, again.stderr + again.stdout)
})

test("uninstall --purge removes the environment file and its backups", (t) => {
  const { home, directory, run } = installed(t)
  const envFile = path.join(home, ".env")
  fs.writeFileSync(envFile, "SECRET=1\n", { mode: 0o600 })
  fs.writeFileSync(`${envFile}.bak-fixture`, "BACKUP=2\n", { mode: 0o600 })

  const result = run(directory, "--uninstall", "--purge")

  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(fs.existsSync(envFile), false)
  assert.equal(fs.existsSync(`${envFile}.bak-fixture`), false)
})

test("uninstall --purge keeps a symlinked environment file and reports it", (t) => {
  const { home, directory, run } = installed(t)
  const target = path.join(home, "dotfiles-env")
  fs.writeFileSync(target, "SECRET=1\n", { mode: 0o600 })
  fs.symlinkSync(target, path.join(home, ".env"))

  const result = run(directory, "--uninstall", "--purge")

  assert.equal(result.status, 1)
  assert.match(result.stderr, /символическая ссылка/)
  assert.equal(fs.readFileSync(target, "utf8"), "SECRET=1\n")
  assert.equal(fs.lstatSync(path.join(home, ".env")).isSymbolicLink(), true)
})

test("uninstall preserves foreign MCP commands with harness paths in argument positions", (t) => {
  const { home, directory, run } = installed(t)
  const settings = path.join(directory, "opencode.jsonc")
  const harnessProxy = path.join(home, ".ai-hooks/bin/mcp-proxy.mjs")
  const harnessServe = path.join(home, ".ai-hooks/bin/mcp-serve.sh")
  const config = readConfig(settings)
  config.mcp.servers.tokensave = {
    type: "local",
    command: ["node", "/opt/custom/own.mjs", "--watch", harnessProxy]
  }
  config.mcp.servers.ragsave = {
    type: "local",
    command: ["bash", "/opt/custom/own.sh", harnessServe]
  }
  config.mcp.servers.playwright = {
    type: "local",
    command: ["python", harnessProxy]
  }
  writeConfig(settings, config)

  const checked = run(directory, "--uninstall", "--check")
  assert.notEqual(checked.status, 0)
  for (const name of ["tokensave", "ragsave", "playwright"])
    assert.match(checked.stderr, new RegExp(`mcp\\.${name} — сервер не принадлежит harness; сохранён`))
  assert.deepEqual(readConfig(settings).mcp.servers.tokensave.command, [
    "node", "/opt/custom/own.mjs", "--watch", harnessProxy
  ])

  const removed = run(directory, "--uninstall")
  assert.equal(removed.status, 0, removed.stderr + removed.stdout)
  assert.match(removed.stderr, /mcp\.tokensave — сервер не принадлежит harness; сохранён/)
  const after = readConfig(settings)
  assert.deepEqual(after.mcp.servers.tokensave.command, [
    "node", "/opt/custom/own.mjs", "--watch", harnessProxy
  ])
  assert.deepEqual(after.mcp.servers.ragsave.command, [
    "bash", "/opt/custom/own.sh", harnessServe
  ])
  assert.deepEqual(after.mcp.servers.playwright.command, ["python", harnessProxy])
})

test("uninstall preserves a standard-shaped proxy command that launches a foreign backend", (t) => {
  const { home, directory, run } = installed(t)
  const settings = path.join(directory, "opencode.jsonc")
  const proxy = path.join(home, ".ai-hooks/bin/mcp-proxy.mjs")
  const foreignCommand = ["node", proxy, "--", "node", "/opt/foreign-server.mjs"]
  const config = readConfig(settings)
  config.mcp.servers.tokensave = { type: "local", command: foreignCommand }
  writeConfig(settings, config)

  const checked = run(directory, "--uninstall", "--check")
  assert.notEqual(checked.status, 0)
  assert.match(checked.stderr, /mcp\.tokensave — сервер не принадлежит harness; сохранён/)
  assert.deepEqual(readConfig(settings).mcp.servers.tokensave.command, foreignCommand)

  const removed = run(directory, "--uninstall")
  assert.equal(removed.status, 0, removed.stderr + removed.stdout)
  assert.match(removed.stderr, /mcp\.tokensave — сервер не принадлежит harness; сохранён/)
  assert.deepEqual(readConfig(settings).mcp.servers.tokensave.command, foreignCommand)
})

test("uninstall removes standard Docker playwright command with headless proxy flag", (t) => {
  const { directory, run } = installed(t)
  const settings = path.join(directory, "opencode.jsonc")
  const config = readConfig(settings)
  const command = [...config.mcp.servers.playwright.command]
  command.splice(2, 0, "--playwright-headless")
  config.mcp.servers.playwright = {
    ...config.mcp.servers.playwright,
    command,
    codemode: false
  }
  writeConfig(settings, config)

  const removed = run(directory, "--uninstall")
  assert.equal(removed.status, 0, removed.stderr + removed.stdout)
  assert.equal(readConfig(settings).mcp?.servers?.playwright, undefined)
})

test("uninstall does not resolve relative script arguments against its cwd", (t) => {
  const { home, directory, run } = installed(t)
  const settings = path.join(directory, "opencode.jsonc")
  const relativeProxy = path.relative(
    process.cwd(),
    path.join(home, ".ai-hooks/bin/mcp-proxy.mjs")
  )
  const relativeServe = path.relative(
    process.cwd(),
    path.join(home, ".ai-hooks/bin/mcp-serve.sh")
  )
  const config = readConfig(settings)
  config.mcp.servers.tokensave = { type: "local", command: ["node", relativeProxy] }
  config.mcp.servers.ragsave = { type: "local", command: ["bash", relativeServe] }
  config.mcp.servers.playwright = { type: "local", command: [relativeServe, "playwright"] }
  writeConfig(settings, config)

  const removed = run(directory, "--uninstall")
  assert.equal(removed.status, 0, removed.stderr + removed.stdout)
  for (const name of ["tokensave", "ragsave", "playwright"])
    assert.match(removed.stderr, new RegExp(`mcp\\.${name} — сервер не принадлежит harness; сохранён`))
  const after = readConfig(settings)
  assert.deepEqual(after.mcp.servers.tokensave.command, ["node", relativeProxy])
  assert.deepEqual(after.mcp.servers.ragsave.command, ["bash", relativeServe])
  assert.deepEqual(after.mcp.servers.playwright.command, [relativeServe, "playwright"])
})

test("uninstall removes supported legacy mcp-serve.sh commands", (t) => {
  const { home, directory, run } = installed(t)
  const settings = path.join(directory, "opencode.jsonc")
  const harnessServe = path.join(home, ".ai-hooks/bin/mcp-serve.sh")
  const config = readConfig(settings)
  config.mcp.servers.tokensave = {
    type: "local",
    command: [harnessServe, "tokensave"]
  }
  config.mcp.servers.ragsave = {
    type: "local",
    command: ["bash", harnessServe, "ragsave"]
  }
  writeConfig(settings, config)

  const removed = run(directory, "--uninstall")
  assert.equal(removed.status, 0, removed.stderr + removed.stdout)
  assert.deepEqual(Object.keys(readConfig(settings).mcp?.servers ?? {}), [])
})

test("uninstall diagnoses old exact harness.js link and removes it only on request", (t) => {
  const { directory, run } = installed(t)
  const legacy = path.join(directory, "plugins/harness.js")
  const target = path.resolve(import.meta.dirname, "../../opencode/harness.js")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.symlinkSync(target, legacy)

  const checked = run(directory, "--uninstall", "--check")
  assert.notEqual(checked.status, 0)
  assert.match(checked.stderr, /plugins\/harness\.js — требуется удаление/)
  assert.equal(fs.readlinkSync(legacy), target)

  const removed = run(directory, "--uninstall")
  assert.equal(removed.status, 0, removed.stderr + removed.stdout)
  assert.equal(fs.existsSync(legacy), false)
})

test("uninstall preserves foreign plugins/harness.js links", (t) => {
  const { home, directory, run } = installed(t)
  const legacy = path.join(directory, "plugins/harness.js")
  const foreignTarget = path.join(home, "own-harness.js")
  fs.writeFileSync(foreignTarget, "user")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.symlinkSync(foreignTarget, legacy)

  const result = run(directory, "--uninstall")

  assert.equal(result.status, 1)
  assert.match(result.stderr, /plugins\/harness\.js — ссылка не принадлежит harness; сохранена/)
  assert.equal(fs.readlinkSync(legacy), foreignTarget)
})

test("rejects purge without uninstall", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const result = runInstaller(home)(directory, "--purge")
  assert.equal(result.status, 2)
  assert.match(result.stderr, /Использование/)
})
