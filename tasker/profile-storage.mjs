import fs from "node:fs"
import path from "node:path"
import { randomUUID, createHash } from "node:crypto"
import { checkProfileDirectory, dockerEnvName, legacyRoot, ownedProfileEntry, parseProfile, profileFile, profileRoot, profileSources, runtimeRoot } from "./profiles.mjs"
import { hash, syncDirectory } from "./state.mjs"
import { assertNoSymlinkAncestors, prepareStateMigration, profileStatePaths, publishStateMigration, treeHash, validateStateDatabase } from "./migration-state.mjs"
import { holdMigrationLocks } from "./migration-locks.mjs"

const entry = file => fs.lstatSync(file, { throwIfNoEntry: false })
const archiveComplete = "complete"
const contentHash = contents => createHash("sha256").update(contents).digest("hex")
const markerPath = (runtime, name) => path.join(runtime, "." + name + ".migration.json")
function markerDirectory(runtime, create) {
  let stat = entry(runtime)
  if (!stat) {
    if (!create) return null
    fs.mkdirSync(runtime, { recursive: true, mode: 0o700 })
    stat = entry(runtime)
  }
  if (!stat.isDirectory() || !ownedProfileEntry(stat) || (stat.mode & 0o022) || fs.realpathSync(runtime) !== runtime)
    throw new Error("Profile runtime directory is unsafe: " + runtime)
  return runtime
}
function readMigrationMarker(runtime, name) {
  const file = markerPath(runtime, name)
  if (!entry(file)) return null
  markerDirectory(runtime, false)
  const before = entry(file)
  if (!before.isFile() || !ownedProfileEntry(before) || (before.mode & 0o022))
    throw new Error("Incomplete profile migration marker is invalid")
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  let body
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || !ownedProfileEntry(stat) || (stat.mode & 0o022))
      throw new Error("Incomplete profile migration marker is invalid")
    try { body = JSON.parse(fs.readFileSync(fd, "utf8")) } catch { throw new Error("Incomplete profile migration marker is invalid") }
  } finally { fs.closeSync(fd) }
  if (!body || typeof body !== "object" || body.version !== 1 || body.name !== name || typeof body.checksum !== "string")
    throw new Error("Incomplete profile migration marker is invalid")
  const { checksum, ...payload } = body
  if (hash(payload) !== checksum) throw new Error("Incomplete profile migration marker is invalid")
  return body
}
function writeMigrationMarker(runtime, name, payload) {
  const directory = markerDirectory(runtime, true)
  const file = markerPath(directory, name)
  if (entry(file)) throw new Error("Incomplete profile migration already exists for " + name)
  const body = { version: 1, name, ...payload }
  body.checksum = hash(body)
  const temporary = path.join(directory, ".migration-" + randomUUID())
  const fd = fs.openSync(temporary, "wx", 0o600)
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(body))
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    fs.linkSync(temporary, file)
  } finally { fs.rmSync(temporary, { force: true }) }
  syncDirectory(directory)
}
export function assertNoPendingMigration(name, { runtime = runtimeRoot() } = {}) {
  const marker = readMigrationMarker(runtime, name)
  if (marker) throw new Error("Incomplete profile migration for " + name + "; run tasker migrate " + name + " to recover")
}
function inside(base, target) {
  const relative = path.relative(path.resolve(base), path.resolve(target))
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative)
}
const isDigest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
const jobFolderRelative = /^jobs\/[0-9a-f]{64}$/

function assertArchiveRetryable(backup) {
  const stat = entry(backup)
  if (!stat) return
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    checkLocalDirectory(backup)
    if (fs.readdirSync(backup).length === 0) return
  }
  throw new Error("Profile archive conflict: " + backup)
}

function assertNoTargetState(targetState, targetDbFile) {
  assertNoSymlinkAncestors(targetState)
  const stat = entry(targetState)
  if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Incomplete profile migration target state is unsafe; data preserved")
    checkProfileDirectory(targetState, stat)
  }
  for (const file of [targetDbFile, targetDbFile + "-wal", targetDbFile + "-shm", path.join(targetState, "jobs")]) {
    if (entry(file))
      throw new Error("Incomplete profile migration target state exists without a source database; data preserved")
  }
}

