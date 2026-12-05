import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const activityEntries = ["sessions", "checks", "review-snapshots"]

export const stateRetentionMs = () => {
  const days = Number(process.env.HARNESS_STATE_RETENTION_DAYS)
  return (Number.isFinite(days) && days > 0 ? days : 7) * DAY
}

export const defaultStateDirectory = () =>
  path.join(
    process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"),
    "harness"
  )

const defaultLogsDirectory = () =>
  process.env.AI_HOOKS_LOG_DIR || path.join(os.homedir(), ".ai-hooks/logs")

let lastPrune = 0

const modified = async (file) => {
  const stat = await fs.stat(file).catch(() => null)
  return stat?.mtimeMs ?? 0
}

const directoryActivity = async (directory) => {
  const lifecycle = await modified(path.join(directory, "lifecycle.ndjson"))
  const nested = await Promise.all(
    activityEntries.map((name) => modified(path.join(directory, name)))
  )
  const activity = Math.max(lifecycle, ...nested)
  return activity || modified(directory)
}

const digestDirectory = /^[0-9a-f]{16,64}$/
const counterFile = /^[a-z0-9-]+\.log$/i

const actualDirectory = async (directory) => {
  const stat = await fs.lstat(directory).catch(() => null)
  return stat?.isDirectory() ? directory : null
}

const containedDirectory = async (directory, parent) => {
  if (!(await actualDirectory(parent))) return null
  const [real, base] = await Promise.all([
    fs.realpath(directory).catch(() => null),
    fs.realpath(parent).catch(() => null)
  ])
  if (!base || real !== path.join(base, path.relative(parent, directory))) return null
  return actualDirectory(real)
}

async function pruneDirectories(root, cutoff) {
  if (!root) return
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || !digestDirectory.test(entry.name)) continue
    const directory = path.join(root, entry.name)
    if ((await directoryActivity(directory)) >= cutoff) continue
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

async function pruneFiles(directory, cutoff, namePattern) {
  if (!directory) return
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isFile() || (namePattern && !namePattern.test(entry.name))) continue
    const file = path.join(directory, entry.name)
    if ((await modified(file)) >= cutoff) continue
    await fs.rm(file, { force: true }).catch(() => {})
  }
}

export async function pruneHarnessState({
  now = Date.now(),
  force = false,
  retentionMs = stateRetentionMs(),
  stateDirectory = defaultStateDirectory(),
  logsDirectory = defaultLogsDirectory()
} = {}) {
  if (!force && now - lastPrune < HOUR) return
  lastPrune = now
  const cutoff = now - retentionMs
  const stateRoots = await Promise.all(
    ["optimize/opencode", "depth-verification", "impact-map-offer"].map(
      (relative) => containedDirectory(path.join(stateDirectory, relative), stateDirectory)
    )
  )
  await pruneDirectories(stateRoots[0], cutoff)
  await pruneFiles(stateRoots[1], cutoff)
  await pruneFiles(stateRoots[2], cutoff)
  const counters =
    process.env.AI_HOOKS_COUNTER_DIR ||
    (await containedDirectory(path.join(logsDirectory, "sync-counters"), logsDirectory))
  await pruneFiles(counters ? await actualDirectory(counters) : null, cutoff, counterFile)
}
