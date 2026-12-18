import fs from "node:fs"
import path from "node:path"
import { randomUUID, createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { config } from "./project.mjs"
import { checkProfileDirectory, ownedProfileEntry } from "./profiles.mjs"
import { hash, syncDirectory } from "./state.mjs"

const entry = file => fs.lstatSync(file, { throwIfNoEntry: false })
const sessionId = /^ses_[A-Za-z0-9_-]+$/
export function assertNoSymlinkAncestors(target) {
  const absolute = path.resolve(target)
  let current = path.sep
  for (const part of absolute.split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    const stat = entry(current)
    if (!stat) break
    if (stat.isSymbolicLink()) throw new Error("Migration path contains a symlink: " + target)
  }
}
function checkDirectory(directory) {
  assertNoSymlinkAncestors(directory)
  const stat = entry(directory)
  if (!stat) throw new Error("State directory is missing: " + directory)
  checkProfileDirectory(directory, stat)
}
function checkStateFile(file, stat) {
  if (!stat?.isFile() || !ownedProfileEntry(stat) || (stat.mode & 0o022))
    throw new Error("Invalid state file: " + path.basename(file))
}
function assertAbsentTargetState(targetState) {
  if (!targetState) return
  assertNoSymlinkAncestors(targetState)
  const stat = entry(targetState)
  if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Profile state target is unsafe: " + targetState)
    checkDirectory(targetState)
  }
  const targetDb = path.join(targetState, "jobs.sqlite")
  for (const file of [targetDb, targetDb + "-wal", targetDb + "-shm", path.join(targetState, "jobs")])
    if (entry(file)) throw new Error("Profile state conflict: target state exists without legacy state")
}
function digest(contents) {
  return createHash("sha256").update(contents).digest("hex")
}
function fileHash(file) {
  return digest(fs.readFileSync(file))
}
function storageHash(file) {
  const parts = []
  for (const suffix of ["", "-wal"]) {
    const name = file + suffix
    const stat = entry(name)
    if (!stat) continue
    checkStateFile(name, stat)
    parts.push([suffix, stat.size, fileHash(name)])
  }
  return hash(parts)
}
function jsonBytes(file, contents) {
  if (contents === null) return null
  try {
    const value = JSON.parse(contents.toString("utf8"))
    return value && typeof value === "object" && !Array.isArray(value) ? value : null
  } catch { return null }
}
function validateRow(row, prefix, ids, keys, sessions, sessionCycles) {
  if (typeof row.id !== "string" || !row.id || typeof row.task_key !== "string" || !row.task_key ||
      typeof row.phase !== "string" || !row.phase || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
      ids.has(row.id) || keys.has(row.task_key))
    throw new Error("Legacy jobs table is incompatible")
  ids.add(row.id); keys.add(row.task_key)
  let data
  try { data = JSON.parse(row.data) } catch { throw new Error("Legacy job payload is invalid") }
  if (!data || data.id !== row.id || data.key !== row.task_key)
    throw new Error("Legacy job identity mismatch for " + row.task_key)
  if (data.checkout !== undefined) {
    const expected = prefix + "/jobs/" + hash(row.id) + "/repo"
    if (typeof data.checkout !== "string" || data.checkout !== expected)
      throw new Error("Legacy checkout path does not match project state for " + row.task_key)
  }
  if (data.cycle !== undefined && (!Number.isSafeInteger(data.cycle) || data.cycle < 0))
    throw new Error("Legacy job cycle is invalid for " + row.task_key)
  const history = data.sessions ?? data.history
  if (history !== undefined && !Array.isArray(history))
    throw new Error("Legacy session history is invalid for " + row.task_key)
  const seen = sessionCycles.get(row.task_key) ?? new Set()
  for (const session of history ?? []) {
    if (!session || !Number.isSafeInteger(session.cycle) || session.cycle < 0 ||
        (data.cycle !== undefined && session.cycle > data.cycle) ||
        seen.has(session.cycle) ||
        (typeof session.sessionID === "string" && sessions.has(session.sessionID)))
      throw new Error("Legacy session history has duplicates or invalid cycle for " + row.task_key)
    seen.add(session.cycle)
    if (typeof session.sessionID === "string" && session.sessionID) sessions.add(session.sessionID)
  }
  sessionCycles.set(row.task_key, seen)
  return data
}

