import { randomUUID } from "node:crypto"

const state = (globalThis[Symbol.for("harness.session.compaction")] ??= {
  active: new Map(),
  queues: new Map(),
  sequences: new Map(),
  orphans: new Map(),
  tracked: new Map(),
  owners: new Map()
})
state.tracked ??= new Map()
state.owners ??= new Map()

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

export const compactionOrderOf = (value) => {
  const normalized =
    value &&
    typeof value === "object" &&
    !Object.hasOwn(value, "durable") &&
    (Object.hasOwn(value, "aggregateID") || Object.hasOwn(value, "seq"))
  const durable = normalized ? value : value?.durable
  return {
    created: Number.isFinite(value?.created) ? value.created : undefined,
    aggregateID:
      typeof durable?.aggregateID === "string" ? durable.aggregateID : undefined,
    seq:
      Number.isInteger(durable?.seq) && durable.seq >= 0
        ? durable.seq
        : undefined
  }
}

export const compareCompactionOrder = (terminal, started) => {
  const left = compactionOrderOf(terminal)
  const right = compactionOrderOf(started)
  if (
    left.aggregateID &&
    right.aggregateID &&
    left.aggregateID === right.aggregateID &&
    left.seq !== undefined &&
    right.seq !== undefined
  )
    return Math.sign(left.seq - right.seq)
  if (left.created !== undefined && right.created !== undefined)
    return Math.sign(left.created - right.created)
  return 0
}

const precedesStart = (operation, data) =>
  Boolean(operation?.started && operation.startedOrder) &&
  compareCompactionOrder(data, operation.startedOrder) < 0

const staleOrDuplicateStart = (data, operation) => {
  if (!operation?.started || !operation.startedOrder) return false
  const next = compactionOrderOf(data)
  const current = operation.startedOrder
  if (
    next.aggregateID &&
    next.aggregateID === current.aggregateID &&
    next.seq !== undefined &&
    current.seq !== undefined
  )
    return next.seq <= current.seq
  return (
    next.created !== undefined &&
    current.created !== undefined &&
    next.created < current.created
  )
}

const remove = (operation) => {
  const queue = state.queues.get(operation.sessionID) ?? []
  const index = queue.indexOf(operation)
  if (index !== -1) queue.splice(index, 1)
  if (!queue.length) state.queues.delete(operation.sessionID)
}

const releaseOwner = (operation) => {
  if (state.tracked.get(operation.sessionID) === operation)
    state.tracked.delete(operation.sessionID)
  if (state.owners.get(operation.sessionID) === operation)
    state.owners.delete(operation.sessionID)
}

const rememberOrphan = (operation) => {
  state.orphans.set(operation.sessionID, {
    reason: operation.reason,
    inputID: operation.inputID
  })
}

const settle = (operation, status, data = {}) => {
  if (!operation || operation.status !== "pending") return null
  operation.status = status
  releaseOwner(operation)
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
    startedOrder: null,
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
  const owner = state.owners.get(sessionID)
  if (owner) settle(operation, "superseded")
  return operation
}

export function activeCompaction(sessionID) {
  const operation = (state.queues.get(sessionID) ?? [])[0]
  return operation?.interrupted ? null : operation ?? null
}

