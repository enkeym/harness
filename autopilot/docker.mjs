import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { profileFile, profileRoot } from "./profiles.mjs"
import { config } from "./project.mjs"
import { lockFiles } from "./locks.mjs"

const composeFile = fileURLToPath(new URL("./docker/compose.yml", import.meta.url))
export const dockerName = name => "harness-autopilot-" + createHash("sha256").update(name).digest("hex").slice(0, 20)
export function dockerSettings(name, raw, root = profileRoot()) {
  if ((raw.backend ?? "docker") !== "docker") throw new Error("Not a Docker profile")
  if (typeof raw.dockerImage !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(raw.dockerImage))
    throw new Error("Configure dockerImage for " + name)
  const memory = raw.dockerMemoryMiB ?? 4096, cpus = raw.dockerCpus ?? 2
  if (!Number.isSafeInteger(memory) || memory < 512 || !Number.isFinite(cpus) || cpus <= 0)
    throw new Error("Invalid Docker CPU or memory limit")
  const profile = profileFile(name, root)
  const envName = raw.envFile ?? name + ".env"
  if (typeof envName !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.env$/.test(envName))
    throw new Error("Docker envFile must be a relative filename in the profile directory")
  const envFile = path.join(root, envName)
  const stat = fs.lstatSync(envFile)
  if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()))
    throw new Error("Docker env file must be owned by the current user, chmod 600")
  const home = path.join(root, "containers", name, "home")
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const homeStat = fs.lstatSync(home)
  if (!homeStat.isDirectory() || (homeStat.mode & 0o077) || (process.getuid && homeStat.uid !== process.getuid()))
    throw new Error("Docker HOME must be a private directory")
  const identity = lockFiles(root, config(profile, { allowDisabled: true, host: true }))
  const container = dockerName(name)
  return {
    container, home, profilePath: "/run/autopilot/" + name + ".json",
    args: ["compose", "--project-name", container, "--file", composeFile],
    env: { ...process.env, AUTOPILOT_IMAGE: raw.dockerImage, AUTOPILOT_CONTAINER: container,
      AUTOPILOT_UID: String(process.getuid?.() ?? 1000), AUTOPILOT_GID: String(process.getgid?.() ?? 1000),
      AUTOPILOT_CPUS: String(cpus), AUTOPILOT_MEMORY: String(memory), AUTOPILOT_HOME: home,
      AUTOPILOT_PROFILE: profile, AUTOPILOT_PROFILE_NAME: name, AUTOPILOT_ENV: envFile, AUTOPILOT_ENV_NAME: envName,
      AUTOPILOT_BOARD_LOCK: identity.boardFile, AUTOPILOT_REPOSITORY_LOCK: identity.repositoryFile,
      AUTOPILOT_BOARD_ID: identity.board, AUTOPILOT_REPOSITORY_ID: identity.repository }
  }
}