export function validateStateDatabase(file, prefix) {
  assertNoSymlinkAncestors(file)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout=10000")
    const integrity = db.prepare("PRAGMA integrity_check").all()
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== "ok")
      throw new Error("Legacy state database integrity check failed")
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    if (!["jobs", "meta", "ownership"].every(table => tables.has(table)))
      throw new Error("Legacy state database schema is incompatible")
    const jobs = db.prepare("SELECT id, task_key, phase, revision, data FROM jobs ORDER BY id").all()
    const ids = new Set(), keys = new Set(), sessions = new Set(), sessionCycles = new Map()
    const payloads = []
    for (const row of jobs) {
      const data = validateRow(row, prefix, ids, keys, sessions, sessionCycles)
      payloads.push({ id: row.id, key: row.task_key, cycle: data.cycle, checkout: data.checkout })
    }
    const ownership = db.prepare("SELECT task_key, mode, card_id, updated_at FROM ownership ORDER BY task_key").all()
    const ownerships = new Set()
    for (const row of ownership) {
      if (typeof row.task_key !== "string" || !row.task_key || !["auto", "manual", "paused"].includes(row.mode) ||
          !Number.isSafeInteger(row.updated_at) || ownerships.has(row.task_key))
        throw new Error("Legacy ownership table is incompatible")
      ownerships.add(row.task_key)
    }
    const meta = db.prepare("SELECT key, data FROM meta ORDER BY key").all()
    if (meta.some(row => typeof row.key !== "string" || typeof row.data !== "string"))
      throw new Error("Legacy meta table is incompatible")
    return { jobs: JSON.parse(JSON.stringify(jobs)), ownership, meta, payloads,
      fingerprint: hash({ jobs, ownership, meta }) }
  } finally { db.close() }
}

export function treeHash(directory, transform = null) {
  const files = []
  const visit = relative => {
    const current = path.join(directory, relative)
    for (const name of fs.readdirSync(current).sort()) {
      const rel = relative ? path.join(relative, name) : name
      const full = path.join(directory, rel)
      const stat = fs.lstatSync(full)
      if (stat.isDirectory()) visit(rel)
      else if (stat.isFile()) {
        let contents = fs.readFileSync(full)
        if (transform) contents = transform(rel, contents)
        files.push([rel, "file", stat.mode & 0o777, contents.length, digest(contents)])
      } else if (stat.isSymbolicLink()) files.push([rel, "link", fs.readlinkSync(full)])
      else throw new Error("Unsupported checkout entry: " + rel)
    }
  }
  visit("")
  return hash(files)
}

function rewriteRoots(value, legacyPrefix, targetPrefix) {
  if (typeof value === "string")
    return value.startsWith(legacyPrefix) ? targetPrefix + value.slice(legacyPrefix.length) : value
  if (Array.isArray(value)) return value.map(item => rewriteRoots(item, legacyPrefix, targetPrefix))
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) value[key] = rewriteRoots(item, legacyPrefix, targetPrefix)
  }
  return value
}

function metadataTransform(legacyPrefix, targetPrefix) {
  return (rel, contents) => {
    const parts = rel.split(path.sep)
    if (parts[0] === "repo" || !rel.endsWith(".json")) return contents
    let value
    try { value = JSON.parse(contents.toString("utf8")) } catch { return contents }
    const before = JSON.stringify(value)
    const rewritten = rewriteRoots(value, legacyPrefix, targetPrefix)
    if (JSON.stringify(rewritten) === before) return contents
    return Buffer.from(JSON.stringify(rewritten))
  }
}

