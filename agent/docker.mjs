import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createHash, randomUUID } from "node:crypto"
import { opencodeDefaultModelEnv, validOpencodeModel } from "../bin/env.mjs"
import { dockerEnvName, privateProfileEnv, profileFile, runtimeRoot } from "./profiles.mjs"
import { config } from "./project.mjs"
import { lockFiles, privateLockDirectory } from "./locks.mjs"
import { syncDirectory } from "./state.mjs"

const composeFile = fileURLToPath(new URL("./docker/compose.yml", import.meta.url))
const defaultDockerMemoryMiB = 8192
const defaultNetworkMtu = 1500
const minNetworkMtu = 576
export function hostNetworkMtu(root = "/sys/class/net") {
  let mtu = defaultNetworkMtu
  let entries
  try { entries = fs.readdirSync(root) } catch (error) {
    if (["ENOENT", "EACCES", "EPERM"].includes(error.code)) return mtu
    throw error
  }
  for (const entry of entries) {
    if (entry === "lo") continue
    const base = path.join(root, entry)
    try {
      if (fs.readFileSync(path.join(base, "operstate"), "utf8").trim() === "down") continue
    } catch (error) {
      if (error.code !== "ENOENT") continue
    }
    try {
      const value = Number(fs.readFileSync(path.join(base, "mtu"), "utf8").trim())
      if (Number.isSafeInteger(value) && value > 0) mtu = Math.min(mtu, value)
    } catch (error) {
      if (!["ENOENT", "EINVAL", "EACCES", "EPERM"].includes(error.code)) throw error
    }
  }
  return Math.max(minNetworkMtu, mtu)
}
export const dockerName = name => "harness-autopilot-" + createHash("sha256").update(name).digest("hex").slice(0, 20)
export const isDockerContainerId = id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)
export const writerTurnPattern = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}"
const writerTurnId = new RegExp(`^${writerTurnPattern}$`)
function recordExists(file) {
  let stat
  try { stat = fs.lstatSync(file) } catch (error) {
    if (error.code === "ENOENT") return false
    throw error
  }
  if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()))
    throw new Error("Invalid Docker lifecycle record")
  return true
}
function writeLifecycleRecord(file, contents) {
  const directory = path.dirname(file)
  const temporary = path.join(directory, ".lifecycle-" + randomUUID())
  const fd = fs.openSync(temporary, "wx", 0o600)
  try {
    try {
      fs.writeFileSync(fd, contents)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    fs.renameSync(temporary, file)
    syncDirectory(directory)
  } finally {
    try { fs.unlinkSync(temporary) } catch (error) { if (error.code !== "ENOENT") throw error }
  }
}
export function profileStopMarker(name, root = runtimeRoot()) {
  const directory = privateLockDirectory(root)
  const file = path.join(directory, "profile-stop-" + dockerName(name))
  const pending = recordExists(file)
  const controllerId = pending ? fs.readFileSync(file, "utf8") || null : null
  if (controllerId !== null && !isDockerContainerId(controllerId)) throw new Error("Invalid Docker controller stop record")
  return {
    pending,
    controllerId,
    begin() {
      if (!pending) fs.closeSync(fs.openSync(file, "wx", 0o600))
      syncDirectory(directory)
      syncDirectory(root)
    },
    bind(id) {
      if (controllerId === null) writeLifecycleRecord(file, id)
      else if (controllerId !== id) throw new Error("Docker controller identity changed")
    },
    complete() {
      fs.unlinkSync(file)
      syncDirectory(directory)
    }
  }
}
export function writerStopJournal(name, root = runtimeRoot()) {
  const directory = privateLockDirectory(root)
  const prefix = "writer-stop-" + dockerName(name) + "-"
  const fileFor = id => {
    if (!isDockerContainerId(id)) throw new Error("Invalid Docker writer stop record")
    return path.join(directory, prefix + id)
  }
  const pending = new Set()
  for (const entry of fs.readdirSync(directory)) {
    if (!entry.startsWith(prefix)) continue
    const id = entry.slice(prefix.length)
    if (!recordExists(fileFor(id))) throw new Error("Docker writer stop record disappeared")
    pending.add(id)
  }
  return {
    pending,
    record(id) {
      if (pending.has(id)) return
      fs.closeSync(fs.openSync(fileFor(id), "wx", 0o600))
      pending.add(id)
    },
    flush() {
      if (!pending.size) return
      syncDirectory(directory)
      syncDirectory(root)
    },
    confirm(id) {
      if (!pending.has(id)) return
      fs.unlinkSync(fileFor(id))
      syncDirectory(directory)
      pending.delete(id)
    }
  }
}
export function writerLaunchJournal(name, root = runtimeRoot()) {
  const directory = privateLockDirectory(root)
  const prefix = "writer-launch-" + dockerName(name) + "-"
  const fileFor = turn => path.join(directory, prefix + turn)
  const validBinding = ({ id, cycle, turn }) => typeof id === "string" && id.length > 0 &&
    Number.isSafeInteger(cycle) && cycle > 0 && typeof turn === "string" && writerTurnId.test(turn)
  function load(turn) {
    if (!writerTurnId.test(turn)) throw new Error("Invalid Docker writer launch record")
    const file = fileFor(turn)
    if (!recordExists(file)) throw new Error("Docker writer launch record changed")
    const row = JSON.parse(fs.readFileSync(file, "utf8"))
    if (row?.version !== 1 || row.turn !== turn || !validBinding(row) || typeof row.stopped !== "boolean" ||
        (row.startRequested !== undefined && typeof row.startRequested !== "boolean") ||
        (row.containerId === null ? row.startRequested === true || row.stopped !== (row.retirement === "unstarted") : !isDockerContainerId(row.containerId)) ||
        (row.retirement !== undefined && (
          !["removing", "unstarted", "unknown"].includes(row.retirement) ||
          row.stopped === (row.retirement === "removing") ||
          (row.retirement !== "unstarted" && row.containerId === null))))
      throw new Error("Invalid Docker writer launch record")
    return row
  }
  const records = new Map()
  for (const entry of fs.readdirSync(directory)) {
    if (!entry.startsWith(prefix)) continue
    const row = load(entry.slice(prefix.length))
    records.set(row.turn, row)
  }
  function current(row) {
    const stored = load(row.turn)
    if (stored.stopped || stored.id !== row.id || stored.cycle !== row.cycle ||
        stored.containerId !== row.containerId || stored.startRequested !== row.startRequested ||
        stored.retirement !== row.retirement)
      throw new Error("Docker writer launch record changed")
    return stored
  }
  function persist(row) {
    writeLifecycleRecord(fileFor(row.turn), JSON.stringify(row))
    records.set(row.turn, row)
    return row
  }
  const pending = () => [...records.values()].filter(row => !row.stopped)
  return {
    get pending() { return pending() },
    get records() { return [...records.values()] },
    reserve(binding) {
      if (!validBinding(binding)) throw new Error("Invalid Docker writer launch binding")
      const { id, cycle, turn } = binding
      if (recordExists(fileFor(turn)) || pending().some(row => row.id === id))
        throw new Error("Docker writer launch already recorded")
      const row = persist({ version: 1, id, cycle, turn, containerId: null, startRequested: false, stopped: false })
      syncDirectory(root)
      return row
    },
    cancel(binding, row) {
      if (!validBinding(binding)) throw new Error("Invalid Docker writer launch binding")
      const { id, cycle, turn } = binding
      if (row ? current(row).containerId !== null || row.startRequested !== false ||
          row.id !== id || row.cycle !== cycle || row.turn !== turn : recordExists(fileFor(turn)))
        throw new Error("Docker writer launch cannot be cancelled")
      const cancelled = persist({ version: 1, id, cycle, turn, containerId: null, startRequested: false,
        stopped: true, retirement: "unstarted" })
      syncDirectory(root)
      return cancelled
    },
    flush() {
      if (!pending().length) return
      syncDirectory(directory)
      syncDirectory(root)
    },
    bind(row, containerId) {
      const stored = current(row)
      if (!isDockerContainerId(containerId) || (stored.containerId !== null && stored.containerId !== containerId))
        throw new Error("Docker writer launch identity changed")
      return stored.containerId === containerId ? stored : persist({ ...stored, containerId })
    },
    armStart(row) {
      const stored = current(row)
      if (stored.startRequested !== false || stored.containerId === null)
        throw new Error("Docker writer start cannot be issued")
      persist({ ...stored, startRequested: true })
    },
    beginRemoval(row) {
      const stored = current(row)
      if (stored.containerId === null || stored.startRequested !== true)
        throw new Error("Docker writer launch cannot be removed")
      return stored.retirement === "removing" ? stored : persist({ ...stored, retirement: "removing" })
    },
    confirm(row, retirement) {
      const stored = current(row)
      if (stored.containerId === null) throw new Error("Docker writer launch has no container ID")
      return persist({ ...stored, stopped: true, retirement })
    }
  }
}
export const dockerHome = (name, root = runtimeRoot()) => path.join(root, "containers", name, "home")

export function dockerSettings(name, raw, root = runtimeRoot(), { file: profile = profileFile(name, root), validatedConfig } = {}) {
  if ((raw.backend ?? "docker") !== "docker") throw new Error("Not a Docker profile")
  if (typeof raw.dockerImage !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(raw.dockerImage))
    throw new Error("Configure dockerImage for " + name)
  const memory = raw.dockerMemoryMiB ?? defaultDockerMemoryMiB, cpus = raw.dockerCpus ?? 2
  if (!Number.isSafeInteger(memory) || memory < 512 || !Number.isFinite(cpus) || cpus <= 0)
    throw new Error("Invalid Docker CPU or memory limit")
  const envName = dockerEnvName(name, raw)
  const directory = path.dirname(profile)
  const envFile = path.join(directory, envName)
  privateProfileEnv(envFile)
  const home = dockerHome(name, root)
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const homeStat = fs.lstatSync(home)
  if (!homeStat.isDirectory() || (homeStat.mode & 0o077) || (process.getuid && homeStat.uid !== process.getuid()))
    throw new Error("Docker HOME must be a private directory")
  const profileConfig = validatedConfig ?? config(profile, { allowDisabled: true, host: true })
  const defaultModel = profileConfig.env[opencodeDefaultModelEnv]
  if (defaultModel && !validOpencodeModel(defaultModel)) throw new Error("Invalid OPENCODE_DEFAULT_MODEL")
  const identity = lockFiles(root, profileConfig)
  const container = dockerName(name)
  const writerDirectory = path.join(root, "writers", container)
  fs.mkdirSync(writerDirectory, { recursive: true, mode: 0o700 })
  const writerStat = fs.lstatSync(writerDirectory)
  if (!writerStat.isDirectory() || (writerStat.mode & 0o077) ||
      (process.getuid && writerStat.uid !== process.getuid()) || fs.realpathSync(writerDirectory) !== writerDirectory)
    throw new Error("Docker writer control directory must be private")
  return {
     container, home, writerDirectory, writerEnvFile: path.join(directory, name + ".writer.env"),
     taskKeyPrefix: profileConfig.taskKeyPrefix, setupScript: profileConfig.setupScript, defaultModel,
    writerCpus: cpus, writerMemory: Math.min(profileConfig.memory, memory * 1048576),
    uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000, profilePath: "/run/autopilot/" + name + ".json",
    args: ["compose", "--project-name", container, "--file", composeFile],
    env: { ...process.env, AUTOPILOT_IMAGE: raw.dockerImage, AUTOPILOT_CONTAINER: container,
       [opencodeDefaultModelEnv]: defaultModel ?? "",
      AUTOPILOT_UID: String(process.getuid?.() ?? 1000), AUTOPILOT_GID: String(process.getgid?.() ?? 1000),
      AUTOPILOT_CPUS: String(cpus), AUTOPILOT_MEMORY: String(memory), AUTOPILOT_HOME: home,
      AUTOPILOT_PROFILE: profile, AUTOPILOT_PROFILE_NAME: name, AUTOPILOT_ENV: envFile, AUTOPILOT_ENV_NAME: envName,
      AUTOPILOT_WRITER_DIRECTORY: writerDirectory,
      AUTOPILOT_NETWORK_MTU: String(hostNetworkMtu()),
      AUTOPILOT_BOARD_LOCK: identity.boardFile, AUTOPILOT_REPOSITORY_LOCK: identity.repositoryFile,
      AUTOPILOT_BOARD_ID: identity.board, AUTOPILOT_REPOSITORY_ID: identity.repository }
  }
}
