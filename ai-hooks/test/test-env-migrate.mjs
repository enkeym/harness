import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readEnvFile } from "../../bin/env.mjs"
import { migrateEnvironment, migrateOpencodeEnv } from "../../bin/env-migrate.mjs"

function sandbox(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-env-migrate-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function rootWithServers(home, servers = { playwright: {} }) {
  const root = path.join(home, "repo")
  fs.mkdirSync(path.join(root, "mcp"), { recursive: true })
  fs.writeFileSync(path.join(root, "mcp/servers.json"), JSON.stringify(servers))
  return root
}

test("moves the legacy harness env into the repository and removes it with a backup", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const legacy = path.join(home, ".config/harness/env")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, 'GANTUS_TEAM_ID=7\nOPENCODE_DEFAULT_MODEL="custom/model"\n')

  const result = migrateEnvironment({ root, home, envFile })

  assert.deepEqual(result.added.sort(), ["GANTUS_TEAM_ID", "OPENCODE_DEFAULT_MODEL"])
  assert.deepEqual(result.conflicts, [])
  assert.equal(fs.readFileSync(envFile, "utf8"), 'GANTUS_TEAM_ID=7\nOPENCODE_DEFAULT_MODEL="custom/model"\n')
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600)
  assert.equal(fs.existsSync(legacy), false)
  const backups = fs.readdirSync(path.dirname(legacy)).filter((name) => name.startsWith("env.bak-"))
  assert.equal(backups.length, 1)
  const backup = path.join(path.dirname(legacy), backups[0])
  assert.equal(fs.readFileSync(backup, "utf8"), 'GANTUS_TEAM_ID=7\nOPENCODE_DEFAULT_MODEL="custom/model"\n')
  assert.equal(fs.statSync(backup).mode & 0o777, 0o600)
})

test("leaves no .env.local or backups when no legacy env file exists", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")

  const check = migrateEnvironment({ root, home, envFile, check: true })
  assert.equal(check.drift, 0)
  const applied = migrateEnvironment({ root, home, envFile })

  assert.deepEqual(applied.added, [])
  assert.deepEqual(applied.removed, [])
  assert.deepEqual(applied.backups, [])
  assert.equal(fs.existsSync(envFile), false)
})

test("keeps current .env.local values and reports conflicts without writing in check mode", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const legacy = path.join(home, ".config/harness/env")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(envFile, "GANTUS_TEAM_ID=canonical\n")
  fs.writeFileSync(legacy, "GANTUS_TEAM_ID=legacy\nGANTUS_USER_ID=7\n")

  const check = migrateEnvironment({ root, home, envFile, check: true })
  assert.equal(check.drift, 1)
  assert.deepEqual(check.added, ["GANTUS_USER_ID"])
  assert.deepEqual(check.conflicts, ["GANTUS_TEAM_ID"])
  assert.equal(fs.readFileSync(envFile, "utf8"), "GANTUS_TEAM_ID=canonical\n")
  assert.equal(fs.existsSync(legacy), true)

  const applied = migrateEnvironment({ root, home, envFile })
  assert.deepEqual(applied.added, ["GANTUS_USER_ID"])
  assert.deepEqual(applied.conflicts, ["GANTUS_TEAM_ID"])
  assert.equal(fs.readFileSync(envFile, "utf8"), "GANTUS_TEAM_ID=canonical\nGANTUS_USER_ID=7\n")
  assert.equal(fs.existsSync(legacy), false)
})

