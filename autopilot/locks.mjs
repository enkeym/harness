import fs from "node:fs"
import path from "node:path"
import { hash } from "./state.mjs"

export function lockIdentity(c) {
  return { board: hash([c.gantus.origin, c.gantus.teamId]), repository: hash([c.host.toLowerCase(), c.project]) }
}
export function lockFiles(root, c) {
  const identity = lockIdentity(c)
  const directory = path.join(root, "locks")
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(directory).isDirectory() || (fs.statSync(directory).mode & 0o077)) throw Error("Lock directory must be private")
  const ensure = (kind,id) => {
    const file = path.join(directory, kind + "-" + id + ".lock")
    try { fs.closeSync(fs.openSync(file, "wx", 0o600)) } catch (e) { if (e.code !== "EEXIST") throw e }
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw Error("Invalid shared lock file")
    return file
  }
  return { ...identity, boardFile: ensure("board",identity.board), repositoryFile: ensure("repository",identity.repository) }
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