export async function compactSession(context, sessionID, operation) {
  if (typeof context.session.compact !== "function")
    throw new Error(
      "Installed OpenCode does not expose same-session compaction; Handoff stopped before creating another session"
    )
  const target = operation ?? activeCompaction(sessionID)
  if (target && target.status !== "pending") return null
  const owner = state.owners.get(sessionID)
  if (owner && owner !== target) {
    if (target) settle(target, "superseded")
    return null
  }
  if (target) {
    target.starting = true
    state.owners.set(sessionID, target)
    for (const item of state.queues.get(sessionID) ?? [])
      if (item !== target && item.status === "pending")
        settle(item, "superseded")
  }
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
    if (target && state.owners.get(sessionID) === target)
      state.owners.delete(sessionID)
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
      target.startedOrder = matched.order ?? target.startedOrder
      target.inputID = matched.inputID ?? target.inputID
      target.reason = matched.reason ?? target.reason
      state.tracked.set(sessionID, target)
      state.orphans.delete(sessionID)
    }
    for (const entry of starts) {
      if (entry === matched) continue
      const sequence = sequenceFor(sessionID)
      if (entry.sequence > sequence.foreign) sequence.foreign = entry.sequence
    }
    const ends = target.pendingEnds
    target.pendingEnds = []
    const ended = ends.find(
      (entry) =>
        (!entry.inputID || entry.inputID === target.inputID) &&
        !precedesStart(target, entry.data)
    )
    if (ended && (!starts.length || matched))
      settle(target, ended.status, ended.data)
  } else if (target && target.status === "completed" && !target.inputID) {
    target.inputID = admitted?.id ?? admitted?.data?.id
  }
  return admitted
}

const reasonMatches = (operation, data) =>
  !data.reason || operation.reason === data.reason

const startOperation = (operation, data, sequence) => {
  if (operation.started) return operation
  operation.started = true
  operation.startSequence = sequence
  operation.startedOrder = compactionOrderOf(data)
  operation.inputID = data.inputID ?? operation.inputID
  operation.reason = data.reason ?? operation.reason
  state.tracked.set(operation.sessionID, operation)
  state.orphans.delete(operation.sessionID)
  return operation
}

export function compactionStarted(data = {}) {
  const queue = state.queues.get(data.sessionID) ?? []
  if (!data.inputID) {
    const current = [
      state.tracked.get(data.sessionID),
      state.owners.get(data.sessionID),
      ...queue
    ].find((item) => item?.started)
    if (staleOrDuplicateStart(data, current)) return null
  }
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
          reason: data.reason,
          order: compactionOrderOf(data)
        })
      state.orphans.delete(data.sessionID)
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
    state.tracked.delete(data.sessionID)
    state.orphans.delete(data.sessionID)
    const owner = state.owners.get(data.sessionID)
    if (owner && owner.status !== "pending")
      state.owners.delete(data.sessionID)
    return null
  }
  return startOperation(operation, data, sequence)
}

const pendingStartCandidate = (queue, inputID) =>
  queue.find((item) =>
    item.pendingStarts.some((entry) => entry.inputID === inputID)
  )

const bufferTaggedTerminal = (candidate, data, sequence, status) => {
  if (!candidate) return false
  if (
    !candidate.pendingEnds.some((entry) => entry.inputID === data.inputID)
  )
    candidate.pendingEnds.push({
      sequence: sequence.value,
      inputID: data.inputID,
      status,
      data: { ...data }
    })
  return true
}

const finishRetainedOwner = (data, tracked) => {
  const owner = state.owners.get(data.sessionID)
  if (
    !owner ||
    owner.status === "pending" ||
    owner.inputID !== data.inputID ||
    precedesStart(owner, data)
  )
    return false
  if (tracked === owner) state.tracked.delete(data.sessionID)
  state.owners.delete(data.sessionID)
  state.orphans.delete(data.sessionID)
  return true
}

export function compactionEnded(data = {}) {
  if (!data.inputID && !data.reason) return null
  const queue = state.queues.get(data.sessionID) ?? []
  const sequence = sequenceFor(data.sessionID)
  const tracked = state.tracked.get(data.sessionID)
  if (data.inputID) {
    const operation = queue.find(
      (item) =>
        item.inputID === data.inputID &&
        reasonMatches(item, data)
    )
    if (operation) {
      if (precedesStart(operation, data)) return null
      state.orphans.delete(data.sessionID)
      return settle(operation, "completed", data)
    }
    if (
      bufferTaggedTerminal(
        pendingStartCandidate(queue, data.inputID),
        data,
        sequence,
        "completed"
      )
    )
      return null
    finishRetainedOwner(data, tracked)
    return null
  }
  if (tracked && reasonMatches(tracked, data)) {
    if (tracked.status === "pending") {
      if (precedesStart(tracked, data)) return null
      state.orphans.delete(data.sessionID)
      return settle(tracked, "completed", data)
    }
    state.tracked.delete(data.sessionID)
    state.orphans.delete(data.sessionID)
    if (state.owners.get(data.sessionID) === tracked)
      state.owners.delete(data.sessionID)
    return null
  }
  const orphan = state.orphans.get(data.sessionID)
  if (orphan && reasonMatches(orphan, data)) {
    state.orphans.delete(data.sessionID)
    return null
  }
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
  return null
}

