#!/usr/bin/env node
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { config } from "./project.mjs"
import { profileNames, profileFile, profileRoot, assertDistinctProfiles } from "./profiles.mjs"

const controller = fileURLToPath(new URL("./controller.mjs", import.meta.url))
const template = fileURLToPath(new URL("./config.example.json", import.meta.url))
const usage = "autopilot projects | init NAME | status [NAME] [--json] | start/stop/restart NAME|--all | doctor NAME | logs NAME [TASK|--follow] | retry NAME TASK"
const unit = name => "harness-autopilot@" + name + ".service"
function call(binary, args, capture = false) {
  const result = spawnSync(binary, args, { encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", timeout: capture ? 30000 : 0 })
  return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "", error: result.error?.code ?? (result.status === 0 ? null : "exit " + result.status) }
}
function controllerCall(operation, name, args = [], capture = false) {
  return call(process.execPath, [controller, operation, profileFile(name), ...args], capture)
}
function sys(args, capture = false) { return call("systemctl", ["--user", ...args], capture) }
function profileRows() {
  return profileNames().map(name => {
    try {
      const raw = JSON.parse(fs.readFileSync(profileFile(name), "utf8"))
      return { name, enabled: raw.enabled === true, remote: typeof raw.remote === "string" ? raw.remote.replace(/^(https?:\/\/)[^/@]+@/, "$1[redacted]@") : null }
    } catch { return { name, enabled: false, error: "Invalid profile JSON" } }
  })
}
function enabledProfiles() {
  return profileRows().filter(row => row.enabled).map(({ name }) => ({ name, config: config(profileFile(name)) }))
}
function stateRow(name) {
  const service = sys(["show", unit(name), "--property=ActiveState,SubState,Result,NRestarts,UnitFileState"], true)
  const info = Object.fromEntries(service.stdout.trim().split("\n").filter(line => line.includes("=")).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]))
  const result = controllerCall("status", name, ["--json"], true)
  let data
  try { if (result.ok) data = JSON.parse(result.stdout) } catch {}
  return { name, service: info, systemdAvailable: service.ok, data: data ?? null, error: data ? null : "Controller status unavailable; run doctor " + name }
}
function status(names, json) {
  const rows = names.map(stateRow)
  if (json) { console.log(JSON.stringify(rows, null, 2)); return }
  console.table(rows.map(({ name, service, data, error }) => ({
    project: name, service: service.ActiveState ?? "unknown", health: data?.health ?? (data?.running ? "running" : "stopped"),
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
function init(name) {
  const file = profileFile(name)
  fs.mkdirSync(profileRoot(), { recursive: true, mode: 0o700 })
  const env = file.replace(/\.json$/, ".env")
  if (fs.existsSync(file) || fs.existsSync(env)) throw new Error("Profile already exists; no files overwritten")
  const example = JSON.parse(fs.readFileSync(template, "utf8"))
  example.envFile = name + ".env"
  example.sharedEnv = []
  fs.writeFileSync(file, JSON.stringify(example, null, 2) + "\n", { mode: 0o600, flag: "wx" })
  fs.writeFileSync(env, "# Fill in your project-specific credentials; never commit this file.\nGANTUS_BASE_URL=\nGANTUS_TEAM_ID=\nGANTUS_USER_ID=\nGANTUS_SESSION_COOKIE=\nGANTUS_REVIEW_COLUMN_ID=\nGANTUS_REVIEW_FROM_COLUMN_IDS=\nGITLAB_TOKEN=\n", { mode: 0o600, flag: "wx" })
  console.log(file + "\n" + env + "\nSet the project fields and credentials, then set enabled=true.")
}
function main() {
  const [op, ...args] = process.argv.slice(2)
  if (!op || ["help", "--help", "-h"].includes(op)) { console.log(usage); return }
  if (op === "projects") { console.table(profileRows()); return }
  if (op === "init" && args.length === 1) { init(args[0]); return }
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
    if (op !== "stop" && !sys(["daemon-reload"]).ok) throw new Error("Cannot reload systemd user units")
    for (const target of targets) {
      const command = op === "start" ? ["enable", "--now", unit(target)] : op === "stop" ? ["disable", "--now", unit(target)] : ["restart", unit(target)]
      if (!sys(command).ok) process.exitCode = 1
    }
    return
  }
  if (!names.includes(name)) throw new Error("Unknown profile")
  if (op === "logs") {
    if (task === "--follow") {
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
