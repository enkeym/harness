import { randomUUID } from "node:crypto"

const state = (globalThis[Symbol.for("harness.session.compaction")] ??= {
  active: new Map(),
  queues: new Map(),
  sequences: new Map(),
  orphans: new Map()
})

const queueFor = (sessionID) => {
  const queue = state.queues.get(sessionID) ?? []
  state.queues.set(sessionID, queue)
  return queue
}

const sequenceFor = (sessionID) => {
  let sequence = state.sequences.get(sessionID)
  if (!sequence) {
    sequence = { value: 0, foreign: 0 }
    state.sequences.set(sessionID, sequence)
  }
  return sequence
}

const nextSequence = (sessionID) => ++sequenceFor(sessionID).value

const remove = (operation) => {
  const queue = state.queues.get(operation.sessionID) ?? []
  const index = queue.indexOf(operation)
  if (index !== -1) queue.splice(index, 1)
  if (!queue.length) state.queues.delete(operation.sessionID)
}

const settle = (operation, status, data = {}) => {
  if (!operation || operation.status !== "pending") return null
  operation.status = status
  remove(operation)
  operation.resolve({
    status,
    operationID: operation.id,
    sessionID: operation.sessionID,
    planID: operation.planID,
    planPath: operation.planPath,
    inputID: operation.inputID,
    reason: data.reason ?? operation.reason,
    error: data.error,
    text: data.text ?? data.summary
  })
  return operation
}

export function beginCompaction(sessionID, info = {}) {
  const operation = {
    id: randomUUID(),
    sessionID,
    planID: info.planID,
    planPath: info.planPath,
    kind: info.kind ?? "handoff",
    reason: info.reason ?? "manual",
    starting: false,
    started: false,
    admitted: false,
    startSequence: 0,
    pendingStarts: [],
    pendingEnds: [],
    inputID: undefined,
    summary: undefined,
    status: "pending",
    resolve: null,
    promise: null
  }
  operation.promise = new Promise((resolve) => {
    operation.resolve = resolve
  })
  queueFor(sessionID).push(operation)
  return operation
}

export function activeCompaction(sessionID) {
  return (state.queues.get(sessionID) ?? [])[0] ?? null
}

export async function compactSession(context, sessionID, operation) {
  if (typeof context.session.compact !== "function")
    throw new Error(
      "Installed OpenCode does not expose same-session compaction; Handoff stopped before creating another session"
    )
  const target = operation ?? activeCompaction(sessionID)
  if (target) target.starting = true
  let current = state.active.get(sessionID)
  if (current && target && current.operation && current.operation !== target)
    current = null
  if (!current) {
    const promise = Promise.resolve(context.session.compact({ sessionID }))
    current = { promise, operation: target ?? null }
    state.active.set(sessionID, current)
  }
  let admitted
  try {
    admitted = await current.promise
  } catch (error) {
    if (state.active.get(sessionID) === current) state.active.delete(sessionID)
    throw error
  }
  if (target && target.status === "pending") {
    target.starting = false
    target.admitted = true
    target.inputID = admitted?.id ?? admitted?.data?.id ?? target.inputID
    const starts = target.pendingStarts
    target.pendingStarts = []
    const matched = !target.started && starts.find(
      (entry) => entry.inputID && entry.inputID === target.inputID
    )
    if (matched) {
      target.started = true
      target.startSequence = matched.sequence
      target.inputID = matched.inputID ?? target.inputID
      target.reason = matched.reason ?? target.reason
    }
    for (const entry of starts) {
      if (entry === matched) continue
      const sequence = sequenceFor(sessionID)
      if (entry.sequence > sequence.foreign) sequence.foreign = entry.sequence
    }
    const ends = target.pendingEnds
    target.pendingEnds = []
    const ended = ends.find(
      (entry) => !entry.inputID || entry.inputID === target.inputID
    )
    if (ended && (!starts.length || matched))
      settle(target, ended.status, ended.data)
  }
  return admitted
}

const reasonMatches = (operation, data) =>
  !data.reason || operation.reason === data.reason

const startOperation = (operation, data, sequence) => {
  if (operation.started) return operation
  operation.started = true
  operation.startSequence = sequence
  operation.inputID = data.inputID ?? operation.inputID
  operation.reason = data.reason ?? operation.reason
  return operation
}

