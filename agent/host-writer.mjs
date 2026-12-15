import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { envValue, opencodeDefaultModelEnv, validOpencodeModel } from "../bin/env.mjs"
import { hash } from "./state.mjs"
import { observeBuildProgress } from "./build-observations.mjs"
import { dockerName, writerLaunchJournal, writerTurnPattern } from "./docker.mjs"
import { dockerCall, dockerState, launchWriter, stoppedContainer, writerState } from "./docker-control.mjs"
import { runtimeRoot, validProfile } from "./profiles.mjs"
import { tryExclusiveLock, withLifecycleLock } from "./locks.mjs"

const dockerUnsetStartTime = Date.parse("0001-01-01T00:00:00Z")
const containerHomeDefault = "/home/autopilot"
const operations = new Set(["launch", "observe", "stop", "ping"])
const requestKeys = new Set(["operation", "id", "cycle", "turn"])
const writerTurnId = new RegExp(`^${writerTurnPattern}$`)
const sessionId = /^ses_[A-Za-z0-9_-]+$/
const imageName = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/
const providerKey = /^(PATH|LANG|LANGUAGE|LC_[A-Z0-9_]+|TZ|TMPDIR|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|(OPENCODE|ANTHROPIC|OPENAI|GEMINI|GOOGLE|VERTEX|AZURE|AWS|XAI|DEEPSEEK|MISTRAL|GROQ|TOGETHER|OPENROUTER|CEREBRAS|FIREWORKS|COHERE|PERPLEXITY|OLLAMA|LMSTUDIO)_[A-Z0-9_]+)$/
const writerMcpKey = /^WRITER_MCP_[A-Z0-9_]+$/
const forbiddenKey = /^(HOME|USER|LOGNAME|SHELL|GIT_|GITLAB_|GLAB_|GANTUS_|SSH_|MCP_|HARNESS_AUTOPILOT_|XDG_|BASH_ENV|GIT_ASKPASS|SSH_ASKPASS)/
const commitIdentityKey = /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)$/

function fail(message) {
  throw new Error(message)
}
function owned(stat) {
  return typeof process.getuid !== "function" || stat.uid === process.getuid()
}
function privateFile(file, label) {
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch (error) {
    if (error.code === "ENOENT") fail(label + " is missing")
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o077) || !owned(stat))
    fail(label + " must be an owner-only regular file")
  return stat
}
function sharedFile(file, label) {
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch (error) {
    if (error.code === "ENOENT") fail(label + " is missing")
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isFile() || !owned(stat))
    fail(label + " must be a regular owned file")
  return stat
}
function privateDirectory(directory, label) {
  let stat
  try {
    stat = fs.lstatSync(directory)
  } catch (error) {
    if (error.code === "ENOENT") fail(label + " is missing")
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077) || !owned(stat))
    fail(label + " must be a private directory")
  if (fs.realpathSync(directory) !== directory) fail(label + " must not traverse a link")
  return stat
}
function canonicalDirectory(directory, label) {
  let stat
  try {
    stat = fs.lstatSync(directory)
  } catch (error) {
    if (error.code === "ENOENT") fail(label + " is missing")
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || !owned(stat))
    fail(label + " must be a canonical directory")
  if (fs.realpathSync(directory) !== directory) fail(label + " must not traverse a link")
  return stat
}
function readJSON(file, label) {
  privateFile(file, label)
  let value
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    fail(label + " is not valid JSON")
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(label + " is not an object")
  return value
}
function mountPath(value, label) {
  if (typeof value !== "string" || !value.startsWith("/") || /[,\n\r\0]/.test(value))
    fail(label + " cannot be used as a bind mount")
  return value
}

function bindingFrom(request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) fail("Invalid writer request")
  for (const key of Object.keys(request)) if (!requestKeys.has(key)) fail("Unsupported writer request field: " + key)
  if (!operations.has(request.operation)) fail("Invalid writer operation")
  if (request.operation === "ping") {
    if (Object.keys(request).length !== 1) fail("Ping accepts no job binding")
    return null
  }
  if (typeof request.id !== "string" || !request.id || request.id.length > 256 || request.id.includes("\0"))
    fail("Invalid writer request id")
  if (!Number.isSafeInteger(request.cycle) || request.cycle <= 0) fail("Invalid writer request cycle")
  if (typeof request.turn !== "string" || !writerTurnId.test(request.turn)) fail("Invalid writer request turn")
  return { id: request.id, cycle: request.cycle, turn: request.turn }
}

