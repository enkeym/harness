import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { readConfig } from "../../opencode/config.mjs"
import { callEvent, startNativeFixture, textEvent } from "./opencode-native-fixture.mjs"

const reference = "{env:OPENCODE_DEFAULT_MODEL}"

const providerConfig = (baseURL) => ({
  fixture: {
    package: "@ai-sdk/openai",
    settings: { baseURL, apiKey: "fixture-key" },
    models: {
      model: {
        modelID: "model",
        capabilities: { tools: true },
        limit: { context: 1000000, output: 1000 }
      },
      executor: {
        modelID: "executor",
        capabilities: { tools: true },
        limit: { context: 1000000, output: 1000 }
      }
    }
  }
})

test("native default reads the executor environment", async (t) => {
  const source = readConfig(new URL("../../opencode/opencode.jsonc", import.meta.url))
  assert.equal(source.model, reference)
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({ model: source.model, providers: providerConfig(baseURL) }),
    handler: (input) => textEvent(input.model, "OK")
  })
  const created = await fixture.api("/session", {
    agent: "build",
    title: "Native default",
    location: { directory: fixture.directory }
  })
  const sessionID = created.data.id
  const start = fixture.requests.length
  await fixture.api("/session/" + sessionID + "/prompt", { text: "Reply OK" })
  await fixture.wait(() =>
    fixture.requests.slice(start).some(
      (value) => value.model === "executor" && value.tools?.length
    )
  )
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  const request = fixture.requests
    .slice(start)
    .find((value) => value.model === "executor" && value.tools?.length)
  assert.ok(request)
  assert.equal(request.model, "executor")
  assert.equal(request.stream, true)
})

test("missing and malformed executor environment keeps native tools and rejects delegation", async (t) => {
  const cases = [
    ["empty", { OPENCODE_DEFAULT_MODEL: "" }],
    ["absent", { OPENCODE_DEFAULT_MODEL: null }],
    ["blank", { OPENCODE_DEFAULT_MODEL: "   " }],
    ["malformed", { OPENCODE_DEFAULT_MODEL: "executor" }]
  ]
  for (const [name, env] of cases) {
    const fixture = await startNativeFixture(t, {
      env,
      config: (baseURL, directory) => {
        const instructions = path.join(directory, "extra-instructions.md")
        fs.writeFileSync(instructions, "A2_CONFIG_MARKER\n")
        return {
          model: reference,
          instructions: [instructions],
          providers: providerConfig(baseURL)
        }
      },
      handler: (() => {
        let wrote = false
        let delegated = false
        return (input) => {
          const serialized = JSON.stringify(input)
          if (!wrote && serialized.includes("A2_WRITE")) {
            wrote = true
            return callEvent(input.model, "write", {
              path: "production.js",
              content: "fixture"
            })
          }
          if (!delegated && serialized.includes("A2_DELEGATE")) {
            delegated = true
            return callEvent(input.model, "subagent", {
              agent: "explore",
              description: "Read fixture",
              prompt: "A2_CHILD"
            })
          }
          return textEvent(input.model, "OK")
        }
      })()
    })
    const created = await fixture.api("/session", {
      agent: "build",
      model: { providerID: "fixture", id: "model" },
      title: "Invalid executor: " + name,
      location: { directory: fixture.directory }
    })
    const sessionID = created.data.id
    assert.equal((await fixture.api("/session/" + sessionID)).data.model.id, "model", name)

    await fixture.api("/session/" + sessionID + "/prompt", { text: "A2_WRITE" })
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
    assert.equal(fs.existsSync(path.join(fixture.directory, "production.js")), false, name)
    assert.match(
      JSON.stringify((await fixture.api("/session/" + sessionID + "/context")).data),
      /Root Build cannot write/,
      name
    )

    await fixture.api("/session/" + sessionID + "/prompt", { text: "A2_DELEGATE" })
    await fixture.api("/experimental/session/" + sessionID + "/wait", {})
    const afterDelegate = JSON.stringify(
      (await fixture.api("/session/" + sessionID + "/context")).data
    )
    assert.match(afterDelegate, /OPENCODE_DEFAULT_MODEL/, name)
    assert.match(JSON.stringify(fixture.requests), /A2_CONFIG_MARKER/, name)
  }
})

