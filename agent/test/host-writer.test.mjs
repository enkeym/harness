import assert from "node:assert/strict"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import test from "node:test"
import { hash } from "../state.mjs"
import { dockerName, writerLaunchJournal } from "../docker.mjs"
import { writerLogs, writerRequest, serveWriter } from "../host-writer.mjs"
import { contactWriter } from "../writer-client.mjs"

const name = "host-writer-fixture"
const id = "job-fixture"
const cycle = 1
const turn = "00000000-0000-4000-8000-000000000001"
const project = "c".repeat(64)
const writerId = "a".repeat(64)
const controllerId = "b".repeat(64)
const profile = dockerName(name)
const writerName = `${profile}-writer-${turn}`
const startedAt = "2026-12-13T10:00:00Z"
const resultOf = value => {
  const { log, ...rest } = value
  return rest
}

function waitLocked(file) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = spawnSync("flock", ["-n", file, "true"])
    if (result.status === 1) return
    spawnSync("sleep", ["0.02"])
  }
  throw new Error("fixture lock was not acquired")
}

function fixture(t, { held = true, startMarks = true, args = ["run", "--standalone", "--auto", "--format", "json", "--agent", "build", "prompt"], envText = "OPENAI_API_KEY=sk-secret\nPATH=/usr/bin:/bin\n" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-host-writer-"))
  const home = path.join(root, "containers", name, "home")
  const stateRoot = path.join(home, ".local", "state", "harness", "autopilot", project)
  const job = path.join(stateRoot, "jobs", hash(id))
  const cycleDir = path.join(job, "cycle-" + cycle)
  const checkout = path.join(job, "repo")
  fs.mkdirSync(cycleDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(checkout, { mode: 0o700 })
  for (const directory of [home, path.join(home, ".local"), path.join(home, ".local", "state"), path.join(home, ".local", "state", "harness"), path.join(home, ".local", "state", "harness", "autopilot"), stateRoot, path.join(stateRoot, "jobs"), job, cycleDir, checkout]) {
    fs.chmodSync(directory, 0o700)
  }
  const execution = path.join(job, "execution.json")
  fs.writeFileSync(execution, JSON.stringify({
    version: 1, id, cycle, turn, phase: "build", backend: "docker",
    root: "/home/autopilot/.local/state/harness/autopilot/" + project
  }), { mode: 0o600 })
  const jobLock = path.join(job, "job.lock")
  fs.writeFileSync(jobLock, "", { mode: 0o600 })
  fs.writeFileSync(path.join(job, "cycle-" + cycle, "execution.lock"), "", { mode: 0o600 })
  fs.writeFileSync(path.join(stateRoot, "service.lock"), "", { mode: 0o600 })
  fs.writeFileSync(path.join(cycleDir, "writer-request.json"), JSON.stringify({ version: 1, id, cycle, turn, args }), { mode: 0o600 })
  const envFile = path.join(root, name + ".writer.env")
  fs.writeFileSync(envFile, envText, { mode: 0o600 })
  const locks = path.join(root, "locks")
  fs.mkdirSync(locks, { mode: 0o700 })
  const boardLock = path.join(locks, "board.lock")
  const repositoryLock = path.join(locks, "repository.lock")
  fs.writeFileSync(boardLock, "", { mode: 0o600 })
  fs.writeFileSync(repositoryLock, "", { mode: 0o600 })
  const invocations = path.join(root, "invocations")
  const createdArgs = path.join(root, "created-args.json")
  const started = path.join(root, "started")
  const stopped = path.join(root, "stopped")
  const removed = path.join(root, "removed")
  fs.writeFileSync(path.join(root, "docker"), `#!${process.execPath}
const fs = require("node:fs")
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const [operation, ...args] = process.argv.slice(2)
const log = ${JSON.stringify(invocations)}
fs.appendFileSync(log, operation + "\\n")
const started = fs.existsSync(${JSON.stringify(started)})
const stopped = fs.existsSync(${JSON.stringify(stopped)})
const observedStart = started ? ${JSON.stringify(startedAt)} : "0001-01-01T00:00:00Z"
const state = stopped
  ? { Status: "exited", Running: false, Restarting: false, Pid: 0, ExitCode: 0, StartedAt: observedStart }
  : started
    ? { Status: "running", Running: true, Restarting: false, Pid: 321, StartedAt: observedStart }
    : { Status: "created", Running: false, Restarting: false, Pid: 0, StartedAt: observedStart }
const controller = { Status: "running", Running: true, Restarting: false, Pid: 111, StartedAt: ${JSON.stringify(startedAt)} }
if (["create", "start", "stop", "rm"].includes(operation)) {
  fs.fstatSync(3)
  const result = spawnSync("flock", ["-n", "-E", "75", ${JSON.stringify(path.join(locks, "lifecycle-" + profile + ".lock"))}, "true"])
  assert.equal(result.status, 75, "writer lifecycle lock is not held")
}
if (operation === "inspect") {
  const target = args.at(-1)
  if (fs.existsSync(${JSON.stringify(removed)}) && [${JSON.stringify(writerId)}, ${JSON.stringify(writerName)}].includes(target)) process.exit(1)
  const observedId = fs.existsSync(${JSON.stringify(path.join(root, "wrong-id"))}) ? "f".repeat(64) : ${JSON.stringify(writerId)}
  const line = target === ${JSON.stringify(writerId)} || target === ${JSON.stringify(writerName)}
    ? observedId + " /" + ${JSON.stringify(writerName)} + " no " + ${JSON.stringify(profile)} + " " + ${JSON.stringify(hash(id))} + " " + ${cycle} + " " + JSON.stringify(state)
    : ${JSON.stringify(controllerId)} + " 0 " + JSON.stringify(controller)
  console.log(line)
} else if (operation === "create") {
  fs.writeFileSync(${JSON.stringify(createdArgs)}, JSON.stringify(args))
  console.log(${JSON.stringify(writerId)})
} else if (operation === "start") {
  ${startMarks ? `fs.writeFileSync(${JSON.stringify(started)}, "")` : ""}
} else if (operation === "stop") {
  fs.writeFileSync(${JSON.stringify(stopped)}, "")
} else if (operation === "rm") {
  assert.deepEqual(args, [${JSON.stringify(writerId)}])
  const lock = ${JSON.stringify(path.join(cycleDir, "execution.lock"))}
  assert.equal(spawnSync("flock", ["-n", "-E", "75", lock, "true"]).status, 75)
  if (fs.existsSync(${JSON.stringify(path.join(root, "fail-rm"))})) process.exit(1)
  fs.writeFileSync(${JSON.stringify(removed)}, "")
} else if (operation === "ps") {
  if (fs.existsSync(${JSON.stringify(path.join(root, "fail-list"))})) process.exit(1)
  if (!fs.existsSync(${JSON.stringify(removed)})) console.log(${JSON.stringify(writerId)})
} else if (operation === "logs") {
  assert.equal(args.at(-1), ${JSON.stringify(writerId)})
  const file = ${JSON.stringify(path.join(root, "writer-events"))}
  if (fs.existsSync(file)) {
    const lifecycle = ${JSON.stringify(path.join(locks, "lifecycle-" + profile + ".lock"))}
    assert.equal(spawnSync("flock", ["-n", lifecycle, "true"]).status, 0)
    const lines = fs.readFileSync(file, "utf8").split("\\n")
    process.stdout.write((args[0] === "--tail" ? lines.slice(-Number(args[1]) - 1) : lines).join("\\n"))
  } else {
    console.log("writer stdout")
    console.error("writer stderr")
  }
} else {
  process.exitCode = 99
}
`, { mode: 0o700 })
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}` }
  const writerDirectory = path.join(root, "writers", profile)
  fs.mkdirSync(writerDirectory, { recursive: true, mode: 0o700 })
  fs.chmodSync(path.join(root, "writers"), 0o700)
  const settings = {
    home, image: "fixture:writer", container: profile, containerHome: "/home/autopilot", boardLock, repositoryLock,
    taskKeyPrefix: "STR", uid: process.getuid(), gid: process.getgid(), backend: "docker", writerDirectory,
    writerCpus: 2, writerMemory: 1024 * 1024 * 1024
  }
  const holder = held ? spawn("flock", ["-x", jobLock, "sleep", "30"], { stdio: "ignore" }) : null
  if (held) waitLocked(jobLock)
  t.after(() => {
    if (holder) holder.kill("SIGKILL")
    fs.rmSync(root, { recursive: true, force: true })
  })
  const request = (operation = "launch", patch = {}) => ({ operation, id, cycle, turn, ...patch })
  const run = (operation, patch) => writerRequest(name, settings, request(operation, patch), { root, env })
  const commands = () => fs.existsSync(invocations) ? fs.readFileSync(invocations, "utf8").trim().split("\n").filter(Boolean) : []
  return { root, home, stateRoot, job, cycleDir, checkout, envFile, settings, env, holder, createdArgs, request, run, commands }
}

test("launch mounts only task state and starts the immutable writer entry", t => {
  const setup = fixture(t)
  setup.settings.defaultModel = "fixture/worker"
  const result = setup.run("launch")
  assert.deepEqual(result, { containerId: writerId, stopped: false, code: null, started: true })
  const args = JSON.parse(fs.readFileSync(setup.createdArgs, "utf8"))
  assert.ok(args.includes("--read-only"))
  assert.equal(args[args.indexOf("--network") + 1], setup.settings.container + "_default")
  assert.ok(args.includes("--cap-drop") && args.includes("ALL"))
  assert.ok(args.includes("--security-opt") && args.includes("no-new-privileges:true"))
  assert.equal(args[args.indexOf("--cpus") + 1], String(setup.settings.writerCpus))
  assert.equal(args[args.indexOf("--memory") + 1], String(setup.settings.writerMemory))
  assert.deepEqual(args.slice(args.indexOf("--entrypoint"), args.indexOf("--entrypoint") + 2), ["--entrypoint", "/bin/bash"])
  assert.deepEqual(args.slice(args.indexOf("--workdir"), args.indexOf("--workdir") + 2), ["--workdir", "/home/autopilot/.local/state/harness/autopilot/" + project + "/jobs/" + hash(id) + "/repo"])
  assert.equal(args[args.indexOf("--env-file") + 1], setup.envFile)
  assert.ok(args.includes("OPENCODE_DEFAULT_MODEL=fixture/worker"))
  assert.ok(args.includes("fixture:writer"))
  assert.equal(args[args.indexOf("fixture:writer") + 1], "/opt/harness/agent/docker/writer-entrypoint.sh")
  assert.ok(args.includes("HARNESS_AUTOPILOT_ISOLATED_ENV=1"))
  assert.ok(args.includes("GANTUS_TASK_KEY_PREFIX=STR"))
  assert.ok(args.includes("HOME=/home/autopilot/.local/state/harness/autopilot/" + project + "/jobs/" + hash(id) + "/writer-home"))
  const mounts = args.filter((value, index) => args[index - 1] === "--mount")
  assert.ok(mounts.some(value => value.includes("src=" + setup.checkout) && value.endsWith("/repo")))
  assert.ok(mounts.some(value => value.includes("/cycle-" + cycle + "/writer-output") && value.includes(",dst=/home/autopilot/")))
  assert.ok(mounts.some(value => value.includes("execution.lock,readonly")))
  assert.ok(mounts.some(value => value.endsWith("/service.lock,readonly")))
  assert.ok(mounts.every(value => !value.includes("/run/autopilot/locks/")))
  assert.equal(args.join("\n").includes("sk-secret"), false)
  assert.deepEqual(setup.commands().filter(command => command !== "inspect"), ["create", "start"])
})

test("launch preserves the writer's explicit default model setting", t => {
  const setup = fixture(t)
  setup.settings.defaultModel = "fixture/worker"
  fs.appendFileSync(setup.envFile, "\nOPENCODE_DEFAULT_MODEL=\n")
  setup.run("launch")

  const args = JSON.parse(fs.readFileSync(setup.createdArgs, "utf8"))
  assert.equal(args.some(arg => arg.startsWith("OPENCODE_DEFAULT_MODEL=")), false)
  assert.equal(args[args.indexOf("--env-file") + 1], setup.envFile)
})

test("launch rejects an invalid default model before creating a writer", t => {
  const setting = fixture(t)
  setting.settings.defaultModel = "fixture/bad model"
  assert.throws(() => setting.run("launch"), /Invalid writer model/)
  assert.deepEqual(setting.commands().filter(command => command === "create"), [])

  const env = fixture(t, { envText: "OPENAI_API_KEY=sk-secret\nOPENCODE_DEFAULT_MODEL=fixture/bad model\n" })
  assert.throws(() => env.run("launch"), /Invalid OPENCODE_DEFAULT_MODEL/)
  assert.deepEqual(env.commands().filter(command => command === "create"), [])
})

test("launch fails closed without a held job lock", t => {
  const setup = fixture(t, { held: false })
  assert.throws(() => setup.run("launch"), /job.lock is not held/)
  assert.deepEqual(setup.commands().filter(command => command === "create"), [])
})

test("launch rejects a changed execution, loose arguments or company credentials", t => {
  const changed = fixture(t)
  fs.writeFileSync(path.join(changed.job, "execution.json"), JSON.stringify({
    version: 1, id, cycle, turn: "00000000-0000-4000-8000-000000000002", phase: "build",
    root: "/home/autopilot/.local/state/harness/autopilot/" + project
  }), { mode: 0o600 })
  assert.throws(() => changed.run("launch"), /Execution identity changed/)

  const native = fixture(t)
  const executionFile = path.join(native.job, "execution.json")
  const execution = JSON.parse(fs.readFileSync(executionFile, "utf8"))
  delete execution.backend
  fs.writeFileSync(executionFile, JSON.stringify(execution))
  assert.throws(() => native.run("launch"), /Legacy native execution/)

  const loose = fixture(t, { args: ["run", "--standalone", "--auto", "--format", "json", "--config", "/tmp/x", "prompt"] })
  assert.throws(() => loose.run("launch"), /Unsupported writer argument/)

  const secrets = fixture(t, { envText: "GITLAB_TOKEN=secret\nOPENAI_API_KEY=sk-secret\n" })
  assert.throws(() => secrets.run("launch"), /only provider credentials/)
})

test("launch accepts writer MCP credentials from the private profile env file", t => {
  const setup = fixture(t, { envText: "OPENAI_API_KEY=fixture-key\nWRITER_MCP_DOCS_TOKEN=fixture-token\n" })
  assert.equal(setup.run("launch").containerId, writerId)
  const args = JSON.parse(fs.readFileSync(setup.createdArgs, "utf8"))
  assert.equal(args[args.indexOf("--env-file") + 1], setup.envFile)
  assert.ok(!args.some(arg => arg.includes("fixture-token")))
})

test("observe and stop confirm the exact container and durable journal", t => {
  const setup = fixture(t)
  setup.run("launch")
  assert.deepEqual(resultOf(setup.run("observe")), { containerId: writerId, stopped: false, code: null, started: true })
  assert.deepEqual(resultOf(setup.run("stop")), { containerId: writerId, stopped: true, code: 0, started: true })
  assert.equal(writerLaunchJournal(name, setup.root).records[0].stopped, true)
  assert.deepEqual(resultOf(setup.run("stop")), { containerId: writerId, stopped: true, code: 0, started: true })
  const logs = writerLogs(name, setup.settings, setup.request("observe"), { root: setup.root, env: setup.env })
  assert.equal(logs.containerId, writerId)
  assert.match(logs.logs, /writer stdout/)
  assert.match(logs.logs, /writer stderr/)
})

test("a natural exit is journaled under the lifecycle lock and frees the job", t => {
  const setup = fixture(t)
  setup.run("launch")
  fs.writeFileSync(path.join(setup.root, "stopped"), "")
  assert.deepEqual(resultOf(setup.run("observe")), { containerId: writerId, stopped: true, code: 0, started: true })
  assert.equal(writerLaunchJournal(name, setup.root).records[0].stopped, true)
  const next = "00000000-0000-4000-8000-000000000003"
  assert.doesNotThrow(() => writerLaunchJournal(name, setup.root).reserve({ id, cycle, turn: next }))
})

test("an unbound launch is recovered by its immutable name and labels", t => {
  const setup = fixture(t)
  writerLaunchJournal(name, setup.root).reserve({ id, cycle, turn })
  assert.deepEqual(resultOf(setup.run("observe")), { containerId: writerId, stopped: true, code: null, started: false })
  const record = writerLaunchJournal(name, setup.root).records[0]
  assert.equal(record.containerId, writerId)
  assert.equal(record.stopped, true)
})

test("an unbound running launch is bound without settling the job", t => {
  const setup = fixture(t)
  fs.writeFileSync(path.join(setup.root, "started"), "")
  writerLaunchJournal(name, setup.root).reserve({ id, cycle, turn })
  assert.deepEqual(resultOf(setup.run("observe")), { containerId: writerId, stopped: false, code: null, started: true })
  const record = writerLaunchJournal(name, setup.root).records[0]
  assert.equal(record.containerId, writerId)
  assert.equal(record.stopped, false)
})

test("an armed launch stuck in created is retired by stop, not observe", t => {
  const setup = fixture(t, { startMarks: false })
  setup.run("launch")
  assert.deepEqual(resultOf(setup.run("observe")), { containerId: writerId, stopped: false, code: null, started: false })
  assert.equal(writerLaunchJournal(name, setup.root).records[0].stopped, false)
  assert.equal(setup.commands().includes("rm"), false)
  assert.deepEqual(resultOf(setup.run("stop")), { containerId: writerId, stopped: true, code: null, started: false })
  assert.deepEqual(resultOf(setup.run("stop")), { containerId: writerId, stopped: true, code: null, started: false })
  assert.equal(setup.commands().filter(cmd => cmd === "rm").length, 1)
})

test("stop without a reservation retires the turn before a late launch", t => {
  const setup = fixture(t)

  assert.deepEqual(resultOf(setup.run("stop")), { containerId: null, stopped: true, code: null, started: false })
  assert.throws(() => setup.run("launch"), /already recorded/)
  assert.equal(setup.commands().includes("create"), false)
})

test("a failed removal leaves the journal pending and an interrupted removal proves only absence", t => {
  const setup = fixture(t, { startMarks: false })
  setup.run("launch")
  fs.writeFileSync(path.join(setup.root, "fail-rm"), "")

  assert.throws(() => setup.run("stop"), /remov/i)
  assert.equal(writerLaunchJournal(name, setup.root).records[0].stopped, false)
  fs.writeFileSync(path.join(setup.root, "removed"), "")
  fs.writeFileSync(path.join(setup.root, "fail-list"), "")
  assert.throws(() => setup.run("stop"), /inspect failed/)
  assert.equal(writerLaunchJournal(name, setup.root).records[0].stopped, false)
  fs.unlinkSync(path.join(setup.root, "fail-list"))

  assert.deepEqual(resultOf(setup.run("stop")), { containerId: writerId, stopped: true, code: null, started: null })
})

test("retiring a created writer requires the recorded ID and the entrypoint lock", t => {
  const setup = fixture(t, { startMarks: false })
  setup.run("launch")
  fs.writeFileSync(path.join(setup.root, "wrong-id"), "")
  assert.throws(() => setup.run("stop"), /Invalid Docker writer identity/)
  fs.unlinkSync(path.join(setup.root, "wrong-id"))

  const lock = path.join(setup.cycleDir, "execution.lock")
  const holder = spawn("flock", ["--no-fork", lock, "sleep", "30"], { stdio: "ignore" })
  t.after(() => holder.kill())
  waitLocked(lock)
  assert.throws(() => setup.run("stop"), /execution lock is unavailable/)
  assert.equal(setup.commands().includes("rm"), false)
  assert.equal(writerLaunchJournal(name, setup.root).records[0].stopped, false)
})

test("preflight reports setup without exposing credential values", t => {
  const setup = fixture(t)
  const ping = request => writerRequest(name, setup.settings, request, { root: setup.root, env: setup.env })
  const result = ping({ operation: "ping" })
  assert.equal(result.profile, profile)
  assert.equal(result.image, "fixture:writer")
  assert.deepEqual(result.envKeys, ["OPENAI_API_KEY", "PATH"])
  assert.equal(result.private, true)
  assert.equal(result.guard, false)
  assert.equal(result.socketPath, path.join(setup.settings.writerDirectory, "socket"))
  assert.equal(JSON.stringify(result).includes("sk-secret"), false)
  assert.throws(() => ping({ operation: "ping", id }), /Ping accepts no job binding/)
})

test("the broker preserves early Build observations beyond the diagnostic tail", async t => {
  const setup = fixture(t)
  setup.run("launch")
  fs.writeFileSync(path.join(setup.root, "stopped"), "")
  const sessionID = "ses_progress"
  const repo = `/home/autopilot/.local/state/harness/autopilot/${project}/jobs/${hash(id)}/repo`
  const sessionFile = path.join(setup.cycleDir, "writer-output", "session.json")
  fs.writeFileSync(sessionFile, JSON.stringify({ sessionID, cycle, root: repo }), { mode: 0o600 })
  const event = (tool, output, input = {}, session = sessionID) => JSON.stringify({
    type: "tool_use", sessionID: session,
    part: { type: "tool", id: tool, sessionID: session, tool, state: { status: "completed", output, input } }
  })
  const read = file => `Read file ${repo}/${file}, lines 1-1\n1: source`
  const verify = (id, text, status, proofSession = sessionID) => event("context_cache",
    JSON.stringify([{ id, text, status, evidence: { sessionID: proofSession, kind: "command", outcome: "passed" } }]),
    { action: "verify", criterion: id })
  const tail = Array.from({ length: 250 }, () => "x".repeat(1024))
  fs.writeFileSync(path.join(setup.root, "writer-events"), [
    event("read", read("first.mjs")),
    event("read", read("first.mjs")),
    event("read", read("other.mjs"), {}, "ses_other"),
    verify("AC-01", "Revoked", "VERIFIED"),
    verify("AC-02", "Valid", "VERIFIED"),
    verify("AC-03", "Wrong receipt session", "VERIFIED", "ses_other"),
    "x".repeat(2 * 1024 * 1024) + event("read", read("oversized.mjs")),
    ...tail,
    verify("AC-01", "Revoked", "PENDING"),
    ""
  ].join("\n"))
  const broker = serveWriter(name, setup.settings, { root: setup.root, env: setup.env })
  t.after(() => broker.close())
  await broker.listening

  const response = await contactWriter(broker.socketPath, setup.request("observe"))

  assert.equal(response.containerId, writerId)
  assert.equal(response.stopped, true)
  assert.ok(response.log.length <= 131072)
  assert.ok(!response.log.includes("first.mjs"))
  assert.deepEqual(response.progress, {
    sessionID,
    research: [hash(["first.mjs", 1, ["source"]])],
    criteria: [hash("valid")]
  })

  const outside = path.join(setup.root, "outside-session.json")
  fs.renameSync(sessionFile, outside)
  fs.symlinkSync(outside, sessionFile)
  assert.equal((await contactWriter(broker.socketPath, setup.request("observe"))).progress, null)
})

test("the request server answers line-delimited JSON on a private socket", async t => {
  const setup = fixture(t)
  setup.run("launch")
  const broker = serveWriter(name, setup.settings, { root: setup.root, env: setup.env })
  t.after(() => broker.close())
  await broker.listening
  assert.equal(fs.statSync(broker.socketPath).mode & 0o777, 0o600)
  const response = await new Promise((resolve, reject) => {
    const socket = net.connect(broker.socketPath)
    let data = ""
    socket.setEncoding("utf8")
    socket.once("error", reject)
    socket.on("data", chunk => {
      data += chunk
      if (data.includes("\n")) {
        socket.end()
        resolve(JSON.parse(data.trim()))
      }
    })
    socket.write(JSON.stringify(setup.request("observe")) + "\n")
  })
  assert.equal(response.ok, true)
  assert.equal(response.value.containerId, writerId)
  const rejected = await new Promise((resolve, reject) => {
    const socket = net.connect(broker.socketPath)
    let data = ""
    socket.setEncoding("utf8")
    socket.once("error", reject)
    socket.on("data", chunk => {
      data += chunk
      if (data.includes("\n")) {
        socket.end()
        resolve(JSON.parse(data.trim()))
      }
    })
    socket.write(JSON.stringify({ ...setup.request("observe"), extra: true }) + "\n")
  })
  assert.equal(rejected.ok, false)
  assert.match(rejected.error.message, /Unsupported writer request field/)
  broker.close()
  assert.equal(fs.existsSync(broker.socketPath), false)
})

test("the broker can reclaim its socket after a crash without replacing a running broker", async t => {
  const setup = fixture(t)
  const module = new URL("../host-writer.mjs", import.meta.url).href
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import {serveWriter} from ${JSON.stringify(module)}
    const broker = serveWriter(${JSON.stringify(name)}, ${JSON.stringify(setup.settings)}, {root: ${JSON.stringify(setup.root)}})
    await broker.listening
    console.log(broker.socketPath)
  `], { stdio: ["ignore", "pipe", "inherit"] })
  const exited = once(child, "close")
  t.after(() => child.kill("SIGKILL"))
  const [output] = await Promise.race([
    once(child.stdout, "data"),
    exited.then(([code]) => assert.fail("Broker exited before listening: " + code))
  ])
  const socket = output.toString().trim()
  const settings = { root: setup.root, env: setup.env }

  assert.throws(() => serveWriter(name, setup.settings, settings), /broker.*profile|already exists/i)
  assert.equal(fs.lstatSync(socket).isSocket(), true)
  child.kill("SIGKILL")
  await exited
  assert.equal(fs.lstatSync(socket).isSocket(), true)

  const broker = serveWriter(name, setup.settings, settings)
  t.after(() => broker.close())
  await broker.listening
  assert.equal(broker.socketPath, socket)
})