function validateCycleRecord(file, cycle, job, prefix, diskSessions) {
  const stat = entry(file)
  if (!stat) return
  if (!stat.isFile() || !ownedProfileEntry(stat) || (stat.mode & 0o022))
    throw new Error("Invalid legacy session record: " + path.basename(file))
  const value = jsonBytes(file, fs.readFileSync(file))
  if (!value) throw new Error("Legacy session record is invalid for " + job.key)
  const checkout = prefix + "/jobs/" + hash(job.id) + "/repo"
  if (value.cycle !== cycle || value.root !== checkout || !sessionId.test(value.sessionID ?? "") ||
      diskSessions.has(value.sessionID))
    throw new Error("Legacy session identity mismatch or duplicate for " + job.key)
  diskSessions.add(value.sessionID)
}

function validateMetadataFile(file, expectedRoots, label) {
  const stat = entry(file)
  if (!stat) return
  if (!stat.isFile() || !ownedProfileEntry(stat) || (stat.mode & 0o022))
    throw new Error("Invalid legacy " + label + " record")
  const value = jsonBytes(file, fs.readFileSync(file))
  if (!value) throw new Error("Legacy " + label + " record is invalid")
  if (value.root !== undefined && !expectedRoots.includes(value.root))
    throw new Error("Legacy " + label + " root does not match project state")
}

function validateJobFolder(sourceFolder, job, prefix, diskSessions) {
  assertNoSymlinkAncestors(sourceFolder)
  const folder = entry(sourceFolder)
  if (!folder || !folder.isDirectory() || !ownedProfileEntry(folder))
    throw new Error("Invalid legacy job directory for " + job.key)
  const checkout = prefix + "/jobs/" + hash(job.id) + "/repo"
  for (const item of fs.readdirSync(sourceFolder, { withFileTypes: true })) {
    const full = path.join(sourceFolder, item.name)
    if (item.name === "repo") {
      const stat = entry(full)
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink()))
        throw new Error("Invalid legacy checkout for " + job.key)
      continue
    }
    const match = /^cycle-([1-9]\d*)$/.exec(item.name)
    if (!match) continue
    const cycle = Number(match[1])
    if (!Number.isSafeInteger(cycle) || (job.cycle !== undefined && cycle > job.cycle))
      throw new Error("Legacy cycle exceeds job cycle for " + job.key)
    const stat = entry(full)
    if (!stat || !stat.isDirectory() || !ownedProfileEntry(stat))
      throw new Error("Invalid legacy cycle directory for " + job.key)
    validateCycleRecord(path.join(full, "session.json"), cycle, job, prefix, diskSessions)
    const writer = path.join(full, "writer-output")
    const writerStat = entry(writer)
    if (writerStat) {
      if (!writerStat.isDirectory() || !ownedProfileEntry(writerStat))
        throw new Error("Invalid legacy writer output for " + job.key)
      validateCycleRecord(path.join(writer, "session.json"), cycle, job, prefix, diskSessions)
      validateMetadataFile(path.join(writer, "scope.json"), [checkout], "scope")
    }
    validateMetadataFile(path.join(full, "turn.json"), [prefix, checkout], "turn")
  }
  if (job.checkout !== undefined && !entry(path.join(sourceFolder, "repo"))?.isDirectory())
    throw new Error("Legacy checkout is missing: " + path.join(sourceFolder, "repo"))
}

