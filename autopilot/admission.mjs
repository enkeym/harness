import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { lockBusy, jobLock, executionBusy } from "./runtime.mjs"

export const hostState = () => path.join(os.homedir(), ".local", "state", "harness", "autopilot")
export function createAdmission(root = hostState(), deps = {}) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path.join(root, "admission.sqlite"))
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS reservations (key TEXT PRIMARY KEY, token TEXT NOT NULL, lockfile TEXT NOT NULL, execution TEXT NOT NULL, created INTEGER NOT NULL, memory INTEGER NOT NULL, disk INTEGER NOT NULL)")
  const now = deps.now ?? Date.now
  const busy = deps.busy ?? lockBusy
  const resources = deps.resources ?? (() => {
    const disk = fs.statfsSync(root)
    return { cpu: os.availableParallelism(), memory: os.freemem(), disk: Number(disk.bavail) * Number(disk.bsize) }
  })
  const list = () => db.prepare("SELECT * FROM reservations").all()
  const remove = (key, token) => db.prepare("DELETE FROM reservations WHERE key=? AND token=?").run(key, token)
  function reserve({ key, lockfile, execution, memory, disk }) {
    db.exec("BEGIN IMMEDIATE")
    try {
      const current = now()
      for (const item of list()) {
        // A live kernel lock is authoritative. A short grace covers spawn
        // before the worker acquires its lock or a crashed scheduler.
        if (current - item.created > 30000 && !busy(item.lockfile) && !busy(item.execution)) remove(item.key, item.token)
      }
      const active = list()
      const available = resources()
      if (active.some(row => row.key === key) || active.length >= available.cpu ||
          active.reduce((sum, row) => sum + row.memory, memory) > available.memory ||
          active.reduce((sum, row) => sum + row.disk, disk) > available.disk) {
        db.exec("COMMIT")
        return null
      }
      const token = randomUUID()
      db.prepare("INSERT INTO reservations VALUES(?,?,?,?,?,?,?)").run(key, token, lockfile, execution, current, memory, disk)
      db.exec("COMMIT")
      return token
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  return {
    reserve, list,
    release(key, token) {
      const item = db.prepare("SELECT * FROM reservations WHERE key=? AND token=?").get(key, token)
      if (item && !busy(item.lockfile) && !busy(item.execution)) remove(key, token)
    },
    close: () => db.close()
  }
}