function recoveryContext(name, { root, runtime, legacy, roots }, marker) {
  const candidates = [
    { source: profileFile(name, legacy), kind: "legacy-autopilot" },
    { source: profileFile(name, runtime), kind: "runtime" }
  ]
  const chosen = candidates.find(candidate => candidate.source === marker.source)
  if (!chosen) throw new Error("Incomplete profile migration marker is invalid")
  const { source, kind } = chosen
  const backup = source + ".bak-tasker-migrate"
  const sourceStat = entry(source)
  const archived = !sourceStat
  let rawContents
  let archivedFile = null
  if (!archived) {
    assertArchiveRetryable(backup)
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink())
      throw new Error("Incomplete profile migration marker is invalid")
    rawContents = readFile(source, false)
  } else {
    if (!entry(backup)) throw new Error("Incomplete profile migration cannot be rolled back safely; source profile is missing")
    archivedFile = archivedProfile(backup)
    if (!archivedFile) throw new Error("Profile archive conflict: " + backup)
    rawContents = readFile(archivedFile, false)
    if (contentHash(rawContents) !== marker.sourceDigest)
      throw new Error("Profile archive conflict: " + backup)
  }
  const raw = parseProfile(rawContents)
  if ((raw.backend ?? "docker") !== "docker")
    throw new Error("Migration only moves existing Docker profiles")
  const paths = profileStatePaths({ name, source, raw, roots, runtime, legacy, sourceKind: kind })
  const targetDbFile = path.join(paths.targetState, "jobs.sqlite")
  if (marker.source !== source || marker.root !== root || marker.key !== paths.key ||
      marker.targetState !== paths.targetState || marker.legacyState !== paths.legacyState ||
      marker.targetPrefix !== paths.targetPrefix || !isDigest(marker.sourceDigest) ||
      !marker.targetDb || typeof marker.targetDb !== "object" ||
      typeof marker.targetDb.created !== "boolean" ||
      !Array.isArray(marker.jobFolders) || !Array.isArray(marker.profileFiles))
    throw new Error("Incomplete profile migration marker is invalid")
  const absentDb = marker.targetDb.fingerprint === null
  if (absentDb) {
    if (marker.targetDb.created !== false ||
        (marker.targetDb.file !== targetDbFile && marker.targetDb.file !== null) ||
        marker.jobFolders.length !== 0)
      throw new Error("Incomplete profile migration marker is invalid")
  } else if (!isDigest(marker.targetDb.fingerprint) || marker.targetDb.file !== targetDbFile) {
    throw new Error("Incomplete profile migration marker is invalid")
  }
  const jobs = new Set()
  for (const folder of marker.jobFolders) {
    if (!folder || typeof folder !== "object" || typeof folder.relative !== "string" ||
        !jobFolderRelative.test(folder.relative) || !isDigest(folder.digest) ||
        typeof folder.created !== "boolean" || jobs.has(folder.relative))
      throw new Error("Incomplete profile migration marker is invalid")
    if (!inside(paths.targetState, path.join(paths.targetState, folder.relative)))
      throw new Error("Incomplete profile migration marker is invalid")
    jobs.add(folder.relative)
  }
  const envName = dockerEnvName(name, raw)
  const allowedNames = new Set([name + ".json", name + ".env", envName, name + ".writer.env"])
  if (!Array.isArray(marker.profileFiles)) throw new Error("Incomplete profile migration marker is invalid")
  const files = new Set()
  for (const item of marker.profileFiles) {
    if (!item || typeof item !== "object" || typeof item.file !== "string" ||
        !isDigest(item.digest) || typeof item.created !== "boolean" ||
        path.dirname(item.file) !== root || !allowedNames.has(path.basename(item.file)) ||
        item.file !== path.join(root, path.basename(item.file)) || files.has(item.file))
      throw new Error("Incomplete profile migration marker is invalid")
    files.add(item.file)
  }
  return { marker, paths, source, backup, rawContents, archived, archivedFile, targetDbFile, absentDb }
}