function copyJobFolder(source, target, transform, legacyPrefix, targetPrefix) {
  assertNoSymlinkAncestors(path.dirname(target))
  const rawBefore = treeHash(source)
  const expected = treeHash(source, transform)
  const created = !entry(target)
  if (!created) {
    if (!entry(target).isDirectory() || treeHash(target) !== expected)
      throw new Error("Profile checkout conflict: target checkout already exists with different data")
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    const temporary = target + ".migrate-" + randomUUID()
    try {
      fs.cpSync(source, temporary, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false })
      const rewriteFile = rel => {
        const file = path.join(temporary, rel)
        const stat = entry(file)
        if (!stat?.isFile()) return
        const current = fs.readFileSync(file)
        const next = transform(rel, current)
        if (!next.equals(current)) fs.writeFileSync(file, next, { mode: stat.mode & 0o777 })
      }
      const walk = relative => {
        for (const name of fs.readdirSync(path.join(temporary, relative)).sort()) {
          const rel = relative ? path.join(relative, name) : name
          const stat = entry(path.join(temporary, rel))
          if (stat?.isDirectory()) walk(rel)
          else if (stat?.isFile()) rewriteFile(rel)
        }
      }
      walk("")
      if (treeHash(temporary) !== expected) throw new Error("Legacy checkout changed during migration")
      if (treeHash(source) !== rawBefore || treeHash(source, transform) !== expected)
        throw new Error("Legacy checkout changed during migration")
      fs.renameSync(temporary, target)
      syncDirectory(path.dirname(target))
    } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
    if (treeHash(target) !== expected) throw new Error("Migrated checkout verification failed")
  }
  return { source, target, digest: expected, rawDigest: rawBefore, transform, legacyPrefix, targetPrefix, created }
}

export function profileStatePaths({ name, source, raw, roots, runtime, legacy, sourceKind }) {
  const profileConfig = roots.key ? null : config(source, { allowDisabled: true, raw, host: true })
  const key = roots.key ?? hash([profileConfig.gantus.origin, profileConfig.gantus.teamId, profileConfig.remote])
  const targetState = roots.targetState ?? path.join(runtime, "containers", name, "home", ".local", "state", "harness", "tasker", key)
  const legacyState = roots.legacyState !== undefined ? roots.legacyState
    : sourceKind === "legacy-autopilot" ? path.join(legacy, "containers", name, "home", ".local", "state", "harness", "autopilot", key) : null
  return {
    key, config: profileConfig, targetState, legacyState,
    legacyPrefix: "/home/autopilot/.local/state/harness/autopilot/" + key,
    targetPrefix: "/home/tasker/.local/state/harness/tasker/" + key,
    legacyHome: path.join(legacy, "containers", name, "home"),
    targetHome: path.join(runtime, "containers", name, "home")
  }
}

