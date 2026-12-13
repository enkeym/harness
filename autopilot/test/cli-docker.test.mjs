import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { profileRoot } from "../profiles.mjs"
import { dockerName } from "../docker.mjs"
import { hash } from "../state.mjs"

const cli = new URL("../cli.mjs", import.meta.url).pathname
const containerId = "1".repeat(64)

function statePayload(Status) {
  const Running = Status === "running"
  return { Status, Running, Restarting: false, Pid: Running ? 123 : 0 }
}

function inspectState(Status, Id = containerId) {
  return { status: 0, output: `${Id} 0 ${JSON.stringify(statePayload(Status))}\n` }
}

function fixture(t, inspect, list = { status: 1 }, afterStop = inspect, writer = null) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-cli-docker-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const name = "acceptance"
  const bin = path.join(home, "bin")
  const profiles = profileRoot(home)
  const stopped = path.join(home, "stopped")
  const controllerRename = path.join(home, "controller-rename")
  const writerStopped = path.join(home, "writer-stopped")
  const writerRemoved = path.join(home, "writer-removed")
  const writerRecovery = path.join(home, "writer-recovery")
  const writerHidden = path.join(home, "writer-hidden")
  const composed = path.join(home, "composed")
  fs.mkdirSync(bin)
  fs.mkdirSync(profiles, { recursive: true })
  fs.writeFileSync(path.join(profiles, name + ".json"), '{"backend":"docker"}', { mode: 0o600 })
  fs.writeFileSync(path.join(bin, "docker"), "#!/usr/bin/env node\n" + `
const [operation, ...args] = process.argv.slice(2)
const fs = require("node:fs")
const writer = ${JSON.stringify(writer)}
const renamed = fs.existsSync(${JSON.stringify(controllerRename)})
if (operation === "inspect") {
  if (args.at(-1) === ${JSON.stringify(dockerName("broken"))}) process.exit(1)
  if (renamed && args.at(-1) === ${JSON.stringify(dockerName(name))}) process.exit(1)
  if (writer?.name === args.at(-1) && fs.existsSync(${JSON.stringify(writerStopped)})) process.exit(1)
  if (writer && [writer.id, writer.name].includes(args.at(-1)) && fs.existsSync(${JSON.stringify(writerRemoved)})) process.exit(1)
  const response = writer && [writer.id, writer.name].includes(args.at(-1))
    ? fs.existsSync(${JSON.stringify(writerRecovery)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(writerRecovery)}, "utf8"))
      : fs.existsSync(${JSON.stringify(writerStopped)}) ? writer.afterStop : writer.beforeStop
    : renamed ? JSON.parse(fs.readFileSync(${JSON.stringify(controllerRename)}, "utf8"))
      : fs.existsSync(${JSON.stringify(stopped)}) ? ${JSON.stringify(afterStop)} : ${JSON.stringify(inspect)}
  if (response.output) process.stdout.write(response.output)
  if (response.error) process.stderr.write(response.error)
  process.exitCode = response.status
} else if (operation === "ps") {
  const filter = args[args.indexOf("--filter") + 1]
  const owner = filter?.split("=").at(-1)
  const matchingWriterLabel = filter?.startsWith("label=org.harness.autopilot.profile=") && args.includes("--no-trunc")
  if (writer?.lock && filter === "id=" + writer.id && fs.existsSync(${JSON.stringify(writerRemoved)})) process.exit(0)
  if (!matchingWriterLabel && args.join(" ") !== ${JSON.stringify(`--all --filter name=^/?${dockerName(name)}$ --quiet`)}) process.exit(99)
  const writerVisible = writer && !fs.existsSync(${JSON.stringify(writerHidden)}) && !fs.existsSync(${JSON.stringify(writerRemoved)})
  const response = matchingWriterLabel
    ? owner === ${JSON.stringify(dockerName(name))} && writerVisible ? writer.list : { status: 0 }
    : renamed ? { status: 0 } : ${JSON.stringify(list)}
  if (response.output) process.stdout.write(response.output)
  process.exitCode = response.status
} else if (operation === "stop") {
  fs.writeFileSync(writer && args[0] === writer.id ? ${JSON.stringify(writerStopped)} : ${JSON.stringify(stopped)}, args[0])
} else if (operation === "rm" && writer?.lock) {
  const { spawnSync } = require("node:child_process")
  const lock = require("node:path").join(${JSON.stringify(profiles)}, writer.lock)
  if (args.length !== 1 || args[0] !== writer.id || spawnSync("flock", ["-n", "-E", "75", lock, "true"]).status !== 75) process.exit(99)
  fs.writeFileSync(${JSON.stringify(writerRemoved)}, args[0])
} else if (operation === "compose") {
  fs.writeFileSync(${JSON.stringify(composed)}, JSON.stringify(args))
} else {
  process.exitCode = 99
}
`, { mode: 0o700 })
  const runNode = (nodeArgs, args) => spawnSync(process.execPath, [...nodeArgs, cli, ...args], {
    env: { ...process.env, HOME: home, PATH: bin + ":" + process.env.PATH },
    encoding: "utf8",
    timeout: 5000
  })
  const run = (...args) => runNode([], args)
  return { name, profiles, run, runNode, stopped, controllerRename, writerStopped, writerRemoved, writerRecovery, writerHidden, composed }
}

