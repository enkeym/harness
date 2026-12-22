import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import lockfile from "proper-lockfile"
import { billingPolicy, deepseekPricingWindowAt } from "./cost-policy.mjs"
import { numeric } from "../ai-hooks/bin/cache-metrics.mjs"
import { hash } from "../ai-hooks/bin/context-state.mjs"
import { readJSON, writePrivateJSON } from "./local-state.mjs"
import { requestedEffortFor } from "./subagent-profiles.mjs"
import { isIndexedReadTool } from "./read-results.mjs"
import { contextCacheKey, legacyContextCacheKey } from "./evidence-cache.mjs"

const counterKeys = ["input", "output", "reasoning", "cacheRead", "cacheWrite"]

export function requestTypeOf(step) {
  if (step.type === "compaction") return "compaction"
  if (step.usageKind === "auxiliary") return "auxiliary"
  return typeof step.type === "string" ? step.type : null
}

export function describeRequest(
  step,
  { sessionId = null, taskId = null } = {}
) {
  const tokens = step.tokens ?? null
  const modelId = step.model?.id ?? null
  const pricing =
    tokens && modelId
      ? deepseekPricingWindowAt(
          modelId,
          tokens,
          step.nativeReportedUSD,
          step.time?.created
        )
      : null
  return {
    timestamp: numeric(step.time?.created)
      ? new Date(step.time.created).toISOString()
      : null,
    sessionId,
    requestId: step.requestId ?? null,
    taskId,
    model: modelId ? `${step.model.providerID ?? "unknown"}/${modelId}` : null,
    reasoningVariant: step.model?.variant ?? null,
    ...(requestedEffortFor(step.agent) && step.type === "assistant" ? {
      requestedEffort: requestedEffortFor(step.agent),
      effortMatch: step.model?.variant == null ? null : step.model.variant === requestedEffortFor(step.agent)
    } : {}),
    inputTokens: tokens?.input ?? null,
    cacheReadTokens: tokens?.cacheRead ?? null,
    cacheMissTokens: tokens?.input ?? null,
    outputTokens: tokens?.output ?? null,
    reasoningTokens: tokens?.reasoning ?? null,
    costUSD: step.nativeReportedUSD ?? null,
    pricingWindow: pricing?.window ?? null,
    pricingWindowSource: pricing?.source ?? null,
    pricingWindowClockAgrees: pricing?.agreesWithClock ?? null,
    requestType: requestTypeOf(step),
    toolCalls: Array.isArray(step.tools) ? step.tools.length : 0,
    durationMs:
      numeric(step.time?.completed) && numeric(step.time?.created)
        ? step.time.completed - step.time.created
        : null,
    compactionEvent: step.type === "compaction"
  }
}

function counters(value) {
  const result = {
    input: value?.input,
    output: value?.output,
    reasoning: value?.reasoning,
    cacheRead: value?.cache?.read,
    cacheWrite: value?.cache?.write
  }
  if (!Object.values(result).every(numeric))
    throw new Error("Unsupported OpenCode tokens schema")
  return result
}

export async function requestObservation(run, operation, params) {
  const args = [
    "api",
    operation,
    ...Object.entries(params).flatMap(([key, value]) => [
      "--param",
      `${key}=${value}`
    ])
  ]
  const { stdout } = await run("opencode", args, {
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024
  })
  try {
    return JSON.parse(stdout)
  } catch (error) {
    if (
      !(error instanceof SyntaxError) ||
      !Number.isInteger(params.limit) ||
      params.limit <= 1
    )
      throw error
    return requestObservation(run, operation, {
      ...params,
      limit: Math.max(1, Math.floor(params.limit / 10))
    })
  }
}

