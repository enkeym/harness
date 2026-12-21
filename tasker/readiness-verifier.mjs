import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { hash, syncDirectory } from "./state.mjs"
import { verifyEvidenceSnapshot } from "../opencode/tasker-evidence.mjs"
import { writerTurnPattern } from "./docker.mjs"

const CONFIRMATION_VERSION = 1
const TURN_ID = new RegExp(`^${writerTurnPattern}$`)
const REQUEST_FIELDS = ["controllerRoot", "remote", "base", "turn", "snapshot"]

export const READINESS_CONFIRMATION_BLOCKER = "readiness-confirmation"

function validTurnId(value) {
  return typeof value === "string" && TURN_ID.test(value)
}

function confirmationRequestDigest(request) {
  const { controllerRoot, remote, base, turn, snapshot } = request
  return hash({ controllerRoot, remote, base, turn, snapshot })
}

function requestShapeError(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return `Readiness ${label} is missing`
  for (const field of ["controllerRoot", "remote", "base"]) {
    if (typeof value[field] !== "string" || !value[field]) return `Readiness ${label} ${field} is missing`
  }
  if (!validTurnId(value.turn?.turn)) return `Readiness ${label} turn ID is invalid`
  if (!value.snapshot || typeof value.snapshot !== "object" || Array.isArray(value.snapshot))
    return `Readiness ${label} snapshot is missing`
  return null
}

function privateDirectory(directory, uid) {
  const info = fs.lstatSync(directory)
  if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(directory) !== directory)
    throw new Error("Readiness confirmation directory must be a real directory")
  if (info.uid !== uid) throw new Error("Readiness confirmation directory is owned by another user")
  if ((info.mode & 0o777) !== 0o700) throw new Error("Readiness confirmation directory must have mode 0700")
  return info
}

function readPrivateJSON(file, uid) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile()) throw new Error("Readiness confirmation must be a regular file")
    if (info.uid !== uid) throw new Error("Readiness confirmation is owned by another user")
    if ((info.mode & 0o777) !== 0o600) throw new Error("Readiness confirmation must have mode 0600")
    return JSON.parse(fs.readFileSync(fd, "utf8"))
  } finally {
    fs.closeSync(fd)
  }
}

export function inspectControllerConfirmation(c, request, uid = process.getuid?.() ?? null) {
  if (!request || typeof request !== "object" || Array.isArray(request))
    return { ok: false, reason: "Readiness confirmation request is missing" }
  if (!c || request.controllerRoot !== c.root || request.remote !== c.remote || request.base !== c.base)
    return { ok: false, reason: "Readiness confirmation request does not match the controller profile" }
  if (!validTurnId(request.turn?.turn)) return { ok: false, reason: "Readiness confirmation turn ID is invalid" }
  if (!request.snapshot || typeof request.snapshot !== "object" || Array.isArray(request.snapshot))
    return { ok: false, reason: "Readiness confirmation snapshot is missing" }
  const directory = path.join(c.root, "readiness-confirmations")
  try {
    privateDirectory(directory, uid)
    const file = path.join(directory, request.turn.turn + ".json")
    const record = readPrivateJSON(file, uid)
    if (record?.version !== CONFIRMATION_VERSION || typeof record.requestDigest !== "string")
      return { ok: false, reason: "Readiness confirmation has an unsupported format" }
    if (record.requestDigest !== confirmationRequestDigest(request))
      return { ok: false, reason: "Readiness confirmation does not match the current request" }
    return { ok: true, digest: record.requestDigest, file }
  } catch (error) {
    return { ok: false, reason: error?.code === "ENOENT" ? "Independent readiness confirmation is missing" : String(error?.message ?? error) }
  }
}

export function controllerReadinessConfirmation(c, request) {
  return inspectControllerConfirmation(c, request).ok
}

export function readinessConfirmationExists(c, turnId) {
  if (!validTurnId(turnId)) return false
  try {
    return fs.lstatSync(path.join(c.root, "readiness-confirmations", turnId + ".json")).isFile()
  } catch (error) {
    if (error?.code === "ENOENT") return false
    throw error
  }
}

function snapshotShapeError(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
    return "Readiness snapshot is missing"
  if (Object.prototype.hasOwnProperty.call(snapshot, "trusted"))
    return "Readiness snapshot must not supply trusted data"
  for (const field of ["id", "key", "sessionID", "root"])
    if (typeof snapshot[field] !== "string" || !snapshot[field])
      return "Readiness snapshot " + field + " is invalid"
  if (!Number.isSafeInteger(snapshot.cycle) || snapshot.cycle < 1)
    return "Readiness snapshot cycle is invalid"
  if (!snapshot.turn || typeof snapshot.turn !== "object" || Array.isArray(snapshot.turn) ||
      !validTurnId(snapshot.turn.writerTurn))
    return "Readiness snapshot turn is invalid"
  if (typeof snapshot.head !== "string" || !/^[0-9a-f]{40}$/.test(snapshot.head))
    return "Readiness snapshot head is invalid"
  if (!snapshot.acceptanceTask || typeof snapshot.acceptanceTask !== "object" || Array.isArray(snapshot.acceptanceTask))
    return "Readiness snapshot acceptance task is missing"
  return null
}

