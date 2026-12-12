#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { config } from "./project.mjs"
import { profileNames, profileFile, profileRoot, assertDistinctProfiles } from "./profiles.mjs"
import { dockerSettings, dockerName } from "./docker.mjs"

const template = fileURLToPath(new URL("./config.example.json", import.meta.url))
const usage = "autopilot projects | init NAME | status [NAME] [--json] | start/stop/restart NAME|--all | doctor NAME | sessions [NAME] [--json] | logs NAME [TASK/SESSION] [--follow] | inspect/open/takeover NAME TASK/SESSION | retry/manual/auto/pause/resume NAME TASK/SESSION"
function call(binary, args, capture = false, env = process.env) {
  const result = spawnSync(binary, args, { env, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", timeout: capture ? 30000 : 0 })
  return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "", error: result.error?.code ?? (result.status === 0 ? null : "exit " + result.status) }
}
function rawProfile(name) { return JSON.parse(fs.readFileSync(profileFile(name), "utf8")) }
function backend(name) {
  const value = rawProfile(name).backend ?? "docker"
  if (value !== "docker") throw new Error("Legacy native profile: stop the old service and migrate before enabling Docker: " + name)
  return value
}
function compose(name, args, capture = false) {
  const settings = dockerSettings(name, rawProfile(name))
  return call("docker", [...settings.args, ...args], capture, settings.env)
}
function dockerState(name) {
  const result = call("docker", ["inspect", "--format", "{{json .State}} {{.RestartCount}}", dockerName(name)], true)
  try {
    if (!result.ok) return null
    const split = result.stdout.trim().lastIndexOf(" ")
    return { ...JSON.parse(result.stdout.slice(0, split)), RestartCount: Number(result.stdout.trim().slice(split+1)) }
  } catch { return null }
}
function controllerCall(operation, name, args = [], capture = false) {
  backend(name)
  const settings = dockerSettings(name, rawProfile(name))
  const controllerArgs = [operation, settings.profilePath, ...args]
  const interactive = ["open","takeover"].includes(operation)
  if (dockerState(name)?.Running)
    return compose(name, ["exec", ...(interactive?[]:["-T"]), "agent", "node", "/opt/harness/autopilot/controller.mjs", ...controllerArgs], capture)
  if(interactive) throw new Error("Start Docker profile before opening an interactive session")
  if (operation === "retry") throw new Error("Start Docker profile before retry")
  if (operation === "doctor") return compose(name, ["run", "--rm", "--no-deps", "-T", "agent", ...controllerArgs], capture)
  return compose(name, ["run", "--rm", "--no-deps", "-T", "--entrypoint", "node", "agent", "/opt/harness/autopilot/controller.mjs", ...controllerArgs], capture)
}
function profileRows() {
  return profileNames().map(name => {
    try {
      const raw = JSON.parse(fs.readFileSync(profileFile(name), "utf8"))
      return { name, backend: raw.backend ?? "docker", enabled: raw.enabled === true, remote: typeof raw.remote === "string" ? raw.remote.replace(/^(https?:\/\/)[^/@]+@/, "$1[redacted]@") : null }
    } catch { return { name, enabled: false, error: "Invalid profile JSON" } }
  })
}
function enabledProfiles() {
  return profileRows().filter(row => row.enabled).map(({ name }) => { backend(name); return { name, config: config(profileFile(name), { host: true }) } })
}
function stateRow(name) {
  try {
    { backend(name);
      const current = dockerState(name)
      const service = { ActiveState: current?.Running ? "active" : current?.Status ?? "not-created", NRestarts: current?.RestartCount ?? "-" }
      const home = path.join(profileRoot(), "containers", name, "home")
      let startup = null
      try { startup = JSON.parse(fs.readFileSync(path.join(home, ".local/state/harness/autopilot/supervisor.json"), "utf8")) } catch {}
      if (!current && !fs.existsSync(home)) return { name, backend: "docker", service, data: null, error: "Container not created or Docker unavailable" }
      const result = controllerCall("status", name, ["--json"], true)
      let data
      try { if (result.ok) data = JSON.parse(result.stdout) } catch {}
      if (data && current?.Running && startup?.state === "circuit_open") data.health = "circuit_open"
      if (data) for (const job of data.jobs) if (job.checkout?.startsWith("/home/autopilot/")) job.checkout = path.join(home, job.checkout.slice("/home/autopilot/".length))
      return { name, backend: "docker", service, startup, data: data ?? null, error: current?.Running && startup?.state === "circuit_open" ? "Repeated startup failures; inspect logs and restart" : data ? null : "Controller status unavailable" }
    }
  } catch (error) { return { name, service: {}, data: null, error: error.message } }
}
function status(names, json, showHistory = false) {
  const rows = names.map(stateRow)
  if (json) { console.log(JSON.stringify(rows, null, 2)); return }
  console.table(rows.map(({ name, backend, service, startup, data, error }) => ({
    project: name, backend: backend ?? "-", service: service.ActiveState ?? "unknown", health: service.ActiveState === "active" && startup?.state === "circuit_open" ? "circuit_open" : data?.health ?? (data?.running ? "running" : "stopped"),
    active: data?.jobs.filter(job => job.active).length ?? 0,
    queued: data?.jobs.filter(job => job.mode === "auto" && !job.active && ["queued","claiming","building","ready","publishing"].includes(job.phase)).length ?? 0,
    manual: data?.ownership?.filter(row => row.mode === "manual").length ?? 0,
    paused: data?.ownership?.filter(row => row.mode === "paused").length ?? 0,
    review: data?.jobs.filter(job => job.phase === "awaiting_review").length ?? 0,
    blocked: data?.jobs.filter(job => job.phase === "blocked").length ?? 0,
    restarts: service.NRestarts ?? "-", lastPoll: data?.lastPoll ? new Date(data.lastPoll.at).toISOString() : "-",
    nextPoll: data?.nextPollAt ? new Date(data.nextPollAt).toISOString() : "-", problem: data?.pollError?.reason ?? error ?? ""
  })))
  const jobs=rows.flatMap(row=>(row.data?.jobs??[]).map(job=>({project:row.name,...job})))
  if(jobs.length) console.table(jobs.map(({project,key,phase,mode,sessionStatus,sessionID,cycle,retryAt,reason})=>({project,key,phase,mode,status:sessionStatus??"unknown",sessionID,cycle,retryAt:retryAt?new Date(retryAt).toISOString():null,reason})))
  if(showHistory) console.table(jobs.flatMap(job=>(job.sessions??[]).map(s=>({project:job.project,key:job.key,cycle:s.cycle,status:s.status,sessionID:s.sessionID,branch:s.branch}))))
  for(const job of jobs.filter(job=>job.mode==="manual"&&job.checkout)) console.log(job.project+"/"+job.key+" checkout: "+job.checkout)
  const ownership=rows.flatMap(row=>(row.data?.ownership??[]).map(item=>({project:row.name,...item})))
  if(ownership.length) console.table(ownership)
}
function init(name) {
  const file = profileFile(name)
  fs.mkdirSync(profileRoot(), { recursive: true, mode: 0o700 })
  const env = file.replace(/\.json$/, ".env")
  if (fs.existsSync(file) || fs.existsSync(env)) throw new Error("Profile already exists; no files overwritten")
  const example = JSON.parse(fs.readFileSync(template, "utf8"))
  example.envFile = name + ".env"
  Object.assign(example, { backend: "docker", dockerImage: "harness-autopilot:local", dockerMemoryMiB: 4096, dockerCpus: 2 })
  example.sharedEnv = []
  fs.writeFileSync(file, JSON.stringify(example, null, 2) + "\n", { mode: 0o600, flag: "wx" })
  fs.writeFileSync(env, "# Fill in your project-specific credentials; never commit this file.\nGANTUS_BASE_URL=\nGANTUS_TEAM_ID=\nGANTUS_USER_ID=\nGANTUS_SESSION_COOKIE=\nGANTUS_REVIEW_COLUMN_ID=\nGANTUS_REVIEW_FROM_COLUMN_IDS=\nGITLAB_TOKEN=\n", { mode: 0o600, flag: "wx" })
  console.log(file + "\n" + env + "\nSet the project fields and credentials, then set enabled=true.")
}
function main() {
  const [op, ...args] = process.argv.slice(2)
  if (!op || ["help", "--help", "-h"].includes(op)) { console.log(usage); return }
  if (op === "projects") { console.table(profileRows()); return }
  if (op === "init" && (args.length === 1 || (args.length === 2 && args[1] === "--docker"))) { init(args[0]); return }
  const names = profileNames()
  if (op === "status" || op === "sessions") {
    const positional = args.filter(arg => arg !== "--json")
    if (positional.length > 1 || (positional.length && !names.includes(positional[0]))) throw new Error("Unknown profile")
    status(positional.length ? positional : names, args.includes("--json"), op==="sessions")
    return
  }
  const [name, task] = args
  if (["start", "stop", "restart"].includes(op)) {
    if (args.length !== 1 || (name !== "--all" && !names.includes(name))) throw new Error("Specify a project or --all")
    // Stop must work even when credentials/config are broken. Other operations
    // validate the enabled registry so two projects cannot claim one board.
    const enabled = op === "stop" ? null : enabledProfiles()
    if (enabled) assertDistinctProfiles(enabled)
    const targets = name === "--all" ? (enabled ? enabled.map(row => row.name) : names) : [name]
    if (enabled && targets.some(target => !enabled.some(row => row.name === target))) throw new Error("Project is not enabled")
    for (const target of targets) {
      try {
        if (op === "stop") {
          // A stopped/malformed profile must still be stoppable.
          const current = dockerState(target)
          if (current && !["exited","created","dead"].includes(current.Status) && !call("docker", ["stop", dockerName(target)]).ok) process.exitCode = 1
          if (!current) {
            const engine = call("docker", ["info", "--format", "{{.ServerVersion}}"], true)
            if (!engine.ok) throw new Error("Docker daemon unavailable; stop was not confirmed")
          }
          continue
        }
        backend(target)
        if (op === "restart" && dockerState(target) && !compose(target, ["stop"]).ok) throw new Error("Cannot stop container")
        if (!compose(target, ["up", "-d", "--no-build", ...(op === "restart" ? ["--force-recreate"] : [])]).ok) process.exitCode = 1
      } catch (error) { console.error(target + ": " + error.message); process.exitCode = 1 }
    }
    return
  }
  if (!names.includes(name)) throw new Error("Unknown profile")
  if (op === "logs") {
    backend(name)
    if (!task || task === "--follow") {
      if (!call("docker", ["logs", "--tail", "80", ...(task === "--follow" ? ["--follow"] : []), dockerName(name)]).ok) process.exitCode = 1
    } else if (args.length>3 || (args[2]&&args[2]!=="--follow")) throw new Error(usage)
    else if (!controllerCall("logs", name, [task,...(args[2]?[args[2]]:[])]).ok) process.exitCode = 1
  } else if (op === "doctor" && args.length === 1) {
    if (!controllerCall("doctor", name).ok) process.exitCode = 1
  } else if (["retry","manual","auto","pause","resume","open","takeover","inspect"].includes(op) && args.length === 2) {
    if (!controllerCall(op, name, [task]).ok) process.exitCode = 1
  } else throw new Error(usage)
}
try { main() } catch (error) { console.error("Autopilot:", error.message); process.exitCode = 1 }