function sumUsage(steps) {
  const result = {
    cost: 0,
    tokens: Object.fromEntries(counterKeys.map((key) => [key, 0])),
    missingTokens: [],
    missingCost: []
  }
  for (const step of steps) {
    if (step.tokens == null) result.missingTokens.push(step.id)
    else
      for (const key of counterKeys) result.tokens[key] += step.tokens[key]
    if (step.nativeReportedUSD == null) result.missingCost.push(step.id)
    else result.cost += step.nativeReportedUSD
  }
  return result
}

function usageDifference(native, observed) {
  return {
    cost:
      native.cost !== null && observed.missingCost.length === 0
        ? native.cost - observed.cost
        : null,
    tokens: observed.missingTokens.length === 0
      ? Object.fromEntries(
          counterKeys.map((key) => [
            key,
            native.tokens[key] - observed.tokens[key]
          ])
        )
      : null
  }
}

const planControlFailureStatuses = new Set([
  "error",
  "failed",
  "interrupted",
  "cancelled"
])
const contextCacheOtherActions = new Set([
  "save",
  "restore",
  "status",
  "observations",
  "verify"
])

function planControlRelevant(name, input) {
  if (name === "brief_transition") return true
  if (name !== "context_cache") return false
  if (!input || typeof input !== "object" || Array.isArray(input)) return true
  if (input.action === "complete") return true
  return !contextCacheOtherActions.has(input.action)
}

function planControlOutcome(name, status, input, isError, error) {
  if (
    status !== "completed" &&
    !planControlFailureStatuses.has(status)
  )
    return { outcome: "unknown" }
  if (
    status !== "completed" ||
    Boolean(isError) ||
    Boolean(error)
  )
    return { outcome: "failure" }
  if (!input || typeof input !== "object" || Array.isArray(input))
    return { outcome: "invalid" }
  if (
    name === "brief_transition" &&
    (input.stage === "plan" || input.stage === "implement")
  )
    return {
      outcome: "success",
      call: { tool: "brief_transition", status: "completed", stage: input.stage }
    }
  if (name === "context_cache" && input.action === "complete")
    return {
      outcome: "success",
      call: { tool: "context_cache", status: "completed", action: "complete" }
    }
  return { outcome: "invalid" }
}

function planControlSummary(tool) {
  let observation = "observed"
  const calls = []
  const add = (name, status, input, isError, error) => {
    if (!planControlRelevant(name, input)) return
    const result = planControlOutcome(name, status, input, isError, error)
    if (result.outcome === "success") calls.push(result.call)
    else if (result.outcome === "invalid") observation = "invalid"
    else if (result.outcome === "unknown" && observation !== "invalid")
      observation = "unknown"
  }
  if (tool.name === "execute") {
    const metadata = tool.state?.metadata
    if (
      !metadata ||
      typeof metadata !== "object" ||
      Array.isArray(metadata) ||
      !("toolCalls" in metadata) ||
      metadata.toolCalls === undefined
    )
      return { observation: "unobserved", calls: [] }
    if (!Array.isArray(metadata.toolCalls))
      return { observation: "invalid", calls: [] }
    for (const call of metadata.toolCalls) {
      if (!call || typeof call !== "object" || Array.isArray(call)) {
        observation = "invalid"
        continue
      }
      if (typeof call.tool !== "string") {
        observation = "invalid"
        continue
      }
      add(call.tool, call.status, call.input, call.isError, call.error)
    }
    return { observation, calls }
  }
  const input = tool.state?.input
  if (!planControlRelevant(tool.name, input)) return null
  add(
    tool.name,
    tool.state?.status,
    input,
    tool.state?.isError,
    tool.state?.error
  )
  return { observation, calls }
}