function quarantineOwnArtifacts(removals) {
  const byParent = new Map()
  for (const item of removals) {
    const list = byParent.get(item.parent) ?? []
    list.push(item)
    byParent.set(item.parent, list)
  }
  for (const [parent, items] of byParent) {
    assertNoSymlinkAncestors(parent)
    const stat = entry(parent)
    if (!stat?.isDirectory() || stat.isSymbolicLink())
      throw new Error("Incomplete profile migration target directory is unsafe; data preserved")
    const quarantine = path.join(parent, ".migration-quarantine-" + randomUUID())
    fs.mkdirSync(quarantine, { mode: 0o700 })
    for (const item of items) {
      const destination = path.join(quarantine, item.relative)
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
      fs.renameSync(item.path, destination)
    }
    syncDirectory(quarantine)
    syncDirectory(parent)
  }
}

function recoverPendingMigration(name, { root, runtime, legacy, roots, assertStopped }) {
  const initial = readMigrationMarker(runtime, name)
  if (!initial) return false
  const preliminary = recoveryContext(name, { root, runtime, legacy, roots }, initial)
  const locks = holdMigrationLocks({
    name, runtime, legacy,
    targetState: preliminary.paths.targetState, legacyState: preliminary.paths.legacyState
  })
  try {
    assertStopped()
    const marker = readMigrationMarker(runtime, name)
    if (!marker) return false
    const context = recoveryContext(name, { root, runtime, legacy, roots }, marker)
    const { paths, source, backup, rawContents, archived, archivedFile, targetDbFile, absentDb } = context
    if (!entry(source)) {
      assertNoSymlinkAncestors(root)
      assertNoSymlinkAncestors(paths.targetState)
      const archivedContents = readFile(archivedFile, false)
      if (contentHash(archivedContents) !== marker.sourceDigest)
        throw new Error("Incomplete profile migration archive changed; data preserved")
      const targetProfile = profileFile(name, root)
      const targetProfileStat = entry(targetProfile)
      if (!targetProfileStat?.isFile() || targetProfileStat.isSymbolicLink() ||
          !readFile(targetProfile).equals(archivedContents))
        throw new Error("Incomplete profile migration cannot complete: target profile differs; data preserved")
      if (absentDb) {
        assertNoTargetState(paths.targetState, targetDbFile)
      } else {
        const stateStat = entry(paths.targetState)
        if (!stateStat?.isDirectory() || stateStat.isSymbolicLink())
          throw new Error("Incomplete profile migration cannot complete: target state is missing; data preserved")
        const dbStat = entry(targetDbFile)
        if (!dbStat?.isFile() || dbStat.isSymbolicLink())
          throw new Error("Incomplete profile migration cannot complete: target database is missing; data preserved")
        checkFile(targetDbFile, dbStat, true)
        if (validateStateDatabase(targetDbFile, paths.targetPrefix).fingerprint !== marker.targetDb.fingerprint)
          throw new Error("Incomplete profile migration target database changed; data preserved")
        for (const suffix of ["-wal", "-shm"]) {
          const side = entry(targetDbFile + suffix)
          if (side && side.size > 0)
            throw new Error("Incomplete profile migration target database has pending files; data preserved")
        }
        for (const folder of marker.jobFolders) {
          const target = path.join(paths.targetState, folder.relative)
          assertNoSymlinkAncestors(target)
          const stat = entry(target)
          if (!stat?.isDirectory() || stat.isSymbolicLink() || treeHash(target) !== folder.digest)
            throw new Error("Incomplete profile migration cannot complete: target checkout differs; data preserved")
        }
      }
      for (const item of marker.profileFiles) {
        const stat = entry(item.file)
        if (!stat?.isFile() || stat.isSymbolicLink() || contentHash(readFile(item.file)) !== item.digest)
          throw new Error("Incomplete profile migration cannot complete: target profile differs; data preserved")
      }
      if (entry(source)) throw new Error("Profile archive conflict: " + backup)
      completeArchive(backup)
      fs.unlinkSync(markerPath(runtime, name))
      syncDirectory(runtime)
      return true
    }
    assertArchiveRetryable(backup)
    const removals = []
    if (absentDb) assertNoTargetState(paths.targetState, targetDbFile)
    if (!absentDb && marker.targetDb.created) {
      assertNoSymlinkAncestors(paths.targetState)
      const stat = entry(targetDbFile)
      if (stat) {
        if (!stat.isFile() || stat.isSymbolicLink())
          throw new Error("Incomplete profile migration target database is unsafe; data preserved")
        checkFile(targetDbFile, stat, true)
        if (validateStateDatabase(targetDbFile, paths.targetPrefix).fingerprint !== marker.targetDb.fingerprint)
          throw new Error("Incomplete profile migration target database changed; data preserved")
        for (const suffix of ["-wal", "-shm"]) {
          const side = entry(targetDbFile + suffix)
          if (side && side.size > 0)
            throw new Error("Incomplete profile migration target database has pending files; data preserved")
        }
        removals.push({ path: targetDbFile, parent: paths.targetState, relative: "jobs.sqlite" })
      }
    }
    for (const folder of marker.jobFolders) {
      if (!folder.created) continue
      const target = path.join(paths.targetState, folder.relative)
      assertNoSymlinkAncestors(target)
      const stat = entry(target)
      if (!stat) continue
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("Incomplete profile migration job path is unsafe; data preserved")
      if (treeHash(target) !== folder.digest)
        throw new Error("Incomplete profile migration target checkout changed; data preserved")
      removals.push({ path: target, parent: paths.targetState, relative: folder.relative })
    }
    for (const item of marker.profileFiles) {
      if (!item.created) continue
      assertNoSymlinkAncestors(root)
      const stat = entry(item.file)
      if (!stat) continue
      if (!stat.isFile() || stat.isSymbolicLink())
        throw new Error("Incomplete profile migration target profile is unsafe; data preserved")
      if (contentHash(readFile(item.file)) !== item.digest)
        throw new Error("Incomplete profile migration target profile changed; data preserved")
      removals.push({ path: item.file, parent: root, relative: path.basename(item.file) })
    }
    quarantineOwnArtifacts(removals)
    fs.unlinkSync(markerPath(runtime, name))
    syncDirectory(runtime)
    return true
  } finally { locks.release() }
}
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
  const jsons = files.filter(name => name.endsWith(".json"))
  if (jsons.length > 1) throw new Error("Profile archive conflict: " + backup)
  for (const name of files) {
    const file = path.join(backup, name)
    checkFile(file, entry(file), true)
  }
  return jsons.length ? path.join(backup, jsons[0]) : null
}