export function compactionStarted(data = {}) {
  const queue = state.queues.get(data.sessionID) ?? []
  const sequence = nextSequence(data.sessionID)
  let operation
  if (data.inputID) {
    operation = queue.find((item) => item.inputID === data.inputID)
    if (!operation) {
      const candidate = queue.find(
        (item) =>
          item.starting &&
          !item.started &&
          reasonMatches(item, data)
      )
      if (!candidate) {
        sequenceFor(data.sessionID).foreign = sequence
        return null
      }
      if (
        !candidate.pendingStarts.some(
          (entry) => entry.inputID === data.inputID
        )
      )
        candidate.pendingStarts.push({
          sequence,
          inputID: data.inputID,
          reason: data.reason
        })
      return candidate
    }
  } else {
    operation = queue.find(
      (item) =>
        item.starting &&
        !item.started &&
        reasonMatches(item, data)
    )
  }
  if (!operation) {
    sequenceFor(data.sessionID).foreign = sequence
    return null
  }
  return startOperation(operation, data, sequence)
}

export function compactionEnded(data = {}) {
  const queue = state.queues.get(data.sessionID) ?? []
  const sequence = sequenceFor(data.sessionID)
  if (!data.inputID) {
    const orphan = state.orphans.get(data.sessionID)
    if (orphan && reasonMatches(orphan, data)) {
      state.orphans.delete(data.sessionID)
      return null
    }
  }
  const operation = data.inputID
    ? queue.find(
        (item) =>
          item.inputID === data.inputID &&
          reasonMatches(item, data)
      )
    : queue.find(
        (item) =>
          item.started &&
          reasonMatches(item, data) &&
          item.startSequence > sequence.foreign
      )
  if (!operation) {
    if (!data.inputID) {
      const candidate = queue.find(
        (item) =>
          item.starting &&
          !item.started &&
          reasonMatches(item, data) &&
          !item.pendingEnds.length
      )
      if (candidate)
        candidate.pendingEnds.push({
          sequence: sequence.value,
          status: "completed",
          data: { ...data }
        })
    }
    return null
  }
  return settle(operation, "completed", data)
}

export function compactionFailed(data = {}) {
  const queue = state.queues.get(data.sessionID) ?? []
  const sequence = sequenceFor(data.sessionID)
  if (!data.inputID) {
    const orphan = state.orphans.get(data.sessionID)
    if (orphan && reasonMatches(orphan, data)) {
      state.orphans.delete(data.sessionID)
      return null
    }
  }
  const operation = data.inputID
    ? queue.find(
        (item) =>
          item.inputID === data.inputID &&
          reasonMatches(item, data)
      )
    : queue.find(
        (item) =>
          item.started &&
          item.startSequence > sequence.foreign &&
          reasonMatches(item, data)
      )
  if (!operation) {
    if (!data.inputID) {
      const candidate = queue.find(
        (item) =>
          item.starting &&
          !item.started &&
          reasonMatches(item, data) &&
          !item.pendingEnds.length
      )
      if (candidate) {
        candidate.pendingEnds.push({
          sequence: sequence.value,
          status: "failed",
          data: { ...data }
        })
        return null
      }
      sequence.foreign = nextSequence(data.sessionID)
    }
    return null
  }
  return settle(operation, "failed", data)
}

export function cancelCompactions(sessionID, error = "Compaction cancelled") {
  const queue = [...(state.queues.get(sessionID) ?? [])]
  for (const operation of queue)
    settle(operation, "failed", { error: { message: error } })
  state.active.delete(sessionID)
  state.orphans.delete(sessionID)
}

export function finishCompaction(sessionID) {
  const queue = state.queues.get(sessionID) ?? []
  if (queue.length) return
  state.active.delete(sessionID)
}

export async function waitForCompaction(operation, timeoutMs) {
  if (!operation) return { status: "failed", error: { message: "No compaction operation" } }
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs)
    timer.unref?.()
  })
  try {
    const result = await Promise.race([operation.promise, timeout])
    if (result.status === "timeout") {
      const wasPending = operation.status === "pending"
      if (wasPending) {
        operation.status = "expired"
        remove(operation)
        const active = state.active.get(operation.sessionID)
        if (active?.operation === operation)
          state.active.delete(operation.sessionID)
        if (operation.started)
          state.orphans.set(operation.sessionID, {
            reason: operation.reason,
            inputID: operation.inputID
          })
        return {
          status: "timeout",
          operationID: operation.id,
          sessionID: operation.sessionID,
          planID: operation.planID,
          planPath: operation.planPath
        }
      }
      return await operation.promise
    }
    return result
  } finally {
    clearTimeout(timer)
  }
}

export function compactionErrorText(result) {
  if (result.status === "timeout")
    return `Compaction ${result.operationID} did not finish before its deadline; no continuation was sent`
  if (result.status === "failed")
    return `Compaction ${result.operationID} failed: ${
      result.error?.message ?? result.error?.type ?? "unknown error"
    }`
  return ""
}
