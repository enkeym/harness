import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { lockBusy } from "./runtime.mjs"
import { pendingExecution } from "./execution.mjs"

export const hostState = () => path.join(os.homedir(), ".local", "state", "harness", "autopilot")
export function runtimeResources(root) {
  const disk = fs.statfsSync(root)
  let cpu = os.availableParallelism(), memory = os.freemem()
  // Linux containers see host memory via os.freemem on some Node versions.
  const read = file => { try { return fs.readFileSync("/sys/fs/cgroup/" + file, "utf8").trim() } catch { return "" } }
  const limit = Number(read("memory.max")), used = Number(read("memory.current"))
  if (limit > 0 && Number.isFinite(limit) && Number.isFinite(used)) memory = Math.min(memory, Math.max(0, limit - used))
  const [quota, period] = read("cpu.max").split(/\s+/).map(Number)
  if (quota > 0 && period > 0) cpu = Math.min(cpu, Math.max(1, Math.floor(quota / period)))
  return { cpu, memory, disk: Number(disk.bavail) * Number(disk.bsize) }
}
export function createAdmission(root = hostState(), deps = {}) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path.join(root, "admission.sqlite"))
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS reservations (key TEXT PRIMARY KEY, token TEXT NOT NULL, lockfile TEXT NOT NULL, execution TEXT NOT NULL, created INTEGER NOT NULL, memory INTEGER NOT NULL, disk INTEGER NOT NULL)")
  const now = deps.now ?? Date.now
  const busy = deps.busy ?? lockBusy
  const inUse = item => busy(item.lockfile) || busy(item.execution) || pendingExecution(item.lockfile)
  const resources = deps.resources ?? (() => runtimeResources(root))
  const list = () => db.prepare("SELECT * FROM reservations").all()
  const remove = (key, token) => db.prepare("DELETE FROM reservations WHERE key=? AND token=?").run(key, token)
  function reserve({ key, lockfile, execution, memory, disk }) {
    db.exec("BEGIN IMMEDIATE")
    try {
      const current = now()
      for (const item of list()) {
        // A live kernel lock is authoritative. A short grace covers spawn
        // before the worker acquires its lock or a crashed scheduler.
        if (current - item.created > 30000 && !inUse(item)) remove(item.key, item.token)
      }
      const active = list()
      const available = resources()
      if (pendingExecution(lockfile) || active.some(row => row.key === key) || active.length >= available.cpu ||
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
      if (item && !inUse(item)) remove(key, token)
    },
    close: () => db.close()
  }
}