function enableProfile({ name, profiles }, dockerImage) {
  const remote = "git@gitlab.test:team/acceptance.git"
  fs.writeFileSync(path.join(profiles, name + ".json"), JSON.stringify({
    enabled: true, remote, baseBranch: "main", branchPrefix: "feature", dockerImage
  }))
  fs.writeFileSync(path.join(profiles, name + ".env"), [
    "GITLAB_TOKEN=fixture",
    "GANTUS_GIT_REMOTE=" + remote,
    "GANTUS_BASE_URL=https://gantus.test",
    "GANTUS_TEAM_ID=team",
    "GANTUS_USER_ID=42",
    "GANTUS_SESSION_COOKIE=session=fixture",
    "GANTUS_REVIEW_COLUMN_ID=review",
    "GANTUS_REVIEW_FROM_COLUMN_IDS=work"
  ].join("\n"), { mode: 0o600 })
}

test("Docker inspect failures cannot be reported as successful stop, status or sessions", t => {
  const { name, run, stopped } = fixture(t, { status: 1, error: "Error: connection lost" })

  const stop = run("stop", name)
  assert.equal(stop.status, 1)
  assert.match(stop.stderr, /inspect/)
  assert.equal(fs.existsSync(stopped), false)
  for (const operation of ["status", "sessions"]) {
    const result = run(operation, name, "--json")
    assert.equal(result.status, 1)
    const [row] = JSON.parse(result.stdout)
    assert.match(row.error, /inspect/)
  }
})

test("a successful empty container list confirms absence regardless of the inspect message", t => {
  const { name, run, stopped } = fixture(t, { status: 1, error: "Контейнер не найден" }, { status: 0 })

  assert.equal(run("stop", name).status, 0)
  assert.equal(fs.existsSync(stopped), false)
  const result = run("status", name, "--json")
  assert.equal(result.status, 0)
  const [row] = JSON.parse(result.stdout)
  assert.equal(row.service.ActiveState, "not-created")
  assert.equal(row.error, null)
})

test("an inspect message saying not found does not override a matching container", t => {
  const { name, run, stopped } = fixture(t, {
    status: 1,
    error: `Error: No such object: ${dockerName("acceptance")}\n`
  }, { status: 0, output: "38bc1c658239\n" })

  const result = run("stop", name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /inspect/)
  assert.equal(fs.existsSync(stopped), false)
})

test("a malformed Docker inspect response never confirms a stop", t => {
  const { name, run, stopped } = fixture(t, { status: 0, output: "not a Docker state\n" })

  const result = run("stop", name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /inspect/)
  assert.equal(fs.existsSync(stopped), false)
})