export function prepareStateMigration({ legacyState, targetState, legacyPrefix, targetPrefix, verify }) {
  const empty = { temp: null, targetDb: null, fingerprint: null, needCopy: false, targetPrefix, jobFolders: [],
    targetDbCreated: false, verifySource() {}, discard() {} }
  if (!legacyState) {
    const targetDb = targetState && path.join(targetState, "jobs.sqlite")
    if (targetDb && entry(targetDb)) {
      assertNoSymlinkAncestors(targetState)
      checkDirectory(targetState)
      checkStateFile(targetDb, entry(targetDb))
      const info = validateStateDatabase(targetDb, targetPrefix)
      for (const job of info.payloads) {
        if (job.checkout === undefined) continue
        const host = path.join(targetState, "jobs", hash(job.id), "repo")
        if (!entry(host)?.isDirectory()) throw new Error("Existing checkout is missing: " + host)
      }
      return { ...empty, targetDb, fingerprint: info.fingerprint }
    }
    assertAbsentTargetState(targetState)
    return empty
  }
  assertNoSymlinkAncestors(legacyState)
  if (targetState) assertNoSymlinkAncestors(targetState)
  const source = path.join(legacyState, "jobs.sqlite")
  if (!entry(source)) {
    let contents = []
    try { contents = fs.readdirSync(legacyState) } catch (error) { if (error.code !== "ENOENT") throw error }
    if (contents.length) throw new Error("Legacy state database is missing; migration stopped")
    assertAbsentTargetState(targetState)
    return empty
  }
  checkDirectory(legacyState)
  checkStateFile(source, entry(source))
  if (!targetState) throw new Error("Legacy state target directory is unknown; migration stopped")
  if (!entry(targetState)) fs.mkdirSync(targetState, { recursive: true, mode: 0o700 })
  checkDirectory(targetState)
  const targetDb = path.join(targetState, "jobs.sqlite")
  const targetDbCreated = !entry(targetDb)
  const temp = path.join(targetState, ".snapshot-" + randomUUID() + ".sqlite")
  try {
    const beforeRaw = storageHash(source)
    const sourceInfo = validateStateDatabase(source, legacyPrefix)
    const folderPlans = []
    const diskSessions = new Set()
    for (const job of sourceInfo.payloads) {
      const relative = path.join("jobs", hash(job.id))
      const sourceFolder = path.join(legacyState, relative)
      if (!entry(sourceFolder)) {
        if (job.checkout !== undefined) throw new Error("Legacy checkout is missing: " + path.join(sourceFolder, "repo"))
        continue
      }
      validateJobFolder(sourceFolder, job, legacyPrefix, diskSessions)
      folderPlans.push({ id: job.id, relative, sourceFolder, targetFolder: path.join(targetState, relative) })
    }
    const db = new DatabaseSync(source, { readOnly: true })
    try {
      db.exec("PRAGMA busy_timeout=10000")
      db.exec("VACUUM INTO '" + temp.replace(/'/g, "''") + "'")
    } finally { db.close() }
    if (!entry(temp)) throw new Error("Legacy state snapshot was not created")
    fs.chmodSync(temp, 0o600)
    checkStateFile(temp, entry(temp))
    const snapshotInfo = validateStateDatabase(temp, legacyPrefix)
    if (snapshotInfo.fingerprint !== sourceInfo.fingerprint || storageHash(source) !== beforeRaw)
      throw new Error("Legacy state changed during snapshot; migration stopped")
    const rewrite = new DatabaseSync(temp)
    try {
      for (const row of sourceInfo.jobs) {
        const data = JSON.parse(row.data)
        const before = JSON.stringify(data)
        const changed = rewriteRoots(data, legacyPrefix, targetPrefix)
        if (JSON.stringify(changed) !== before)
          rewrite.prepare("UPDATE jobs SET data=? WHERE id=?").run(JSON.stringify(changed), row.id)
      }
    } finally { rewrite.close() }
    const expected = validateStateDatabase(temp, targetPrefix)
    const transform = metadataTransform(legacyPrefix, targetPrefix)
    const existingTargetDb = entry(targetDb) !== undefined
    let jobFolders = []
    const verifyTarget = () => {
      for (const folder of jobFolders) {
        const current = treeHash(folder.targetFolder)
        if (current !== folder.digest)
          throw new Error("Migrated checkout verification failed")
      }
      if (validateStateDatabase(targetDb, targetPrefix).fingerprint !== expected.fingerprint)
        throw new Error("Profile state conflict: target database changed during migration")
    }
    if (existingTargetDb) {
      checkStateFile(targetDb, entry(targetDb))
      const current = validateStateDatabase(targetDb, targetPrefix)
      if (current.fingerprint !== expected.fingerprint)
        throw new Error("Profile state conflict: target database already exists with different data")
      for (const plan of folderPlans) {
        if (!entry(plan.targetFolder)?.isDirectory())
          throw new Error("Profile checkout conflict: target checkout is missing or different")
        jobFolders.push({
          relative: plan.relative, targetFolder: plan.targetFolder,
          digest: treeHash(plan.sourceFolder, transform), created: false
        })
        if (treeHash(plan.targetFolder) !== jobFolders.at(-1).digest)
          throw new Error("Profile checkout conflict: target checkout is missing or different")
      }
      fs.rmSync(temp, { force: true })
      const verifySource = () => {
        if (storageHash(source) !== beforeRaw || validateStateDatabase(source, legacyPrefix).fingerprint !== sourceInfo.fingerprint)
          throw new Error("Legacy state changed during migration; migration stopped")
        for (const plan of folderPlans)
          if (treeHash(plan.sourceFolder, transform) !== treeHash(plan.targetFolder))
            throw new Error("Legacy checkout changed during migration; migration stopped")
        verifyTarget()
        verify?.()
      }
      verifySource()
      return { temp: null, targetDb, fingerprint: expected.fingerprint, needCopy: false, targetPrefix,
        jobFolders, targetDbCreated: false, verifySource, discard() {} }
    }
    const copies = folderPlans.map(plan => {
      const rawDigest = treeHash(plan.sourceFolder)
      const digest = treeHash(plan.sourceFolder, transform)
      assertNoSymlinkAncestors(path.dirname(plan.targetFolder))
      const created = !entry(plan.targetFolder)
      if (!created) {
        const stat = entry(plan.targetFolder)
        if (!stat.isDirectory() || stat.isSymbolicLink() || treeHash(plan.targetFolder) !== digest)
          throw new Error("Profile checkout conflict: target checkout already exists with different data")
      }
      jobFolders.push({ relative: plan.relative, targetFolder: plan.targetFolder, digest, created })
      return { source: plan.sourceFolder, target: plan.targetFolder, transform, legacyPrefix, targetPrefix,
        digest, rawDigest, created }
    })
    let published = false
    const verifySource = () => {
      if (storageHash(source) !== beforeRaw || validateStateDatabase(source, legacyPrefix).fingerprint !== sourceInfo.fingerprint)
        throw new Error("Legacy state changed during migration; migration stopped")
      for (const copy of copies) {
        if (treeHash(copy.source) !== copy.rawDigest || treeHash(copy.source, copy.transform) !== copy.digest)
          throw new Error("Legacy checkout changed during migration; migration stopped")
        if (published || !copy.created) {
          const stat = entry(copy.target)
          if (!stat?.isDirectory() || stat.isSymbolicLink() || treeHash(copy.target) !== copy.digest)
            throw new Error("Migrated checkout verification failed")
        }
      }
      verify?.()
    }
    verifySource()
    for (const suffix of ["-wal", "-shm"]) {
      const side = targetDb + suffix
      if (entry(side) && entry(side).size > 0)
        throw new Error("Profile state conflict: uncheckpointed target database files exist")
    }
    return { temp, targetDb, fingerprint: expected.fingerprint, needCopy: true, targetPrefix,
      jobFolders, copies, targetDbCreated, verifySource,
      setPublished(value) { published = value },
      discard() { try { fs.rmSync(temp, { force: true }) } catch {} } }
  } catch (error) {
    try { fs.rmSync(temp, { force: true }) } catch {}
    throw error
  }
}

export function publishStateMigration(snapshot) {
  if (!snapshot.needCopy) return
  const targetDb = snapshot.targetDb
  const directory = path.dirname(targetDb)
  assertNoSymlinkAncestors(directory)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  checkDirectory(directory)
  try {
    fs.linkSync(snapshot.temp, targetDb)
  } catch (error) {
    if (error.code !== "EEXIST") throw error
    checkStateFile(targetDb, entry(targetDb))
    if (validateStateDatabase(targetDb, snapshot.targetPrefix).fingerprint !== snapshot.fingerprint)
      throw new Error("Profile state conflict: target database changed during migration")
  }
  syncDirectory(directory)
  fs.rmSync(snapshot.temp, { force: true })
  snapshot.temp = null
  for (const copy of snapshot.copies) {
    if (copy.created) {
      const copied = copyJobFolder(copy.source, copy.target, copy.transform, copy.legacyPrefix, copy.targetPrefix)
      if (!copied.created)
        throw new Error("Profile checkout conflict: target checkout already exists")
    } else {
      const stat = entry(copy.target)
      if (!stat?.isDirectory() || stat.isSymbolicLink() || treeHash(copy.target) !== copy.digest)
        throw new Error("Profile checkout conflict: target checkout already exists with different data")
    }
  }
  snapshot.setPublished(true)
}
