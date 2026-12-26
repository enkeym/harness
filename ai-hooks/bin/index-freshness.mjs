import fs from "node:fs"
import path from "node:path"
import { syncState, sourceVersion } from "./sync-state.mjs"

export function indexKind(name) {
  return name?.startsWith("rag_") ? "ragsave" : "tokensave"
}

function gitBoundary(start) {
  let dir = start
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

export function resolveIndexRoot(raw, kind) {
  const start = path.resolve(raw)
  const boundary = gitBoundary(start)
  const database =
    kind === "ragsave" ? ".ragsave/rag.db" : ".tokensave/tokensave.db"
  let dir = start
  for (;;) {
    if (fs.existsSync(path.join(dir, database))) return dir
    if (dir === boundary) return start
    const parent = path.dirname(dir)
    if (parent === dir) return start
    dir = parent
  }
}

export function realIndexBackend(argv) {
  return argv.some(
    (arg) => typeof arg === "string" && path.basename(arg) === "mcp-serve.sh"
  )
}

function statePath(root, kind) {
  return path.join(root, `.${kind}`, ".harness-sync.json")
}

function normalizeState(root, kind) {
  let state = null
  try {
    state = syncState(root, kind)
  } catch {}
  const exists = fs.existsSync(statePath(root, kind))
  if (!state || typeof state !== "object") state = {}
  const num = (value) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0
  const str = (value) => (typeof value === "string" ? value : "")
  return {
    exists,
    state: {
      status: str(state.status) || "unknown",
      started: num(state.started),
      finished: num(state.finished),
      generation: str(state.generation),
      head: str(state.head),
      source: str(state.source),
      branch: str(state.branch)
    }
  }
}

function snapshotTarget(target) {
  if (!target?.root) {
    return {
      root: null,
      kind: target?.kind ?? "tokensave",
      exists: false,
      state: normalizeState(process.cwd(), target?.kind ?? "tokensave").state,
      db: null
    }
  }
  const { exists, state } = normalizeState(target.root, target.kind)
  let db = null
  try {
    db = target.fingerprint ? target.fingerprint() : null
  } catch {}
  return { root: target.root, kind: target.kind, exists, state, db }
}

function sameState(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function sameSnapshot(a, b) {
  return (
    a?.root === b?.root &&
    a?.kind === b?.kind &&
    a?.exists === b?.exists &&
    sameState(a?.state, b?.state) &&
    JSON.stringify(a?.db) === JSON.stringify(b?.db)
  )
}

function basicOk(snap) {
  if (!snap?.root || !snap.exists || !snap.db) return false
  const state = snap.state
  return (
    state.status === "ok" &&
    state.started > 0 &&
    state.finished >= state.started &&
    Boolean(state.generation) &&
    Boolean(state.source)
  )
}

const probes = new Map()

function probeKey(targets, snapshots) {
  return JSON.stringify(
    targets.map((target, index) => ({
      root: target.root,
      kind: target.kind,
      db: target.db,
      snap: snapshots[index]
    }))
  )
}

function metaFor(snap, confirmed) {
  return {
    root: snap.root,
    kind: snap.kind,
    status: snap.state.status,
    started: snap.state.started,
    finished: snap.state.finished,
    generation: snap.state.generation,
    head: snap.state.head,
    source: snap.state.source,
    confirmed
  }
}

export function verifyFreshness(targets, { realBackend = false } = {}) {
  const snapshots = targets.map(snapshotTarget)
  const legacy = !realBackend && snapshots.every((snap) => !snap.exists)
  if (legacy) {
    return Promise.resolve({
      legacy: true,
      confirmed: true,
      snapshots,
      targets,
      key: null,
      stale: [],
      meta: snapshots.map((snap) => metaFor(snap, true))
    })
  }
  const key = probeKey(targets, snapshots)
  if (probes.has(key)) return probes.get(key)
  const promise = (async () => {
    const versions = await Promise.all(
      targets.map(async (target, index) => {
        if (!basicOk(snapshots[index])) return ""
        try {
          return await sourceVersion(target.root)
        } catch {
          return ""
        }
      })
    )
    const after = targets.map(snapshotTarget)
    const checks = snapshots.map((snap, index) => {
      const next = after[index]
      if (!basicOk(snap) || !basicOk(next)) return false
      if (!sameSnapshot(snap, next)) return false
      return (
        typeof versions[index] === "string" &&
        Boolean(versions[index]) &&
        versions[index] === snap.state.source
      )
    })
    const confirmed = targets.length > 0 && checks.every(Boolean)
    const meta = snapshots.map((snap, index) =>
      metaFor(snap, checks[index])
    )
    return {
      legacy: false,
      confirmed,
      snapshots,
      targets,
      key: JSON.stringify(
        snapshots.map((snap, index) => ({
          root: snap.root,
          kind: snap.kind,
          exists: snap.exists,
          state: snap.state,
          db: snap.db,
          confirmed: checks[index]
        }))
      ),
      stale: meta.filter((entry) => !entry.confirmed),
      meta
    }
  })().finally(() => probes.delete(key))
  probes.set(key, promise)
  return promise
}

export async function recheckFreshness(verification, { realBackend = false } = {}) {
  if (!verification) return { confirmed: false, stale: [], meta: [] }
  const current = verification.targets.map(snapshotTarget)
  const unchanged = verification.snapshots.every((snap, index) =>
    sameSnapshot(snap, current[index])
  )
  if (verification.legacy) {
    const stillLegacy =
      !realBackend && current.every((snap) => !snap.exists)
    const confirmed = stillLegacy && unchanged
    return {
      confirmed,
      stale: confirmed
        ? []
        : verification.snapshots.map((snap) => metaFor(snap, false)),
      meta: verification.snapshots.map((snap) => metaFor(snap, confirmed))
    }
  }
  if (!verification.confirmed || !unchanged) {
    const meta = (verification.meta ?? []).map((entry) => ({
      ...entry,
      confirmed: false
    }))
    return { confirmed: false, stale: meta, meta }
  }
  const versions = await Promise.all(
    verification.targets.map(async (target) => {
      try {
        return await sourceVersion(target.root)
      } catch {
        return ""
      }
    })
  )
  const after = verification.targets.map(snapshotTarget)
  const checks = verification.snapshots.map((snap, index) => {
    if (!basicOk(snap) || !sameSnapshot(snap, after[index])) return false
    return (
      typeof versions[index] === "string" &&
      Boolean(versions[index]) &&
      versions[index] === snap.state.source
    )
  })
  const confirmed = checks.every(Boolean)
  const meta = verification.snapshots.map((snap, index) =>
    metaFor(snap, checks[index])
  )
  return {
    confirmed,
    stale: meta.filter((entry) => !entry.confirmed),
    meta
  }
}

export function freshnessNote(meta) {
  const stale = meta ?? []
  if (!stale.length) return ""
  const kinds = [
    ...new Set(
      stale.map((entry) => (entry.kind === "ragsave" ? "RAGSave" : "TokenSave"))
    )
  ]
  const statuses = [...new Set(stale.map((entry) => entry.status || "unknown"))]
  const label = kinds.join("/")
  const status = statuses.join("/")
  if (status === "running")
    return `Harness: the ${label} index update is still running; treat results as possibly stale and verify source files before relying on them.`
  if (status === "failed")
    return `Harness: the latest ${label} index update failed; results may be stale, so verify source files before relying on them.`
  if (status === "busy")
    return `Harness: the ${label} index is busy with another update; results may be stale, so verify source files before relying on them.`
  if (status === "incompatible")
    return `Harness: the ${label} index is incompatible with the installed tool; results may be stale, so verify source files before relying on them.`
  return `Harness: ${label} index freshness is unconfirmed; results may be stale, so verify source files before relying on them.`
}

export function appendNote(message, text) {
  if (!text) return
  if (message?.result && typeof message.result === "object") {
    const content = Array.isArray(message.result.content)
      ? message.result.content
      : []
    if (
      content.some(
        (block) =>
          block?.type === "text" &&
          typeof block.text === "string" &&
          block.text.includes(text)
      )
    )
      return
    message.result.content = [...content, { type: "text", text }]
  } else if (message?.error && typeof message.error === "object") {
    if (
      typeof message.error.message === "string" &&
      !message.error.message.includes(text)
    )
      message.error.message = `${message.error.message} [${text}]`
  }
}
