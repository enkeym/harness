import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { loadEnv, readEnvFile } from "../bin/env.mjs"

export const profileRoot = (home = os.homedir()) => path.join(home, ".config", "harness", "autopilot")
export const validProfile = name => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(name) && name !== "all"
export function profileFile(name, root = profileRoot()) {
  if (!validProfile(name)) throw new Error("Invalid profile name")
  return path.join(root, name + ".json")
}
export function profileNames(root = profileRoot()) {
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root).filter(name => name.endsWith(".json") && validProfile(name.slice(0, -5))).map(name => name.slice(0, -5)).sort()
}

const platformEnv = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|COLORTERM|LANG|LANGUAGE|LC_[A-Z_]+|TMPDIR|TMP|TEMP|TZ|DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|SYSTEMD_EXEC_PID|SSH_AUTH_SOCK|BASH_ENV|OPENCODE_DEFAULT_MODEL)$/
const scopedEnv = /^(GANTUS_|GITLAB_|GLAB_|GIT_|SSH_|OPENCODE_CONFIG|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_STATE_HOME|XDG_CACHE_HOME|MCP_)/
const reservedEnv = /^(HARNESS_AUTOPILOT_|HOME$|USER$|LOGNAME$|XDG_RUNTIME_DIR$|BASH_ENV$|GIT_TERMINAL_PROMPT$|GIT_ASKPASS$|SSH_ASKPASS$|GANTUS_TASK_KEY_PREFIX$)/
function privateFile(file) {
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || (stat.mode & 0o077) || (typeof process.getuid === "function" && stat.uid !== process.getuid()))
    throw new Error("Profile env file must be a regular owner-only file (chmod 600): " + path.basename(file))
}
export function profileEnvironment(raw, file, harnessRoot, inherited = process.env) {
  const sibling = file.replace(/\.json$/, ".env")
  const envFile = raw.envFile ? path.resolve(path.dirname(file), raw.envFile) : fs.existsSync(sibling) ? sibling : null
  if ((raw.backend ?? "docker") === "docker" && !envFile) throw new Error("Docker profile requires its own .env file")
  const shared = raw.sharedEnv ?? []
  if (!Array.isArray(shared) || shared.some(key => typeof key !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(key) || scopedEnv.test(key) || reservedEnv.test(key)))
    throw new Error("sharedEnv accepts only explicitly selected non-company environment variable names")
  const prefix = raw.taskKeyPrefix ?? "STR"
  if (typeof prefix !== "string" || !/^[A-Z][A-Z0-9]{0,15}$/.test(prefix)) throw new Error("Invalid taskKeyPrefix")
  const common = loadEnv({ harnessRoot, env: inherited })
  const runtime = { HARNESS_AUTOPILOT_ISOLATED_ENV: "1", GANTUS_TASK_KEY_PREFIX: prefix, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", SSH_ASKPASS: "/bin/false" }
  const ssh = "ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=2"
  if (!envFile) {
    // Compatibility for the original single-project installation.
    return { env: { GIT_SSH_COMMAND: ssh, ...common, ...runtime }, isolated: false }
  }
  privateFile(envFile)
  const local = readEnvFile(envFile)
  if (Object.keys(local).some(key => reservedEnv.test(key))) throw new Error("Autopilot runtime flags cannot be supplied by a profile")
  const base = Object.fromEntries(Object.entries(common).filter(([key]) => platformEnv.test(key) || shared.includes(key)))
  const env = { GIT_SSH_COMMAND: ssh, ...base, ...local }
  // An exact remote is part of the controller's existing Gantus preflight contract.
  env.GANTUS_GIT_REMOTE ??= raw.remote
  if (!env.GITLAB_TOKEN && !env.GITLAB_ACCESS_TOKEN && !env.GLAB_TOKEN) throw new Error("An isolated profile requires its own GitLab token")
  return { env: { ...env, ...runtime }, isolated: true }
}
export function activateEnvironment(env) {
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key]
  Object.assign(process.env, env)
  // Never inherit a scope from the caller. Only the worker creates one.
  delete process.env.HARNESS_AUTOPILOT_SCOPE
}
export function assertDistinctProfiles(profiles) {
  const boards = new Map(), remotes = new Map()
  if (profiles.length > 1 && profiles.some(item => !item.config.isolated))
    throw new Error("Multiple projects require a separate .env for every enabled profile")
  for (const { name, config } of profiles) {
    const board = JSON.stringify([config.gantus.origin, config.gantus.teamId])
    const remote = JSON.stringify([config.host.toLowerCase(), config.project])
    if (boards.has(board)) throw new Error("Board is shared by " + boards.get(board) + " and " + name + "; task-to-project routing is ambiguous")
    if (remotes.has(remote)) throw new Error("GitLab repository is shared by " + remotes.get(remote) + " and " + name)
    boards.set(board, name)
    remotes.set(remote, name)
  }
}
