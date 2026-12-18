import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { runtimeRoot } from "../profiles.mjs"
import { dockerName, profileStopMarker } from "../docker.mjs"
import { hash } from "../state.mjs"
import { contactWriter } from "../writer-client.mjs"

const containerId = "1".repeat(64)

function statePayload(Status) {
  const Running = Status === "running"
  return { Status, Running, Restarting: false, Pid: Running ? 123 : 0 }
}

function inspectState(Status, Id = containerId) {
  return { status: 0, output: `${Id} 0 ${JSON.stringify(statePayload(Status))}\n` }
}

function fixture(t, inspect, list = { status: 1 }, afterStop = inspect, writer = null) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ap-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const name = "acceptance"
  const bin = path.join(home, "bin")
  const checkout = path.join(home, "harness")
  const cwd = path.join(home, "project")
  const local = path.join(checkout, ".tasker")
  const profiles = runtimeRoot(home)
  const stopped = path.join(home, "stopped")
  const controllerRename = path.join(home, "controller-rename")
  const writerStopped = path.join(home, "writer-stopped")
  const writerRemoved = path.join(home, "writer-removed")
  const writerRecovery = path.join(home, "writer-recovery")
  const writerHidden = path.join(home, "writer-hidden")
  const composed = path.join(home, "composed")
  fs.mkdirSync(bin)
  fs.mkdirSync(cwd)
  for (const directory of ["tasker", "bin", "ai-hooks", "opencode", "skills/gantus/scripts"])
    fs.cpSync(new URL("../../" + directory, import.meta.url), path.join(checkout, directory), {
      recursive: true, filter: source => !["test", "node_modules"].includes(path.basename(source))
    })
  fs.symlinkSync(fs.realpathSync(new URL("../../opencode/node_modules", import.meta.url)), path.join(checkout, "opencode/node_modules"))
  fs.mkdirSync(profiles, { recursive: true })
  fs.symlinkSync(checkout, path.join(path.dirname(profiles), "repo"))
  fs.symlinkSync(path.join(checkout, "bin", "tasker"), path.join(bin, "tasker"))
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
  const matchingWriterLabel = filter?.startsWith("label=org.harness.tasker.profile=") && args.includes("--no-trunc")
  const legacyName = "harness-autopilot-" + require("node:crypto").createHash("sha256").update(${JSON.stringify(name)}).digest("hex").slice(0, 20)
  const matchingLegacyName = filter === "name=^/?" + legacyName + "$" && args.includes("--no-trunc")
  const matchingLegacyWriter = filter?.startsWith("label=org.harness.autopilot.profile=") && args.includes("--no-trunc")
  if (writer?.lock && filter === "id=" + writer.id && fs.existsSync(${JSON.stringify(writerRemoved)})) process.exit(0)
  if (!matchingWriterLabel && !matchingLegacyName && !matchingLegacyWriter &&
      args.join(" ") !== ${JSON.stringify(`--all --filter name=^/?${dockerName(name)}$ --quiet`)}) process.exit(99)
  const writerVisible = writer && !fs.existsSync(${JSON.stringify(writerHidden)}) && !fs.existsSync(${JSON.stringify(writerRemoved)})
  const response = matchingLegacyName || matchingLegacyWriter ? { status: 0 } : matchingWriterLabel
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
} else if (operation === "run") {
  if (!args.includes("--pull=never")) process.exit(97)
  const image = args[args.indexOf("--entrypoint") + 2]
  process.exitCode = image === "harness:test" ? 0 : 1
} else if (operation === "compose") {
  fs.writeFileSync(${JSON.stringify(composed)}, JSON.stringify(args))
  fs.writeFileSync(${JSON.stringify(composed)} + ".env", JSON.stringify(
    Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("TASKER_")))))
  if (args.includes("status"))
    process.stdout.write(fs.readFileSync(require("node:path").join(process.env.TASKER_HOME, "fixture-status.json")))
} else {
  process.exitCode = 99
}
`, { mode: 0o700 })
  const env = { ...process.env, HOME: home, PATH: bin + ":" + process.env.PATH }
  const cli = path.join(checkout, "tasker", "cli.mjs")
  const runNode = (nodeArgs, args) => spawnSync(process.execPath, [...nodeArgs, cli, ...args], {
    cwd, env,
    encoding: "utf8",
    timeout: 5000
  })
  const run = (...args) => runNode([], args)
  const installed = (...args) => spawnSync(path.join(bin, "tasker"), args, { cwd, env, encoding: "utf8", timeout: 5000 })
  const broker = () => spawn(process.execPath, [cli, "writer-broker", name], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  return { name, profiles, local, cwd, env, bin, run, runNode, installed, broker, stopped, controllerRename, writerStopped, writerRemoved, writerRecovery, writerHidden, composed }
}

function enableProfile({ name, profiles }, dockerImage, envFile = name + ".env") {
  const remote = "git@gitlab.test:team/acceptance.git"
  fs.writeFileSync(path.join(profiles, name + ".json"), JSON.stringify({
    enabled: true, remote, baseBranch: "main", branchPrefix: "feature", dockerImage, envFile
  }), { mode: 0o600 })
  fs.writeFileSync(path.join(profiles, envFile), [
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

test("legacy autopilot profiles show migration required, are excluded from start --all and leak no secrets", { timeout: 15000 }, t => {
  const f = fixture(t, { status: 99 })
  enableProfile(f, "harness:test")
  const legacy = path.join(path.dirname(f.profiles), "autopilot")
  fs.mkdirSync(legacy, { recursive: true, mode: 0o700 })
  for (const file of [f.name + ".json", f.name + ".env"])
    fs.renameSync(path.join(f.profiles, file), path.join(legacy, file))
  fs.appendFileSync(path.join(legacy, f.name + ".env"), "\nGITLAB_TOKEN=super-secret-fixture\n")

  const projects = f.run("projects")
  assert.equal(projects.status, 0, projects.stderr)
  assert.match(projects.stdout, /migration_required/)
  assert.doesNotMatch(projects.stdout, /super-secret-fixture|session=fixture/)
  const status = f.run("status", "--json")
  assert.match(status.stdout, /migration_required/)
  assert.doesNotMatch(status.stdout, /super-secret-fixture|session=fixture/)

  const started = f.run("start", "--all")
  assert.equal(started.status, 0, started.stderr)
  assert.equal(fs.existsSync(f.composed), false, "start --all must not start a legacy-autopilot profile")
  const explicit = f.run("start", f.name)
  assert.equal(explicit.status, 1)
  assert.match(explicit.stderr, /migration required/i)
  assert.equal(fs.existsSync(f.composed), false)
})

test("CLI migrate moves a real legacy Docker profile with WAL state and checkout without root overrides", { timeout: 20000 }, async t => {
  const f = fixture(t, inspectState("exited"))
  const home = f.env.HOME
  const remote = "git@gitlab.test:team/acceptance.git"
  const legacy = path.join(home, ".config", "harness", "autopilot")
  fs.rmSync(path.join(f.profiles, f.name + ".json"), { force: true })
  fs.mkdirSync(legacy, { recursive: true, mode: 0o700 })
  const legacyJson = path.join(legacy, f.name + ".json")
  fs.writeFileSync(legacyJson, JSON.stringify({
    enabled: true, backend: "docker", remote, baseBranch: "main", branchPrefix: "feature", dockerImage: "old:autopilot"
  }), { mode: 0o600 })
  fs.writeFileSync(path.join(legacy, f.name + ".env"), [
    "GITLAB_TOKEN=fixture", "GANTUS_GIT_REMOTE=" + remote, "GANTUS_BASE_URL=https://gantus.test",
    "GANTUS_TEAM_ID=team", "GANTUS_USER_ID=42", "GANTUS_SESSION_COOKIE=session=fixture",
    "GANTUS_REVIEW_COLUMN_ID=review", "GANTUS_REVIEW_FROM_COLUMN_IDS=work"
  ].join("\n"), { mode: 0o600 })
  const key = hash(["https://gantus.test", "team", remote])
  const legacyState = path.join(legacy, "containers", f.name, "home", ".local", "state", "harness", "autopilot", key)
  const targetState = path.join(runtimeRoot(home), "containers", f.name, "home", ".local", "state", "harness", "tasker", key)
  fs.mkdirSync(legacyState, { recursive: true, mode: 0o700 })
  const jobFolder = path.join(legacyState, "jobs", hash("job-1"))
  const checkout = path.join(jobFolder, "repo")
  fs.mkdirSync(checkout, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(checkout, "keep.txt"), "checkout-data\n")
  const legacyPrefix = "/home/autopilot/.local/state/harness/autopilot/" + key
  for (const cycle of [1, 2]) {
    const cycleDir = path.join(jobFolder, "cycle-" + cycle)
    const writerDir = path.join(cycleDir, "writer-output")
    fs.mkdirSync(writerDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(writerDir, "session.json"), JSON.stringify({
      sessionID: "ses_" + cycle, cycle, root: legacyPrefix + "/jobs/" + hash("job-1") + "/repo"
    }))
    fs.writeFileSync(path.join(cycleDir, "turn.json"), JSON.stringify({
      root: legacyPrefix, id: "job-1", cycle, phase: "build", outcome: "completed", marker: "cycle-" + cycle
    }))
  }
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(path.join(legacyState, "jobs.sqlite"))
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE jobs (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL); CREATE TABLE meta (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL, card_id TEXT, updated_at INTEGER NOT NULL)")
  const job = { id: "job-1", key: "STR-1", phase: "queued", cycle: 2 }
  db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)").run("job-1", "STR-1", "queued", 0, JSON.stringify(job))
  db.prepare("INSERT INTO ownership VALUES(?,?,?,?)").run("STR-1", "manual", null, 1)
  db.prepare("INSERT INTO meta VALUES(?,?)").run("lastPoll", JSON.stringify({ at: 1 }))
  t.after(() => db.close())

  const incompatible = f.run("migrate", f.name)
  assert.notEqual(incompatible.status, 0)
  assert.match(incompatible.stderr, /not compatible with Tasker/)
  assert.equal(fs.existsSync(path.join(home, "harness", ".tasker", f.name + ".json")), false)
  assert.equal(fs.existsSync(path.join(targetState, "jobs.sqlite")), false)
  fs.writeFileSync(legacyJson, JSON.stringify({
    enabled: true, backend: "docker", remote, baseBranch: "main", branchPrefix: "feature", dockerImage: "harness:test"
  }), { mode: 0o600 })
  const moved = f.run("migrate", f.name)
  assert.equal(moved.status, 0, moved.stderr)
  const targetProfile = path.join(home, "harness", ".tasker", f.name + ".json")
  assert.ok(fs.existsSync(targetProfile))
  assert.equal(fs.statSync(targetProfile).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(path.join(targetState, "jobs", hash("job-1"), "repo", "keep.txt"), "utf8"), "checkout-data\n")
  const target = new DatabaseSync(path.join(targetState, "jobs.sqlite"), { readOnly: true })
  let migratedJob
  try {
    const data = JSON.parse(target.prepare("SELECT data FROM jobs").get().data)
    migratedJob = data
    assert.equal(data.checkout, undefined)
    assert.equal(data.sessions, undefined)
    assert.equal(target.prepare("SELECT mode FROM ownership").get().mode, "manual")
    assert.equal(target.prepare("SELECT data FROM meta WHERE key='lastPoll'").get().data, JSON.stringify({ at: 1 }))
  } finally { target.close() }
  const targetPrefix = "/home/tasker/.local/state/harness/tasker/" + key
  assert.equal(fs.readFileSync(path.join(targetState, "jobs", hash("job-1"), "repo", "keep.txt"), "utf8"), "checkout-data\n")
  for (const cycle of [1, 2]) {
    const cycleDir = path.join(targetState, "jobs", hash("job-1"), "cycle-" + cycle)
    const session = JSON.parse(fs.readFileSync(path.join(cycleDir, "writer-output", "session.json"), "utf8"))
    assert.equal(session.root, targetPrefix + "/jobs/" + hash("job-1") + "/repo")
    const turn = JSON.parse(fs.readFileSync(path.join(cycleDir, "turn.json"), "utf8"))
    assert.equal(turn.root, targetPrefix)
    assert.equal(turn.marker, "cycle-" + cycle)
  }
  assert.deepEqual(migratedJob, { id: "job-1", key: "STR-1", phase: "queued", cycle: 2 })
  assert.ok(fs.existsSync(path.join(legacyState, "jobs.sqlite")))
  assert.ok(fs.existsSync(path.join(legacy, f.name + ".env")))
  assert.ok(fs.existsSync(path.join(legacy, f.name + ".json.bak-tasker-migrate", "complete")))
})

test("CLI rejects a symlinked runtime profile JSON", { timeout: 10000 }, t => {
  const f = fixture(t, { status: 99 })
  enableProfile(f, "harness:test")
  const real = path.join(f.env.HOME, "real-profile.json")
  const linked = path.join(f.profiles, f.name + ".json")
  fs.renameSync(linked, real)
  fs.symlinkSync(real, linked)
  const result = f.run("doctor", f.name)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr + result.stdout, /regular owner-controlled|owner-only/i)
})

test("projects shows task scope and doctor distinguishes migration_required and conflict", { timeout: 15000 }, t => {
  const f = fixture(t, { status: 99 })
  enableProfile(f, "harness:test")
  const scoped = path.join(f.profiles, f.name + ".json")
  const raw = JSON.parse(fs.readFileSync(scoped, "utf8"))
  fs.writeFileSync(scoped, JSON.stringify({ ...raw, taskKeys: [] }), { mode: 0o600 })
  const projects = f.run("projects")
  assert.equal(projects.status, 0, projects.stderr)
  assert.match(projects.stdout, /scope/)
  assert.match(projects.stdout, /empty/)

  const legacy = path.join(path.dirname(f.profiles), "autopilot")
  fs.mkdirSync(legacy, { recursive: true, mode: 0o700 })
  fs.renameSync(scoped, path.join(legacy, f.name + ".json"))
  fs.renameSync(path.join(f.profiles, f.name + ".env"), path.join(legacy, f.name + ".env"))
  for (const command of [["doctor", f.name], ["auth", f.name], ["start", f.name], ["restart", f.name]]) {
    const denied = f.run(...command)
    assert.notEqual(denied.status, 0, command.join(" "))
    assert.match(denied.stderr + denied.stdout, /migration required|migration_required/i)
  }

  fs.writeFileSync(path.join(legacy, f.name + ".json"), JSON.stringify({ backend: "docker" }), { mode: 0o600 })
  fs.mkdirSync(path.join(path.dirname(f.profiles), "repo"), { recursive: true })
  fs.writeFileSync(scoped, JSON.stringify({ backend: "docker", enabled: false }), { mode: 0o600 })
  const doctor = f.run("doctor", f.name)
  assert.equal(doctor.status, 1)
  assert.match(doctor.stderr, /doctor: conflict/i)
})

test("auth verifies both services before replacing credentials and keeps the cookie out of terminal output", { timeout: 15000 }, async t => {
  const f = fixture(t, { status: 99 })
  enableProfile(f, "harness:test", "custom.env")
  const profileEnv = path.join(f.profiles, "custom.env")
  const writerEnv = path.join(f.profiles, f.name + ".writer.env")
  const login = path.join(f.bin, "login")
  const cookie = "session=pty-fixture"
  const original = fs.readFileSync(profileEnv, "utf8").replace("GITLAB_TOKEN=fixture", "GITLAB_TOKEN=") +
    "\nGITLAB_USER_ID=7\n"
  fs.writeFileSync(profileEnv, original)
  fs.writeFileSync(writerEnv, "writer fixture\n", { mode: 0o600 })
  Object.assign(f.env, { GITLAB_TOKEN: "unrelated-fixture", HARNESS_ENV_FILE: path.join(f.bin, "empty.env") })
  fs.writeFileSync(path.join(f.bin, "glab"), "#!/usr/bin/env node\n" + `