export function writerRequest(name, settings, request, { root = runtimeRoot(), env = process.env } = {}) {
  if (!validProfile(name)) fail("Invalid writer profile name")
  if (!settings || typeof settings !== "object") fail("Missing writer settings")
  const binding = bindingFrom(request)
  if (request.operation === "ping") return preflight(name, settings, { root, env })
  if (request.operation === "launch") return launch(name, settings, binding, { root, env })
  const { row, result } = request.operation === "observe"
    ? observe(name, settings, binding, { root, env })
    : stop(name, settings, binding, { root, env })
  return snapshot(row, result, env)
}

function locateExecution(settings, id) {
  if (typeof settings.home !== "string" || !path.isAbsolute(settings.home)) fail("Writer settings require an absolute controller HOME")
  const home = settings.home
  canonicalDirectory(home, "Controller HOME")
  const stateBase = path.join(home, ".local", "state", "harness", "autopilot")
  canonicalDirectory(stateBase, "Controller state root")
  const jobName = hash(id)
  if (!/^[a-f0-9]{64}$/.test(jobName)) fail("Invalid job identity")
  const matches = []
  for (const entry of fs.readdirSync(stateBase, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue
    const stateRoot = path.join(stateBase, entry.name)
    const job = path.join(stateRoot, "jobs", jobName)
    let stat
    try {
      stat = fs.lstatSync(job)
    } catch (error) {
      if (error.code === "ENOENT") continue
      throw error
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue
    let execution
    try {
      execution = fs.lstatSync(path.join(job, "execution.json"))
    } catch (error) {
      if (error.code === "ENOENT") continue
      throw error
    }
    if (execution.isFile()) matches.push({ stateRoot, job })
  }
  if (matches.length !== 1) fail("Controller execution record is missing or ambiguous")
  return matches[0]
}

function validateExecution(record, binding, stateRoot, containerHome) {
  if (record.version !== 1) fail("Unsupported execution record version")
  if (record.id !== binding.id || record.cycle !== binding.cycle || record.turn !== binding.turn)
    fail("Execution identity changed")
  if (record.phase !== "build") fail("Writer execution is not a build phase")
  if (record.backend !== "docker") fail("Legacy native execution cannot launch a Docker writer")
  if (typeof record.root !== "string" || path.posix.normalize(record.root) !== record.root || record.root.includes("\0"))
    fail("Invalid execution state root")
  const prefix = containerHome + "/.local/state/harness/autopilot/"
  if (!record.root.startsWith(prefix)) fail("Execution state root is outside the controller HOME")
  const project = record.root.slice(prefix.length)
  if (!/^[a-f0-9]{64}$/.test(project)) fail("Invalid execution project identity")
  if (path.basename(stateRoot) !== project) fail("Execution project does not match its state root")
}

function heldLock(file) {
  sharedFile(file, "job.lock")
  const result = spawnSync("flock", ["-n", file, "true"], { encoding: "utf8", timeout: 10000 })
  if (result.error) fail("Could not inspect job.lock")
  if (result.status === 0) fail("job.lock is not held by the controller")
  if (result.status !== 1) fail("job.lock state is inconclusive")
}

function validateArgs(args) {
  if (!Array.isArray(args) || args.length < 6 || args.length > 16) fail("Invalid writer arguments")
  for (const value of args) {
    if (typeof value !== "string" || !value || value.includes("\0") || value.length > 262144)
      fail("Invalid writer argument")
  }
  if (args[0] !== "run") fail("Writer arguments must start with run")
  const seen = new Set()
  let session = false
  let agent = false
  let prompt = null
  let index = 1
  while (index < args.length) {
    const token = args[index]
    if (index === args.length - 1) {
      prompt = token
      index += 1
      break
    }
    if (token === "--standalone" || token === "--auto") {
      if (seen.has(token)) fail("Duplicate writer argument")
      seen.add(token)
      index += 1
      continue
    }
    if (token === "--format" || token === "--session" || token === "--agent" || token === "--model") {
      const value = args[index + 1]
      if (typeof value !== "string" || seen.has(token)) fail("Invalid writer argument " + token)
      if (token === "--format" && value !== "json") fail("Writer format must be json")
      if (token === "--session" && !sessionId.test(value)) fail("Invalid writer session")
      if (token === "--agent" && value !== "build") fail("Writer agent must be build")
      if (token === "--model" && !validOpencodeModel(value)) fail("Invalid writer model")
      seen.add(token)
      if (token === "--session") session = true
      if (token === "--agent") agent = true
      index += 2
      continue
    }
    fail("Unsupported writer argument: " + token)
  }
  if (!seen.has("--standalone") || !seen.has("--auto") || !seen.has("--format")) fail("Writer arguments are incomplete")
  if (session === agent) fail("Writer arguments require exactly one session or build agent")
  if (prompt === null || !prompt.trim()) fail("Writer arguments require a prompt")
  return args
}

function privateChild(directory, label) {
  try {
    fs.mkdirSync(directory, { mode: 0o700 })
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
  privateDirectory(directory, label)
  return directory
}

function validateWriterEnvironment(file) {
  privateFile(file, "Writer environment")
  const text = fs.readFileSync(file, "utf8")
  if (text.includes("\0")) fail("Writer environment contains a NUL byte")
  const keys = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!match) fail("Writer environment is malformed")
    const key = match[1]
    if (!commitIdentityKey.test(key) && (forbiddenKey.test(key) || !(providerKey.test(key) || writerMcpKey.test(key))))
      fail("Writer environment may contain only provider credentials, WRITER_MCP_* settings, platform settings and Git commit identity: " + key)
    const value = key === opencodeDefaultModelEnv ? envValue(match[2]) : ""
    if (value && !validOpencodeModel(value))
      fail("Invalid OPENCODE_DEFAULT_MODEL in writer environment")
    keys.push(key)
  }
  if (!keys.length) fail("Writer environment is empty")
  return keys
}

function writerImage(settings) {
  const image = settings.image ?? settings.env?.AUTOPILOT_IMAGE
  if (typeof image !== "string" || !imageName.test(image)) fail("Writer settings require a pinned image")
  return image
}

function writerEnvironmentFile(name, settings, root) {
  return settings.writerEnvFile ?? path.join(root, name + ".writer.env")
}

function preflight(name, settings, { root, env }) {
  controllerIdentity(settings)
  privateDirectory(settings.home, "Controller HOME")
  const image = writerImage(settings)
  const keys = validateWriterEnvironment(writerEnvironmentFile(name, settings, root))
  const directory = writerSocketDirectory(name, root, settings)
  privateChild(directory, "Writer socket directory")
  const socketPath = writerSocketPath(name, root, settings)
  const guardFile = path.join(directory, "guard.lock")
  const check = spawnSync("flock", ["-n", guardFile, "true"], { encoding: "utf8", timeout: 10000 })
  if (check.error) fail("Could not inspect the writer guard")
  if (check.status !== 0 && check.status !== 1) fail("Writer guard state is inconclusive")
  return { profile: dockerName(name), image, envKeys: keys, socketPath, private: true, guard: check.status === 1 }
}

function controllerIdentity(settings) {
  const containerHome = settings.containerHome ?? containerHomeDefault
  if (typeof containerHome !== "string" || !containerHome.startsWith("/") || containerHome === "/" ||
      path.posix.normalize(containerHome) !== containerHome) fail("Invalid controller HOME path")
  if ((settings.backend ?? "docker") !== "docker") fail("Legacy native profile cannot launch a Docker writer")
  if (typeof settings.home !== "string" || !path.isAbsolute(settings.home)) fail("Writer settings require an absolute controller HOME")
  return containerHome
}

function launch(name, settings, binding, { root, env }) {
  const containerHome = controllerIdentity(settings)
  const { stateRoot, job } = locateExecution(settings, binding.id)
  const record = readJSON(path.join(job, "execution.json"), "execution.json")
  validateExecution(record, binding, stateRoot, containerHome)
  privateDirectory(job, "Job directory")
  heldLock(path.join(job, "job.lock"))
  const cycle = path.join(job, "cycle-" + binding.cycle)
  privateDirectory(cycle, "Cycle directory")
  const request = readJSON(path.join(cycle, "writer-request.json"), "writer-request.json")
  const expected = ["version", "id", "cycle", "turn", "args"]
  for (const key of Object.keys(request)) if (!expected.includes(key)) fail("Unsupported writer-request field: " + key)
  if (request.version !== 1 || request.id !== binding.id || request.cycle !== binding.cycle || request.turn !== binding.turn)
    fail("Writer request identity changed")
  const args = validateArgs(request.args)
  const image = writerImage(settings)
  const uid = settings.uid ?? settings.env?.AUTOPILOT_UID ?? (typeof process.getuid === "function" ? process.getuid() : undefined)
  const gid = settings.gid ?? settings.env?.AUTOPILOT_GID ?? (typeof process.getgid === "function" ? process.getgid() : undefined)
  if (!Number.isSafeInteger(uid) || uid < 0 || !Number.isSafeInteger(gid) || gid < 0)
    fail("Writer settings require numeric user and group IDs")
  const { writerCpus, writerMemory } = settings
  if (!Number.isFinite(writerCpus) || writerCpus <= 0 || !Number.isSafeInteger(writerMemory) || writerMemory <= 0)
    fail("Writer settings require Docker CPU and memory limits")
  const taskKeyPrefix = settings.taskKeyPrefix
  if (typeof taskKeyPrefix !== "string" || !/^[A-Z][A-Z0-9]{0,15}$/.test(taskKeyPrefix))
    fail("Writer settings require a trusted task key prefix")
  const executionLock = path.join(cycle, "execution.lock")
  sharedFile(executionLock, "Execution lock")
  const serviceLock = path.join(stateRoot, "service.lock")
  sharedFile(serviceLock, "Service lock")
  const checkout = path.join(job, "repo")
  canonicalDirectory(checkout, "Checkout")
  const output = privateChild(path.join(cycle, "writer-output"), "Writer output")
  const writerHome = privateChild(path.join(job, "writer-home"), "Writer HOME")
  const envFile = writerEnvironmentFile(name, settings, root)
  const writerEnvKeys = validateWriterEnvironment(envFile)
  if (settings.defaultModel && !validOpencodeModel(settings.defaultModel)) fail("Invalid writer model")
  const jobContainer = path.posix.join(record.root, "jobs", hash(binding.id))
  const cycleContainer = path.posix.join(jobContainer, "cycle-" + binding.cycle)
  const checkoutContainer = path.posix.join(jobContainer, "repo")
  const outputContainer = path.posix.join(cycleContainer, "writer-output")
  const writerHomeContainer = path.posix.join(jobContainer, "writer-home")
  const controller = dockerState(name, null, env)
  if (!controller || typeof controller.Id !== "string") fail("Docker writer controller is not running")
  const writerArgs = [
    "--init", "--restart", "no", "--read-only",
    "--network", settings.container + "_default",
    "--cpus", String(writerCpus), "--memory", String(writerMemory),
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=256m",
    "--user", uid + ":" + gid,
    "--mount", "type=bind,src=" + mountPath(checkout, "Checkout") + ",dst=" + checkoutContainer,
    "--mount", "type=bind,src=" + mountPath(output, "Writer output") + ",dst=" + outputContainer,
    "--mount", "type=bind,src=" + mountPath(writerHome, "Writer HOME") + ",dst=" + writerHomeContainer,
    "--mount", "type=bind,src=" + mountPath(executionLock, "Execution lock") + ",dst=" + path.posix.join(outputContainer, "execution.lock") + ",readonly",
    "--mount", "type=bind,src=" + mountPath(serviceLock, "Service lock") + ",dst=" + path.posix.join(record.root, "service.lock") + ",readonly",
    "--env-file", mountPath(envFile, "Writer environment"),
    ...(settings.defaultModel && !writerEnvKeys.includes(opencodeDefaultModelEnv)
      ? ["--env", `${opencodeDefaultModelEnv}=${settings.defaultModel}`]
      : []),
    "--env", "HOME=" + writerHomeContainer,
    "--env", "HARNESS_AUTOPILOT_ISOLATED_ENV=1",
    "--env", "HARNESS_AUTOPILOT_SCOPE=" + path.posix.join(outputContainer, "scope.json"),
    "--env", "HARNESS_AUTOPILOT_WRITER=" + binding.turn,
    "--env", "GANTUS_TASK_KEY_PREFIX=" + taskKeyPrefix,
    "--env", "GIT_TERMINAL_PROMPT=0",
    ...(settings.setupScript ? ["--env", "HARNESS_AUTOPILOT_WRITER_SETUP=" + settings.setupScript] : []),
    "--workdir", checkoutContainer,
    "--entrypoint", "/bin/bash",
    image,
    "/opt/harness/agent/docker/writer-entrypoint.sh",
    ...args
  ]
  const containerId = launchWriter(name, { ...binding, controllerId: controller.Id }, writerArgs, { root, env })
  return { containerId, stopped: false, code: null, started: true }
}

function authoritative(settings, binding) {
  const containerHome = controllerIdentity(settings)
  const { stateRoot, job } = locateExecution(settings, binding.id)
  const record = readJSON(path.join(job, "execution.json"), "execution.json")
  validateExecution(record, binding, stateRoot, containerHome)
  return { stateRoot, job, record }
}

export function writerExecutionLock(settings, row) {
  const { job } = authoritative(settings, row)
  privateDirectory(job, "Job directory")
  const cycle = path.join(job, "cycle-" + row.cycle)
  privateDirectory(cycle, "Cycle directory")
  return path.join(cycle, "execution.lock")
}

function recordedLaunch(name, binding, root, allowMissing = false) {
  const journal = writerLaunchJournal(name, root)
  const row = journal.records.find(item => item.turn === binding.turn)
  if (!row && !allowMissing) fail("Writer launch is not recorded")
  if (row && (row.id !== binding.id || row.cycle !== binding.cycle)) fail("Writer launch identity changed")
  return { journal, row }
}

function neverStarted(state) {
  return state.Status === "created" && stoppedContainer(state) &&
    typeof state.StartedAt === "string" && Date.parse(state.StartedAt) === dockerUnsetStartTime
}

function outcome(state, row) {
  const started = typeof state.StartedAt === "string" &&
    /^\d{4}-\d{2}-\d{2}T/.test(state.StartedAt) &&
    Date.parse(state.StartedAt) > dockerUnsetStartTime
  const exited = state.Status === "exited" && stoppedContainer(state)
  const stopped = (exited && started) || (neverStarted(state) && row.startRequested === false)
  return { started, stopped, code: exited && started && Number.isSafeInteger(state.ExitCode) ? state.ExitCode : null }
}

function containerLog(id, env, tail = 200, limit = 131072) {
  const result = spawnSync("docker", ["logs", "--tail", String(tail), id], {
    encoding: "utf8", timeout: 30000, maxBuffer: 8 * 1024 * 1024, env
  })
  if (result.error || result.status !== 0) return ""
  const logs = String(result.stdout ?? "") + String(result.stderr ?? "")
  return logs.length > limit ? logs.slice(logs.length - limit) : logs
}

function snapshot(row, result, env) {
  const value = { containerId: row.containerId, stopped: result.stopped, code: result.code, started: result.started }
  if (result.stopped && !row.retirement) value.log = containerLog(row.containerId, env)
  return value
}

const sessionFileLimitBytes = 16 * 1024

function writerSession(settings, binding) {
  const { job, record } = authoritative(settings, binding)
  const output = path.join(job, "cycle-" + binding.cycle, "writer-output")
  privateDirectory(output, "Writer output")
  const fd = fs.openSync(path.join(output, "session.json"),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || !owned(stat) || stat.size > sessionFileLimitBytes) return null
    const data = Buffer.alloc(sessionFileLimitBytes + 1)
    const bytes = fs.readSync(fd, data)
    if (bytes > sessionFileLimitBytes) return null
    const session = JSON.parse(data.toString("utf8", 0, bytes))
    const checkout = path.posix.join(record.root, "jobs", hash(binding.id), "repo")
    if (session?.cycle !== binding.cycle || session.root !== checkout ||
        typeof session.sessionID !== "string" || !sessionId.test(session.sessionID)) return null
    return session
  } finally {
    fs.closeSync(fd)
  }
}

