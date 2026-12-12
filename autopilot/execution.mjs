import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { syncDirectory } from "./state.mjs"

const executionRecord = lockfile => path.join(path.dirname(lockfile), "execution.json")

function recordPresent(file) {
  try {
    fs.lstatSync(file)
    return true
  } catch (error) {
    return error.code !== "ENOENT"
  }
}

export function pendingExecution(lockfile) {
  if (recordPresent(executionRecord(lockfile))) return true
  const directory = path.dirname(lockfile)
  let entries
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    return error.code !== "ENOENT"
  }
  return entries.some(entry => /^cycle-[1-9]\d*$/.test(entry.name) &&
    (!entry.isDirectory() || recordPresent(path.join(directory, entry.name, "turn.json"))))
}

export function beginExecution(lockfile, identity) {
  const file = executionRecord(lockfile)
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
    }
  }
}
