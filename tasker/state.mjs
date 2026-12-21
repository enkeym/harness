import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"

export const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
export const runnable = new Set(["queued", "claiming", "building", "ready", "publishing"])
export function syncDirectory(directory) {
  const fd = fs.openSync(directory, "r")
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
export function openState(root) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path.join(root, "jobs.sqlite"))
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL")
  db.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('auto','manual','paused')), card_id TEXT, updated_at INTEGER NOT NULL, first_seen_at INTEGER)")
  const hasFirstSeenAt = () => db.prepare("PRAGMA table_info(ownership)").all().some(column => column.name === "first_seen_at")
  if (!hasFirstSeenAt()) {
    db.exec("BEGIN IMMEDIATE")
    try {
      if (!hasFirstSeenAt())
        db.exec("ALTER TABLE ownership ADD COLUMN first_seen_at INTEGER")
      db.exec("COMMIT")
    } catch (error) { db.exec("ROLLBACK"); throw error }
  }
  const decode = row => row && { ...JSON.parse(row.data), id: row.id, key: row.task_key, phase: row.phase, revision: row.revision }
  const writeMode = (key, mode, cardId, previous, firstSeenAt = undefined) => {
    const nextFirstSeenAt = firstSeenAt !== undefined
      ? firstSeenAt
      : previous && (!previous.cardId || !cardId || previous.cardId === cardId) ? previous.firstSeenAt ?? null : null
    return db.prepare("INSERT INTO ownership(task_key,mode,card_id,updated_at,first_seen_at) VALUES(?,?,?,?,?) ON CONFLICT(task_key) DO UPDATE SET mode=excluded.mode, card_id=COALESCE(ownership.card_id,excluded.card_id), updated_at=excluded.updated_at, first_seen_at=excluded.first_seen_at").run(key, mode, cardId, Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1), nextFirstSeenAt)
  }
  return {
    close: () => db.close(),
    ownership: key => db.prepare("SELECT task_key AS key, mode, card_id AS cardId, updated_at AS updatedAt, first_seen_at AS firstSeenAt FROM ownership WHERE task_key=?").get(key) ?? null,
    ownerships: () => db.prepare("SELECT task_key AS key, mode, card_id AS cardId, updated_at AS updatedAt, first_seen_at AS firstSeenAt FROM ownership ORDER BY task_key").all(),
    mode(key, id = null) {
      const row = this.ownership(key)
      // A replacement card with the same key is never silently adopted.
      if (row?.cardId && id && row.cardId !== id) return "manual"
      return row?.mode ?? "auto"
    },
    setMode(key, mode, cardId = null, expected = undefined, expectedCycle = undefined) {
      if (!["auto", "manual", "paused"].includes(mode)) throw new Error("Invalid task ownership mode")
      db.exec("BEGIN IMMEDIATE")
      try {
        const previous = this.ownership(key)
        if (expectedCycle !== undefined) {
          const current = this.byKey(key)
          if (!current || current.id !== cardId || current.cycle !== expectedCycle) throw new Error("Session cycle changed; refresh sessions before changing ownership")
        }
        if (expected !== undefined && (previous?.mode ?? "auto") !== expected) throw new Error("Task ownership changed concurrently")
        if (previous?.cardId && cardId && previous.cardId !== cardId) throw new Error("Task ID changed")
        writeMode(key, mode, cardId, previous)
        db.exec("COMMIT")
        return this.ownership(key)
      } catch (error) { db.exec("ROLLBACK"); throw error }
    },
    holdAutomatic(key, cardId, job, ownershipVersion, now = Date.now()) {
      db.exec("BEGIN IMMEDIATE")
      try {
        const previous = this.ownership(key)
        const current = this.byKey(key)
        const sameJob = job ? current?.id === cardId && current.revision === job.revision && current.phase === "queued"
          : !current && !this.get(cardId)
        const versionMatches = (previous?.updatedAt ?? null) === ownershipVersion
        const sameCard = !previous?.cardId || previous.cardId === cardId
        const eligible = sameJob && versionMatches &&
          (previous?.mode ?? "auto") === "auto" && sameCard
        const observations = [now]
        if (cardId != null && previous?.cardId === cardId && Number.isFinite(previous.firstSeenAt))
          observations.push(previous.firstSeenAt)
        if (cardId != null && job?.id === cardId && Number.isFinite(job.createdAt))
          observations.push(job.createdAt)
        const firstSeenAt = Math.min(...observations)
        if (eligible) writeMode(key, "manual", cardId, previous, firstSeenAt)
        else if (sameJob && versionMatches && previous?.mode === "manual" && sameCard && previous.firstSeenAt == null)
          writeMode(key, "manual", cardId, previous, firstSeenAt)
        db.exec("COMMIT")
        return eligible
      } catch (error) { db.exec("ROLLBACK"); throw error }
    },
    all: () => db.prepare("SELECT * FROM jobs ORDER BY rowid").all().map(decode),
    get: id => decode(db.prepare("SELECT * FROM jobs WHERE id=?").get(id)),
    byKey: key => decode(db.prepare("SELECT * FROM jobs WHERE task_key=?").get(key)),
    add(job) {
      return db.prepare("INSERT OR IGNORE INTO jobs(id,task_key,phase,data) VALUES(?,?,?,?)").run(job.id, job.key, job.phase, JSON.stringify({ ...job, updatedAt: Date.now() })).changes === 1
    },
    save(job, patch) {
      const next = { ...job, ...patch, updatedAt: Date.now() }
      if (next.id !== job.id || next.key !== job.key) throw new Error("Job identity is immutable")
      const result = db.prepare("UPDATE jobs SET phase=?, revision=revision+1, data=? WHERE id=? AND revision=?").run(next.phase, JSON.stringify(next), job.id, job.revision)
      if (result.changes !== 1) throw new Error("Concurrent job update; refresh state")
      return { ...next, revision: job.revision + 1 }
    },
    // Poll results are read outside the transaction. Reject stale results if
    // ownership changed in either direction while an external read was pending.
    addAutomatic(job, ownershipVersion = null) {
      db.exec("BEGIN IMMEDIATE")
      try {
        const eligible = this.mode(job.key, job.id) === "auto" &&
          (this.ownership(job.key)?.updatedAt ?? null) === ownershipVersion
        const result = eligible && this.add(job)
        db.exec("COMMIT")
        return result
      } catch (error) { db.exec("ROLLBACK"); throw error }
    },
    saveAutomatic(job, patch, ownershipVersion = null) {
      db.exec("BEGIN IMMEDIATE")
      try {
        const eligible = this.mode(job.key, job.id) === "auto" &&
          (this.ownership(job.key)?.updatedAt ?? null) === ownershipVersion
        const current = this.get(job.id)
        const result = eligible && current?.revision === job.revision ? this.save(job, patch) : null
        db.exec("COMMIT")
        return result
      } catch (error) { db.exec("ROLLBACK"); throw error }
    },
    meta(key, data) {
      if (data === undefined) {
        const row = db.prepare("SELECT data FROM meta WHERE key=?").get(key)
        return row ? JSON.parse(row.data) : null
      }
      db.prepare("INSERT INTO meta(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(key, JSON.stringify(data))
    }
  }
}

export function fingerprintFeedback(items) {
  const counts = new Map()
  return items.map(item => {
    const base = hash([item.source, item.id ?? null, item.author ?? null, item.body ?? "", item.version ?? null])
    const occurrence = (counts.get(base) ?? 0) + 1
    counts.set(base, occurrence)
    return { ...item, event: base + ":" + occurrence }
  })
}

export function newFeedback(items, seen) {
  const known = new Set(seen ?? [])
  return fingerprintFeedback(items).filter(item => !known.has(item.event))
}

export function capacity({ active, freeBytes, cpus, availableDisk, bytesPerJob, diskPerJob }) {
  // All cards can be queued. Admission is resource based, never a queue size cap.
  return Math.max(0, Math.min(
    Math.max(1, cpus) - active,
    Math.floor(freeBytes / bytesPerJob) - active,
    Math.floor(availableDisk / diskPerJob) - active
  ))
}