async function writerProgress(settings, request, value, env) {
  try {
    const session = writerSession(settings, request)
    if (!session) return null
    const child = spawn("docker", ["logs", value.containerId], {
      env, stdio: ["ignore", "pipe", "ignore"], timeout: 30000, killSignal: "SIGKILL"
    })
    const [[code], progress] = await Promise.all([
      once(child, "close"),
      observeBuildProgress(child.stdout, session.sessionID, session.root)
    ])
    return code === 0 ? progress : null
  } catch {
    return null
  }
}

function retired(row) {
  return { row, result: { started: row.retirement === "unstarted" ? false : null, stopped: true, code: null } }
}

function removeCreatedWriter(profile, journal, row, lockFile, env, lifecycleLock) {
  sharedFile(lockFile, "Execution lock")
  const fd = fs.openSync(lockFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (!fs.fstatSync(fd).isFile() || !tryExclusiveLock(fd)) fail("Writer execution lock is unavailable")
    const state = writerState(profile, row.containerId, row, env)
    if (!neverStarted(state)) fail("Docker writer changed before removal for " + state.Id)
    const pending = journal.beginRemoval(row)
    const removal = dockerCall(["rm", state.Id], true, env, lifecycleLock, fd)
    if (!removal.ok || writerState(profile, state.Id, pending, env, true))
      fail("Docker writer removal not confirmed for " + state.Id)
    return retired(journal.confirm(pending, "unstarted"))
  } finally {
    fs.closeSync(fd)
  }
}