test("stop targets the running container without loading profile credentials", t => {
  const { name, run, stopped } = fixture(t, inspectState("running"), undefined, inspectState("exited"))

  assert.equal(run("stop", name).status, 0)
  assert.equal(fs.readFileSync(stopped, "utf8"), containerId)
})

test("a successful stop command cannot confirm that the container stopped", t => {
  const { name, run, stopped } = fixture(t, inspectState("running"))
  const result = run("stop", name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /stop.*not confirmed/i)
  assert.equal(fs.existsSync(stopped), true)
})

test("a stopped replacement cannot confirm the original container stopped", t => {
  const { name, run } = fixture(t, inspectState("running"), undefined, inspectState("exited", "2".repeat(64)))

  const result = run("stop", name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /stop.*not confirmed/i)
})

test("restart validates Docker settings before attempting to stop the running container", t => {
  const setup = fixture(t, inspectState("running"), undefined, inspectState("exited"))
  enableProfile(setup, "invalid image")

  const result = setup.run("restart", setup.name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Configure dockerImage/)
  assert.equal(fs.existsSync(setup.stopped), false)
  assert.equal(fs.existsSync(setup.composed), false)
})

test("restart recreates only after observing the original container stopped", t => {
  const setup = fixture(t, inspectState("running"), undefined, inspectState("exited"))
  enableProfile(setup, "harness:fixture")

  const result = setup.run("restart", setup.name)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(fs.readFileSync(setup.stopped, "utf8"), containerId)
  assert.deepEqual(JSON.parse(fs.readFileSync(setup.composed, "utf8")).slice(-4), ["up", "-d", "--no-build", "--force-recreate"])
})

test("restart cannot recreate a profile when stop is unconfirmed", t => {
  const setup = fixture(t, inspectState("running"))
  enableProfile(setup, "harness:fixture")

  const result = setup.run("restart", setup.name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /stop.*not confirmed/i)
  assert.equal(fs.existsSync(setup.composed), false)
})

test("stop --all reports one failed profile and still stops the other", t => {
  const setup = fixture(t, inspectState("running"), undefined, inspectState("exited"))
  fs.renameSync(path.join(setup.profiles, setup.name + ".json"), path.join(setup.profiles, "second.json"))
  fs.writeFileSync(path.join(setup.profiles, "broken.json"), "{invalid")

  const result = setup.run("stop", "--all")
  assert.equal(result.status, 1)
  assert.match(result.stderr, /broken: Docker inspect failed/)
  assert.equal(fs.readFileSync(setup.stopped, "utf8"), containerId)
})

test("a concurrent lifecycle operation prevents both stop and restart from touching Docker", async t => {
  const setup = fixture(t, inspectState("running"), undefined, inspectState("exited"))
  enableProfile(setup, "harness:fixture")
  const locks = path.join(setup.profiles, "locks")
  fs.mkdirSync(locks, { mode: 0o700 })
  const lock = path.join(locks, "lifecycle-" + dockerName(setup.name) + ".lock")
  fs.closeSync(fs.openSync(lock, "wx", 0o600))
  const holder = spawn("flock", ["-n", lock, process.execPath, "-e",
    'process.stdout.write("held"); process.stdin.resume()'], { stdio: ["pipe", "pipe", "inherit"] })
  const closed = once(holder, "close")
  t.after(async () => { holder.stdin.end(); await closed })
  await once(holder.stdout, "data")

  for (const operation of ["stop", "restart", "start"]) {
    const result = setup.run(operation, setup.name)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /lifecycle operation is active/)
  }
  assert.equal(fs.existsSync(setup.stopped), false)
  assert.equal(fs.existsSync(setup.composed), false)

  holder.stdin.end()
  assert.deepEqual(await closed, [0, null])
  assert.equal(setup.run("stop", setup.name).status, 0)
  assert.equal(fs.readFileSync(setup.stopped, "utf8"), containerId)
})