test("installer migrates only the former bundled default", (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-install-home-")))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const config = path.join(home, ".config", "opencode")
  const settings = path.join(config, "opencode.jsonc")
  const run = (args = []) => spawnSync(
    "bash",
    [path.resolve(import.meta.dirname, "../../install.sh"), ...args],
    {
      env: { ...process.env, HOME: home, SHELL: "/bin/bash", OPENCODE_CONFIG_DIR: config },
      encoding: "utf8",
      timeout: 30000
    }
  )
  const install = () => {
    const result = run()
    assert.equal(result.status, 0, result.stderr + result.stdout)
    return readConfig(settings)
  }

  const fresh = install()
  assert.equal(fresh.model, reference)

  fs.writeFileSync(settings, JSON.stringify({ model: "opencode-go/deepseek-v4.1-flash" }))
  const legacy = install()
  assert.equal(legacy.model, reference)

  const installed = fs.readFileSync(settings, "utf8")
  install()
  assert.equal(fs.readFileSync(settings, "utf8"), installed)

  fs.writeFileSync(settings, JSON.stringify({ model: "other/provider#high", permissions: { edit: "ask" } }))
  const custom = install()
  assert.equal(custom.model, "other/provider#high")
  assert.deepEqual(custom.permissions, { edit: "ask" })

  fs.writeFileSync(settings, JSON.stringify({
    model: reference,
    agents: {
      ask: { model: "deepseek/deepseek-flash" },
      compaction: { model: "opencode-go/deepseek-v4.1-flash#low" }
    }
  }))
  const routed = install()
  assert.equal(routed.agents.ask.model, undefined)
  assert.equal(routed.agents.compaction.model, reference)

  fs.writeFileSync(settings, JSON.stringify({ model: { providerID: "other", id: "provider" } }))
  const object = install()
  assert.deepEqual(object.model, { providerID: "other", id: "provider" })
})

test("install and reinstall preserve the centralized user environment", (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-env-home-")))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const config = path.join(home, ".config", "opencode")
  const envFile = path.join(home, ".config", "harness", "env")
  fs.mkdirSync(path.dirname(envFile), { recursive: true })
  const original = "OPENCODE_DEFAULT_MODEL=fixture/executor\nGANTUS_TEAM_ID=42\n"
  fs.writeFileSync(envFile, original, { mode: 0o600 })
  const run = (directory, ...args) => spawnSync(
    "bash",
    [path.resolve(import.meta.dirname, "../../install.sh"), ...args],
    { env: { ...process.env, HOME: home, SHELL: "/bin/bash", OPENCODE_CONFIG_DIR: directory }, encoding: "utf8", timeout: 20000 }
  )
  for (const args of [[], ["--check"], [], ["--check"]]) {
    const result = run(config, ...args)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.equal(fs.readFileSync(envFile, "utf8"), original)
    assert.equal(readConfig(path.join(config, "opencode.jsonc")).model, reference)
  }

  const emptyHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-env-empty-")))
  t.after(() => fs.rmSync(emptyHome, { recursive: true, force: true }))
  const emptyConfig = path.join(emptyHome, ".config", "opencode")
  for (const args of [[], [], ["--check"]]) {
    const result = spawnSync(
      "bash",
      [path.resolve(import.meta.dirname, "../../install.sh"), ...args],
      { env: { ...process.env, HOME: emptyHome, SHELL: "/bin/bash", OPENCODE_CONFIG_DIR: emptyConfig }, encoding: "utf8", timeout: 30000 }
    )
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.equal(fs.existsSync(path.join(emptyHome, ".config", "harness", "env")), false)
    assert.equal(readConfig(path.join(emptyConfig, "opencode.jsonc")).model, reference)
  }
})