export function settleManagedWriter(name, journal, row, { env = process.env, lifecycleLock, executionLock } = {}) {
  const profile = dockerName(name)
  if (row.stopped && row.retirement) return retired(row)
  const canCancel = lifecycleLock !== undefined && row.containerId === null && row.startRequested === false
  const canConfirmRemoval = lifecycleLock !== undefined && row.retirement === "removing"
  let state = writerState(profile, row.containerId, row, env, canCancel || canConfirmRemoval)
  if (!state) {
    const settled = canCancel ? journal.cancel(row, row) : journal.confirm(row, "unknown")
    return retired(settled)
  }
  let result = outcome(state, row)
  if (row.stopped) {
    if (!result.stopped) fail("Writer stop is no longer confirmed for " + state.Id)
    return { row, result }
  }
  row = journal.bind(row, state.Id)
  if (!result.stopped && lifecycleLock !== undefined) {
    if (row.startRequested === true && neverStarted(state))
      return removeCreatedWriter(profile, journal, row, executionLock(row), env, lifecycleLock)
    if (!dockerCall(["stop", state.Id], true, env, lifecycleLock).ok) fail("Docker writer stop failed for " + state.Id)
    state = writerState(profile, state.Id, row, env)
    result = outcome(state, row)
    if (!result.stopped) fail("Docker writer stop not confirmed for " + state.Id)
  }
  if (result.stopped) row = journal.confirm(row)
  return { row, result }
}