const writerId = "a".repeat(64)
const writerTurn = "00000000-0000-4000-8000-000000000000"
function writerStates(before, after, { policy = "no", owner = dockerName("acceptance"), renamed = false } = {}) {
  const profile = dockerName("acceptance")
  const name = renamed ? "/renamed" : `/${profile}-writer-${writerTurn}`
  const inspect = status => ({ status: 0, output: `${writerId} ${name} ${policy} ${owner} ${JSON.stringify(statePayload(status))}\n` })
  return { id: writerId, list: { status: 0, output: writerId + "\n" }, beforeStop: inspect(before), afterStop: inspect(after) }
}

test("stop finds and confirms an isolated writer even after the profile controller is gone", t => {
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, writerStates("running", "exited"))
  fs.writeFileSync(path.join(setup.profiles, setup.name + ".json"), "{broken")

  const result = setup.run("stop", setup.name)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(fs.readFileSync(setup.writerStopped, "utf8"), writerId)
  assert.equal(fs.existsSync(setup.stopped), false)
})

test("stop still stops a known writer when controller inspection is inconclusive", t => {
  const setup = fixture(t, { status: 1 }, { status: 1 }, undefined, writerStates("running", "exited"))

  const result = setup.run("stop", setup.name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Docker inspect failed/)
  assert.equal(fs.readFileSync(setup.writerStopped, "utf8"), writerId)
  assert.equal(fs.existsSync(setup.stopped), false)
})

test("restart reports both controller and writer failure without recreating the profile", t => {
  const setup = fixture(t, inspectState("running"), undefined, inspectState("running"), writerStates("running", "running"))
  enableProfile(setup, "harness:fixture")

  const result = setup.run("restart", setup.name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Docker stop not confirmed/)
  assert.match(result.stderr, /Docker writer stop not confirmed/)
  assert.equal(fs.readFileSync(setup.writerStopped, "utf8"), writerId)
  assert.equal(fs.existsSync(setup.composed), false)
})

test("restart cannot recreate while a writer is still running after stop", t => {
  const setup = fixture(t, inspectState("running"), undefined, inspectState("exited"), writerStates("running", "running"))
  enableProfile(setup, "harness:fixture")

  const result = setup.run("restart", setup.name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /writer stop not confirmed/i)
  assert.equal(fs.readFileSync(setup.writerStopped, "utf8"), writerId)
  assert.equal(fs.existsSync(setup.composed), false)
})

test("stop rejects a mismatched writer identity without stopping it", t => {
  const writer = writerStates("running", "exited", { owner: dockerName("unrelated") })
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, writer)

  const result = setup.run("stop", setup.name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /writer identity/i)
  assert.equal(fs.existsSync(setup.writerStopped), false)
})

test("a renamed writer cannot silently disappear from a profile stop", t => {
  const writer = writerStates("running", "exited", { renamed: true })
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, writer)

  const result = setup.run("stop", setup.name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /writer identity/i)
  assert.equal(fs.existsSync(setup.writerStopped), false)
})

test("a writer still in created state cannot confirm a profile stop", t => {
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, writerStates("created", "created"))

  const result = setup.run("stop", setup.name)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /writer stop not confirmed/i)
})

