import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { checkProfileDirectory, dockerEnvName, ownedProfileEntry, parseProfile, profileFile, profileRoot, runtimeRoot } from "./profiles.mjs"
import { syncDirectory } from "./state.mjs"

const entry = file => fs.lstatSync(file, { throwIfNoEntry: false })
const archiveComplete = "complete"
function checkLocalDirectory(root) {
  const stat = entry(root)
  if (stat) checkProfileDirectory(root, stat)
}

function checkFile(file, stat, privateMode) {
  if (!stat.isFile() || !ownedProfileEntry(stat) || (stat.mode & (privateMode ? 0o077 : 0o022)))
    throw new Error("Invalid profile file: " + path.basename(file))
}

function readFile(file, privateMode = true) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    checkFile(file, fs.fstatSync(fd), privateMode)
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function matches(file, contents) {
  if (!entry(file)) return false
  if (!readFile(file).equals(contents)) throw new Error("Profile file conflict: " + path.basename(file))
  return true
}

function publish(file, contents, replace) {
  const directory = path.dirname(file)
  const temporary = path.join(directory, ".profile-" + randomUUID())
  const fd = fs.openSync(temporary, "wx", 0o600)
  try {
    try {
      fs.writeFileSync(fd, contents)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (replace) {
      if (!matches(file, replace)) throw new Error("Profile env disappeared during authorization")
      fs.renameSync(temporary, file)
    } else fs.linkSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
  syncDirectory(directory)
}

export function updateProfileEnv(file, authorize, commit) {
  const directory = path.dirname(file)
  checkProfileDirectory(directory, fs.lstatSync(directory), directory === profileRoot())
  const original = readFile(file)
  const text = original.toString("utf8")
  const updated = authorize(text)
  commit(() => {
    checkProfileDirectory(directory, fs.lstatSync(directory), directory === profileRoot())
    if (updated !== text) publish(file, updated, original)
    else if (!matches(file, original)) throw new Error("Profile env disappeared during authorization")
  })
}

function archivedProfile(backup) {
  if (!entry(backup)) return null
  checkLocalDirectory(backup)
  const files = fs.readdirSync(backup).filter(name => name !== archiveComplete)
  if (files.length > 1) throw new Error("Profile archive conflict: " + backup)
  return files.length ? path.join(backup, files[0]) : null
}

function completeArchive(backup) {
  fs.closeSync(fs.openSync(path.join(backup, archiveComplete), "wx", 0o600))
  syncDirectory(backup)
}

function archiveProfile(source, backup, json) {
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 })
  if (archivedProfile(backup)) throw new Error("Profile archive conflict: " + backup)
  const archived = path.join(backup, randomUUID() + ".json")
  fs.renameSync(source, archived)
  syncDirectory(backup)
  syncDirectory(path.dirname(source))
  const captured = readFile(archived, false)
  if (!captured.equals(json)) {
    try {
      publish(source, captured)
    } catch (error) {
      if (error.code !== "EEXIST") throw error
    }
    throw new Error("Legacy profile changed during migration; see " + backup)
  }
  completeArchive(backup)
}

export function initProfile(name, raw, envTemplate) {
  const root = profileRoot()
  const file = profileFile(name, root)
  const env = path.join(root, dockerEnvName(name, raw))
  const legacy = runtimeRoot()
  if (entry(profileFile(name, legacy)) || entry(path.join(legacy, name + ".env")) ||
      entry(path.join(legacy, name + ".writer.env")) || entry(file) || entry(path.join(root, name + ".writer.env")))
    throw new Error("Profile already exists; no files overwritten")
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  checkLocalDirectory(root)
  const contents = Buffer.from(envTemplate)
  if (!matches(env, contents)) publish(env, contents)
  publish(file, JSON.stringify(raw, null, 2) + "\n")
  return { file, env }
}

export function migrateProfile(name, assertStopped) {
  const root = profileRoot()
  const legacy = runtimeRoot()
  const source = profileFile(name, legacy)
  const target = profileFile(name, root)
  const backup = source + ".bak-autopilot-migrate"
  const sourceStat = entry(source)
  checkLocalDirectory(root)
  if (!sourceStat) {
    if (!entry(target)) throw new Error("Unknown profile")
    const json = readFile(target)
    parseProfile(json)
    const archived = archivedProfile(backup)
    if (archived) {
      const complete = path.join(backup, archiveComplete)
      if (!matches(complete, Buffer.alloc(0))) {
        if (!readFile(archived, false).equals(json)) throw new Error("Profile archive conflict: " + backup)
        completeArchive(backup)
      }
    }
    return false
  }
  checkProfileDirectory(legacy, fs.lstatSync(legacy), false)
  if (archivedProfile(backup)) throw new Error("Profile archive conflict: " + backup)
  const json = readFile(source, false)
  const raw = parseProfile(json)
  if ((raw.backend ?? "docker") !== "docker") throw new Error("Migration only moves existing Docker profiles")
  const envName = dockerEnvName(name, raw)
  const writerName = name + ".writer.env"
  const env = path.join(legacy, envName)
  const writer = path.join(legacy, writerName)
  const envContents = readFile(env)
  const writerContents = entry(writer) ? readFile(writer) : null
  const files = new Map([[path.join(root, envName), envContents]])
  if (writerContents !== null) files.set(path.join(root, writerName), writerContents)
  else if (entry(path.join(root, writerName))) throw new Error("Profile file conflict: " + writerName)
  files.set(target, json)

  const assertLegacyUnchanged = () => {
    const currentWriter = entry(writer) ? readFile(writer) : null
    if (!readFile(source, false).equals(json) || !readFile(env).equals(envContents) ||
        (writerContents === null ? currentWriter !== null : !currentWriter?.equals(writerContents)))
      throw new Error("Legacy profile changed during migration; no source files removed")
  }
  assertStopped()
  assertLegacyUnchanged()
  if (archivedProfile(backup)) throw new Error("Profile archive conflict: " + backup)
  const missing = [...files].filter(([file, contents]) => !matches(file, contents))
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  checkLocalDirectory(root)
  for (const [file, contents] of missing) publish(file, contents)
  syncDirectory(root)
  assertLegacyUnchanged()
  archiveProfile(source, backup, json)
  return true
}