function observe(name, settings, binding, { root, env }) {
  return withLifecycleLock(root, dockerName(name), () => {
    authoritative(settings, binding)
    const { journal, row } = recordedLaunch(name, binding, root)
    const settled = settleManagedWriter(name, journal, row, { env })
    return settled
  })
}

function stop(name, settings, binding, { root, env }) {
  return withLifecycleLock(root, dockerName(name), fd => {
    authoritative(settings, binding)
    const { journal, row } = recordedLaunch(name, binding, root, true)
    const settled = row ? settleManagedWriter(name, journal, row, { env, lifecycleLock: fd,
      executionLock: current => writerExecutionLock(settings, current) }) : retired(journal.cancel(binding))
    return settled
  })
}

export const writerSocketContainerPath = "/run/autopilot/writer/socket"

export function writerSocketName(name) {
  if (!validProfile(name)) fail("Invalid writer profile name")
  return "socket"
}

export function writerSocketDirectory(name, root = runtimeRoot(), settings = null) {
  if (!validProfile(name)) fail("Invalid writer profile name")
  if (settings?.writerDirectory !== undefined) {
    if (typeof settings.writerDirectory !== "string" || !path.isAbsolute(settings.writerDirectory))
      fail("Writer control directory must be absolute")
    return settings.writerDirectory
  }
  if (typeof root !== "string" || !path.isAbsolute(root)) fail("Writer socket root must be absolute")
  return path.join(root, "writers", dockerName(name))
}

