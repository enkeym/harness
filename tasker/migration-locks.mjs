import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { tryExclusiveLock } from "./locks.mjs"
import { dockerName } from "./docker.mjs"
import { ownedProfileEntry } from "./profiles.mjs"

const entry = file => fs.lstatSync(file, { throwIfNoEntry: false })
export const legacyDockerName = name => "harness-autopilot-" + createHash("sha256").update(name).digest("hex").slice(0, 20)

function privateDirectory(directory, create) {
  let stat = entry(directory)
  if (!stat) {
    if (!create) return false
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    stat = entry(directory)
  }
  if (!stat?.isDirectory() || !ownedProfileEntry(stat) || (stat.mode & 0o077) || fs.realpathSync(directory) !== directory)
    throw new Error("Migration lock directory must be private: " + directory)
  return true
}

function publicRoot(root) {
  const stat = entry(root)
  if (!stat) return false
  if (!stat.isDirectory() || !ownedProfileEntry(stat) || (stat.mode & 0o022) || fs.realpathSync(root) !== root)
    throw new Error("Profile runtime directory is unsafe: " + root)
  return true
}

function checkLockFile(file, stat) {
  if (!stat?.isFile() || !ownedProfileEntry(stat) || (stat.mode & 0o022))
    throw new Error("Invalid migration lock file: " + path.basename(file))
}

function lockFile(file, parentCreate) {
  const directory = path.dirname(file)
  if (!privateDirectory(directory, parentCreate)) return null
  try { fs.closeSync(fs.openSync(file, "wx", 0o600)) } catch (error) { if (error.code !== "EEXIST") throw error }
  checkLockFile(file, entry(file))
  return file
}

function acquire(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    checkLockFile(file, fs.fstatSync(fd))
    let locked
    try { locked = tryExclusiveLock(fd) } catch (error) {
      if (error.message === "Could not acquire Docker lock")
        throw new Error("Could not inspect migration lock " + path.basename(file))
      throw error
    }
    if (!locked)
      throw new Error(path.basename(file) === "guard.lock" ? "Stop the writer broker before migration" : "Legacy profile lock is held: " + path.basename(file))
    return { file, fd }
  } catch (error) {
    try { fs.closeSync(fd) } catch {}
    throw error
  }
}

export function holdMigrationLocks({ name, runtime, legacy, targetState, legacyState }) {
  const current = dockerName(name)
  const legacyContainer = legacyDockerName(name)
  const roots = [...new Set([runtime, legacy])].filter(Boolean)
  const files = new Set()
  const add = (file, parentCreate = false) => {
    if (!file || files.has(file)) return
    const created = lockFile(file, parentCreate)
    if (created) files.add(created)
  }
  for (const root of roots) {
    if (!publicRoot(root)) continue
    const locks = path.join(root, "locks")
    if (!entry(locks) && !entry(root)) continue
    if (entry(root)) {
      add(path.join(locks, "lifecycle-" + current + ".lock"), true)
      add(path.join(locks, "lifecycle-" + legacyContainer + ".lock"), true)
    }
    for (const container of [current, legacyContainer]) {
      const writers = path.join(root, "writers", container)
      if (entry(writers)) add(path.join(writers, "guard.lock"), false)
    }
  }
  for (const state of [targetState, legacyState]) {
    if (!state || !entry(state)) continue
    if (!entry(path.join(state, "jobs.sqlite")) && !entry(path.join(state, "service.lock"))) continue
    add(path.join(state, "service.lock"), false)
  }
  const locks = []
  const release = () => {
    for (const lock of locks.splice(0).reverse()) {
      try { fs.closeSync(lock.fd) } catch {}
    }
  }
  try {
    for (const file of files) locks.push(acquire(file))
  } catch (error) {
    release()
    throw error
  }
  let released = false
  return {
    release() {
      if (released) return
      released = true
      release()
    }
  }
}
