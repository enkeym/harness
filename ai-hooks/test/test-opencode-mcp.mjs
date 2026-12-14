import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import path from "node:path"
import { loadConfig, readConfig, writeConfig } from "../../opencode/config.mjs"
import { runMcpSync, sandbox } from "./opencode-support.mjs"

test("OpenCode merges JSON and JSONC, preserves nested comments and rejects malformed input", (t) => {
  const directory = sandbox(t)
  const alternative = path.join(directory, "opencode.json")
  const settings = path.join(directory, "opencode.jsonc")
  const original = JSON.stringify({
    model: "json/model",
    mcp: { servers: { custom: { command: ["custom"] } } }
  })
  fs.writeFileSync(alternative, original)
  fs.writeFileSync(
    settings,
    '{\n // user setting\n "model": "jsonc/model",\n "mcp": { /* nested */ "servers": {} },\n}\n'
  )

  const { current } = loadConfig(directory)
  assert.equal(current.model, "jsonc/model")
  current.mcp.servers.extra = { command: ["extra"] }
  writeConfig(settings, current)

  assert.deepEqual(readConfig(settings), current)
  assert.match(fs.readFileSync(settings, "utf8"), /\/\/ user setting/)
  assert.match(fs.readFileSync(settings, "utf8"), /\/\* nested \*\//)
  assert.equal(fs.readFileSync(alternative, "utf8"), original)
  assert.equal(
    fs.readdirSync(directory).filter((name) => name.includes(".bak-")).length,
    1
  )
  writeConfig(settings, current)
  assert.equal(
    fs.readdirSync(directory).filter((name) => name.includes(".bak-")).length,
    1
  )
  fs.writeFileSync(settings, '{"model": }')
  assert.throws(() => loadConfig(directory), /ValueExpected/)
  assert.equal(fs.readFileSync(settings, "utf8"), '{"model": }')
})

test("OpenCode MCP sync supports both configs and comments without writing in check mode", (t) => {
  const directory = sandbox(t)
  const alternative = path.join(directory, "opencode.json")
  const settings = path.join(directory, "opencode.jsonc")
  fs.writeFileSync(
    alternative,
    '{"model":"user/model","mcp":{"servers":{"custom":{"command":["custom"]}}}}'
  )
  fs.writeFileSync(
    settings,
    '{ // keep\n "mcp": { /* keep nested */ "servers": { "playwright": { "type": "local", "command": ["old"], "environment": { "PLAYWRIGHT_MCP_EXTENSION_TOKEN": "{env:PLAYWRIGHT_MCP_EXTENSION_TOKEN}" } } } },\n}'
  )
  const before = fs.readFileSync(settings, "utf8")
  const run = runMcpSync(directory, {
    HOME: directory,
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: "test-token",
    PLAYWRIGHT_MCP_EXECUTABLE_PATH: ""
  })
  assert.equal(run("--check").status, 1)
  assert.equal(fs.readFileSync(settings, "utf8"), before)
  assert.equal(fs.readdirSync(directory).length, 2)
  const result = run()
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(loadConfig(directory).current.model, "user/model")
  assert.deepEqual(loadConfig(directory).current.mcp.servers.custom.command, [
    "custom"
  ])
  assert.match(fs.readFileSync(settings, "utf8"), /keep nested/)
  const synced = loadConfig(directory).current.mcp.servers
  assert.equal(synced.playwright.environment, undefined)
  assert.ok(!synced.playwright.command.includes("--manual-extension"))
  assert.equal(run("--check").status, 0)
})

test("OpenCode MCP sync keeps environment variables out of a clean config", (t) => {
  const directory = sandbox(t)
  const settings = path.join(directory, "opencode.jsonc")
  fs.writeFileSync(settings, '{"model":"user/model"}')
  const run = (token) =>
    runMcpSync(directory, {
      PLAYWRIGHT_MCP_EXECUTABLE_PATH: "/opt/chrome",
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: token
    })()
  for (const token of ["", "test-token"]) {
    const result = run(token)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.equal(
      loadConfig(directory).current.mcp.servers.playwright.environment,
      undefined
    )
    assert.ok(!fs.readFileSync(settings, "utf8").includes("test-token"))
  }
})

test("only an isolated Docker writer configures lazy headless Playwright", t => {
  const directory = sandbox(t)
  const sync = env => runMcpSync(directory, env)()
  const browser = () => loadConfig(directory).current.mcp.servers.playwright.command

  assert.equal(sync({ HARNESS_AUTOPILOT_ISOLATED_ENV: "1" }).status, 0)
  assert.ok(!browser().includes("--playwright-headless"))
  assert.equal(sync({ HARNESS_AUTOPILOT_ISOLATED_ENV: "1", HARNESS_AUTOPILOT_WRITER: "turn" }).status, 0)
  assert.ok(browser().includes("--playwright-headless"))
  assert.equal(loadConfig(directory).current.mcp.servers.playwright.codemode, false)
  assert.equal(sync({}).status, 0)
  assert.ok(!browser().includes("--playwright-headless"))
  assert.ok(browser().includes("--extension"))
})

for (const extension of ["json", "jsonc"]) {
  test(`OpenCode MCP sync removes remote URLs from ${extension} when installing a local server`, (t) => {
    const directory = sandbox(t)
    const settings = path.join(directory, `opencode.${extension}`)
    fs.writeFileSync(
      settings,
      JSON.stringify({
        model: "user/model",
        mcp: {
          servers: {
            tokensave: {
              type: "remote",
              url: "https://example.test/mcp",
              timeout: 12345
            }
          }
        }
      })
    )
    const overlay = path.join(directory, "opencode.jsonc")
    if (extension === "json")
      fs.writeFileSync(overlay, '{"instructions":["custom.md"]}')
    const snapshot = () =>
      Object.fromEntries(
        fs
          .readdirSync(directory)
          .sort()
          .map((name) => [
            name,
            fs.readFileSync(path.join(directory, name), "utf8")
          ])
      )
    const before = snapshot()
    const run = runMcpSync(directory)

    assert.equal(run("--check").status, 1)
    assert.deepEqual(snapshot(), before)
    const installed = run()

    assert.equal(installed.status, 0, installed.stderr + installed.stdout)
    const current = loadConfig(directory).current
    assert.equal(current.model, "user/model")
    assert.equal(current.mcp.servers.tokensave.type, "local")
    assert.equal(Object.hasOwn(current.mcp.servers.tokensave, "url"), false)
    assert.equal(current.mcp.servers.tokensave.timeout, 12345)
    assert.equal(
      Object.hasOwn(readConfig(settings).mcp.servers.tokensave, "url"),
      false
    )
    const backup = fs
      .readdirSync(directory)
      .find((name) => name.startsWith(`opencode.${extension}.bak-`))
    assert.ok(backup)
    assert.equal(
      fs.readFileSync(path.join(directory, backup), "utf8"),
      before[`opencode.${extension}`]
    )
    if (extension === "json") {
      assert.deepEqual(current.instructions, ["custom.md"])
      const original = JSON.parse(before["opencode.json"])
      delete original.mcp.servers.tokensave.url
      assert.deepEqual(readConfig(settings), original)
    }
    const after = snapshot()
    const checked = run("--check")
    assert.equal(checked.status, 0, checked.stderr + checked.stdout)
    assert.deepEqual(snapshot(), after)
  })
}