export function writerSocketPath(name, root = runtimeRoot(), settings = null) {
  const file = path.join(writerSocketDirectory(name, root, settings), writerSocketName(name))
  if (Buffer.byteLength(file) > 100) fail("Writer socket path is too long")
  return file
}

function openWriterGuard(directory, flags = 0) {
  const file = path.join(directory, "guard.lock")
  const fd = fs.openSync(file, flags | fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || !owned(stat) || (stat.mode & 0o077)) fail("Invalid writer broker lock")
    return fd
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

export function assertWriterBrokerStopped(name) {
  const directory = writerSocketDirectory(name)
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })) return
  privateDirectory(directory, "Writer socket directory")
  let guard
  try { guard = openWriterGuard(directory) } catch (error) {
    if (error.code === "ENOENT") return
    throw error
  }
  try {
    if (!tryExclusiveLock(guard)) fail("Stop the writer broker before migration")
  } finally {
    fs.closeSync(guard)
  }
}

async function handleConnection(socket, name, settings, options) {
  socket.setEncoding("utf8")
  let buffer = ""
  try {
    for await (const chunk of socket) {
      buffer += chunk
      if (buffer.length > 2 * 1024 * 1024) {
        socket.destroy()
        return
      }
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        if (!socket.writable) return
        let response
        try {
          const request = JSON.parse(line)
          const value = writerRequest(name, settings, request, options)
          if (request.operation === "observe" && value.stopped && value.started && value.code === 0)
            value.progress = await writerProgress(settings, request, value, options.env)
          response = { ok: true, value }
        } catch (error) {
          response = { ok: false, error: { message: error.message, code: error.code ?? null } }
        }
        if (socket.writable) socket.write(JSON.stringify(response) + "\n")
      }
    }
  } catch {
    socket.destroy()
  }
}