function turnShapeError(turn, request) {
  if (!turn || typeof turn !== "object" || Array.isArray(turn))
    return "Readiness request turn is missing"
  const snapshot = request.snapshot
  if (turn.id !== snapshot.id) return "Readiness turn ID does not match snapshot"
  if (turn.cycle !== snapshot.cycle) return "Readiness turn cycle does not match snapshot"
  if (turn.root !== request.controllerRoot) return "Readiness turn root does not match controller root"
  if (!validTurnId(turn.turn) || turn.turn !== snapshot.turn.writerTurn)
    return "Readiness turn token does not match snapshot"
  const status = turn.status ?? turn.phase
  if (status !== "build") return "Readiness turn status is invalid"
  if (turn.stopConfirmed !== true) return "Readiness turn stop is not confirmed"
  if (turn.outcome !== "returned") return "Readiness turn outcome is invalid"
  if (turn.code !== 0) return "Readiness turn code is invalid"
  return null
}

function verifyReadiness({ request, trusted } = {}) {
  if (!trusted || typeof trusted !== "object" || Array.isArray(trusted))
    return { ok: false, reason: "Independent trusted readiness data is unavailable; publication remains blocked" }
  const requestProblem = requestShapeError(request, "request")
  if (requestProblem) return { ok: false, reason: requestProblem }
  const trustedProblem = requestShapeError(trusted, "trusted request")
  if (trustedProblem) return { ok: false, reason: trustedProblem }
  for (const field of REQUEST_FIELDS) {
    if (!isDeepStrictEqual(request[field], trusted[field]))
      return { ok: false, reason: "Readiness request does not match trusted data for " + field }
  }
  const snapshot = verifyEvidenceSnapshot({ snapshot: request.snapshot })
  if (!snapshot.ok) return snapshot
  const shape = snapshotShapeError(request.snapshot)
  if (shape) return { ok: false, reason: shape }
  const turn = turnShapeError(request.turn, request)
  if (turn) return { ok: false, reason: turn }
  return { ok: true }
}

export function readinessDiagnostics(c = {}) {
  const reader = typeof c.confirmReadiness === "function"
  return {
    automaticPublication: reader ? "external-confirmation-required" : "unavailable",
    confirmationDirectory: c.root ? path.join(c.root, "readiness-confirmations") : null,
    confirmationReader: reader ? "configured" : "not-configured",
    builtInTrustSource: "unavailable",
    reason: reader
      ? "Controller accepts externally produced readiness confirmations from its private directory; no built-in trusted source is configured"
      : "Independent readiness confirmation source is not configured; automatic publication is unavailable"
  }
}

export function readinessConfirmationWait(job) {
  return Boolean(job) &&
    job.phase === "blocked" &&
    job.blockedFrom === "building" &&
    job.blockedKind === READINESS_CONFIRMATION_BLOCKER
}

export function writeReadinessConfirmation({
  root,
  request,
  trusted,
  uid = process.getuid?.() ?? null
} = {}) {
  if (!root || request?.controllerRoot !== root)
    return { ok: false, reason: "Readiness confirmation root does not match the controller state root" }
  const verified = verifyReadiness({ request, trusted })
  if (!verified.ok) return verified
  const directory = path.join(root, "readiness-confirmations")
  const file = path.join(directory, request.turn.turn + ".json")
  let temporary = null
  try {
    try {
      fs.mkdirSync(directory, { mode: 0o700 })
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
    }
    privateDirectory(directory, uid)
    const record = { version: CONFIRMATION_VERSION, requestDigest: confirmationRequestDigest(request) }
    temporary = path.join(directory, "." + request.turn.turn + "." + randomUUID() + ".tmp")
    const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
    try {
      fs.fchmodSync(fd, 0o600)
      fs.writeFileSync(fd, JSON.stringify(record))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.linkSync(temporary, file)
    } catch (error) {
      if (error?.code === "EEXIST")
        return { ok: false, reason: "Readiness confirmation already exists; refuse to overwrite or reuse it" }
      throw error
    }
    syncDirectory(directory)
    return { ok: true, file, digest: record.requestDigest }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  } finally {
    if (temporary) {
      try { fs.unlinkSync(temporary) } catch {}
    }
  }
}
