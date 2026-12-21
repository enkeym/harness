import "./env-isolate.mjs"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import plugin from "../../opencode/tui.js"
import { cycleTheme, nextTheme, themeNames } from "../../opencode/theme-cycle.mjs"

const sandbox = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-theme-"))
  const config = path.join(root, "config")
  const project = path.join(root, "project")
  fs.mkdirSync(config, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const previous = {
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    OPENCODE_CLI_CONFIG_CONTENT: process.env.OPENCODE_CLI_CONFIG_CONTENT
  }
  process.env.OPENCODE_CONFIG_DIR = config
  delete process.env.OPENCODE_CLI_CONFIG_CONTENT
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  const file = path.join(config, "cli.json")
  return { root, config, project, file }
}

const write = (file, value) =>
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n")

const context = (project, notifications = []) => {
  let layer
  return {
    notifications,
    value: {
      location: { directory: project },
      client: { rpc: () => ({ events: { on: () => () => {} } }) },
      keymap: {
        layer: (factory) => {
          layer = factory()
        }
      },
      data: { session: { list: () => [], get: () => undefined } },
      ui: {
        toast: { show: (input) => notifications.push(input) },
        router: { current: () => ({ type: "home" }) }
      }
    },
    command: (bind) => layer.commands.find((item) => item.bind === bind),
    commands: () => layer.commands
  }
}

test("lists built-in, global and project themes sorted without duplicates", async (t) => {
  const { config, project, file } = sandbox(t)
  const globalThemes = path.join(config, "themes")
  const projectThemes = path.join(project, ".opencode", "themes")
  fs.mkdirSync(globalThemes, { recursive: true })
  fs.mkdirSync(projectThemes, { recursive: true })
  fs.writeFileSync(path.join(globalThemes, "my-theme.json"), "{}")
  fs.writeFileSync(path.join(globalThemes, "opencode.json"), "{}")
  fs.writeFileSync(path.join(projectThemes, "local.json"), "{}")
  fs.writeFileSync(path.join(projectThemes, "ignored.txt"), "{}")

  const names = await themeNames({ file, projectDirectory: project })

  assert.equal(new Set(names).size, names.length)
  assert.ok(names.includes("opencode"))
  assert.ok(names.includes("my-theme"))
  assert.ok(names.includes("local"))
  assert.ok(!names.includes("ignored"))
  assert.deepEqual(
    names,
    [...names].sort((left, right) =>
      left.localeCompare(right, undefined, { sensitivity: "base" })
    )
  )
})

test("wraps next and previous themes in both directions", () => {
  const names = ["a", "b", "c"]
  assert.equal(nextTheme("b", names, 1), "c")
  assert.equal(nextTheme("c", names, 1), "a")
  assert.equal(nextTheme("b", names, -1), "a")
  assert.equal(nextTheme("a", names, -1), "c")
  assert.equal(nextTheme("missing", names, 1), "a")
  assert.equal(nextTheme("missing", names, -1), "c")
})

test("rewrites only theme.name and keeps other CLI settings", async (t) => {
  const { project, file } = sandbox(t)
  write(file, {
    $schema: "https://opencode.ai/v2/cli.json",
    theme: { name: "opencode", mode: "dark" },
    keybinds: { "open.menu": "alt+i,alt+ш" }
  })
  const names = await themeNames({ file, projectDirectory: project })
  const next = nextTheme("opencode", names, 1)

  const selected = await cycleTheme({
    direction: 1,
    file,
    projectDirectory: project
  })

  assert.equal(selected, next)
  const saved = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.deepEqual(saved, {
    $schema: "https://opencode.ai/v2/cli.json",
    theme: { name: next, mode: "dark" },
    keybinds: { "open.menu": "alt+i,alt+ш" }
  })

  const previous = await cycleTheme({
    direction: -1,
    file,
    projectDirectory: project
  })
  assert.equal(previous, "opencode")
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).theme.mode, "dark")
})

test("defaults to the opencode theme when cli.json or theme.name is missing", async (t) => {
  const { project, file } = sandbox(t)
  const names = await themeNames({ file, projectDirectory: project })
  assert.equal(
    await cycleTheme({ direction: 1, file, projectDirectory: project }),
    nextTheme("opencode", names, 1)
  )
  assert.equal(
    await cycleTheme({ direction: -1, file, projectDirectory: project }),
    "opencode"
  )
  assert.equal(
    JSON.parse(fs.readFileSync(file, "utf8")).theme.name,
    "opencode"
  )
})

test("rejects inline CLI config override instead of silently ignoring the file", async (t) => {
  const { file } = sandbox(t)
  write(file, { theme: { name: "opencode" } })
  process.env.OPENCODE_CLI_CONFIG_CONTENT = '{"theme":{"name":"opencode"}}'
  await assert.rejects(
    cycleTheme({ direction: 1, file }),
    /OPENCODE_CLI_CONFIG_CONTENT/
  )
  assert.equal(
    JSON.parse(fs.readFileSync(file, "utf8")).theme.name,
    "opencode"
  )
})

test("plugin binds next and previous themes for English and Russian layouts", async (t) => {
  const { project, file } = sandbox(t)
  write(file, { theme: { name: "opencode" } })
  const names = await themeNames({ file, projectDirectory: project })
  const next = nextTheme("opencode", names, 1)
  const f = context(project)
  const dispose = await plugin.setup(f.value)

  assert.equal(f.command("alt+n").id, "harness.theme.next")
  assert.equal(f.command("alt+b").id, "harness.theme.previous")
  assert.equal(f.command("alt+т").id, undefined)
  assert.equal(f.command("alt+и").id, undefined)

  const current = () => JSON.parse(fs.readFileSync(file, "utf8")).theme.name

  await f.command("alt+т").run()
  assert.equal(current(), next)
  assert.equal(f.notifications.at(-1).message, next)
  await f.command("alt+и").run()
  assert.equal(current(), "opencode")
  await f.command("alt+b").run()
  const previous = nextTheme("opencode", names, -1)
  assert.equal(current(), previous)
  await f.command("alt+n").run()
  assert.equal(current(), "opencode")
  await f.command("alt+n").run()
  assert.equal(current(), next)
  dispose()
})