const fs = require("node:fs")
const args = process.argv.slice(2).join(" ")
if (process.env.GITLAB_TOKEN) process.exit(99)
if (args === "auth login --hostname gitlab.test") fs.appendFileSync(${JSON.stringify(login)}, "logged in\\n")
else if (args === "config get token --global --host gitlab.test" && fs.existsSync(${JSON.stringify(login)}))
  console.log("gitlab-auth-fixture")
else process.exit(1)
`, { mode: 0o700 })
  fs.writeFileSync(path.join(f.bin, "curl"), "#!/usr/bin/env node\n" + `
const args = process.argv.slice(2), url = args.at(-1)
const headers = require("node:fs").readFileSync(0, "utf8")
const responses = ${JSON.stringify({
  "https://gantus.test/api/auth/me": { id: 42, employeeId: "employee" },
  "https://gantus.test/api/data/bootstrap": { departments: [], tasks: [] },
  "https://gantus.test/api/kanban/boards/team": {
    board: { id: "board", deptId: "dept", teamName: "Team", teamId: "team" },
    columns: [["todo", "todo"], ["work", "inprogress"], ["review", "review"]]
      .map(([id, status]) => ({ id, status, boardId: "board" })),
    cards: []
  },
  "https://gitlab.test/api/v4/user": { id: 7 },
  "https://gitlab.test/api/v4/projects/team%2Facceptance/repository/branches/main": { name: "main", commit: { id: "a".repeat(40) } }
})}
if (args[args.indexOf("--request") + 1] !== "GET" || !(url in responses) ||
    !(url.includes("gantus.test") ? headers.includes("Cookie: ${cookie}\\n") : headers === "PRIVATE-TOKEN: gitlab-auth-fixture\\n"))
  process.exit(99)