test("a new CLI process keeps an unconfirmed writer fenced even if the list omits it", t => {
  const writer = writerStates("running", "exited")
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, {
    ...writer, afterStop: { status: 1 }
  })
  enableProfile(setup, "harness:fixture")

  assert.equal(setup.run("stop", setup.name).status, 1)
  assert.equal(fs.readFileSync(setup.writerStopped, "utf8"), writerId)
  fs.writeFileSync(setup.writerHidden, "")
  for (const operation of ["stop", "restart", "start"]) {
    const result = setup.run(operation, setup.name)
    assert.equal(result.status, 1, operation)
    assert.match(result.stderr, /Docker writer (inspect failed|stop not confirmed)/)
    assert.equal(fs.existsSync(setup.composed), false)
  }

  const replacement = { ...writer.afterStop, output: writer.afterStop.output.replace(writerId, "b".repeat(64)) }
  fs.writeFileSync(setup.writerRecovery, JSON.stringify(replacement))
  const unconfirmed = setup.run("stop", setup.name)
  assert.equal(unconfirmed.status, 1)
  assert.match(unconfirmed.stderr, /Invalid Docker writer identity/)

  fs.writeFileSync(setup.writerRecovery, JSON.stringify(writer.afterStop))
  const stopped = setup.run("stop", setup.name)
  assert.equal(stopped.status, 0, stopped.stderr)
  assert.equal(setup.run("start", setup.name).status, 0)
  assert.equal(fs.existsSync(setup.composed), true)
})

test("an uninspectable listed writer remains known on the next stop", t => {
  const writer = writerStates("running", "exited")
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, { ...writer, beforeStop: { status: 1 } })

  const first = setup.run("stop", setup.name)
  assert.equal(first.status, 1)
  assert.match(first.stderr, /Docker writer inspect failed/)
  fs.writeFileSync(setup.writerHidden, "")

  const second = setup.run("stop", setup.name)
  assert.equal(second.status, 1)
  assert.match(second.stderr, /Docker writer inspect failed/)
  assert.equal(fs.existsSync(setup.writerStopped), false)
})

test("start requires a successful stop retry after an inconclusive writer list", t => {
  const writer = writerStates("running", "exited")
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, { ...writer, list: { status: 1 } })
  enableProfile(setup, "harness:fixture")

  const stopped = setup.run("stop", setup.name)
  assert.equal(stopped.status, 1)
  assert.match(stopped.stderr, /Docker writer list failed/)
  const blocked = setup.run("start", setup.name)
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /stop not confirmed/)
  assert.equal(fs.existsSync(setup.composed), false)

  fs.writeFileSync(setup.writerHidden, "")
  assert.equal(setup.run("stop", setup.name).status, 0)
  assert.equal(setup.run("start", setup.name).status, 0)
  assert.equal(fs.existsSync(setup.composed), true)
})

test("start requires a successful stop retry after an inconclusive controller stop", t => {
  const setup = fixture(t, inspectState("running"), undefined, inspectState("running"))
  enableProfile(setup, "harness:fixture")

  const stopped = setup.run("stop", setup.name)
  assert.equal(stopped.status, 1)
  assert.match(stopped.stderr, /Docker stop not confirmed/)
  const blocked = setup.run("start", setup.name)
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /stop not confirmed/)
  assert.equal(fs.existsSync(setup.composed), false)
})

test("a controller renamed after an inconclusive stop still requires confirmation by ID", t => {
  const running = inspectState("running")
  const setup = fixture(t, running, undefined, running)
  enableProfile(setup, "harness:fixture")

  assert.equal(setup.run("stop", setup.name).status, 1)
  fs.writeFileSync(setup.controllerRename, JSON.stringify(running))
  const retried = setup.run("stop", setup.name)
  assert.equal(retried.status, 1)
  assert.match(retried.stderr, /Docker stop not confirmed/)
  assert.equal(setup.run("start", setup.name).status, 1)
  assert.equal(fs.existsSync(setup.composed), false)

  fs.writeFileSync(setup.controllerRename, JSON.stringify(inspectState("exited")))
  assert.equal(setup.run("stop", setup.name).status, 0)
  assert.equal(setup.run("start", setup.name).status, 0)
})

for (const status of [0, 1]) {
  test(`a malformed writer list with exit ${status} still fences each valid ID it disclosed`, t => {
    const writer = writerStates("running", "exited")
    const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, {
      ...writer, list: { status, output: `${writerId}\ntruncated\n` }, beforeStop: { status: 1 }
    })

    const stopped = setup.run("stop", setup.name)
    assert.equal(stopped.status, 1)
    assert.match(stopped.stderr, status === 0 ? /Invalid Docker writer list/ : /Docker writer list failed/)
    fs.writeFileSync(setup.writerHidden, "")
    const retried = setup.run("stop", setup.name)
    assert.equal(retried.status, 1)
    assert.match(retried.stderr, /Docker writer inspect failed/)
  })
}

