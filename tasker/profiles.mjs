import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { harnessEnvFile, harnessRoot, loadEnv, opencodeDefaultModel, opencodeDefaultModelEnv, readEnvFile, validOpencodeModel } from "../bin/env.mjs"

export const runtimeRoot = (home = os.homedir()) => path.join(home, ".config", "harness", "tasker")
export const legacyRoot = (home = os.homedir()) => path.join(home, ".config", "harness", "autopilot")
export const profileRoot = () => path.join(harnessRoot(), ".tasker")
export const ownedProfileEntry = stat => !process.getuid || stat.uid === process.getuid()
export function checkProfileDirectory(directory, stat, privateMode = true) {
  if (!stat.isDirectory() || !ownedProfileEntry(stat) || fs.realpathSync(directory) !== directory ||
      (stat.mode & (privateMode ? 0o077 : 0o022)))
    throw new Error("Invalid profile directory: " + directory)
}
export const validProfile = name => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(name) && name !== "all"
export function profileFile(name, root = profileRoot()) {
  if (!validProfile(name)) throw new Error("Invalid profile name")
  return path.join(root, name + ".json")
}
export function profileNames(root) {
  const roots = root === undefined ? [profileRoot(), runtimeRoot(), legacyRoot()] : [root]
  return [...new Set(roots.flatMap(directory => {
    if (!fs.existsSync(directory)) return []
    return fs.readdirSync(directory).filter(name => name.endsWith(".json") && validProfile(name.slice(0, -5))).map(name => name.slice(0, -5))
  }))].sort()
}

export function profileSources(name, { root = profileRoot(), runtime = runtimeRoot(), legacy = legacyRoot() } = {}) {
  const candidates = [
    ["checkout", profileFile(name, root)],
    ["runtime", profileFile(name, runtime)],
    ["legacy-autopilot", profileFile(name, legacy)]
  ]
  return candidates.filter(([, file]) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined)
    .map(([source, file]) => ({ source, file }))
}

export function profileLocation(name, roots) {
  const sources = profileSources(name, roots)
  if (sources.length > 1) return { file: sources[0].file, conflict: true, migrationRequired: false, sources }
  if (!sources.length) return { file: profileFile(name), conflict: false, migrationRequired: false, sources }
  const [{ source, file }] = sources
  return { file, conflict: false, migrationRequired: source === "legacy-autopilot", source, sources }
}

export function parseProfile(contents) {
  try {
    const raw = JSON.parse(contents)
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  throw new Error("Invalid profile JSON")
}

export function readProfile(file) {
  const directory = path.dirname(file)
  const strict = directory === profileRoot()
  checkProfileDirectory(directory, fs.lstatSync(directory), strict)
  const before = fs.lstatSync(file)
  const valid = stat => stat.isFile() && ownedProfileEntry(stat) && !(stat.mode & (strict ? 0o077 : 0o022))
  if (!valid(before))
    throw new Error(strict ? "Checkout profile JSON must be an owner-only regular file"
      : "Profile JSON must be a regular owner-controlled file")
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!valid(stat) || stat.ino !== before.ino || stat.dev !== before.dev)
      throw new Error(strict ? "Checkout profile JSON must be an owner-only regular file"
        : "Profile JSON must be a regular owner-controlled file")
    return parseProfile(fs.readFileSync(fd, "utf8"))
  } finally { fs.closeSync(fd) }
}

export function dockerEnvName(name, raw) {
  const envName = raw.envFile ?? name + ".env"
  if (typeof envName !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.env$/.test(envName))
    throw new Error("Docker envFile must be a relative filename in the profile directory")
  return envName
}

const platformEnv = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|COLORTERM|LANG|LANGUAGE|LC_[A-Z_]+|TMPDIR|TMP|TEMP|TZ|DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|SSH_AUTH_SOCK|BASH_ENV|HARNESS_TASKER_DOCKER_BOARD|HARNESS_TASKER_DOCKER_REPOSITORY)$/
const scopedEnv = /^(GANTUS_|GITLAB_|GLAB_|GIT_|SSH_|OPENCODE_CONFIG|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_STATE_HOME|XDG_CACHE_HOME|MCP_|TASKER_MANUAL_PRIORITIES$|AUTOPILOT_MANUAL_PRIORITIES$)/
const reservedEnv = /^(HARNESS_TASKER_|HOME$|USER$|LOGNAME$|XDG_RUNTIME_DIR$|BASH_ENV$|GIT_TERMINAL_PROMPT$|GIT_ASKPASS$|SSH_ASKPASS$|GANTUS_TASK_KEY_PREFIX$)/
const gitlabTransportEnv = /^(PATH|HOME|XDG_CONFIG_HOME|GLAB_CONFIG_DIR|SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE|https?_proxy|no_proxy|HTTPS?_PROXY|NO_PROXY)$/
export class MissingProfileCredentials extends Error {}
export const gitlabToken = env => env.GITLAB_TOKEN || env.GLAB_TOKEN || env.GITLAB_ACCESS_TOKEN
export const gitlabHost = env => env.GITLAB_HOST || env.GL_HOST
export const gitlabTransport = env => Object.fromEntries(Object.entries(env).filter(([key]) => gitlabTransportEnv.test(key)))
export function matchesGitlabHost(source, host) {
  const target = "https://" + host.toLowerCase()
  const url = URL.parse(source?.includes("://") ? source : "https://" + (source ?? ""))
  return url?.href === target + "/"
}

