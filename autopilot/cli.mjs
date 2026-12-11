#!/usr/bin/env node
import fs from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { config } from "./project.mjs"
import { profileNames, profileFile, profileRoot, assertDistinctProfiles } from "./profiles.mjs"
import { dockerSettings, dockerName } from "./docker.mjs"

const controller = fileURLToPath(new URL("./controller.mjs", import.meta.url))
const template = fileURLToPath(new URL("./config.example.json", import.meta.url))
const usage = "autopilot projects | init NAME [--docker] | status [NAME] [--json] | start/stop/restart NAME|--all | doctor NAME | logs NAME [TASK|--follow] | retry NAME TASK"
const unit = name => "harness-autopilot@" + name + ".service"
function call(binary, args, capture = false, env = process.env) {
  const result = spawnSync(binary, args, { env, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", timeout: capture ? 30000 : 0 })
  return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "", error: result.error?.code ?? (result.status === 0 ? null : "exit " + result.status) }
}
function rawProfile(name) { return JSON.parse(fs.readFileSync(profileFile(name), "utf8")) }
function backend(name) {
  const value = rawProfile(name).backend ?? "systemd"
  if (!["systemd", "docker"].includes(value)) throw new Error("Unknown profile backend: " + name)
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
  if (backend(name) !== "docker") return call(process.execPath, [controller, operation, profileFile(name), ...args], capture)
  const settings = dockerSettings(name, rawProfile(name))
  const controllerArgs = [operation, settings.profilePath, ...args]
  if (dockerState(name)?.Running)
    return compose(name, ["exec", "-T", "agent", "node", "/opt/harness/autopilot/controller.mjs", ...controllerArgs], capture)
  if (operation === "retry") throw new Error("Start Docker profile before retry")
  return compose(name, ["run", "--rm", "--no-deps", "-T", "agent", ...controllerArgs], capture)
}
function sys(args, capture = false) { return call("systemctl", ["--user", ...args], capture) }
function profileRows() {
  return profileNames().map(name => {
    try {
      const raw = JSON.parse(fs.readFileSync(profileFile(name), "utf8"))
      return { name, backend: raw.backend ?? "systemd", enabled: raw.enabled === true, remote: typeof raw.remote === "string" ? raw.remote.replace(/^(https?:\/\/)[^/@]+@/, "$1[redacted]@") : null }
    } catch { return { name, enabled: false, error: "Invalid profile JSON" } }
  })
}
function enabledProfiles() {
  return profileRows().filter(row => row.enabled).map(({ name }) => ({ name, config: config(profileFile(name)) }))
}
function stateRow(name) {
  try {
    if (backend(name) === "docker") {
      const current = dockerState(name)
      const service = { ActiveState: current?.Running ? "active" : current?.Status ?? "not-created", NRestarts: current?.RestartCount ?? "-" }
      if (!current) return { name, backend: "docker", service, data: null, error: "Container not created or Docker unavailable" }
      const result = controllerCall("status", name, ["--json"], true)
      let data
      try { if (result.ok) data = JSON.parse(result.stdout) } catch {}
      return { name, backend: "docker", service, data: data ?? null, error: data ? null : "Controller status unavailable" }
    }
    return systemdStateRow(name)
  } catch (error) { return { name, service: {}, data: null, error: error.message } }
}
function systemdStateRow(name) {
  const service = sys(["show", unit(name), "--property=ActiveState,SubState,Result,NRestarts,UnitFileState"], true)
  const info = Object.fromEntries(service.stdout.trim().split("\n").filter(line => line.includes("=")).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]))
  const result = controllerCall("status", name, ["--json"], true)
  let data
  try { if (result.ok) data = JSON.parse(result.stdout) } catch {}
  return { name, backend: "systemd", service: info, systemdAvailable: service.ok, data: data ?? null, error: data ? null : "Controller status unavailable; run doctor " + name }
}
function status(names, json) {
  const rows = names.map(stateRow)
  if (json) { console.log(JSON.stringify(rows, null, 2)); return }
  console.table(rows.map(({ name, backend, service, data, error }) => ({
    project: name, backend: backend ?? "-", service: service.ActiveState ?? "unknown", health: data?.health ?? (data?.running ? "running" : "stopped"),
    active: data?.jobs.filter(job => job.active).length ?? 0,
    queued: data?.jobs.filter(job => !job.active && ["queued","claiming","building","ready","publishing"].includes(job.phase)).length ?? 0,
    review: data?.jobs.filter(job => job.phase === "awaiting_review").length ?? 0,
    blocked: data?.jobs.filter(job => job.phase === "blocked").length ?? 0,
    restarts: service.NRestarts ?? "-", lastPoll: data?.lastPoll ? new Date(data.lastPoll.at).toISOString() : "-",
    nextPoll: data?.nextPollAt ? new Date(data.nextPollAt).toISOString() : "-", problem: data?.pollError?.reason ?? error ?? ""
  })))
  if (rows.length === 1 && rows[0].data) {
    console.table(rows[0].data.jobs.map(({ key, phase, active, branch, mr, sessionID, reason }) => ({ key, phase, active, branch, mr, sessionID, reason })))
  }
}
function init(name, useDocker = false) {
  const file = profileFile(name)
  fs.mkdirSync(profileRoot(), { recursive: true, mode: 0o700 })
  const env = file.replace(/\.json$/, ".env")
  if (fs.existsSync(file) || fs.existsSync(env)) throw new Error("Profile already exists; no files overwritten")
  const example = JSON.parse(fs.readFileSync(template, "utf8"))
  example.envFile = name + ".env"
  example.backend = useDocker ? "docker" : "systemd"
  if (useDocker) Object.assign(example, { dockerImage: "harness-autopilot:local", dockerMemoryMiB: 4096, dockerCpus: 2 })
  example.sharedEnv = []
  fs.writeFileSync(file, JSON.stringify(example, null, 2) + "\n", { mode: 0o600, flag: "wx" })
  fs.writeFileSync(env, "# Fill in your project-specific credentials; never commit this file.\nGANTUS_BASE_URL=\nGANTUS_TEAM_ID=\nGANTUS_USER_ID=\nGANTUS_SESSION_COOKIE=\nGANTUS_REVIEW_COLUMN_ID=\nGANTUS_REVIEW_FROM_COLUMN_IDS=\nGITLAB_TOKEN=\n", { mode: 0o600, flag: "wx" })
  console.log(file + "\n" + env + "\nSet the project fields and credentials, then set enabled=true.")
}
function main() {
  const [op, ...args] = process.argv.slice(2)
  if (!op || ["help", "--help", "-h"].includes(op)) { console.log(usage); return }
  if (op === "projects") { console.table(profileRows()); return }
  if (op === "init" && (args.length === 1 || (args.length === 2 && args[1] === "--docker"))) { init(args[0], args[1] === "--docker"); return }
  const names = profileNames()
  if (op === "status") {
    const positional = args.filter(arg => arg !== "--json")
    if (positional.length > 1 || (positional.length && !names.includes(positional[0]))) throw new Error("Unknown profile")
    status(positional.length ? positional : names, args.includes("--json"))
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
          if (current?.Running && !call("docker", ["stop", dockerName(target)]).ok) process.exitCode = 1
          const service = sys(["show", unit(target), "--property=LoadState", "--value"], true)
          if (service.ok && service.stdout.trim() === "loaded" && !sys(["disable", "--now", unit(target)]).ok) process.exitCode = 1
          continue
        }
        if (backend(target) === "docker") {
          const native = sys(["is-active", unit(target)], true)
          if (native.ok) throw new Error("Stop the systemd instance before switching backend")
          // up reconciles image/config changes; restart also reloads the read-only profile.
          if (op === "restart" && dockerState(target)?.Running && !compose(target, ["stop"]).ok) throw new Error("Cannot stop container")
          if (!compose(target, ["up", "-d", "--no-build", ...(op === "restart" ? ["--force-recreate"] : [])]).ok) process.exitCode = 1
        } else {
          if (dockerState(target)?.Running) throw new Error("Stop the Docker instance before switching backend")
          if (!sys(["daemon-reload"]).ok) throw new Error("Cannot reload systemd user units")
          const command = op === "start" ? ["enable", "--now", unit(target)] : ["restart", unit(target)]
          if (!sys(command).ok) process.exitCode = 1
        }
      } catch (error) { console.error(target + ": " + error.message); process.exitCode = 1 }
    }
    return
  }
  if (!names.includes(name)) throw new Error("Unknown profile")
  if (op === "logs") {
    if (backend(name) === "docker" && (!task || task === "--follow")) {
      if (!compose(name, ["logs", "--tail", "80", ...(task === "--follow" ? ["--follow"] : []), "agent"]).ok) process.exitCode = 1
    } else if (task === "--follow") {
      if (!call("journalctl", ["--user", "-u", unit(name), "-f"]).ok) process.exitCode = 1
    } else if (task) {
      if (!controllerCall("logs", name, [task]).ok) process.exitCode = 1
    } else if (!call("journalctl", ["--user", "-u", unit(name), "-n", "80", "--no-pager"]).ok) process.exitCode = 1
  } else if (op === "doctor" && args.length === 1) {
    if (!controllerCall("doctor", name).ok) process.exitCode = 1
  } else if (op === "retry" && args.length === 2) {
    if (!controllerCall("retry", name, [task]).ok) process.exitCode = 1
  } else throw new Error(usage)
}
try { main() } catch (error) { console.error("Autopilot:", error.message); process.exitCode = 1 }
