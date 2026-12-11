import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"

export const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
export const runnable = new Set(["queued", "claiming", "building", "ready", "publishing"])
export function openState(root) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path.join(root, "jobs.sqlite"))
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL")
  db.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, data TEXT NOT NULL)")
  const decode = row => row && { ...JSON.parse(row.data), id: row.id, key: row.task_key, phase: row.phase, revision: row.revision }
  return {
    close: () => db.close(),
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
