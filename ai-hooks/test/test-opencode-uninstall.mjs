import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import path from "node:path"
import { readConfig } from "../../opencode/config.mjs"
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
  const envFile = path.join(home, ".env.local")
  fs.writeFileSync(envFile, "KEEP_ME=1\n", { mode: 0o600 })
  fs.writeFileSync(
    path.join(home, ".config/harness/env"),
    "LEGACY_SECRET=2\n",
    { mode: 0o600 }
  )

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
  assert.equal(fs.readFileSync(envFile, "utf8"), "KEEP_ME=1\nLEGACY_SECRET=2\n")
  assert.equal(fs.existsSync(path.join(home, ".config/harness/env")), false)

  const again = run(directory, "--uninstall")
  assert.equal(again.status, 0, again.stderr + again.stdout)
})

test("uninstall --purge removes the environment file and its backups", (t) => {
  const { home, directory, run } = installed(t)
  const envFile = path.join(home, ".env.local")
  fs.writeFileSync(envFile, "SECRET=1\n", { mode: 0o600 })
  fs.mkdirSync(path.join(home, ".config/harness"), { recursive: true })
  fs.writeFileSync(path.join(home, ".config/harness/env"), "OLD=2\n", { mode: 0o600 })

  const result = run(directory, "--uninstall", "--purge")

  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(fs.existsSync(envFile), false)
  assert.equal(fs.existsSync(path.join(home, ".config/harness/env")), false)
  const harnessDirectory = path.join(home, ".config/harness")
  assert.deepEqual(
    fs.existsSync(harnessDirectory)
      ? fs.readdirSync(harnessDirectory).filter((name) => name.startsWith("env.bak-"))
      : [],
    []
  )
})

test("uninstall --purge keeps a symlinked environment file and reports it", (t) => {
  const { home, directory, run } = installed(t)
  const target = path.join(home, "dotfiles-env")
  fs.writeFileSync(target, "SECRET=1\n", { mode: 0o600 })
  fs.symlinkSync(target, path.join(home, ".env.local"))

  const result = run(directory, "--uninstall", "--purge")

  assert.equal(result.status, 1)
  assert.match(result.stderr, /символическая ссылка/)
  assert.equal(fs.readFileSync(target, "utf8"), "SECRET=1\n")
  assert.equal(fs.lstatSync(path.join(home, ".env.local")).isSymbolicLink(), true)
})

test("rejects purge without uninstall", (t) => {
  const home = sandbox(t)
  const directory = path.join(home, "opencode")
  fs.mkdirSync(directory, { recursive: true })
  const result = runInstaller(home)(directory, "--purge")
  assert.equal(result.status, 2)
  assert.match(result.stderr, /Использование/)
})