function toolSummary(tool) {
  const input = tool.state?.input
  const content = tool.state?.content
  const code = input?.code
  const command = input?.command ?? input?.cmd ?? code
  const text = Array.isArray(content)
    ? content
        .filter((part) => typeof part.text === "string")
        .map((part) => part.text)
        .join("")
    : null
  const mentions =
    typeof code === "string"
      ? [...new Set(code.match(/(?:tokensave|rag)_[a-z_]+/g) ?? [])]
      : []
  const planControl = planControlSummary(tool)
  return {
    id: tool.id,
    name: tool.name,
    status: tool.state?.status ?? null,
    time: tool.time ?? null,
    durationMs:
      numeric(tool.time?.completed) && numeric(tool.time?.created)
        ? tool.time.completed - tool.time.created
        : null,
    inputFingerprint: input ? hash(JSON.stringify(input)) : null,
    ...(tool.name === "subagent" ? {
      delegation: { profile: requestedEffortFor(input?.agent) ? input.agent : null,
        requestedEffort: requestedEffortFor(input?.agent),
        routedVariant: typeof input?.model === "string" ? input.model.split("#")[1] || "default" : null,
        resumed: Boolean(input?.sessionID) }
    } : {}),
    outputBytes: Array.isArray(content)
      ? Buffer.byteLength(JSON.stringify(content))
      : null,
    outputFingerprint: Array.isArray(content)
      ? hash(JSON.stringify(content))
      : null,
    outputTextBytes: text === null ? null : Buffer.byteLength(text),
    outputTextLines: text === null ? null : text ? text.split("\n").length : 0,
    briefOutput:
      typeof command === "string" &&
      /(?:^|[\s/])brief-output\.sh(?:\s|$)/.test(command),
    ...(planControl ? { planControlCalls: planControl } : {}),
    retrieval: {
      mentionedTools: mentions,
      mentionsAreExecutionProof: false,
      // Wrapper completion does not expose validated per-inner-call results.
      directCall: isIndexedReadTool(tool.name) ? {
        name: tool.name,
        status: tool.state?.status ?? null,
        result: tool.state?.isError === true || ["error", "failed"].includes(tool.state?.status)
          ? "failed"
          : tool.state?.status === "completed" && tool.state?.isError === false && content != null
            ? "returned-without-reported-error"
            : "unverified"
      } : null,
      nestedCalls: tool.name === "execute" ? null : [],
      nestedCoverage: tool.name === "execute" ? "unobserved" : "not-applicable",
      mode: ["lines", "full", "map", "signatures"].includes(input?.mode)
        ? input.mode
        : null,
      range:
        typeof input?.lines === "string" && /^\d+(-\d+)?$/.test(input.lines)
          ? input.lines
          : null,
      limit: numeric(input?.limit) ? input.limit : null,
      pathFingerprint:
        typeof (input?.file ?? input?.path) === "string"
          ? hash(input.file ?? input.path)
          : null
    }
  }
}

