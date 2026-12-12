import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { dockerName, writerLaunchJournal } from "../docker.mjs"
import { launchWriter } from "../docker-control.mjs"
import { privateLockDirectory, withLifecycleLock } from "../locks.mjs"
import { hash } from "../state.mjs"

const profile = "writer-fixture"
const turn = "00000000-0000-4000-8000-000000000000"
const writerId = "a".repeat(64)
const controllerId = "b".repeat(64)

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-writer-launcher-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const owner = dockerName(profile)
  const file = path.join(privateLockDirectory(root), `writer-launch-${owner}-${turn}`)
  const binding = { version: 1, id: "fixture-job", cycle: 1, turn }
  const locked = action => withLifecycleLock(root, owner, fd => action(writerLaunchJournal(profile, root), fd))
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"))
  return { root, owner, file, binding, locked, read }
}

test("a delayed launch response cannot overwrite a writer's terminal observation", t => {
  const setup = fixture(t)
  fs.writeFileSync(setup.file, JSON.stringify({ ...setup.binding, containerId: null, stopped: false }), { mode: 0o600 })
  const original = setup.locked(journal => journal.pending[0])

  setup.locked(journal => journal.confirm(journal.bind(journal.pending[0], writerId)))

  assert.throws(() => setup.locked(journal => journal.bind(original, writerId)), /launch record changed/)
  assert.equal(setup.read().stopped, true)
})

function dockerFixture(t, { restartAfterCreate = false, createExit = 0, startExit = 0 } = {}) {
  const setup = fixture(t)
  const invocations = path.join(setup.root, "docker-invocations")
  const lock = path.join(path.dirname(setup.file), `lifecycle-${setup.owner}.lock`)
  const writerName = `${setup.owner}-writer-${turn}`
  const created = { Status: "created", Running: false, Restarting: false, Pid: 0 }
  const running = { Status: "running", Running: true, Restarting: false, Pid: 123 }
  const writerInspection = `${writerId} /${writerName} no ${setup.owner} ${hash(setup.binding.id)} 1 ${JSON.stringify(created)}`
  fs.writeFileSync(path.join(setup.root, "docker"), `#!${process.execPath}
const fs = require("node:fs")
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const [operation, ...args] = process.argv.slice(2)
const log = ${JSON.stringify(invocations)}
const previous = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n") : []
fs.appendFileSync(log, operation + "\\n")
const read = () => JSON.parse(fs.readFileSync(${JSON.stringify(setup.file)}, "utf8"))
if (operation === "create" || operation === "start") {
  assert.ok(fs.fstatSync(3).isFile())
  assert.equal(spawnSync("flock", ["-n", "-E", "75", ${JSON.stringify(lock)}, "true"]).status, 75)
}
if (operation === "inspect") {
  if (args.at(-1) === ${JSON.stringify(writerId)}) console.log(${JSON.stringify(writerInspection)})
  else {
    const restarted = ${restartAfterCreate} && previous.includes("create")
    console.log(${JSON.stringify(controllerId)}, restarted ? 1 : 0, ${JSON.stringify(JSON.stringify(running))})
  }
} else if (operation === "create") {
  assert.equal(read().containerId, null)
  assert.equal(read().startRequested, false)
  console.log(${JSON.stringify(writerId)})
  process.exitCode = ${createExit}
} else if (operation === "start") {
  assert.equal(args[0], ${JSON.stringify(writerId)})
  assert.equal(read().containerId, ${JSON.stringify(writerId)})
  assert.equal(read().startRequested, true)
  process.exitCode = ${startExit}
} else {
  process.exitCode = 99
}
`, { mode: 0o700 })
  const env = { ...process.env, PATH: `${setup.root}:${process.env.PATH}` }
  const run = () => launchWriter(profile, { ...setup.binding, controllerId }, ["fixture:writer"], { root: setup.root, env })
  const commands = () => fs.readFileSync(invocations, "utf8").trim().split("\n")
  return { ...setup, run, commands }
}

test("a controller restarting with the same container ID cannot start the old request", t => {
  const setup = dockerFixture(t, { restartAfterCreate: true })

  assert.throws(setup.run, /Docker writer controller restarted/)
  assert.equal(setup.commands().includes("start"), false)
  assert.equal(setup.read().containerId, writerId)
  assert.equal(setup.read().startRequested, false)
})

test("an inconclusive start remains armed and cannot issue another create or start", t => {
  const setup = dockerFixture(t, { startExit: 1 })

  assert.throws(setup.run, /Docker writer start not confirmed/)
  assert.equal(setup.read().startRequested, true)
  assert.throws(setup.run, /Docker writer launch already recorded/)
  assert.deepEqual(setup.commands().filter(command => command !== "inspect"), ["create", "start"])
})

test("a failed create preserves the full ID it returned without arming start", t => {
  const setup = dockerFixture(t, { createExit: 1 })

  assert.throws(setup.run, /Docker writer create not confirmed/)
  assert.equal(setup.read().containerId, writerId)
  assert.equal(setup.read().startRequested, false)
  assert.deepEqual(setup.commands().filter(command => command !== "inspect"), ["create"])
})