export function compactionFailed(data = {}) {
  if (!data.inputID && !data.reason) return null
  const queue = state.queues.get(data.sessionID) ?? []
  const sequence = sequenceFor(data.sessionID)
  const tracked = state.tracked.get(data.sessionID)
  if (data.inputID) {
    const operation = queue.find(
      (item) =>
        item.inputID === data.inputID &&
        reasonMatches(item, data)
    )
    if (operation) {
      if (precedesStart(operation, data)) return null
      state.orphans.delete(data.sessionID)
      return settle(operation, "failed", data)
    }
    if (
      bufferTaggedTerminal(
        pendingStartCandidate(queue, data.inputID),
        data,
        sequence,
        "failed"
      )
    )
      return null
    finishRetainedOwner(data, tracked)
    return null
  }
  if (tracked && reasonMatches(tracked, data)) {
    if (tracked.status === "pending") {
      if (precedesStart(tracked, data)) return null
      state.orphans.delete(data.sessionID)
      return settle(tracked, "failed", data)
    }
    state.tracked.delete(data.sessionID)
    state.orphans.delete(data.sessionID)
    if (state.owners.get(data.sessionID) === tracked)
      state.owners.delete(data.sessionID)
    return null
  }
  const orphan = state.orphans.get(data.sessionID)
  if (orphan && reasonMatches(orphan, data)) {
    state.orphans.delete(data.sessionID)
    return null
  }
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
  return null
}

export function cancelCompactions(sessionID, error = "Compaction cancelled") {
  const queue = [...(state.queues.get(sessionID) ?? [])]
  for (const operation of queue)
    settle(operation, "failed", { error: { message: error } })
  state.active.delete(sessionID)
  state.orphans.delete(sessionID)
  state.tracked.delete(sessionID)
  state.owners.delete(sessionID)
}

export function interruptCompaction(sessionID) {
  const operation = state.owners.get(sessionID)
  if (operation?.status !== "pending" || operation.interrupted) return
  const error = { message: "Session was interrupted before compaction finished" }
  if (!operation.started && !operation.pendingStarts.length) {
    settle(operation, "failed", { error })
    finishCompaction(sessionID)
    return
  }
  operation.interrupted = true
  operation.resolve({
    status: "failed",
    operationID: operation.id,
    sessionID,
    error
  })
}

export function finishCompaction(sessionID) {
  const queue = state.queues.get(sessionID) ?? []
  if (queue.length) return
  state.active.delete(sessionID)
}

export async function waitForIdleBeforeCompaction(context, sessionID) {
  const owner = state.owners.get(sessionID)
  const nativeStartedOrAdmitted = owner?.started || owner?.admitted
  await context.session.wait({ sessionID })
  if (!nativeStartedOrAdmitted || state.owners.get(sessionID) !== owner) return
  if (owner.status === "expired") releaseOwner(owner)
  else if (owner.interrupted) {
    settle(owner, "failed")
    rememberOrphan(owner)
  } else return
  finishCompaction(sessionID)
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
        if (!operation.started) releaseOwner(operation)
        const active = state.active.get(operation.sessionID)
        if (active?.operation === operation)
          state.active.delete(operation.sessionID)
        if (operation.started) rememberOrphan(operation)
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
  if (result.status === "superseded")
    return `Compaction ${result.operationID} was superseded by a compaction already running in this session; no second compaction or continuation was started`
  if (result.status === "failed")
    return `Compaction ${result.operationID} failed: ${
      result.error?.message ?? result.error?.type ?? "unknown error"
    }`
  return ""
}