export function summarizeSession(
  {
    info,
    messages,
    previousSequence = [],
    messageCoverage = "complete-pages",
    taskId = null
  },
  version
) {
  if (
    !/^ses_[a-zA-Z0-9_-]+$/.test(info?.id) ||
    !info.location?.directory ||
    !Array.isArray(messages)
  )
    throw new Error("Unsupported OpenCode session schema")
  const ids = new Set()
  const gaps = new Set([
    "price-not-validated",
    "task-acceptance-unknown",
    "workload-not-classified",
    "parent-inclusive-accounting-unverified",
    "retrieval-scope-needs-review"
  ])
  const native = {
    cost: numeric(info.cost) ? info.cost : null,
    tokens: counters(info.tokens)
  }
  const current = messages.map((message) => {
    if (!message.id || ids.has(message.id))
      throw new Error("Duplicate or missing OpenCode message ID")
    ids.add(message.id)
    const step = {
      id: message.id,
      type: message.type,
      time: message.time ?? null,
      model: message.model ?? null,
      agent: message.agent ?? null,
      requestId:
        typeof message.native?.responseId === "string"
          ? message.native.responseId
          : null,
      reasoningVariant:
        typeof message.model?.variant === "string"
          ? message.model.variant
          : null
    }
    if (
      message.type !== "assistant" &&
      message.type !== "compaction" &&
      message.tokens === undefined &&
      message.cost === undefined
    )
      return step
    const usage = message.tokens === undefined ? null : counters(message.tokens)
    const cost = numeric(message.cost) ? message.cost : null
    const priced =
      message.type !== "assistant"
        ? {
            ...step,
            usageKind: "auxiliary",
            tokens: usage,
            nativeReportedUSD: cost,
            status: message.status ?? null,
            reason: message.reason ?? null
          }
        : {
            ...step,
            tokens: usage,
            nativeReportedUSD: cost,
            finish: message.finish ?? null,
            retry: message.retry
              ? { attempt: message.retry.attempt, at: message.retry.at }
              : null,
            failed: Boolean(message.error),
            tools: (message.content ?? [])
              .filter((part) => part.type === "tool")
              .map(toolSummary)
          }
    return {
      ...priced,
      request: describeRequest(priced, { sessionId: info.id, taskId })
    }
  })
  const sequence = [
    ...new Map(
      [...previousSequence, ...current].map((step) => [step.id, step])
    ).values()
  ].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
  const assistants = sequence.filter((step) => step.type === "assistant")
  const auxiliary = sequence.filter(
    (step) => step.usageKind === "auxiliary" || step.type === "compaction"
  )
  const messageSum = sumUsage(assistants)
  const auxiliarySum = sumUsage(auxiliary)
  const observedSum = sumUsage([...assistants, ...auxiliary])
  if (messageCoverage !== "complete-pages")
    gaps.add("context-snapshots-need-full-history-check")
  if (messageSum.missingTokens.length) {
    gaps.add("message-usage-missing")
  }
  if (messageSum.missingCost.length) {
    gaps.add("message-cost-missing")
  }
  if (auxiliarySum.missingTokens.length || auxiliarySum.missingCost.length)
    gaps.add("auxiliary-usage-missing")
  const delta = usageDifference(native, messageSum)
  const residual = usageDifference(native, observedSum)
  if (
    (residual.tokens &&
      Object.values(residual.tokens).some((value) => value !== 0)) ||
    (residual.cost !== null && Math.abs(residual.cost) > 1e-10)
  )
    gaps.add("unallocated-native-usage")
  const explainedAuxiliaryDelta =
    delta.tokens !== null &&
    auxiliarySum.missingTokens.length === 0 &&
    residual.tokens !== null &&
    Object.values(residual.tokens).every((value) => value === 0) &&
    counterKeys.every((key) => delta.tokens[key] === auxiliarySum.tokens[key])
  const explainedAuxiliaryCost =
    delta.cost !== null &&
    auxiliarySum.missingCost.length === 0 &&
    residual.cost !== null &&
    Math.abs(residual.cost) <= 1e-10
  if (
    delta.tokens &&
    Object.values(delta.tokens).some((value) => value !== 0) &&
    !explainedAuxiliaryDelta
  )
    gaps.add("session-message-usage-mismatch")
  if (
    delta.cost !== null &&
    Math.abs(delta.cost) > 1e-10 &&
    !explainedAuxiliaryCost
  )
    gaps.add("session-message-cost-mismatch")
  if (
    native.cost === 0 &&
    Object.values(native.tokens).some((value) => value > 0)
  )
    gaps.add("zero-cost-with-usage")
  return {
    schemaVersion: 2,
    client: "opencode",
    clientVersion: version,
    source: "native-session-api",
    messageCoverage,
    observedAt: new Date().toISOString(),
    sessionID: info.id,
    parentID: info.parentID ?? null,
    fork: info.fork ?? null,
    taskId,
    project: info.location.directory,
    time: info.time,
    nativeOutcome: info.outcome ?? null,
    money: {
      currency: "USD",
      nativeReportedUSD: native.cost,
      validatedUSD: null,
      priceSource: null
    },
    accounting: {
      native,
      messageSum,
      auxiliarySum,
      observedSum,
      delta,
      residual,
      familyTotal: null,
      tokenFieldsAreSeparate: true,
      tokenSemantics: {
        input: "cache-miss",
        cacheRead: "cache-hit",
        output: "excludes-reasoning",
        reasoning: "billed-as-output"
      }
    },
    sequence,
    delegation: { childIDs: [], childrenComplete: false },
    assessment: { accepted: null, workload: null, checks: [], corrections: [] },
    gaps: [...gaps],
    readyForOptimization: false
  }
}