process.stdout.write(JSON.stringify(responses[url]) + "\\n200")
`, { mode: 0o700 })

  async function auth(input, beforeInput) {
    const child = spawn("script", ["-qec", "tasker auth " + f.name, "/dev/null"], { cwd: f.cwd, env: f.env })
    const timer = setTimeout(() => child.kill(), 5000)
    let output = "", answered = false
    child.stdout.on("data", chunk => {
      output += chunk
      if (!answered && output.includes("Gantus cookie")) {
        answered = true
        beforeInput?.()
        child.stdin.write(input + "\n")
      }
    })
    try {
      const [status] = await once(child, "close")
      return { status, output }
    } finally {
      clearTimeout(timer)
    }
  }

  assert.match(f.installed("--help").stdout, /^tasker projects.*auth NAME/)
  assert.match(f.run("auth", f.name).stderr, /interactive terminal/)
  const failed = await auth("session=invalid-fixture")
  assert.equal(failed.status, 1, failed.output)
  assert.match(failed.output, /Gantus.*failed/i)
  assert.doesNotMatch(failed.output, /invalid-fixture|gitlab-auth-fixture/)
  assert.equal(fs.readFileSync(profileEnv, "utf8"), original)

  const wrongUser = original.replace("GITLAB_USER_ID=7", "GITLAB_USER_ID=8")
  fs.writeFileSync(profileEnv, wrongUser)
  const mismatched = await auth(cookie)
  assert.equal(mismatched.status, 1, mismatched.output)
  assert.match(mismatched.output, /GitLab user does not match/)
  assert.doesNotMatch(mismatched.output, /Gantus cookie/)
  assert.equal(fs.readFileSync(login, "utf8"), "logged in\nlogged in\n")
  assert.equal(fs.readFileSync(profileEnv, "utf8"), wrongUser)
  fs.writeFileSync(profileEnv, original)

  const profileFile = path.join(f.profiles, f.name + ".json")
  const lockDirectory = path.join(f.profiles, "locks")
  const lifecycleLock = path.join(lockDirectory, "lifecycle-" + dockerName(f.name) + ".lock")
  fs.mkdirSync(lockDirectory, { recursive: true, mode: 0o700 })
  if (!fs.existsSync(lifecycleLock)) fs.writeFileSync(lifecycleLock, "", { mode: 0o600 })
  const profile = fs.readFileSync(profileFile, "utf8")
  let lockStatus
  const changed = await auth(cookie, () => {
    lockStatus = spawnSync("flock", ["-n", lifecycleLock, "true"]).status
    fs.writeFileSync(profileFile, profile.replace('"enabled":true', '"enabled":false'))
  })
  assert.equal(changed.status, 1, changed.output)
  assert.equal(lockStatus, 0, "The open prompt must not block Docker lifecycle commands")
  assert.match(changed.output, /Profile JSON changed/)
  assert.equal(fs.readFileSync(profileEnv, "utf8"), original)
  fs.writeFileSync(profileFile, profile)

  const success = await auth(cookie)
  assert.equal(success.status, 0, success.output)
  assert.match(success.output, /credentials saved/i)
  assert.match(success.output, /restart.*if it is running/)
  assert.doesNotMatch(success.output, /pty-fixture|gitlab-auth-fixture/)
  const saved = fs.readFileSync(profileEnv, "utf8")
  assert.match(saved, /^GITLAB_TOKEN="?gitlab-auth-fixture"?$/m)
  assert.ok(saved.includes(cookie))
  assert.match(saved, /^GITLAB_USER_ID=7$/m)
  assert.equal(fs.statSync(profileEnv).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(writerEnv, "utf8"), "writer fixture\n")
  assert.equal(fs.existsSync(f.composed), false)
})

test("doctor checks exact host credentials by GET without entering Docker for an incomplete profile", t => {
  const f = fixture(t, inspectState("exited"))
  enableProfile(f, "harness:test")
  const profileEnv = path.join(f.profiles, f.name + ".env")
  const original = fs.readFileSync(profileEnv, "utf8")
  const trace = path.join(f.bin, "requests")
  Object.assign(f.env, {
    HARNESS_ENV_FILE: path.join(f.bin, "empty.env"),
    GANTUS_BASE_URL: "https://gantus.test/",
    GANTUS_TEAM_ID: "team",
    GANTUS_USER_ID: "42",
    GANTUS_SESSION_COOKIE: "session=host-fixture",
    GITLAB_TOKEN: "unrelated-fixture",
    GITLAB_HOST: "other.test",
    GLAB_TOKEN: "",
    GITLAB_ACCESS_TOKEN: ""
  })
  const board = {
    board: { id: "board", deptId: "dept", teamName: "Team", teamId: "team" },
    columns: [["todo", "todo"], ["work", "inprogress"], ["review", "review"]]
      .map(([id, status]) => ({ id, status, boardId: "board" })),
    cards: []
  }
  fs.writeFileSync(path.join(f.bin, "curl"), "#!/usr/bin/env node\n" + `