test("moves literal MCP environment values into the repository and removes references", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const directory = path.join(home, ".config/opencode")
  fs.mkdirSync(directory, { recursive: true })
  const settings = path.join(directory, "opencode.jsonc")
  fs.writeFileSync(settings, JSON.stringify({
    mcp: {
      servers: {
        playwright: {
          type: "local",
          command: ["node", "mcp-proxy.mjs"],
          environment: {
            PLAYWRIGHT_MCP_EXTENSION_TOKEN: "secret token",
            GANTUS_TEAM_ID: "{env:GANTUS_TEAM_ID}"
          }
        },
        custom: {
          type: "local",
          command: ["custom"],
          environment: { CUSTOM_FLAG: "keep" }
        }
      }
    }
  }))

  const result = migrateOpencodeEnv({ root, directory, envFile })

  assert.deepEqual(result.added, ["PLAYWRIGHT_MCP_EXTENSION_TOKEN"])
  assert.equal(fs.readFileSync(envFile, "utf8"), "PLAYWRIGHT_MCP_EXTENSION_TOKEN='secret token'\n")
  const config = JSON.parse(fs.readFileSync(settings, "utf8"))
  assert.equal(config.mcp.servers.playwright.environment, undefined)
  assert.deepEqual(config.mcp.servers.custom.environment, { CUSTOM_FLAG: "keep" })
})

test("migrates a symlinked legacy file without touching its target", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const target = path.join(home, "dotfiles-env")
  const legacy = path.join(home, ".config/harness/env")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(target, "GANTUS_TEAM_ID=9\n")
  fs.symlinkSync(target, legacy)

  const result = migrateEnvironment({ root, home, envFile })

  assert.deepEqual(result.added, ["GANTUS_TEAM_ID"])
  assert.deepEqual(readEnvFile(envFile), { GANTUS_TEAM_ID: "9" })
  assert.equal(fs.existsSync(legacy), false)
  assert.equal(fs.readFileSync(target, "utf8"), "GANTUS_TEAM_ID=9\n")
})

test("round-trips quotes, a leading tilde and multiline MCP values", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const directory = path.join(home, ".config/opencode")
  fs.mkdirSync(directory, { recursive: true })
  const settings = path.join(directory, "opencode.jsonc")
  const values = {
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: "token with 'quote'",
    PLAYWRIGHT_MCP_EXECUTABLE_PATH: "~/bin/chrome",
    GANTUS_SESSION_COOKIE: "line1\nline2"
  }
  fs.writeFileSync(settings, JSON.stringify({
    mcp: { servers: { playwright: { type: "local", command: ["old"], environment: values } } }
  }))

  migrateOpencodeEnv({ root, directory, envFile })

  assert.deepEqual(readEnvFile(envFile), values)
  const shell = spawnSync(
    "bash",
    ["-c", 'set -a; . "$1"; printf %s "$GANTUS_SESSION_COOKIE"', "bash", envFile],
    { encoding: "utf8" }
  )
  assert.equal(shell.status, 0, shell.stderr)
  assert.equal(shell.stdout, values.GANTUS_SESSION_COOKIE)
  const config = JSON.parse(fs.readFileSync(settings, "utf8"))
  assert.equal(config.mcp.servers.playwright.environment, undefined)
})

test("reports a non-regular legacy env path instead of ignoring it", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const legacy = path.join(home, ".config/harness/env")
  fs.mkdirSync(legacy, { recursive: true })

  const check = migrateEnvironment({ root, home, envFile, check: true })
  assert.equal(check.drift, 1)
  assert.equal(fs.existsSync(envFile), false)

  const applied = migrateEnvironment({ root, home, envFile })
  assert.equal(applied.drift, 1)
  assert.equal(fs.existsSync(legacy), true)
})

test("reports MCP environment drift without writing in check mode", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const directory = path.join(home, ".config/opencode")
  fs.mkdirSync(directory, { recursive: true })
  const settings = path.join(directory, "opencode.jsonc")
  const original = JSON.stringify({
    mcp: { servers: { playwright: { environment: { TOKEN: "{env:TOKEN}" } } } }
  })
  fs.writeFileSync(settings, original)

  const result = migrateOpencodeEnv({ root, directory, envFile, check: true })

  assert.equal(result.drift, 1)
  assert.equal(fs.readFileSync(settings, "utf8"), original)
  assert.equal(fs.existsSync(envFile), false)
})