export function observationDirectory(
  directory,
  stateDirectory = process.env.XDG_STATE_HOME ||
    path.join(os.homedir(), ".local/state")
) {
  return path.join(
    stateDirectory,
    "harness/optimize/opencode",
    hash(directory).slice(0, 16)
  )
}

async function pages(read, stats) {
  const data = []
  const seen = new Set()
  let cursor
  do {
    const page = await read(cursor)
    if (stats) stats.pages = (stats.pages ?? 0) + 1
    if (
      !Array.isArray(page?.data) ||
      !page.cursor ||
      typeof page.cursor !== "object"
    )
      throw new Error("Unsupported OpenCode pagination schema")
    data.push(...page.data)
    cursor = page.cursor.next
    if (cursor && seen.has(cursor))
      throw new Error("Cyclic OpenCode pagination")
    if (cursor) seen.add(cursor)
  } while (cursor)
  return data
}

export async function updateObservationFile(file, update) {
  let compromised
  const release = await lockfile.lock(file, {
    realpath: false,
    stale: 10_000,
    retries: { retries: 24, minTimeout: 25, maxTimeout: 500 },
    onCompromised: (error) => { compromised = error }
  })
  try {
    const next = await update(await readJSON(file, null))
    return next && !compromised ? await writePrivateJSON(file, next) : null
  } finally {
    if (compromised) throw compromised
    await release()
  }
}

function mergeHandoff(current, previous) {
  if (!current || !previous) return current ?? previous ?? null
  const targetIDs = [
    ...(previous.targetIDs ?? []),
    previous.targetID,
    ...(current.targetIDs ?? []),
    current.targetID
  ].filter(Boolean)
  return { ...current, targetIDs: [...new Set(targetIDs)] }
}

function priceSnapshot(models, record) {
  const used = new Set(
    record.sequence
      .filter((step) => step.model)
      .map((step) => `${step.model.providerID}/${step.model.id}`)
  )
  const snapshotModels = models
    .filter((model) => used.has(`${model.providerID}/${model.id}`))
    .map(({ providerID, id, cost }) => ({ providerID, id, cost }))
  const deepseekModels = snapshotModels.filter((model) => model.providerID === "deepseek")
  const { pricing } = billingPolicy()
  return {
    capturedAt: record.observedAt,
    source: "opencode-model-registry",
    validatedForBilling:
      snapshotModels.length > 0 &&
      deepseekModels.length === snapshotModels.length &&
      pricing.validatedForBilling,
    models: snapshotModels,
    ...(deepseekModels.length > 0 && { timeDependentPricing: pricing })
  }
}

async function save(file, update, cancelled) {
  const directory = path.dirname(file)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await fs.chmod(path.dirname(directory), 0o700)
  await fs.chmod(directory, 0o700)
  if (cancelled?.()) return null
  return updateObservationFile(file, update)
}