const fs = require("node:fs")
const args = process.argv.slice(2), url = args.at(-1)
const headers = fs.readFileSync(0, "utf8")
if (args[args.indexOf("--request") + 1] !== "GET") process.exit(98)
fs.appendFileSync(${JSON.stringify(trace)}, url + "\\n")
const responses = ${JSON.stringify({
  "https://gantus.test/api/auth/me": { id: 42, employeeId: "employee" },
  "https://gantus.test/api/data/bootstrap": { departments: [], tasks: [] },
  "https://gantus.test/api/kanban/boards/team": board,
  "https://gitlab.test/api/v4/user": { id: 7 },
  "https://gitlab.test/api/v4/projects/team%2Facceptance/repository/branches/main": { name: "main", commit: { id: "a".repeat(40) } }
})}
if (!(url in responses) || !(url.includes("gantus.test")
  ? headers.includes("Cookie: session=host-fixture\\n")
  : headers === "PRIVATE-TOKEN: unrelated-fixture\\n")) process.exit(99)
process.stdout.write(JSON.stringify(responses[url]) + "\\n200")
`, { mode: 0o700 })
  fs.writeFileSync(path.join(f.bin, "glab"), "#!/usr/bin/env node\n" + `
const fs = require("node:fs")
const args = process.argv.slice(2), endpoint = args.at(-1)
fs.appendFileSync(${JSON.stringify(trace)}, endpoint + "\\n")
if (["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "GLAB_TOKEN"].some(key => process.env[key])
  || args.slice(0, -1).join(" ") !== "api --hostname gitlab.test --method GET --include") process.exit(99)
const result = endpoint === "user" ? { id: 7 } :
  endpoint === "projects/team%2Facceptance/repository/branches/main" ? { name: "main", commit: { id: "a".repeat(40) } } : null
if (!result) process.exit(98)
console.log("HTTP/2 200\\r\\n\\r\\n" + JSON.stringify(result))
`, { mode: 0o700 })
  fs.writeFileSync(profileEnv, original.replace(/^(GITLAB_TOKEN|GANTUS_SESSION_COOKIE)=.*$/gm, "$1="))

  const doctor = () => f.run("doctor", f.name)
  const output = result => result.stdout + result.stderr
  const result = doctor()
  assert.equal(result.status, 1)
  assert.match(output(result), /Host Gantus: OK/)
  assert.match(output(result), /Host GitLab: OK/)
  assert.match(output(result), /Docker readiness: NOT CHECKED/)
  assert.doesNotMatch(output(result), /host-fixture|unrelated-fixture/)
  assert.deepEqual(fs.readFileSync(trace, "utf8").trim().split("\n"), [
    "https://gantus.test/api/auth/me", "https://gantus.test/api/data/bootstrap", "https://gantus.test/api/kanban/boards/team",
    "user", "projects/team%2Facceptance/repository/branches/main"
  ])

  for (const [key, unrelated] of [
    ["GANTUS_BASE_URL", "https://unrelated.test"], ["GANTUS_TEAM_ID", "unrelated"], ["GANTUS_USER_ID", "43"]
  ]) {
    const previous = f.env[key]
    f.env[key] = unrelated
    fs.unlinkSync(trace)
    assert.match(output(doctor()), /Host Gantus: FAILED/)
    assert.doesNotMatch(fs.readFileSync(trace, "utf8"), /https:\/\//)
    f.env[key] = previous
  }
  f.env.GITLAB_HOST = "gitlab.test"
  fs.unlinkSync(trace)
  assert.match(output(doctor()), /Host GitLab: OK/)
  assert.match(fs.readFileSync(trace, "utf8"), /https:\/\/gitlab\.test\/api\/v4\/user/)

  const hostBinding = "GITLAB_HOST=gitlab.test\nGANTUS_USER_ID=42\n"
  fs.writeFileSync(f.env.HARNESS_ENV_FILE, hostBinding + "GITLAB_USER_ID=7\n")
  delete f.env.GITLAB_HOST
  delete f.env.GITLAB_TOKEN
  delete f.env.GITLAB_USER_ID
  delete f.env.GANTUS_USER_ID
  fs.unlinkSync(trace)
  const mixed = doctor()
  assert.match(output(mixed), /Host Gantus: FAILED/)
  assert.match(output(mixed), /Host GitLab: OK/)
  assert.deepEqual(fs.readFileSync(trace, "utf8").trim().split("\n"), [
    "user", "projects/team%2Facceptance/repository/branches/main"
  ])
  fs.writeFileSync(f.env.HARNESS_ENV_FILE, hostBinding + "GITLAB_USER_ID=8\n")
  fs.unlinkSync(trace)
  assert.match(output(doctor()), /Host GitLab: FAILED.*GitLab user does not match the configured profile/)
  assert.equal(fs.readFileSync(trace, "utf8").trim(), "user")
  assert.match(f.run("start", f.name).stderr, /requires its own GitLab token/)
  assert.equal(fs.existsSync(f.composed), false)
  assert.equal(fs.existsSync(path.join(f.env.HOME, ".local", "state", "harness", "tasker")), false)
})

test("init creates two private checkout profiles from an unrelated working directory", t => {
  const { name, local, cwd, installed } = fixture(t, inspectState("exited"))
  assert.equal(installed("init", name).status, 1)

  for (const project of ["first", "second"]) {
    const result = installed("init", project)
    assert.equal(result.status, 0, result.stderr)
    for (const extension of [".json", ".env"])
      assert.equal(fs.statSync(path.join(local, project + extension)).mode & 0o777, 0o600)
    assert.equal(JSON.parse(fs.readFileSync(path.join(local, project + ".json"), "utf8")).autoMerge, false)
    assert.match(fs.readFileSync(path.join(local, project + ".env"), "utf8"), /^TASKER_MANUAL_PRIORITIES=$/m)
  }
  assert.equal(fs.statSync(local).mode & 0o777, 0o700)
  assert.deepEqual(fs.readdirSync(cwd), [])
  const projects = installed("projects").stdout
  for (const project of [name, "first", "second"]) assert.match(projects, new RegExp(project))
  const env = path.join(local, "first.env")
  fs.writeFileSync(env, "GITLAB_TOKEN=kept")
  assert.equal(installed("init", "first").status, 1)
  assert.equal(fs.readFileSync(env, "utf8"), "GITLAB_TOKEN=kept")
  fs.copyFileSync(path.join(local, "second.env"), path.join(local, "interrupted.env"))
  assert.equal(installed("init", "interrupted").status, 0)
  assert.equal(fs.existsSync(path.join(local, "interrupted.json")), true)
})

test("start mounts the selected checkout files while stop tolerates conflicting profiles", t => {
  const { name, local, profiles, run, composed } = fixture(t, inspectState("exited"), { status: 0 })
  fs.renameSync(path.join(profiles, name + ".json"), path.join(profiles, "legacy.json"))
  fs.mkdirSync(local, { mode: 0o700 })
  enableProfile({ name, profiles: local }, "harness:test", "custom.env")

  const started = run("start", name)
  assert.equal(started.status, 0, started.stderr)
  const mounts = JSON.parse(fs.readFileSync(composed + ".env", "utf8"))
  assert.equal(mounts.TASKER_PROFILE, path.join(local, name + ".json"))
  assert.equal(mounts.TASKER_ENV, path.join(local, "custom.env"))
  assert.equal(mounts.TASKER_HOME, path.join(profiles, "containers", name, "home"))
  assert.equal(mounts.TASKER_WRITER_DIRECTORY, path.join(profiles, "writers", dockerName(name)))
  assert.equal(path.dirname(mounts.TASKER_BOARD_LOCK), path.join(profiles, "locks"))
  assert.equal(path.dirname(mounts.TASKER_REPOSITORY_LOCK), path.join(profiles, "locks"))

  fs.writeFileSync(path.join(profiles, name + ".json"), "{broken")
  fs.unlinkSync(composed)
  assert.match(run("start", name).stderr, /conflict/i)
  assert.match(run("start", "--all").stderr, /conflict/i)
  assert.equal(fs.existsSync(composed), false)
  const sessions = JSON.parse(run("sessions", "--json").stdout)
  assert.deepEqual(sessions.map(row => row.name), [name, "legacy"])
  assert.match(sessions[0].error, /conflict/i)
  assert.equal(run("stop", name).status, 0)
  assert.equal(run("stop", "--all").status, 0)
})

test("projects only displays known backend names and strips credentials from HTTPS remotes", t => {
  const { name, profiles, run } = fixture(t, inspectState("exited"))
  fs.writeFileSync(path.join(profiles, name + ".json"), JSON.stringify({
    backend: "fixture-backend-secret",
    remote: "https://fixture-auth@gitlab.test/team/project?token=fixture-query#fixture-hash"
  }))

  const result = run("projects")
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /gitlab\.test\/team\/project/)
  assert.match(result.stdout, /unsupported/)
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-(auth|query|hash|backend-secret)/)
  fs.writeFileSync(path.join(profiles, name + ".json"), JSON.stringify({ backend: "native" }))
  const legacy = run("projects")
  assert.equal(legacy.status, 0, legacy.stderr)
  assert.match(legacy.stdout, /unsupported/)
})

test("migration resumes matching partial copies and preserves the existing runtime and shared env", t => {
  const { name, profiles, local, run, composed } = fixture(t, inspectState("exited"), { status: 0 })
  enableProfile({ name, profiles }, "harness:test", "shared.env")
  const writer = name + ".writer.env"
  fs.writeFileSync(path.join(profiles, writer), "OPENCODE_SECRET=fixture-writer", { mode: 0o600 })
  fs.copyFileSync(path.join(profiles, name + ".json"), path.join(profiles, "another.json"))
  const initialStart = run("start", name)
  assert.equal(initialStart.status, 1)
  assert.match(initialStart.stderr, /Board is shared/)
  fs.writeFileSync(path.join(profiles, "another.json"), JSON.stringify({ enabled: false, envFile: "shared.env" }))
  assert.equal(run("start", name).status, 0)
  const before = JSON.parse(fs.readFileSync(composed + ".env", "utf8"))
  const jobs = [{ checkout: "/home/tasker/repo", sessions: [{ sessionID: "ses_fixture" }] }]
  fs.writeFileSync(path.join(before.TASKER_HOME, "fixture-status.json"), JSON.stringify({ jobs }))
  const history = run("sessions", name, "--json")
  assert.equal(history.status, 0, history.stderr)
  assert.deepEqual(JSON.parse(history.stdout)[0].data.jobs, [
    { ...jobs[0], checkout: path.join(before.TASKER_HOME, "repo") }
  ])
  fs.unlinkSync(composed)
  fs.mkdirSync(local, { mode: 0o700 })
  fs.writeFileSync(path.join(local, "shared.env"), "different", { mode: 0o600 })

  const conflict = run("migrate", name)
  assert.equal(conflict.status, 1)
  assert.match(conflict.stderr, /conflict/i)
  assert.deepEqual(fs.readdirSync(local), ["shared.env"])
  fs.copyFileSync(path.join(profiles, "shared.env"), path.join(local, "shared.env"))
  fs.copyFileSync(path.join(profiles, name + ".json"), path.join(local, name + ".json"))
  const migrated = run("migrate", name)
  assert.equal(migrated.status, 0, migrated.stderr)
  assert.doesNotMatch(migrated.stdout + migrated.stderr, /fixture-writer|GITLAB_TOKEN/)
  assert.equal(run("migrate", name).status, 0)
  assert.equal(fs.existsSync(composed), false)
  assert.equal(fs.existsSync(path.join(profiles, name + ".json")), false)
  const backup = fs.readdirSync(profiles).find(file => file.startsWith(name + ".json.bak-"))
  const backupDir = path.join(profiles, backup)
  const [archived] = fs.readdirSync(backupDir).filter(file => file.endsWith(".json"))
  assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700)
  assert.deepEqual(fs.readFileSync(path.join(backupDir, archived)), fs.readFileSync(path.join(local, name + ".json")))
  fs.unlinkSync(path.join(backupDir, "complete"))
  assert.equal(run("migrate", name).status, 0)
  const editedProfile = path.join(local, name + ".json")
  fs.appendFileSync(editedProfile, "\n")
  assert.equal(run("migrate", name).status, 0)
  for (const file of ["shared.env", writer]) {
    assert.deepEqual(fs.readFileSync(path.join(local, file)), fs.readFileSync(path.join(profiles, file)))
    assert.equal(fs.statSync(path.join(local, file)).mode & 0o777, 0o600)
  }
  assert.equal(fs.existsSync(path.join(profiles, "another.json")), true)
  assert.equal(run("start", name).status, 0)
  const after = JSON.parse(fs.readFileSync(composed + ".env", "utf8"))
  for (const key of ["CONTAINER", "HOME", "WRITER_DIRECTORY", "BOARD_LOCK", "REPOSITORY_LOCK"])
    assert.equal(after["TASKER_" + key], before["TASKER_" + key])
  assert.equal(run("sessions", name, "--json").stdout, history.stdout)
})

test("migration refuses running or inconclusive Docker state", t => {
  for (const inspect of [inspectState("running"), { status: 1 }]) {
    const { name, profiles, local, run } = fixture(t, inspect)
    enableProfile({ name, profiles }, "harness:test")

    const result = run("migrate", name)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /tasker: (Stop |Docker inspect failed)/)
    assert.equal(fs.existsSync(local), false)
    assert.equal(fs.existsSync(path.join(profiles, name + ".json")), true)
  }
})

test("a live broker blocks migration, and the restarted broker reads only checkout credentials", { timeout: 10000 }, async t => {
  const { name, profiles, local, run, broker } = fixture(t, inspectState("exited"))
  enableProfile({ name, profiles }, "harness:test")
  const writerName = name + ".writer.env"
  fs.writeFileSync(path.join(profiles, writerName), "OPENAI_API_KEY=fixture", { mode: 0o600 })
  const start = async () => {
    const child = broker()
    const closed = once(child, "close")
    t.after(() => child.kill())
    let stderr = ""
    child.stderr.on("data", data => { stderr += data })
    const ready = await Promise.race([once(child.stdout, "data"), closed.then(() => [stderr])])
    assert.match(String(ready[0]), /broker listening/)
    return async () => { child.kill(); await closed }
  }
  const socket = path.join(profiles, "writers", dockerName(name), "socket")
  const stopLegacy = await start()
  assert.deepEqual((await contactWriter(socket, { operation: "ping" })).envKeys, ["OPENAI_API_KEY"])
  assert.match(run("migrate", name).stderr, /Stop the writer broker/)
  assert.equal(fs.existsSync(local), false)
  await stopLegacy()

  assert.equal(run("migrate", name).status, 0)
  fs.writeFileSync(path.join(local, writerName), "ANTHROPIC_API_KEY=fixture")
  const stopLocal = await start()
  assert.deepEqual((await contactWriter(socket, { operation: "ping" })).envKeys, ["ANTHROPIC_API_KEY"])
  fs.unlinkSync(path.join(local, writerName))
  await assert.rejects(contactWriter(socket, { operation: "ping" }), /missing/)
  await stopLocal()
})

test("migration rejects linked files and pending lifecycle records; writer env is optional", t => {
  const { name, profiles, local, run } = fixture(t, inspectState("exited"))
  enableProfile({ name, profiles }, "harness:test")
  const env = path.join(profiles, name + ".env")
  fs.renameSync(env, env + ".actual")
  fs.symlinkSync(env + ".actual", env)
  assert.equal(run("migrate", name).status, 1)
  assert.equal(fs.existsSync(local), false)
  fs.unlinkSync(env)
  fs.renameSync(env + ".actual", env)

  const stop = profileStopMarker(name, profiles)
  stop.begin()
  assert.match(run("migrate", name).stderr, /settle its writers/)
  assert.equal(fs.existsSync(local), false)
  stop.complete()

  const result = run("migrate", name)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(fs.readdirSync(local).sort(), [name + ".env", name + ".json"])
})

test("migration preserves a legacy JSON edited while checking Docker", t => {
  const { name, profiles, local, runNode } = fixture(t, inspectState("exited"))
  enableProfile({ name, profiles }, "harness:test")
  const source = path.join(profiles, name + ".json")
  const preload = path.join(profiles, "edit-during-inspect.mjs")
  fs.writeFileSync(preload, `
import fs from "node:fs"
import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
const spawn = childProcess.spawnSync
childProcess.spawnSync = (command, args, options) => {
  const result = spawn(command, args, options)
  if (command === "docker" && args[0] === "inspect")
    fs.writeFileSync(${JSON.stringify(source)}, '{"enabled":false}')
  return result
}
syncBuiltinESMExports()
`)

  const result = runNode(["--import", preload], ["migrate", name])

  assert.equal(result.status, 1)
  assert.match(result.stderr, /Legacy profile changed/)
  assert.equal(fs.existsSync(local), false)
  assert.equal(fs.readFileSync(source, "utf8"), '{"enabled":false}')
})

test("migration preserves a legacy JSON replaced at the moment of archiving", t => {
  const { name, profiles, local, run, runNode } = fixture(t, inspectState("exited"))
  enableProfile({ name, profiles }, "harness:test")
  const source = path.join(profiles, name + ".json")
  const backup = source + ".bak-tasker-migrate"
  const preload = path.join(profiles, "edit-during-archive.mjs")
  fs.writeFileSync(preload, `
import fs from "node:fs"
const source = ${JSON.stringify(source)}
const unlink = fs.unlinkSync
const rename = fs.renameSync
function edit(file) {
  if (file !== source) return
  fs.writeFileSync(source + ".edited", '{"enabled":false}', { mode: 0o600 })
  rename(source + ".edited", source)
}
fs.unlinkSync = file => { edit(file); return unlink(file) }
fs.renameSync = (file, target) => { edit(file); return rename(file, target) }
`)

  const result = runNode(["--import", preload], ["migrate", name])

  assert.equal(result.status, 1)
  assert.match(result.stderr, /Legacy profile changed/)
  assert.equal(fs.readFileSync(source, "utf8"), '{"enabled":false}')
  const [file] = fs.readdirSync(backup)
  assert.equal(fs.readFileSync(path.join(backup, file), "utf8"), '{"enabled":false}')
  assert.notEqual(fs.readFileSync(path.join(local, name + ".json"), "utf8"), '{"enabled":false}')
  assert.equal(run("migrate", name).status, 1)
  fs.writeFileSync(source, "{}")
  assert.equal(fs.readFileSync(path.join(backup, file), "utf8"), '{"enabled":false}')
  fs.unlinkSync(source)
  assert.match(run("migrate", name).stderr, /Profile archive conflict/)
})

test("pending migration after archive blocks start and restart --all with diagnostics", { timeout: 20000 }, t => {
  const f = fixture(t, inspectState("exited"))
  enableProfile(f, "harness:test")
  const source = path.join(f.profiles, f.name + ".json")
  const marker = path.join(f.profiles, "." + f.name + ".migration.json")
  const backup = source + ".bak-tasker-migrate"
  const preload = path.join(f.env.HOME, "fail-marker.mjs")
  fs.writeFileSync(preload, `
import fs from "node:fs"
const marker = ${JSON.stringify(marker)}
const rm = fs.rmSync
fs.rmSync = (file, options) => {
  if (file === marker) throw new Error("Injected marker failure")
  return rm(file, options)
}
`)
  const failed = f.runNode(["--import", preload], ["migrate", f.name])
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /Injected marker failure/)
  assert.ok(fs.existsSync(marker))
  assert.equal(fs.existsSync(source), false)
  assert.ok(fs.existsSync(path.join(backup, "complete")))
  const target = path.join(f.local, f.name + ".json")
  assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).enabled, true)

  const projects = f.run("projects")
  assert.equal(projects.status, 0, projects.stderr)
  assert.match(projects.stdout, /Incomplete profile migration/)
  const status = f.run("status", "--json")
  assert.equal(status.status, 1)
  const rows = JSON.parse(status.stdout)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].state, "error")
  assert.match(rows[0].error, /Incomplete profile migration/)
  for (const operation of ["start", "restart"]) {
    const result = f.run(operation, "--all")
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Incomplete profile migration/)
    assert.equal(fs.existsSync(f.composed), false, operation + " --all must not call docker up")
  }
})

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
  const containerRoot = "/home/tasker/.local/state/harness/tasker/" + project
  const created = { ...statePayload("created"), StartedAt: "0001-01-01T00:00:00Z" }
  const beforeStop = { status: 0, output: `${writerId} /${name} no ${profile} ${hash(id)} ${cycle} ${JSON.stringify(created)}\n` }
  const jobPath = path.join("containers", "acceptance", "home", containerRoot.slice("/home/tasker/".length), "jobs", hash(id))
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