test("migration ignores quotes in inline comments and preserves the last assignment", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const legacy = path.join(home, ".config/harness/env")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, "FIRST=old # don't open a quote\nSECOND=keep\nFIRST=new\n")
  migrateEnvironment({ root, home, envFile })
  assert.deepEqual(readEnvFile(envFile), { FIRST: "new", SECOND: "keep" })
  assert.equal(fs.existsSync(legacy), false)
})

test("unterminated quotes abort migration before deleting legacy values", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const legacy = path.join(home, ".config/harness/env")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  const original = 'TOKEN="unterminated\nOTHER=value\n'
  fs.writeFileSync(legacy, original)
  assert.throws(() => migrateEnvironment({ root, home, envFile }), /незакрытая кавычка/)
  assert.equal(fs.readFileSync(legacy, "utf8"), original)
  assert.equal(fs.existsSync(envFile), false)
})

test("escaped quotes do not consume following assignments", (t) => {
  const home = sandbox(t)
  const envFile = path.join(home, ".env.local")
  fs.writeFileSync(envFile, "FIRST=escaped\\'quote\nSECOND=keep\n")
  assert.deepEqual(readEnvFile(envFile), { FIRST: "escaped'quote", SECOND: "keep" })
})


test("failed replacement preserves both canonical and legacy environment files", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const legacy = path.join(home, ".config/harness/env")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(envFile, "CURRENT=keep\n")
  fs.writeFileSync(legacy, "LEGACY=keep\n")
  const rename = fs.renameSync
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === envFile) throw Error("simulated replacement failure")
    return rename(from, to)
  })
  assert.throws(() => migrateEnvironment({ root, home, envFile }), /replacement failure/)
  assert.equal(fs.readFileSync(envFile, "utf8"), "CURRENT=keep\n")
  assert.equal(fs.readFileSync(legacy, "utf8"), "LEGACY=keep\n")
  assert.equal(fs.readdirSync(root).some(name => name.startsWith(".env.local.bak-migrate-")), false)
})

test("legacy values changed during migration are not removed", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const legacy = path.join(home, ".config/harness/env")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(envFile, "CURRENT=keep\n")
  fs.writeFileSync(legacy, "LEGACY=old\n")
  const rename = fs.renameSync
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to)
    if (to === envFile) fs.writeFileSync(legacy, "LEGACY=new\n")
  })
  assert.throws(() => migrateEnvironment({ root, home, envFile }), /changed during migration/)
  assert.equal(fs.readFileSync(legacy, "utf8"), "LEGACY=new\n")
})

test("a symlinked canonical env is not used to remove matching legacy values", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const legacy = path.join(home, ".config/harness/env")
  const target = path.join(home, "linked")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(target, "VALUE=same\n")
  fs.writeFileSync(legacy, "VALUE=same\n")
  fs.symlinkSync(target, envFile)
  assert.throws(() => migrateEnvironment({ root, home, envFile }))
  assert.equal(fs.readFileSync(legacy, "utf8"), "VALUE=same\n")
  assert.equal(fs.readFileSync(target, "utf8"), "VALUE=same\n")
})

test("a canonical FIFO is rejected without waiting for a writer", (t) => {
  const home = sandbox(t)
  const root = rootWithServers(home)
  const envFile = path.join(root, ".env.local")
  const legacy = path.join(home, ".config/harness/env")
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, "VALUE=keep\n")
  const fifo = spawnSync("mkfifo", [envFile], { encoding: "utf8" })
  assert.equal(fifo.status, 0, fifo.stderr)
  const script = 'import { migrateEnvironment } from ' + JSON.stringify(new URL("../../bin/env-migrate.mjs", import.meta.url).href) +
    '; try { migrateEnvironment(' + JSON.stringify({ root, home, envFile }) + ') } catch (error) { console.error(error.message); process.exitCode = 1 }'
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5000 })
  assert.equal(result.status, 1, result.error?.message)
  assert.match(result.stderr, /regular file/)
  assert.equal(fs.readFileSync(legacy, "utf8"), "VALUE=keep\n")
})
