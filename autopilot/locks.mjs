import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { hash } from "./state.mjs"

export function lockIdentity(c) {
  return { board: hash([c.gantus.origin, c.gantus.teamId]), repository: hash([c.host.toLowerCase(), c.project]) }
}
export function privateLockDirectory(root) {
  const directory = path.join(root, "locks")
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const dirStat = fs.lstatSync(directory)
  if (!dirStat.isDirectory() || (dirStat.mode & 0o077) || (process.getuid && dirStat.uid !== process.getuid()))
    throw Error("Lock directory must be private")
  return directory
}
function ensureLockFile(root, name) {
  const file = path.join(privateLockDirectory(root), name + ".lock")
  try { fs.closeSync(fs.openSync(file, "wx", 0o600)) } catch (e) { if (e.code !== "EEXIST") throw e }
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()))
    throw Error("Invalid shared lock file")
  return file
}
export function withLifecycleLock(root, container, operation) {
  const file = ensureLockFile(root, "lifecycle-" + container)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    if (!tryExclusiveLock(fd)) throw Error("Another Docker lifecycle operation is active")
    return operation(fd)
  } finally {
    fs.closeSync(fd)
  }
}
export function tryExclusiveLock(fd) {
  const conflict = 75
  const result = spawnSync("flock", ["-n", "-E", String(conflict), "3"], { stdio: ["ignore", "ignore", "inherit", fd] })
  if (result.status === conflict) return false
  if (result.error || result.status !== 0) throw Error("Could not acquire Docker lock")
  return true
}
export function lockFiles(root, c) {
  const identity = lockIdentity(c)
  return { ...identity, boardFile: ensureLockFile(root, "board-" + identity.board),
    repositoryFile: ensureLockFile(root, "repository-" + identity.repository) }
}
export function runtimeLocks(c, env = process.env) {
  const identity = lockIdentity(c)
  if (env.HARNESS_AUTOPILOT_DOCKER_BOARD !== identity.board || env.HARNESS_AUTOPILOT_DOCKER_REPOSITORY !== identity.repository)
    throw Error("Docker profile identity changed or shared locks are missing; recreate through autopilot CLI")
  const directory = "/run/autopilot/locks"
  const files = [path.join(directory,"repository.lock"),path.join(directory,"board.lock")]
  for (const file of files) if (!fs.lstatSync(file).isFile()) throw Error("Missing shared runtime lock")
  return files
}