export function serveWriter(name, settings, { root = runtimeRoot(), env = process.env } = {}) {
  if (process.platform === "win32") fail("Writer broker requires POSIX UNIX sockets")
  if (!settings || typeof settings !== "object") fail("Missing writer settings")
  const directory = writerSocketDirectory(name, root, settings)
  privateChild(directory, "Writer socket directory")
  const socketPath = writerSocketPath(name, root, settings)
  const guard = openWriterGuard(directory, fs.constants.O_CREAT)
  try {
    if (!tryExclusiveLock(guard)) fail("Another writer broker owns this profile")
    const socket = fs.lstatSync(socketPath, { throwIfNoEntry: false })
    if (socket) {
      if (!socket.isSocket() || !owned(socket)) fail("Invalid writer socket path")
      fs.unlinkSync(socketPath)
    }
  } catch (error) {
    fs.closeSync(guard)
    throw error
  }
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    handleConnection(socket, name, settings, { root, env })
  })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    for (const socket of sockets) socket.destroy()
    server.close()
    fs.closeSync(guard)
  }
  const listening = new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => {
      try {
        fs.chmodSync(socketPath, 0o600)
        resolve({ socketPath })
      } catch (error) {
        reject(error)
      }
    })
  }).catch(error => {
    close()
    throw error
  })
  return { socketPath, server, listening, close }
}

export function writerLogs(name, settings, request, { root = runtimeRoot(), env = process.env, tail = 2000, limit = 131072 } = {}) {
  if (!validProfile(name)) fail("Invalid writer profile name")
  if (!settings || typeof settings !== "object") fail("Missing writer settings")
  if (!Number.isSafeInteger(tail) || tail <= 0 || tail > 10000) fail("Invalid Docker log tail")
  if (!Number.isSafeInteger(limit) || limit < 1024 || limit > 1048576) fail("Invalid Docker log limit")
  const binding = bindingFrom(request)
  authoritative(settings, binding)
  const { row } = recordedLaunch(name, binding, root)
  if (row.containerId === null) fail("Writer launch has no container identity")
  if (row.retirement && row.stopped) fail("Writer container was removed for " + row.containerId)
  const result = spawnSync("docker", ["logs", "--tail", String(tail), row.containerId], {
    encoding: "utf8", timeout: 30000, maxBuffer: 8 * 1024 * 1024, env
  })
  if (result.error || result.status !== 0) fail("Docker writer logs failed for " + row.containerId)
  const logs = String(result.stdout ?? "") + String(result.stderr ?? "")
  return { containerId: row.containerId, logs: logs.length > limit ? logs.slice(logs.length - limit) : logs }
}