test("an interrupted writer create cannot be treated as absence on another CLI invocation", t => {
  const profile = dockerName("acceptance"), jobId = "fixture-card", cycle = 2
  const name = `${profile}-writer-${writerTurn}`
  const inspect = (id, status, StartedAt = "2026-12-12T00:00:00.123456789Z") => ({
    status: 0, output: `${writerId} /${name} no ${profile} ${hash(id)} ${cycle} ${JSON.stringify({ ...statePayload(status), StartedAt })}\n`
  })
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, {
    id: writerId, name, beforeStop: { status: 1 }, list: { status: 0 }
  })
  enableProfile(setup, "harness:fixture")
  const locks = path.join(setup.profiles, "locks")
  fs.mkdirSync(locks, { mode: 0o700 })
  const record = path.join(locks, `writer-launch-${profile}-${writerTurn}`)
  fs.writeFileSync(record, JSON.stringify({ version: 1, id: jobId, cycle, turn: writerTurn, containerId: null, stopped: false }), { mode: 0o600 })

  for (const operation of ["start", "stop", "restart"]) {
    const result = setup.run(operation, setup.name)
    assert.equal(result.status, 1, operation)
    assert.match(result.stderr, /Docker writer (inspect failed|launch not settled)/)
    assert.equal(fs.existsSync(setup.composed), false)
  }

  fs.writeFileSync(setup.writerRecovery, JSON.stringify(inspect("other-card", "exited")))
  const mismatched = setup.run("stop", setup.name)
  assert.equal(mismatched.status, 1)
  assert.match(mismatched.stderr, /Invalid Docker writer identity/)
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).containerId, null)

  fs.writeFileSync(setup.writerRecovery, JSON.stringify(inspect(jobId, "created", "0001-01-01T00:00:00Z")))
  const created = setup.run("stop", setup.name)
  assert.equal(created.status, 1)
  assert.equal(fs.readFileSync(setup.writerStopped, "utf8"), writerId)
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).containerId, writerId)
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).stopped, false)

  const replacement = inspect(jobId, "exited")
  replacement.output = replacement.output.replace(writerId, "b".repeat(64))
  fs.writeFileSync(setup.writerRecovery, JSON.stringify(replacement))
  const replaced = setup.run("stop", setup.name)
  assert.equal(replaced.status, 1)
  assert.match(replaced.stderr, /Invalid Docker writer identity/)
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).stopped, false)

  fs.writeFileSync(setup.writerRecovery, JSON.stringify(inspect(jobId, "exited", "0001-01-01T00:00:00Z")))
  const neverStarted = setup.run("stop", setup.name)
  assert.equal(neverStarted.status, 1)
  assert.match(neverStarted.stderr, /Docker writer stop not confirmed/)
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).stopped, false)

  fs.writeFileSync(setup.writerRecovery, JSON.stringify(inspect(jobId, "exited")))
  const stopped = setup.run("stop", setup.name)
  assert.equal(stopped.status, 0, stopped.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")), {
    version: 1, id: jobId, cycle, turn: writerTurn, containerId: writerId, stopped: true
  })
  assert.equal(setup.run("start", setup.name).status, 0)
})