export async function collectObservations(
  api,
  sessionID,
  { stateDirectory, directory, stats, cancelled } = {}
) {
  const visited = new Set()
  const files = []
  const collect = async (id) => {
    if (cancelled?.()) return
    if (visited.has(id)) throw new Error("Cyclic OpenCode session family")
    visited.add(id)
    const snapshotStartedAt = performance.timeOrigin + performance.now()
    const info = await api.get(id)
    if (
      visited.size === 1 &&
      directory &&
      path.resolve(info.location.directory) !== path.resolve(directory)
    )
      return
    const messages = await pages((cursor) => api.messages(id, cursor), stats)
    const file = path.join(
      observationDirectory(info.location.directory, stateDirectory),
      "sessions",
      `${info.id}.json`
    )
    const previous = await readJSON(file, null)
    const coverage = api.messageCoverage ?? "complete-pages"
    let taskId = null
    try {
      taskId = api.task ? await api.task(id) : null
    } catch {
      taskId = null
    }
    const handoff = await api.handoff?.(id)
    const knownHandoff = mergeHandoff(handoff, previous?.handoff)
    const gaps = []
    let models
    try {
      models = await api.prices(info.location.directory)
    } catch {
      models = null
    }
    let children = []
    let childIDs
    let childrenComplete = false
    try {
      children = await pages((cursor) => api.children(id, cursor), stats)
      if (children.some((child) => child.parentID !== id))
        throw new Error("Invalid child filter")
      childIDs = [...new Set(children.map((child) => child.id))]
      childrenComplete = true
    } catch {
      children = []
      gaps.push("children-unavailable")
    }
    for (const child of children) {
      try {
        await collect(child.id)
      } catch {
        childrenComplete = false
        gaps.push("child-observation-unavailable")
      }
    }
    const continuations = [
      ...new Set(
        [knownHandoff?.targetID, ...(knownHandoff?.targetIDs ?? [])].filter(
          Boolean
        )
      )
    ]
    for (const targetID of continuations) {
      if (visited.has(targetID)) continue
      try {
        await collect(targetID)
      } catch {
        gaps.push("handoff-observation-unavailable")
      }
    }
    if (cancelled?.()) return
    const saved = await save(file, (latest) => {
      if (cancelled?.() || latest?.snapshotStartedAt > snapshotStartedAt) return null
      const previousSequence = coverage === "active-context" ? (latest?.sequence ?? []) : []
      const previousIDs = new Set(previousSequence.map((step) => step.id))
      const messageCoverage = latest?.messageCoverage === "complete-pages" &&
        messages.every((message) => previousIDs.has(message.id))
        ? "complete-pages"
        : coverage
      const record = summarizeSession({ info, messages, previousSequence, messageCoverage, taskId }, api.version)
      try {
        record.priceSnapshot = priceSnapshot(models, record)
      } catch {
        record.priceSnapshot = null
        record.gaps.push("model-price-snapshot-unavailable")
      }
      return {
        ...record,
        snapshotStartedAt,
        gaps: [...new Set([...record.gaps, ...gaps])],
        delegation: { childIDs: childIDs ?? latest?.delegation?.childIDs ?? [], childrenComplete },
        assessment: latest?.assessment ?? record.assessment,
        handoff: mergeHandoff(handoff, latest?.handoff)
      }
    }, cancelled)
    if (saved) files.push(saved)
  }
  await collect(sessionID)
  return files
}

export function observationAPI(context) {
  return {
    version: context.app.version,
    messageCoverage: "active-context",
    prices: () => context.model.list(),
    task: async (sessionID) => {
      const id =
        (await context.storage.get(contextCacheKey(sessionID))) ??
        (await context.storage.get(legacyContextCacheKey(sessionID)))
      return typeof id === "string" ? id : null
    },
    handoff: async (sessionID) => {
      const target = await context.storage.get(`handoff:${sessionID}`)
      return target
        ? {
            targetID: target.id ?? null,
            targetIDs: [
              ...new Set([
                ...(target.previousIDs ?? []),
                ...(target.id ? [target.id] : [])
              ])
            ],
            submitted: Boolean(target.submitted),
            summaryHits: target.summaryHits ?? 0,
            continuationHits: target.continuationHits ?? 0
          }
        : null
    },
    get: (sessionID) => context.session.get({ sessionID }),
    messages: async (sessionID) => ({
      data: await context.session.context({ sessionID }),
      cursor: {}
    }),
    children: (parentID, cursor) =>
      context.session.list({
        parentID,
        limit: 100,
        ...(cursor ? { cursor } : { order: "asc" })
      })
  }
}
