import { spawnSync } from "node:child_process"
import os from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { parseEnv } from "../bin/env.mjs"
import { boardConfig, boardSnapshot, repositoryConfig, verifyGitlabAccess } from "./project.mjs"
import { dockerEnvName, gitlabHost, gitlabToken, gitlabTransport, matchesGitlabHost, profileLocation, readProfile } from "./profiles.mjs"
import { updateProfileEnv } from "./profile-storage.mjs"

const tokenPattern = /^[!-~]{1,4096}$/
const cookiePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=(?:[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+|"[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+")$/

function readSecret(prompt) {
  const result = spawnSync("bash", ["--noprofile", "--norc", "-c",
    'IFS= read -rsp "$1" value && printf "%s" "$value"', "autopilot-auth", prompt + ": "], {
    env: { PATH: process.env.PATH }, stdio: ["inherit", "pipe", "inherit"], encoding: "utf8", maxBuffer: 8192
  })
  process.stderr.write("\n")
  if (result.error) throw new Error("Could not read hidden terminal input; check that bash is installed")
  if (result.status !== 0) throw new Error("Authorization input cancelled")
  return result.stdout
}

function gitlabCredential(repository, local) {
  const transport = gitlabTransport(process.env)
  const host = repository.host.toLowerCase()
  if (!/^[a-z0-9][a-z0-9.-]*(?::\d+)?$/.test(host))
    throw new Error("Invalid GitLab host in profile remote")
  if (gitlabHost(local) && !matchesGitlabHost(gitlabHost(local), host))
    throw new Error("Profile GitLab host does not match its remote")
  const check = token => {
    if (!tokenPattern.test(token)) throw new Error("Invalid GitLab token format")
    verifyGitlabAccess({ ...repository, env: { ...transport, GITLAB_TOKEN: token, GITLAB_USER_ID: local.GITLAB_USER_ID } })
    return token
  }
  const glab = args => spawnSync("glab", args, { cwd: os.homedir(), env: transport, encoding: "utf8", timeout: 10000 })
  const saved = () => {
    const result = glab(["config", "get", "token", "--global", "--host", host])
    return result.status === 0 ? result.stdout.trim() : ""
  }
  for (const getToken of [() => gitlabToken(local), saved]) {
    const candidate = getToken()
    if (!candidate) continue
    try { return check(candidate) } catch (error) {
      if (!["auth", "identity"].includes(error.code)) throw error
    }
  }
  console.error("GitLab login for " + host)
  const login = spawnSync("glab", ["auth", "login", "--hostname", host], { cwd: os.homedir(), env: transport, stdio: "inherit" })
  if (login.error?.code === "ENOENT")
    return check(readSecret("GitLab token for " + host))
  if (login.status !== 0) throw new Error("GitLab login cancelled or failed")
  return check(saved() || readSecret("GitLab token for " + host))
}

function authorizedEnv(original, raw, repository) {
  const entries = parseEnv(original)
  const local = Object.fromEntries(entries.map(({ name, value }) => [name, value]))
  const config = boardConfig(raw, { ...local, GANTUS_GIT_REMOTE: local.GANTUS_GIT_REMOTE ?? raw.remote,
    GANTUS_SESSION_COOKIE: "session=pending" })
  const token = gitlabCredential(repository, local)
  const cookie = readSecret("Gantus cookie (name=value) for " + config.gantus.origin)
  if (!cookiePattern.test(cookie)) throw new Error("Expected one Gantus cookie in name=value format")
  try { boardSnapshot({ ...config, gantus: { ...config.gantus, cookie } }) } catch (error) {
    if (["network", "auth", "http"].includes(error.code)) throw new Error("Gantus check failed: " + error.message)
    throw new Error("Gantus check failed; verify the cookie, profile user and board")
  }
  const newline = original.includes("\r\n") ? "\r\n" : "\n"
  const lines = original.split(/\r?\n/)
  if (lines.at(-1) === "") lines.pop()
  for (const { name, line, end } of entries.reverse()) {
    if (["GITLAB_TOKEN", "GLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "GANTUS_SESSION_COOKIE"].includes(name))
      lines.splice(line, end - line + 1)
  }
  const quote = value => `"${value.replace(/["\\$`]/g, "\\$&")}"`
  lines.push("GITLAB_TOKEN=" + quote(token), "GANTUS_SESSION_COOKIE=" + quote(cookie))
  return lines.join(newline) + newline
}

export function authorizeProfile(name, { file, raw }, withLock) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("Auth requires an interactive terminal")
  const envName = dockerEnvName(name, raw)
  if (envName.toLowerCase().endsWith(".writer.env")) throw new Error("Auth requires a controller env file, not a writer env file")
  const envFile = path.join(path.dirname(file), envName)
  const repository = repositoryConfig(raw)
  updateProfileEnv(envFile, original => authorizedEnv(original, raw, repository), save => withLock(() => {
    const selected = profileLocation(name)
    if (selected.conflict || selected.file !== file || !isDeepStrictEqual(readProfile(file), raw))
      throw new Error("Profile JSON changed during authorization")
    save()
  }))
  console.log(name + ": credentials saved. Run agent restart " + name + " if it is running, then agent doctor " + name + ".")
}