test("stop can settle a listed writer proven created when start was never armed", t => {
  const profile = dockerName("acceptance"), id = "fixture-card", cycle = 2
  const name = `${profile}-writer-${writerTurn}`
  const state = { ...statePayload("created"), StartedAt: "0001-01-01T00:00:00Z" }
  const created = { status: 0, output: `${writerId} /${name} no ${profile} ${hash(id)} ${cycle} ${JSON.stringify(state)}\n` }
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, {
    id: writerId, name, beforeStop: created, afterStop: created, list: { status: 0, output: writerId }
  })
  const locks = path.join(setup.profiles, "locks")
  fs.mkdirSync(locks, { mode: 0o700 })
  const record = path.join(locks, `writer-launch-${profile}-${writerTurn}`)
  fs.writeFileSync(record, JSON.stringify({
    version: 1, id, cycle, turn: writerTurn, containerId: writerId, startRequested: false, stopped: false
  }), { mode: 0o600 })

  for (let attempt = 0; attempt < 2; attempt++) {
    const stopped = setup.run("stop", setup.name)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).stopped, true)
    assert.equal(fs.existsSync(setup.writerStopped), false)
  }
})

test("profile stop retires an armed created writer through the bound execution lock", t => {
  const profile = dockerName("acceptance"), id = "fixture-card", cycle = 2
  const name = `${profile}-writer-${writerTurn}`
  const project = hash("fixture-project")
  const containerRoot = "/home/autopilot/.local/state/harness/autopilot/" + project
  const created = { ...statePayload("created"), StartedAt: "0001-01-01T00:00:00Z" }
  const beforeStop = { status: 0, output: `${writerId} /${name} no ${profile} ${hash(id)} ${cycle} ${JSON.stringify(created)}\n` }
  const jobPath = path.join("containers", "acceptance", "home", containerRoot.slice("/home/autopilot/".length), "jobs", hash(id))
  const writer = { id: writerId, name, beforeStop, list: { status: 0, output: writerId }, lock: path.join(jobPath, "cycle-" + cycle, "execution.lock") }
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, writer)
  const job = path.join(setup.profiles, jobPath)
  const cycleDir = path.join(job, "cycle-" + cycle)
  fs.mkdirSync(cycleDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(job, 0o700)
  const binding = { version: 1, id, cycle, turn: writerTurn }
  fs.writeFileSync(path.join(job, "execution.json"), JSON.stringify({ ...binding, root: containerRoot, backend: "docker", phase: "build" }), { mode: 0o600 })
  const lock = path.join(cycleDir, "execution.lock")
  fs.writeFileSync(lock, "", { mode: 0o600 })
  const locks = path.join(setup.profiles, "locks")
  fs.mkdirSync(locks, { mode: 0o700 })
  const record = path.join(locks, `writer-launch-${profile}-${writerTurn}`)
  fs.writeFileSync(record, JSON.stringify({ ...binding, containerId: writerId, startRequested: true, stopped: false }), { mode: 0o600 })

  const stopped = setup.run("stop", setup.name)

  assert.equal(stopped.status, 0, stopped.stderr)
  assert.equal(fs.readFileSync(setup.writerRemoved, "utf8"), writerId)
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).retirement, "unstarted")
  assert.equal(setup.run("stop", setup.name).status, 0)
})

test("retry does not stop a writer until its recovered record is durable", t => {
  const setup = fixture(t, { status: 1 }, { status: 0 }, undefined, writerStates("running", "exited"))
  const preload = path.join(setup.profiles, "fail-directory-sync.mjs")
  fs.writeFileSync(preload, `
import fs from "node:fs"
const sync = fs.fsyncSync
fs.fsyncSync = fd => {
  if (fs.fstatSync(fd).isDirectory() &&
      fs.readdirSync("/proc/self/fd/" + fd).some(name => name.startsWith("writer-stop-")))
    throw new Error("fixture directory sync failed")
  return sync(fd)
}
`)

  for (const attempt of ["initial", "retry"]) {
    const result = setup.runNode(["--import", preload], ["stop", setup.name])
    assert.equal(result.status, 1, attempt)
    assert.match(result.stderr, /fixture directory sync failed/)
    assert.equal(fs.existsSync(setup.writerStopped), false, attempt)
  }

  const stopped = setup.run("stop", setup.name)
  assert.equal(stopped.status, 0, stopped.stderr)
  assert.equal(fs.readFileSync(setup.writerStopped, "utf8"), writerId)
})