function completeArchive(backup) {
  const marker = path.join(backup, archiveComplete)
  if (!entry(marker)) fs.closeSync(fs.openSync(marker, "wx", 0o600))
  syncDirectory(backup)
}

function archiveProfile(source, backup, json) {
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 })
  checkLocalDirectory(backup)
  if (archivedProfile(backup)) throw new Error("Profile archive conflict: " + backup)
  const archived = path.join(backup, randomUUID() + ".json")
  fs.renameSync(source, archived)
  syncDirectory(backup)
  syncDirectory(path.dirname(source))
  const captured = readFile(archived, false)
  if (!captured.equals(json)) {
    try { publish(source, captured) } catch (error) { if (error.code !== "EEXIST") throw error }
    throw new Error("Legacy profile changed during migration; see " + backup)
  }
  completeArchive(backup)
}

function validateMigratedEnv(contents, label) {
  const values = new Map()
  for (const line of contents.toString("utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (match) values.set(match[1], match[2].trim())
  }
  const current = values.get("TASKER_MANUAL_PRIORITIES")
  const legacy = values.get("AUTOPILOT_MANUAL_PRIORITIES")
  if (current && legacy && current !== legacy)
    throw new Error(label + " contains conflicting TASKER_MANUAL_PRIORITIES and AUTOPILOT_MANUAL_PRIORITIES")
}

function recoverArchive(source, target, json) {
  const backup = source + ".bak-tasker-migrate"
  const archived = archivedProfile(backup)
  if (!archived) return null
  const complete = path.join(backup, archiveComplete)
  if (entry(complete)) {
    if (!entry(target) || !readFile(target).equals(readFile(archived, false)))
      throw new Error("Profile archive conflict: " + backup)
    return "complete"
  }
  if (!readFile(archived, false).equals(json)) throw new Error("Profile archive conflict: " + backup)
  if (entry(target)) {
    if (!readFile(target).equals(json)) throw new Error("Profile archive conflict: " + backup)
    completeArchive(backup)
    return "complete"
  }
  fs.renameSync(archived, source)
  syncDirectory(path.dirname(source))
  syncDirectory(backup)
  return "restored"
}

export function initProfile(name, raw, envTemplate) {
  const root = profileRoot()
  const file = profileFile(name, root)
  const env = path.join(root, dockerEnvName(name, raw))
  if (profileSources(name).length || entry(path.join(root, name + ".writer.env")) ||
      (env !== path.join(root, name + ".env") && entry(path.join(root, name + ".env"))))
    throw new Error("Profile already exists; no files overwritten")
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  checkLocalDirectory(root)
  const contents = Buffer.from(envTemplate)
  if (!matches(env, contents)) publish(env, contents)
  publish(file, JSON.stringify(raw, null, 2) + "\n")
  return { file, env }
}

export function migrateProfile(name, assertStopped, roots = {}) {
  const root = roots.root ?? profileRoot()
  const runtime = roots.runtime ?? runtimeRoot()
  const autopilot = roots.legacy ?? legacyRoot()
  recoverPendingMigration(name, { root, runtime, legacy: autopilot, roots, assertStopped })
  const allSources = profileSources(name, { root, runtime, legacy: autopilot })
  const legacySources = allSources.filter(item => item.source !== "checkout")
  const target = profileFile(name, root)
  checkLocalDirectory(root)
  if (legacySources.length > 1)
    throw new Error("Profile conflict: multiple legacy sources exist for " + name)
  let selected = legacySources[0] ?? null
  let legacy = selected ? path.dirname(selected.file) : runtime
  let source = selected?.file ?? profileFile(name, runtime)
  let targetBackup = profileFile(name, runtime) + ".bak-tasker-migrate"
  if (!entry(source)) {
    const candidates = [
      { source: profileFile(name, autopilot), backup: profileFile(name, autopilot) + ".bak-tasker-migrate" },
      { source: profileFile(name, runtime), backup: targetBackup }
    ]
    const targetContents = entry(target) ? readFile(target) : null
    let recovered = false
    for (const candidate of candidates) {
      const backup = candidate.backup
      if (!entry(backup)) continue
      const archived = archivedProfile(backup)
      if (!archived) continue
      const json = readFile(archived, false)
      if (targetContents) {
        const complete = path.join(backup, archiveComplete)
        if (entry(complete)) { recovered = true; continue }
        if (json.equals(targetContents)) {
          completeArchive(backup)
          recovered = true
          continue
        }
      }
      const result = recoverArchive(candidate.source, target, json)
      if (result === "complete") { recovered = true; continue }
      if (result === "restored") {
        selected = candidate.source === profileFile(name, autopilot)
          ? { source: "legacy-autopilot", file: candidate.source }
          : { source: "runtime", file: candidate.source }
        source = candidate.source
        legacy = path.dirname(source)
        recovered = true
        break
      }
    }
    if (!entry(source)) {
      if (recovered && entry(target)) return false
      throw new Error("Unknown profile")
    }
  }
  if (!selected) {
    const resolved = profileSources(name, { root, runtime, legacy: autopilot })
      .filter(item => item.source !== "checkout")
    if (resolved.length > 1) throw new Error("Profile conflict: multiple legacy sources exist for " + name)
    selected = resolved[0] ?? { source: "runtime", file: source }
  }
  legacy = path.dirname(source)
  const backup = source + ".bak-tasker-migrate"
  if (selected.source !== "legacy-autopilot" && entry(profileFile(name, autopilot)) &&
      readFile(source).equals(readFile(profileFile(name, autopilot), false)))
    throw new Error("Profile conflict: legacy JSON and runtime profile both exist for " + name)
  if (entry(target)) {
    if (!readFile(target).equals(readFile(source, false)))
      throw new Error("Profile conflict: checkout and legacy JSON both exist for " + name)
  } else if (archivedProfile(backup)) {
    throw new Error("Profile archive conflict: " + backup)
  }
  checkProfileDirectory(legacy, fs.lstatSync(legacy), false)
  const json = readFile(source, false)
  const raw = parseProfile(json)
  if ((raw.backend ?? "docker") !== "docker") throw new Error("Migration only moves existing Docker profiles")
  if (typeof raw.dockerImage !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(raw.dockerImage))
    throw new Error("Legacy profile dockerImage is missing or incompatible")
  const envName = dockerEnvName(name, raw)
  const defaultEnvName = name + ".env"
  if (envName !== defaultEnvName && entry(path.join(legacy, defaultEnvName)))
    throw new Error("Profile file conflict: both legacy env names exist for " + name)
  const writerName = name + ".writer.env"
  const env = path.join(legacy, envName)
  const writer = path.join(legacy, writerName)
  const envContents = readFile(env)
  validateMigratedEnv(envContents, "Legacy profile env")
  const writerContents = entry(writer) ? readFile(writer) : null
  if (writerContents !== null) validateMigratedEnv(writerContents, "Legacy writer env")
  const files = new Map([[path.join(root, envName), envContents]])
  if (envName !== defaultEnvName && entry(path.join(root, defaultEnvName)))
    throw new Error("Profile file conflict: both target env names exist for " + name)
  if (writerContents !== null) files.set(path.join(root, writerName), writerContents)
  else if (entry(path.join(root, writerName))) throw new Error("Profile file conflict: " + writerName)
  files.set(target, json)

  const assertLegacyUnchanged = () => {
    const currentWriter = entry(writer) ? readFile(writer) : null
    if (!readFile(source, false).equals(json) || !readFile(env).equals(envContents) ||
        (writerContents === null ? currentWriter !== null : !currentWriter?.equals(writerContents)))
      throw new Error("Legacy profile changed during migration; no source files removed")
  }
  let snapshot = null
  let locks = null
  let pendingMarker = false
  try {
    if (archivedProfile(backup)) throw new Error("Profile archive conflict: " + backup)
    const missing = [...files].filter(([file, contents]) => !matches(file, contents))
    assertStopped()
    assertLegacyUnchanged()
    const paths = profileStatePaths({ name, source, raw, roots, runtime, legacy, sourceKind: selected.source })
    locks = holdMigrationLocks({ name, runtime, legacy, targetState: paths.targetState, legacyState: paths.legacyState })
    assertStopped()
    assertLegacyUnchanged()
    roots.imageCheck?.(raw.dockerImage)
    snapshot = prepareStateMigration({
      legacyState: paths.legacyState, targetState: paths.targetState,
      legacyPrefix: paths.legacyPrefix, targetPrefix: paths.targetPrefix,
      verify: () => { assertStopped(); assertLegacyUnchanged() }
    })
    snapshot.verifySource()
    assertStopped()
    assertLegacyUnchanged()
    writeMigrationMarker(runtime, name, {
      source, root, key: paths.key, sourceDigest: contentHash(json),
      legacyState: paths.legacyState, targetState: paths.targetState, targetPrefix: paths.targetPrefix,
      targetDb: { file: snapshot.targetDb ?? path.join(paths.targetState, "jobs.sqlite"), fingerprint: snapshot.fingerprint,
        created: Boolean(snapshot.needCopy && snapshot.targetDbCreated) },
      jobFolders: snapshot.jobFolders.map(folder => ({
        relative: folder.relative, digest: folder.digest, created: folder.created
      })),
      profileFiles: missing.map(([file, contents]) => ({
        file, digest: contentHash(contents), created: true
      }))
    })
    pendingMarker = true
    publishStateMigration(snapshot)
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    checkLocalDirectory(root)
    for (const [file, contents] of missing) publish(file, contents)
    syncDirectory(root)
    assertLegacyUnchanged()
    snapshot.verifySource()
    archiveProfile(source, backup, json)
    if (pendingMarker) {
      fs.rmSync(markerPath(runtime, name), { force: true })
      syncDirectory(runtime)
      pendingMarker = false
    }
    return true
  } catch (error) {
    snapshot?.discard()
    throw error
  } finally {
    locks?.release()
  }
}