export function privateProfileEnv(file) {
  const directory = path.dirname(file)
  checkProfileDirectory(directory, fs.lstatSync(directory), directory === profileRoot())
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || (stat.mode & 0o077) || !ownedProfileEntry(stat))
    throw new Error("Profile env file must be a regular owner-only file (chmod 600): " + path.basename(file))
}
function localProfileEnv(raw, file) {
  const envFile = raw.envFile ? path.resolve(path.dirname(file), raw.envFile) : file.replace(/\.json$/, ".env")
  try { privateProfileEnv(envFile) } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
  const local = readEnvFile(envFile)
  if (Object.keys(local).some(key => reservedEnv.test(key))) throw new Error("Tasker runtime flags cannot be supplied by a profile")
  return local
}

export function diagnosticEnvironment(raw, file, harnessRoot, inherited = process.env) {
  const local = localProfileEnv(raw, file) ?? {}
  const common = inherited.HARNESS_TASKER_ISOLATED_ENV === "1" ? {} : readEnvFile(harnessEnvFile(harnessRoot))
  const gantusSource = Object.hasOwn(inherited, "GANTUS_SESSION_COOKIE") ? inherited : common
  const gitlabSource = gitlabToken(inherited) || !gitlabToken(common) ? inherited : common
  const targetOrigin = URL.parse(local.GANTUS_BASE_URL ?? "")?.origin
  const source = URL.parse(gantusSource.GANTUS_BASE_URL ?? "")
  const sameBoard = source && source.href === source.origin + "/" && source.origin === targetOrigin &&
    local.GANTUS_TEAM_ID === gantusSource.GANTUS_TEAM_ID && local.GANTUS_USER_ID === gantusSource.GANTUS_USER_ID
  return {
    gantusEnv: {
      ...local,
      GANTUS_GIT_REMOTE: local.GANTUS_GIT_REMOTE ?? raw.remote,
      GANTUS_SESSION_COOKIE: local.GANTUS_SESSION_COOKIE || (sameBoard ? gantusSource.GANTUS_SESSION_COOKIE : undefined)
    },
    gitlabEnv(host) {
      const transport = gitlabTransport(inherited)
      const profileToken = gitlabToken(local)
      if (profileToken && gitlabHost(local) && !matchesGitlabHost(gitlabHost(local), host))
        throw new Error("Profile GitLab token is configured for a different host")
      const hostToken = matchesGitlabHost(gitlabHost(gitlabSource), host) ? gitlabToken(gitlabSource) : undefined
      const fallbackUser = hostToken ? gitlabSource.GITLAB_USER_ID : [inherited, common]
        .find(env => env.GITLAB_USER_ID && matchesGitlabHost(gitlabHost(env), host))?.GITLAB_USER_ID
      return {
        ...transport,
        NO_PROMPT: "1",
        GITLAB_TOKEN: profileToken || hostToken || "",
        GITLAB_USER_ID: local.GITLAB_USER_ID || (!profileToken && fallbackUser) || ""
      }
    }
  }
}

export function profileEnvironment(raw, file, harnessRoot, inherited = process.env) {
  const local = localProfileEnv(raw, file)
  if (!local) throw new MissingProfileCredentials("Docker profile requires its own .env file")
  const shared = raw.sharedEnv ?? []
  if (!Array.isArray(shared) || shared.some(key => typeof key !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(key) || scopedEnv.test(key) || reservedEnv.test(key)))
    throw new Error("sharedEnv accepts only explicitly selected non-company environment variable names")
  const prefix = raw.taskKeyPrefix ?? "STR"
  if (typeof prefix !== "string" || !/^[A-Z][A-Z0-9]{0,15}$/.test(prefix)) throw new Error("Invalid taskKeyPrefix")
  const common = loadEnv({ harnessRoot, env: inherited })
  const runtime = { HARNESS_TASKER_ISOLATED_ENV: "1", GANTUS_TASK_KEY_PREFIX: prefix, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", SSH_ASKPASS: "/bin/false" }
  const ssh = "ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=2"
  const base = Object.fromEntries(Object.entries(common).filter(([key]) => platformEnv.test(key) || shared.includes(key)))
  const model = opencodeDefaultModel({ harnessRoot, env: inherited })
  delete base[opencodeDefaultModelEnv]
  if (model) base[opencodeDefaultModelEnv] = model
  const env = { GIT_SSH_COMMAND: ssh, ...base, ...local }
  if (env[opencodeDefaultModelEnv] && !validOpencodeModel(env[opencodeDefaultModelEnv]))
    throw new Error("Invalid OPENCODE_DEFAULT_MODEL")
  // An exact remote is part of the controller's existing Gantus preflight contract.
  env.GANTUS_GIT_REMOTE ??= raw.remote
  if (!gitlabToken(env)) throw new MissingProfileCredentials("An isolated profile requires its own GitLab token")
  return { env: { ...env, ...runtime }, isolated: true }
}
export function activateEnvironment(env) {
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key]
  Object.assign(process.env, env)
  // Never inherit a scope from the caller. Only the worker creates one.
  delete process.env.HARNESS_TASKER_SCOPE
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
