import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { syncDirectory } from "./state.mjs"

const executionRecord = lockfile => path.join(path.dirname(lockfile), "execution.json")

// A settled turn proves that its writer process group is gone. Legacy records
// have no stop confirmation and stay fenced until a separate runtime check.
function settledTurn(row) {
  return row?.version === 2 && row.stopConfirmed === true && typeof row.outcome === "string" &&
    row.outcome !== "running" && row.outcome !== "stop_unconfirmed"
}

function executionState(file) {
  let record
  try { record = fs.readFileSync(file, "utf8") } catch (error) {
    if (error.code !== "ENOENT") return "pending"
    try { fs.lstatSync(file); return "pending" } catch (statError) {
      return statError.code === "ENOENT" ? "absent" : "pending"
    }
  }
  try {
    const row = JSON.parse(record)
    if (row?.version !== 1 || typeof row.root !== "string" || typeof row.id !== "string" ||
        !Number.isSafeInteger(row.cycle) || row.cycle < 1 || !["build", "publish"].includes(row.phase) ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(row.turn ?? "")) return "pending"
    const turn = JSON.parse(fs.readFileSync(path.join(path.dirname(file), "cycle-" + row.cycle, "turn.json"), "utf8"))
    if (settledTurn(turn) && ["root", "id", "cycle", "phase", "turn"].every(key => row[key] === turn[key]))
      return "settled"
  } catch {
    return "pending"
  }
  return "pending"
}

export function pendingExecution(lockfile) {
  if (executionState(executionRecord(lockfile)) === "pending") return true
  const directory = path.dirname(lockfile)
  let entries
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    return error.code !== "ENOENT"
  }
  return entries.some(entry => {
    if (!/^cycle-[1-9]\d*$/.test(entry.name)) return false
    if (!entry.isDirectory()) return true
    try {
      return !settledTurn(JSON.parse(fs.readFileSync(path.join(directory, entry.name, "turn.json"), "utf8")))
    } catch (error) {
      return error.code !== "ENOENT"
    }
  })
}

export function beginExecution(lockfile, identity) {
  const file = executionRecord(lockfile)
  if (executionState(file) === "settled") fs.unlinkSync(file)
  const turn = randomUUID()
  const record = JSON.stringify({ version: 1, ...identity, turn })
  const temporary = file + "." + turn
  const fd = fs.openSync(temporary, "wx", 0o600)
  try {
    try {
      fs.writeFileSync(fd, record)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.linkSync(temporary, file)
  } finally {
    fs.unlinkSync(temporary)
  }
  syncDirectory(path.dirname(file))
  return {
    turn,
    release() {
      if (fs.readFileSync(file, "utf8") !== record) throw new Error("Execution identity changed")
      fs.unlinkSync(file)
      syncDirectory(path.dirname(file))
    }
  }
}
