import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { lockBusy } from "./runtime.mjs"
import { pendingExecution } from "./execution.mjs"

export const hostState = () => path.join(os.homedir(), ".local", "state", "harness", "autopilot")
const staleGraceMs = 30000
function processStart(pid) {
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8")
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    if (fields[0] === "Z") return null
    return fields[19] ?? null
  } catch {
    return null
  }
}
function ownerAlive(pid, start) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code === "ESRCH") return false
    if (error.code !== "EPERM") throw error
    return true
  }
  if (start) {
    const current = processStart(pid)
    if (current === null || current !== start) return false
  }
  return true
}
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
  db.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS reservations (key TEXT PRIMARY KEY, token TEXT NOT NULL, lockfile TEXT NOT NULL, execution TEXT NOT NULL, created INTEGER NOT NULL, memory INTEGER NOT NULL, disk INTEGER NOT NULL, owner_pid INTEGER, owner_start TEXT)")
  const columns = new Set(db.prepare("PRAGMA table_info(reservations)").all().map(column => column.name))
  if (!columns.has("owner_pid")) db.exec("ALTER TABLE reservations ADD COLUMN owner_pid INTEGER")
  if (!columns.has("owner_start")) db.exec("ALTER TABLE reservations ADD COLUMN owner_start TEXT")
  const owner = { pid: process.pid, start: processStart(process.pid) }
  const now = deps.now ?? Date.now
  const busy = deps.busy ?? lockBusy
  const inUse = item => busy(item.lockfile) || busy(item.execution) || pendingExecution(item.lockfile)
  const resources = deps.resources ?? (() => runtimeResources(root))
  const list = () => db.prepare("SELECT * FROM reservations").all()
  const remove = (key, token) => db.prepare("DELETE FROM reservations WHERE key=? AND token=?").run(key, token)
  function stale(item, current) {
    if (inUse(item)) return false
    // A reservation from a dead controller cannot reach its spawn. Keep the
    // grace window only for a live owner that may still be acquiring locks.
    if (item.owner_pid !== null && item.owner_pid !== undefined && !ownerAlive(item.owner_pid, item.owner_start)) return true
    return current - item.created > staleGraceMs
  }
  function reserveDetailed({ key, lockfile, execution, memory, disk }) {
    db.exec("BEGIN IMMEDIATE")
    try {
      const current = now()
      for (const item of list()) {
        // A live kernel lock is authoritative. A short grace covers spawn
        // before the worker acquires its lock or a crashed scheduler.
        if (stale(item, current)) remove(item.key, item.token)
      }
      const active = list()
      const available = resources()
      const reason = pendingExecution(lockfile) || active.some(row => row.key === key)
        ? "key"
        : active.length >= available.cpu ||
          active.reduce((sum, row) => sum + row.memory, memory) > available.memory ||
          active.reduce((sum, row) => sum + row.disk, disk) > available.disk
          ? "capacity"
          : null
      if (reason) {
        db.exec("COMMIT")
        return { token: null, reason }
      }
      const token = randomUUID()
      db.prepare("INSERT INTO reservations(key,token,lockfile,execution,created,memory,disk,owner_pid,owner_start) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(key, token, lockfile, execution, current, memory, disk, owner.pid, owner.start)
      db.exec("COMMIT")
      return { token, reason: null }
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  return {
    reserve: request => reserveDetailed(request).token,
    reserveDetailed,
    list,
    release(key, token) {
      const item = db.prepare("SELECT * FROM reservations WHERE key=? AND token=?").get(key, token)
      if (item && !inUse(item)) remove(key, token)
    },
    close: () => db.close()
  }
}
