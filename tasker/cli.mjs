#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { config, hostDoctor, sshRemote } from "./project.mjs"
import { profileNames, profileLocation, readProfile, runtimeRoot, dockerEnvName, validProfile, assertDistinctProfiles, MissingProfileCredentials } from "./profiles.mjs"
import { dockerSettings, dockerName, dockerHome, isDockerContainerId, profileStopMarker, writerLaunchJournal, writerStopJournal } from "./docker.mjs"
import { dockerCall, dockerState, stoppedContainer, writerProfileLabel, writerState } from "./docker-control.mjs"
import { withLifecycleLock } from "./locks.mjs"
import { serveWriter, settleManagedWriter, writerExecutionLock } from "./host-writer.mjs"
import { assertNoPendingMigration, initProfile, migrateProfile } from "./profile-storage.mjs"
import { legacyDockerName } from "./migration-locks.mjs"
import { authorizeProfile } from "./auth.mjs"

const template = fileURLToPath(new URL("./config.example.json", import.meta.url))
const usage = "tasker projects | init NAME | auth NAME | migrate NAME | status [NAME] [--json] | writer-broker NAME | start/stop/restart NAME|--all | doctor NAME | sessions [NAME] [--json] | logs NAME [TASK/SESSION] [--follow] | inspect/open/takeover NAME TASK/SESSION | retry/manual/auto/pause/resume NAME TASK/SESSION"
const profileConflict = "Profile conflict: checkout and legacy JSON both exist"
const legacyWriterLabel = "org.harness.autopilot.profile"
function selectedProfile(name) {
  assertNoPendingMigration(name)
  const { file, conflict, migrationRequired } = profileLocation(name)
  if (conflict) throw new Error(profileConflict + " for " + name)
  if (migrationRequired) throw new Error("Profile migration required: " + name + " (legacy autopilot)")
  return { file, raw: readProfile(file) }
}
function requireDocker(name, raw) {
  const value = raw.backend ?? "docker"
  if (value !== "docker") throw new Error("Legacy native profile: stop the old service and migrate before enabling Docker: " + name)
}
function hostConfig(name, { file, raw }, allowDisabled = false) {
  requireDocker(name, raw)
  dockerEnvName(name, raw)
  return config(file, { host: true, raw, allowDisabled })
}
function selectedDockerSettings(name, profile = selectedProfile(name), validatedConfig = hostConfig(name, profile, true)) {
  return dockerSettings(name, profile.raw, runtimeRoot(), { file: profile.file, validatedConfig })
}
function profileLifecycle(name, operation) {
  if (!validProfile(name)) throw new Error("Invalid profile name")
  return withLifecycleLock(runtimeRoot(), dockerName(name), operation)
}
function compose(settings, args, capture = false) {
  return dockerCall([...settings.args, ...args], capture, settings.env)
}
function writerExited(state) {
  return state.Status === "exited" && stoppedContainer(state)
}
function stopWriter(profile, before, lifecycleLock) {
  const id = before.Id
  let after = before
  if (!writerExited(before)) {
    if (!dockerCall(["stop", id], false, process.env, lifecycleLock).ok) throw new Error("Docker writer stop failed for " + id)
    after = writerState(profile, id)
  }
  if (!writerExited(after)) throw new Error("Docker writer stop not confirmed for " + id)
}
function listWriters(profile, record = () => {}) {
  const list = dockerCall(["ps", "--all", "--filter", `label=${writerProfileLabel}=${profile}`, "--quiet", "--no-trunc"], true)
  const ids = list.stdout.trim().split(/\s+/).filter(Boolean)
  const validIds = ids.filter(isDockerContainerId)
  for (const id of validIds) record(id)
  if (!list.ok) throw new Error("Docker writer list failed (" + list.error + ")")
  if (validIds.length !== ids.length) throw new Error("Invalid Docker writer list")
  return validIds
}
function stopWriterContainers(name, lifecycleLock) {
  const profile = dockerName(name)
  const journal = writerStopJournal(name)
  const launches = writerLaunchJournal(name)
  const failures = []
  try { listWriters(profile, id => journal.record(id)) } catch (error) { failures.push(error.message) }
  try { journal.flush(); launches.flush() } catch (error) { throw new Error([...failures, error.message].join("; ")) }
  const managed = new Set()
  const settled = new Map(launches.records.filter(row => row.stopped).map(row => [row.containerId, row]))
  const settings = { home: dockerHome(name) }
  const options = { lifecycleLock, executionLock: row => writerExecutionLock(settings, row) }
  for (const record of launches.pending) {
    try {
      const { row } = settleManagedWriter(name, launches, record, options)
      if (row.containerId !== null) journal.confirm(row.containerId)
    } catch (error) { failures.push(error.message) }
    const bound = launches.records.find(row => row.turn === record.turn)
    if (bound.containerId !== null) managed.add(bound.containerId)
  }
  for (const id of [...journal.pending]) {
    if (managed.has(id)) continue
    try {
      const launch = settled.get(id)
      if (launch) settleManagedWriter(name, launches, launch, options)
      else stopWriter(profile, writerState(profile, id), lifecycleLock)
      journal.confirm(id)
    } catch (error) {
      failures.push(error.message)
    }
  }
  if (failures.length) throw new Error(failures.join("; "))
}
function stopController(name, lifecycleLock, stop) {
  const before = dockerState(name, stop.controllerId)
  if (stop.controllerId !== null && before?.Id !== stop.controllerId) throw new Error("Docker stop not confirmed for " + name)
  if (before && !stoppedContainer(before)) {
    stop.bind(before.Id)
    if (!dockerCall(["stop", before.Id], false, process.env, lifecycleLock).ok) throw new Error("Docker stop failed for " + name)
    const after = dockerState(name, before.Id)
    if (after?.Id !== before.Id || !stoppedContainer(after)) throw new Error("Docker stop not confirmed for " + name)
  }
  if (before) {
    const current = dockerState(name)
    if (current && (current.Id !== before.Id || !stoppedContainer(current))) throw new Error("Docker stop not confirmed for " + name)
  }
}
function stopProfile(name, lifecycleLock) {
  const stop = profileStopMarker(name)
  stop.begin()
  const failures = []
  try { stopController(name, lifecycleLock, stop) } catch (error) { failures.push(error.message) }
  try { stopWriterContainers(name, lifecycleLock) } catch (error) { failures.push(error.message) }
  if (failures.length) throw new Error(failures.join("; "))
  stop.complete()
}
function listLabeled(label, value, description) {
  const result = dockerCall(["ps", "--all", "--filter", `label=${label}=${value}`, "--quiet", "--no-trunc"], true)
  if (!result.ok) throw new Error("Docker " + description + " list failed (" + result.error + ")")
  const ids = result.stdout.trim().split(/\s+/).filter(Boolean)
  if (ids.some(id => !isDockerContainerId(id))) throw new Error("Invalid Docker " + description + " list")
  return ids
}
function assertMigrationStopped(name) {
  const current = dockerState(name)
  if (current && !stoppedContainer(current)) throw new Error("Stop the Docker profile before migration")
  if (profileStopMarker(name).pending || writerStopJournal(name).pending.size || writerLaunchJournal(name).pending.length)
    throw new Error("Stop the Docker profile and settle its writers before migration")
  const legacyName = legacyDockerName(name)
  const legacyList = dockerCall(["ps", "--all", "--filter", "name=^/?" + legacyName + "$", "--quiet", "--no-trunc"], true)
  if (!legacyList.ok) throw new Error("Docker legacy container list failed (" + legacyList.error + ")")
  const legacyIds = legacyList.stdout.trim().split(/\s+/).filter(Boolean)
  if (legacyIds.some(id => !isDockerContainerId(id))) throw new Error("Invalid Docker legacy container list")
  for (const id of legacyIds) {
    const state = dockerState(name, id)
    if (state && !stoppedContainer(state)) throw new Error("Stop the legacy autopilot container before migration")
  }
  const profile = dockerName(name)
  for (const id of listWriters(profile))
    if (!writerExited(writerState(profile, id))) throw new Error("Stop the Docker writers before migration")
  for (const value of [profile, legacyName]) for (const id of listLabeled(legacyWriterLabel, value, "legacy writer")) {
    const state = dockerState(name, id)
    if (state && !writerExited(state)) throw new Error("Stop the legacy autopilot writer before migration")
  }
}
function controllerCall(operation, name, args = [], capture = false, settings = selectedDockerSettings(name)) {
  const controllerArgs = [operation, settings.profilePath, ...args]
  const interactive = ["open","takeover"].includes(operation)
  if (dockerState(name)?.Running)
    return compose(settings, ["exec", ...(interactive?[]:["-T"]), "tasker", "node", "/opt/harness/tasker/controller.mjs", ...controllerArgs], capture)
  if(interactive) throw new Error("Start Docker profile before opening an interactive session")
  if (operation === "retry") throw new Error("Start Docker profile before retry")
  if (operation === "doctor") return compose(settings, ["run", "--rm", "--no-deps", "-T", "tasker", ...controllerArgs], capture)
  return compose(settings, ["run", "--rm", "--no-deps", "-T", "--entrypoint", "node", "tasker", "/opt/harness/tasker/controller.mjs", ...controllerArgs], capture)
}
function doctor(name) {
  const location = profileLocation(name)
  if (location.conflict) {
    console.error("Doctor: conflict — " + profileConflict + " for " + name)
    process.exitCode = 1
    return
  }
  if (location.migrationRequired) {
    console.error("Doctor: migration_required — legacy autopilot profile must be migrated before use: " + name)
    process.exitCode = 1
    return
  }
  const profile = selectedProfile(name)
  let validated
  try { validated = hostConfig(name, profile, true) } catch (error) {
    if (!(error instanceof MissingProfileCredentials)) throw error
    console.error("Docker readiness: NOT CHECKED — " + error.message)
    for (const [service, read] of Object.entries(hostDoctor(profile))) {
      try {
        read()
        console.log(`Host ${service}: OK`)
      } catch (failure) {
        console.error(`Host ${service}: FAILED — ${failure.message}`)
      }
    }
    process.exitCode = 1
    return
  }
  if (!controllerCall("doctor", name, [], false, selectedDockerSettings(name, profile, validated)).ok) process.exitCode = 1
}
function displayRemote(remote) {
  if (typeof remote !== "string") return null
  if (sshRemote.test(remote)) return remote
  const url = URL.parse(remote)
  return url?.protocol === "https:" ? url.origin + url.pathname : null
}
function profileRows() {
  return profileNames().map(name => {
    const location = profileLocation(name)
    if (location.conflict) return { name, state: "conflict", scope: "-", enabled: false, error: profileConflict }
    if (location.migrationRequired) return { name, state: "migration_required", scope: "-", enabled: false, error: "Migration required from legacy autopilot" }
    try {
      const { raw } = selectedProfile(name)
      const backend = raw.backend ?? "docker"
      return {
        name, state: backend === "docker" ? "ready" : "unsupported", scope: taskScopeOf(raw),
        backend: backend === "docker" ? backend : "unsupported",
        enabled: raw.enabled === true, remote: displayRemote(raw.remote)
      }
    } catch (error) { return { name, state: "error", scope: "-", enabled: false, error: error.message } }
  })
}
function enabledProfiles() {
  const profiles = []
  for (const name of profileNames()) {
    const { file, conflict, migrationRequired } = profileLocation(name)
    if (conflict) throw new Error(profileConflict + " for " + name)
    if (migrationRequired) continue
    let raw
    try { raw = readProfile(file) } catch { continue }
    if (raw.enabled !== true) continue
    profiles.push({ name, config: hostConfig(name, { file, raw }) })
  }
  assertDistinctProfiles(profiles)
  return profiles
}
function taskScopeOf(raw) {
  if (raw.taskKeys === undefined) return "all"
  return Array.isArray(raw.taskKeys) && raw.taskKeys.length === 0 ? "empty" : "restricted"
}
function stateRow(name, includeHistory) {
  const location = profileLocation(name)
  try {
    if (location.conflict) throw new Error(profileConflict + " for " + name)
    if (location.migrationRequired) return { name, backend: "docker", service: {}, data: null, taskScope: "-", state: "migration_required", error: "Migration required from legacy autopilot; run tasker migrate " + name }
    { const profile = selectedProfile(name)
      requireDocker(name, profile.raw)
      const taskScope = taskScopeOf(profile.raw)
      const current = dockerState(name)
      const service = { ActiveState: current?.Running ? "active" : current?.Status ?? "not-created", NRestarts: current?.RestartCount ?? "-" }
      const home = dockerHome(name)
      let startup = null
      try { startup = JSON.parse(fs.readFileSync(path.join(home, ".local/state/harness/tasker/supervisor.json"), "utf8")) } catch {}
      if (!current && !fs.existsSync(home)) return { name, backend: "docker", service, data: null, taskScope, state: "not_created", error: null }
      const result = controllerCall("status", name, ["--json", ...(includeHistory ? [] : ["--current"])], true, selectedDockerSettings(name, profile))
      let data
      try { if (result.ok) data = JSON.parse(result.stdout) } catch {}
      if (data && current?.Running && startup?.state === "circuit_open") data.health = "circuit_open"
      if (data) for (const job of data.jobs) if (job.checkout?.startsWith("/home/tasker/")) job.checkout = path.join(home, job.checkout.slice("/home/tasker/".length))
      const liveQueue = data ? (data.jobs ?? []).filter(job => job.inTaskScope !== false && job.mode === "auto" && !job.active &&
        ["queued", "claiming", "building", "ready", "publishing"].includes(job.phase)).length : 0
      const state = !data ? "status_unavailable" : taskScope === "empty" ? "empty_task_scope" : data.pollError ? "poll_error"
        : liveQueue ? "ready" : (data.jobs?.length ? "idle" : "queue_empty")
      return { name, backend: "docker", service, startup, data: data ?? null, taskScope, state, error: current?.Running && startup?.state === "circuit_open" ? "Repeated startup failures; inspect logs and restart" : data ? null : "Controller status unavailable" }
    }
  } catch (error) { return { name, service: {}, data: null, taskScope: "-", state: location.conflict ? "conflict" : "error", error: error.message } }
}
function status(names, json, showHistory = false) {
  const rows = names.map(name => stateRow(name, json || showHistory))
  if (rows.some(row => row.error)) process.exitCode = 1
  if (json) { console.log(JSON.stringify(rows, null, 2)); return }
  console.table(rows.map(({ name, backend, service, startup, data, error, taskScope, state }) => ({
    project: name, state: state ?? "-", scope: taskScope ?? "-", backend: backend ?? "-", service: service.ActiveState ?? "unknown", health: service.ActiveState === "active" && startup?.state === "circuit_open" ? "circuit_open" : data?.health ?? (data?.running ? "running" : "stopped"),
    active: data?.jobs.filter(job => job.active).length ?? 0,
    queued: data?.jobs.filter(job => job.inTaskScope !== false && job.mode === "auto" && !job.active && ["queued","claiming","building","ready","publishing"].includes(job.phase)).length ?? 0,
    manual: data?.ownership?.filter(row => row.mode === "manual").length ?? 0,
    paused: data?.ownership?.filter(row => row.mode === "paused").length ?? 0,
    review: data?.jobs.filter(job => job.phase === "awaiting_review").length ?? 0,
    blocked: data?.jobs.filter(job => job.phase === "blocked").length ?? 0,
    restarts: service.NRestarts ?? "-", lastPoll: data?.lastPoll ? new Date(data.lastPoll.at).toISOString() : "-",
    nextPoll: data?.nextPollAt ? new Date(data.nextPollAt).toISOString() : "-", problem: data?.pollError?.reason ?? error ?? ""
  })))
  const jobs=rows.flatMap(row=>(row.data?.jobs??[]).map(job=>({project:row.name,...job})))
  if(jobs.length) console.table(jobs.map(({project,key,priority,phase,mode,sessionStatus,sessionID,cycle,taskRevision,retryAt,reason})=>({project,key,priority,phase,mode,status:sessionStatus??"unknown",sessionID,cycle,taskRevision,retryAt:retryAt?new Date(retryAt).toISOString():null,reason})))
  if(showHistory) console.table(jobs.flatMap(job=>(job.sessions??[]).map(s=>({project:job.project,key:job.key,cycle:s.cycle,status:s.status,sessionID:s.sessionID,branch:s.branch}))))
  for(const job of jobs.filter(job=>job.mode==="manual"&&job.checkout)) console.log(job.project+"/"+job.key+" checkout: "+job.checkout)
  const ownership=rows.flatMap(row=>(row.data?.ownership??[]).map(item=>({project:row.name,...item})))
  if(ownership.length) console.table(ownership)
}
function init(name) {
  const example = JSON.parse(fs.readFileSync(template, "utf8"))
  example.envFile = name + ".env"
  const { file, env } = profileLifecycle(name, () => initProfile(name, example,
    "# Fill in your project-specific credentials; never commit this file.\nGANTUS_BASE_URL=\nGANTUS_TEAM_ID=\nGANTUS_USER_ID=\nGANTUS_SESSION_COOKIE=\nGANTUS_REVIEW_COLUMN_ID=\nGANTUS_REVIEW_FROM_COLUMN_IDS=\nGITLAB_TOKEN=\nTASKER_MANUAL_PRIORITIES=\n"))
  console.log(file + "\n" + env + "\nSet the project fields, run tasker auth " + name + ", then set enabled=true.")
}
async function main() {
  const [op, ...args] = process.argv.slice(2)
  if (!op || ["help", "--help", "-h"].includes(op)) { console.log(usage); return }
  if (op === "projects") { console.table(profileRows()); return }
  if (op === "init" && (args.length === 1 || (args.length === 2 && args[1] === "--docker"))) { init(args[0]); return }
  if (op === "migrate" && args.length === 1) {
    const [name] = args
    if (!validProfile(name)) throw new Error("Invalid profile name")
    const moved = migrateProfile(name, () => assertMigrationStopped(name), {
      imageCheck: image => {
        const check = dockerCall(["run", "--rm", "--pull=never", "--network", "none", "--entrypoint", "test", image, "-f", "/opt/harness/tasker/controller.mjs"], true)
        if (!check.ok) throw new Error("Legacy profile image is not compatible with Tasker: " + image)
      }
    })
    console.log(name + (moved ? ": migrated to Harness .tasker/" : ": already in Harness .tasker/"))
    return
  }
  const names = profileNames()
  if (op === "status" || op === "sessions") {
    const positional = args.filter(arg => arg !== "--json")
    if (positional.length > 1 || (positional.length && !names.includes(positional[0]))) throw new Error("Unknown profile")
    status(positional.length ? positional : names, args.includes("--json"), op==="sessions")
    return
  }
  const [name, task] = args
  if (op === "auth" && args.length === 1 && names.includes(name)) {
    const profile = selectedProfile(name)
    requireDocker(name, profile.raw)
    authorizeProfile(name, profile, save => profileLifecycle(name, save))
    return
  }
  if (["start", "stop", "restart"].includes(op)) {
    if (args.length !== 1 || (name !== "--all" && !names.includes(name))) throw new Error("Specify a project or --all")
    // Stop must work even when credentials/config are broken. Other operations
    // validate the enabled registry so two projects cannot claim one board.
    const enabled = op === "stop" ? null : enabledProfiles()
    const stoppable = names.filter(target => {
      const location = profileLocation(target)
      return !location.migrationRequired && !location.conflict
    })
    const targets = name === "--all" ? (enabled ? enabled.map(row => row.name) : stoppable) : [name]
    if (name !== "--all" && op !== "stop") {
      const location = profileLocation(name)
      if (location.conflict) throw new Error(profileConflict + " for " + name)
      if (location.migrationRequired) throw new Error("Profile migration required: " + name + " (legacy autopilot)")
    }
    if (enabled && targets.some(target => !enabled.some(row => row.name === target))) throw new Error("Project is not enabled")
    for (const target of targets) {
      try {
        profileLifecycle(target, fd => {
          if (op === "stop") {
            // A stopped/malformed profile must still be stoppable.
            stopProfile(target, fd)
            return
          }
          const profile = selectedProfile(target)
          const current = hostConfig(target, profile)
          assertDistinctProfiles([...enabled.filter(row => row.name !== target), { name: target, config: current }])
          const settings = selectedDockerSettings(target, profile, current)
          if (op === "restart") stopProfile(target, fd)
          else if (writerLaunchJournal(target).pending.length) throw new Error("Docker writer launch not settled; run tasker stop " + target)
          else if (writerStopJournal(target).pending.size) throw new Error("Docker writer stop not confirmed; run tasker stop " + target)
          else if (profileStopMarker(target).pending) throw new Error("Docker profile stop not confirmed; run tasker stop " + target)
          if (!dockerCall([...settings.args, "up", "-d", "--no-build", ...(op === "restart" ? ["--force-recreate"] : [])], false, settings.env, fd).ok)
            process.exitCode = 1
        })
      } catch (error) { console.error(target + ": " + error.message); process.exitCode = 1 }
    }
    return
  }
  if (!names.includes(name)) throw new Error("Unknown profile")
  if (op === "writer-broker" && args.length === 1) {
    const broker = profileLifecycle(name, () => serveWriter(name, selectedDockerSettings(name)))
    try {
      await broker.listening
      process.once("SIGINT", broker.close)
      process.once("SIGTERM", broker.close)
      console.log("Docker writer broker listening for " + name)
    } catch (error) {
      broker.close()
      throw error
    }
  } else if (op === "logs") {
    requireDocker(name, selectedProfile(name).raw)
    if (!task || task === "--follow") {
      if (!dockerCall(["logs", "--tail", "80", ...(task === "--follow" ? ["--follow"] : []), dockerName(name)]).ok) process.exitCode = 1
    } else if (args.length>3 || (args[2]&&args[2]!=="--follow")) throw new Error(usage)
    else if (!controllerCall("logs", name, [task,...(args[2]?[args[2]]:[])]).ok) process.exitCode = 1
  } else if (op === "doctor" && args.length === 1) {
    doctor(name)
  } else if (["retry","manual","auto","pause","resume","open","takeover","inspect"].includes(op) && args.length === 2) {
    if (!controllerCall(op, name, [task]).ok) process.exitCode = 1
  } else throw new Error(usage)
}
main().catch(error => { console.error("tasker:", error.message); process.exitCode = 1 })
