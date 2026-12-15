import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { readJSON, writePrivateJSON, writePrivateText } from "./local-state.mjs"
import { billingCalendarAge, deepseekCostBreakdownAt } from "./cost-policy.mjs"
import { deepseekBalanceUrl } from "./endpoints.mjs"
import { deepseekModels } from "./model-routing.mjs"
import { requestTypeOf } from "./observations.mjs"
import { contextPolicy } from "../ai-hooks/bin/context-policy.mjs"
import { cacheMetrics, numeric } from "../ai-hooks/bin/cache-metrics.mjs"
import { serialByKey } from "./lifecycle-metrics.mjs"

const reports = serialByKey()

export const defaultCostConfig = Object.freeze({
  timeZone: "Europe/Moscow",
  dailyProviderCNY: 25,
  dailyNativeUSD: 2.5,
  billingDiscrepancyPercent: 5,
  sessionAssistantMessages: 80,
  sessionCompactions: 2,
  minimumAssistantCacheHitRate: 0.95,
  maximumCompactionInputShare: 0.2,
  maximumLargeToolOutputShare: 0.2,
  repeatedToolCalls: 2,
  consecutiveFailures: 3
})
const counterKeys = ["input", "output", "reasoning", "cacheRead", "cacheWrite"]
const largeToolOutputBytes = contextPolicy.opencode.toolOutputBytes
export const costStateRoot = (
  stateDirectory = process.env.XDG_STATE_HOME ||
    path.join(os.homedir(), ".local/state")
) => path.join(stateDirectory, "harness/optimize/opencode")
export const costConfigFile = () =>
  path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "harness/opencode-costs.json"
  )

let costConfigCache

async function loadCostConfig() {
  const file = costConfigFile()
  let stamp
  try {
    const stat = await fs.stat(file)
    stamp = `${stat.ino}:${stat.mtimeMs}:${stat.size}`
  } catch {
    return {}
  }
  if (costConfigCache?.stamp === stamp) return costConfigCache.value
  const value = await readJSON(file, {})
  costConfigCache = { stamp, value }
  return value
}

export async function checkDeepSeekBalance({ stateDirectory, keyFile, fetcher = fetch } = {}) {
  const configured = keyFile
    ? `{file:${keyFile}}`
    : (await import("./config.mjs")).loadConfig().current.providers?.deepseek?.settings?.apiKey
  const match = typeof configured === "string" && /^\{file:(.+)\}$/.exec(configured)
  if (!match) return { status: "key-not-configured" }
  const file = match[1].startsWith("~/")
    ? path.join(os.homedir(), match[1].slice(2))
    : match[1]
  let key
  try {
    key = (await fs.readFile(file, "utf8")).trim()
  } catch {
    return { status: "key-unavailable" }
  }
  if (!key) return { status: "key-unavailable" }
  let response
  try {
    response = await fetcher(deepseekBalanceUrl(), {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10000)
    })
  } catch {
    return { status: "request-failed" }
  }
  if (!response.ok) return { status: "http-error", httpStatus: response.status }
  let data
  try {
    data = await response.json()
  } catch {
    return { status: "invalid-response" }
  }
  const balances = data?.balance_infos
  const decimal = (value) => typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value)
  if (
    typeof data?.is_available !== "boolean" ||
    !Array.isArray(balances) ||
    !balances.length ||
    balances.some((item) =>
      !/^[A-Z]{3}$/.test(item?.currency ?? "") ||
      !["total_balance", "granted_balance", "topped_up_balance"].every((field) => decimal(item[field]))
    ) ||
    new Set(balances.map((item) => item.currency)).size !== balances.length
  )
    return { status: "invalid-response" }
  const snapshot = {
    status: "verified",
    checkedAt: new Date().toISOString(),
    source: "deepseek-user-balance",
    isAvailable: data.is_available,
    balances: balances.map(({ currency, total_balance, granted_balance, topped_up_balance }) => ({
      currency,
      totalBalance: total_balance,
      grantedBalance: granted_balance,
      toppedUpBalance: topped_up_balance
    }))
  }
  await writePrivateJSON(path.join(costStateRoot(stateDirectory), "balance", "latest.json"), snapshot)
  return snapshot
}

export function validateCostConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("Invalid cost config")
  for (const key of Object.keys(config))
    if (!(key in defaultCostConfig))
      throw new Error("Unknown cost config option")
  const merged = { ...defaultCostConfig, ...config }
  new Intl.DateTimeFormat("en", { timeZone: merged.timeZone })
  for (const key of Object.keys(defaultCostConfig).filter(
    (key) => key !== "timeZone"
  )) {
    if (merged[key] !== null && (!numeric(merged[key]) || merged[key] <= 0))
      throw new Error("Invalid cost threshold")
  }
  for (const key of [
    "minimumAssistantCacheHitRate",
    "maximumCompactionInputShare",
    "maximumLargeToolOutputShare"
  ])
    if (merged[key] !== null && merged[key] > 1)
      throw new Error("Invalid cost ratio")
  return merged
}

const dateFormatters = new Map()
const maximumDateFormatters = 8

function dateFormatter(timeZone) {
  const cached = dateFormatters.get(timeZone)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat("en", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  })
  if (dateFormatters.size >= maximumDateFormatters)
    dateFormatters.delete(dateFormatters.keys().next().value)
  dateFormatters.set(timeZone, formatter)
  return formatter
}

export function localDate(timestamp, timeZone = defaultCostConfig.timeZone) {
  const parts = dateFormatter(timeZone).formatToParts(new Date(timestamp))
  return ["year", "month", "day"]
    .map((key) => parts.find((part) => part.type === key).value)
    .join("-")
}

function validDate(date) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    !Number.isNaN(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date
  )
}

export function validateBilling(value) {
  if (
    !value ||
    !validDate(value.date) ||
    !["CNY", "USD"].includes(value.currency) ||
    !numeric(value.cost)
  )
    throw new Error("Invalid provider billing")
  for (const key of ["apiRequests", "tokens"])
    if (
      value[key] != null &&
      (!Number.isSafeInteger(value[key]) || value[key] < 0)
    )
      throw new Error("Invalid provider billing counter")
  return {
    date: value.date,
    currency: value.currency,
    cost: value.cost,
    apiRequests: value.apiRequests ?? null,
    tokens: value.tokens ?? null,
    accountScope:
      typeof value.accountScope === "string" ? value.accountScope : null,
    timeZone: typeof value.timeZone === "string" ? value.timeZone : null,
    reportedAt: value.reportedAt ?? null,
    source: "user-provided",
    reconciled: false
  }
}

function uniqueSteps(records, date, timeZone) {
  const seen = new Map()
  let conflictingMessages = 0
  let undatedMessages = 0
  for (const record of records)
    for (const step of record.sequence) {
      if (
        step.type !== "assistant" &&
        step.type !== "compaction" &&
        step.usageKind !== "auxiliary"
      )
        continue
      if (!numeric(step.time?.created)) {
        undatedMessages++
        continue
      }
      if (date && localDate(step.time.created, timeZone) !== date) continue
      const key = `${record.project}:${step.id}`
      if (seen.has(key)) {
        const previous = seen.get(key)
        if (
          JSON.stringify([previous.tokens, previous.nativeReportedUSD]) !==
          JSON.stringify([step.tokens, step.nativeReportedUSD])
        )
          conflictingMessages++
      } else seen.set(key, step)
    }
  return { steps: [...seen.values()], conflictingMessages, undatedMessages }
}

function toolRoute(tool) {
  const kind = tool.retrieval?.routeKind
  if (kind === "graph" || kind === "line") return kind
  const name = tool.name
  if (typeof name !== "string") return null
  if (/^(?:tokensave_|ragsave_)/.test(name)) return "graph"
  if (name === "execute" && (tool.retrieval?.mentionedTools?.length ?? 0) > 0) return "graph"
  if (["read", "grep", "glob", "shell"].includes(name)) return "line"
  return null
}

function usage(steps, conflicts = 0) {
  const totals = {
    messages: steps.length,
    assistantMessages: 0,
    compactions: 0,
    tokens: Object.fromEntries(counterKeys.map((key) => [key, 0])),
    cacheMissTokens: 0,
    uncachedInputPerStep: null,
    cacheHitRate: null,
    cacheHitSteps: 0,
    cacheCoverage: null,
    cacheComplete: false,
    cacheUnknownSteps: 0,
    cacheByRequestType: {},
    compactionInputTokens: 0,
    compactionInputShare: null,
    toolOutputBytes: 0,
    largeToolOutputs: 0,
    largeToolOutputBytes: 0,
    largeToolOutputShare: null,
    toolOutputByTool: {},
    toolCalls: 0,
    toolErrors: 0,
    graphCalls: 0,
    lineCalls: 0,
    durationMs: 0,
    requestTypes: {},
    pricingWindows: {},
    pricingWindowMismatches: 0,
    nativeRequestReportedUSD: 0,
    recomputedUSD: 0,
    recomputedInputUSD: 0,
    recomputedCacheReadUSD: 0,
    recomputedOutputUSD: 0,
    recomputedMessages: 0,
    unpricedMessages: 0,
    recomputedDeltaUSD: null,
    recomputedComplete: false,
    validatedUSD: null,
    unknownMessages: 0,
    unknownTokenMessages: 0,
    zeroCostWithUsage: 0
  }
  for (const step of steps) {
    if (step.type === "assistant") totals.assistantMessages++
    if (step.type === "compaction") totals.compactions++
    const knownTokens =
      step.tokens && counterKeys.every((key) => numeric(step.tokens[key]))
    if (!knownTokens || !numeric(step.nativeReportedUSD))
      totals.unknownMessages++
    if (!knownTokens) {
      totals.unknownTokenMessages++
    } else {
      if (totals.tokens) {
        for (const key of counterKeys) totals.tokens[key] += step.tokens[key]
        if (totals.cacheMissTokens !== null) totals.cacheMissTokens += step.tokens.input
      }
      if (step.type === "compaction") totals.compactionInputTokens += step.tokens.input
    }
    for (const tool of step.tools ?? []) {
      const route = toolRoute(tool)
      if (route === "graph") totals.graphCalls++
      else if (route === "line") totals.lineCalls++
      if (tool.status === "error" || tool.status === "failed" || tool.isError === true)
        totals.toolErrors++
      const toolBytes = numeric(tool.outputTextBytes)
        ? tool.outputTextBytes
        : numeric(tool.outputBytes)
          ? tool.outputBytes
          : null
      if (toolBytes === null) continue
      totals.toolOutputBytes += toolBytes
      const isLarge = toolBytes > largeToolOutputBytes
      if (isLarge) {
        totals.largeToolOutputs++
        totals.largeToolOutputBytes += toolBytes
      }
      const toolName = typeof tool.name === "string" ? tool.name : "unknown"
      const byTool = (totals.toolOutputByTool[toolName] ??= {
        calls: 0,
        bytes: 0,
        largeCalls: 0,
        largeBytes: 0
      })
      byTool.calls++
      byTool.bytes += toolBytes
      if (isLarge) {
        byTool.largeCalls++
        byTool.largeBytes += toolBytes
      }
    }
    if (Array.isArray(step.tools)) totals.toolCalls += step.tools.length
    if (numeric(step.time?.completed) && numeric(step.time?.created))
      totals.durationMs += step.time.completed - step.time.created
    const requestType = step.request?.requestType ?? requestTypeOf(step)
    if (typeof requestType === "string")
      totals.requestTypes[requestType] = (totals.requestTypes[requestType] ?? 0) + 1
    const window = step.request?.pricingWindow
    if (typeof window === "string")
      totals.pricingWindows[window] = (totals.pricingWindows[window] ?? 0) + 1
    if (step.request?.pricingWindowClockAgrees === false)
      totals.pricingWindowMismatches++
    if (!numeric(step.nativeReportedUSD)) totals.nativeRequestReportedUSD = null
    else if (totals.nativeRequestReportedUSD !== null)
      totals.nativeRequestReportedUSD += step.nativeReportedUSD
    const breakdown =
      knownTokens && numeric(step.time?.created) &&
      step.model?.providerID === deepseekModels.flash.providerID
        ? deepseekCostBreakdownAt(
            step.model?.id,
            step.tokens,
            step.time.created
          )
        : null
    if (breakdown) {
      totals.recomputedUSD += breakdown.total
      totals.recomputedInputUSD += breakdown.input
      totals.recomputedCacheReadUSD += breakdown.cacheRead
      totals.recomputedOutputUSD += breakdown.output
      totals.recomputedMessages++
    } else totals.unpricedMessages++
    if (
      step.nativeReportedUSD === 0 &&
      knownTokens &&
      Object.values(step.tokens).some((value) => value > 0)
    )
      totals.zeroCostWithUsage++
  }
  const cacheFor = (subset) =>
    cacheMetrics(subset.map((step) => step.tokens && {
      inputTokens: step.tokens.input + step.tokens.cacheRead,
      cacheReadTokens: step.tokens.cacheRead
    }))
  const cache = cacheFor(steps)
  for (const requestType of ["assistant", "compaction", "auxiliary"]) {
    const subset = steps.filter((step) => requestTypeOf(step) === requestType)
    if (subset.length) totals.cacheByRequestType[requestType] = cacheFor(subset)
  }
  totals.cacheHitRate = cache.hitRate
  totals.cacheHitSteps = cache.knownSteps
  totals.cacheCoverage = cache.coverage
  totals.cacheComplete = cache.complete
  totals.cacheUnknownSteps = cache.unknownSteps
  totals.uncachedInputPerStep =
    totals.cacheMissTokens !== null && cache.knownSteps > 0
      ? totals.cacheMissTokens / cache.knownSteps
      : null
  totals.compactionInputShare =
    cache.cacheMissTokens > 0 ? totals.compactionInputTokens / cache.cacheMissTokens : null
  totals.largeToolOutputShare =
    totals.toolOutputBytes > 0
      ? totals.largeToolOutputBytes / totals.toolOutputBytes
      : null
  if (conflicts) {
    totals.tokens = null
    totals.cacheMissTokens = null
    totals.uncachedInputPerStep = null
    totals.cacheHitRate = null
    totals.cacheCoverage = null
    totals.cacheComplete = false
    totals.cacheUnknownSteps = null
    totals.cacheByRequestType = null
    totals.compactionInputTokens = null
    totals.compactionInputShare = null
    totals.nativeRequestReportedUSD = null
    totals.recomputedUSD = null
    totals.recomputedInputUSD = null
    totals.recomputedCacheReadUSD = null
    totals.recomputedOutputUSD = null
  }
  totals.recomputedComplete =
    totals.recomputedUSD !== null && totals.unpricedMessages === 0
  totals.recomputedDeltaUSD =
    totals.recomputedUSD !== null &&
    totals.nativeRequestReportedUSD !== null
      ? totals.recomputedUSD - totals.nativeRequestReportedUSD
      : null
  return totals
}

function repeatsFor(record, date, config) {
  const groups = new Map()
  const repeats = []
  let failures = 0
  let longestFailureStreak = 0
  let epoch = 0
  for (const step of record.sequence) {
    if (step.type === "compaction") {
      epoch++
      failures = 0
      continue
    }
    for (const tool of step.tools ?? []) {
      if (tool.status === "error" || tool.status === "failed") failures++
      else failures = 0
      if (
        numeric(step.time?.created) &&
        localDate(step.time.created, config.timeZone) === date
      )
        longestFailureStreak = Math.max(failures, longestFailureStreak)
      if (/^(edit|write|apply_patch)$/.test(tool.name)) {
        if (tool.status !== "error" && tool.status !== "failed") epoch++
        continue
      }
      if (
        !tool.inputFingerprint ||
        !numeric(step.time?.created) ||
        localDate(step.time.created, config.timeZone) !== date
      )
        continue
      const key = JSON.stringify([
        epoch,
        tool.name,
        tool.inputFingerprint,
        tool.status
      ])
      const group = groups.get(key) ?? {
        sessionID: record.sessionID,
        tool: tool.name,
        status: tool.status,
        inputFingerprint: tool.inputFingerprint,
        outputFingerprint: tool.outputFingerprint,
        occurrences: 0,
        verifiedWaste: false
      }
      group.occurrences++
      groups.set(key, group)
    }
  }
  for (const group of groups.values())
    if (group.occurrences >= (config.repeatedToolCalls ?? Infinity))
      repeats.push(group)
  return { repeats, longestFailureStreak }
}

function sessionFamilies(records, date, timeZone) {
  const byID = new Map(records.map((record) => [record.sessionID, record]))
  const edges = new Map(records.map((record) => [record.sessionID, new Set()]))
  for (const record of records) {
    const linked = [
      record.parentID,
      ...(record.delegation?.childIDs ?? []),
      record.handoff?.targetID,
      ...(record.handoff?.targetIDs ?? [])
    ].filter(Boolean)
    for (const id of linked) {
      edges.get(record.sessionID).add(id)
      if (!edges.has(id)) edges.set(id, new Set())
      edges.get(id).add(record.sessionID)
    }
  }
  const visited = new Set()
  const families = []
  for (const id of byID.keys()) {
    if (visited.has(id)) continue
    const pending = [id]
    const ids = []
    while (pending.length) {
      const current = pending.pop()
      if (visited.has(current)) continue
      visited.add(current)
      ids.push(current)
      pending.push(...(edges.get(current) ?? []))
    }
    const members = ids.map((key) => byID.get(key)).filter(Boolean)
    const daily = uniqueSteps(members, date, timeZone)
    if (!daily.steps.length) continue
    const all = uniqueSteps(members, null, timeZone)
    const missingSessionIDs = ids.filter((key) => !byID.has(key)).sort()
    families.push({
      sessionIDs: ids.sort(),
      missingSessionIDs,
      nativeFamilyTotalUSD: null,
      nativeParentInclusion: "unverified",
      observedRequests: usage(all.steps, all.conflictingMessages),
      dailyObservedRequests: usage(daily.steps, daily.conflictingMessages),
      complete:
        !missingSessionIDs.length &&
        !all.conflictingMessages &&
        !all.undatedMessages &&
        !all.steps.some((step) => !step.tokens) &&
        members.every(
          (member) =>
            member.messageCoverage === "complete-pages" &&
            member.delegation?.childrenComplete === true
        ),
      nativeSessions: members.map((member) => ({
        sessionID: member.sessionID,
        nativeReportedUSD: member.accounting?.native?.cost ?? null
      }))
    })
  }
  return families
}

function comparisons(records, timeZone) {
  const groups = new Map()
  for (const family of sessionFamilies(records, null, timeZone)) {
    const relatives = records.filter((record) =>
      family.sessionIDs.includes(record.sessionID)
    )
    const assessed = relatives.filter(
      (record) =>
        record.assessment?.comparisonKey &&
        ["before", "after"].includes(record.assessment.phase)
    )
    if (assessed.length !== 1) continue
    const record = {
      ...assessed[0],
      sequence: relatives.flatMap((member) => member.sequence),
      family
    }
    const a = record.assessment
    if (!a?.comparisonKey || !["before", "after"].includes(a.phase)) continue
    const key = JSON.stringify([a.workload, a.comparisonKey])
    const group = groups.get(key) ?? {
      workload: a.workload,
      comparisonKey: a.comparisonKey,
      before: [],
      after: [],
      savingsPercent: null,
      comparability: "user-assigned; not automatically verified"
    }
    group[a.phase].push(record)
    groups.set(key, group)
  }
  return [...groups.values()].map((group) => {
    for (const phase of ["before", "after"]) {
      const members = group[phase]
      const values = members.map((record) => record.family.observedRequests)
      const known =
        members.length > 0 &&
        values.every((value) => value.nativeRequestReportedUSD !== null) &&
        members.every((record) => record.family.complete)
      group[phase] = {
        sessions: members.length,
        accepted: members.filter(
          (record) => record.assessment.accepted === true
        ).length,
        rejected: members.filter(
          (record) => record.assessment.accepted === false
        ).length,
        unknownAcceptance: members.filter(
          (record) => typeof record.assessment.accepted !== "boolean"
        ).length,
        checksPassed: members.map(
          (record) => record.assessment.checksPassed ?? null
        ),
        checksFailed: members.map(
          (record) => record.assessment.checksFailed ?? null
        ),
        corrections: members.map(
          (record) => record.assessment.correctionCount ?? null
        ),
        nativeMeanUSD: known
          ? values.reduce(
              (sum, value) => sum + value.nativeRequestReportedUSD,
              0
            ) / members.length
          : null,
        models: [
          ...new Set(
            members.flatMap((record) =>
              record.sequence
                .map((step) => (step.model ? JSON.stringify(step.model) : null))
                .filter(Boolean)
            )
          )
        ]
      }
    }
    return group
  })
}

export function buildCostReport(
  records,
  { date, config = defaultCostConfig, billing = [] } = {}
) {
  config = validateCostConfig(config)
  date ??= localDate(Date.now(), config.timeZone)
  if (!validDate(date)) throw new Error("Invalid report date")
  const unique = uniqueSteps(records, date, config.timeZone)
  const totals = usage(unique.steps, unique.conflictingMessages)
  const warnings = []
  const repeats = []
  const sessions = []
  const warn = (code, sessionID, observed, limit) =>
    warnings.push({ code, sessionID, observed, limit, date })
  const calendar = billingCalendarAge()
  if (calendar.stale)
    warn("billing-calendar-stale", null, calendar.year, calendar.currentYear)
  const assistantCache = totals.cacheByRequestType.assistant
  if (assistantCache && !assistantCache.complete)
    warn("cache-telemetry-incomplete", null, assistantCache.coverage, 1)
  if (
    config.minimumAssistantCacheHitRate &&
    assistantCache?.complete &&
    assistantCache.hitRate !== null &&
    assistantCache.hitRate < config.minimumAssistantCacheHitRate
  )
    warn(
      "assistant-cache-hit-rate",
      null,
      assistantCache.hitRate,
      config.minimumAssistantCacheHitRate
    )
  if (
    config.maximumCompactionInputShare &&
    totals.compactionInputShare !== null &&
    totals.compactionInputShare >= config.maximumCompactionInputShare
  )
    warn(
      "compaction-input-share",
      null,
      totals.compactionInputShare,
      config.maximumCompactionInputShare
    )
  if (
    config.maximumLargeToolOutputShare &&
    totals.largeToolOutputShare !== null &&
    totals.largeToolOutputShare >= config.maximumLargeToolOutputShare
  )
    warn(
      "large-tool-output-share",
      null,
      totals.largeToolOutputShare,
      config.maximumLargeToolOutputShare
    )
  for (const record of records) {
    const daily = uniqueSteps([record], date, config.timeZone)
    if (!daily.steps.length) continue
    const summary = usage(daily.steps, daily.conflictingMessages)
    sessions.push({
      sessionID: record.sessionID,
      project: record.project,
      ...summary,
      messageCoverage: record.messageCoverage,
      accepted: record.assessment?.accepted ?? null,
      nativeOutcome: record.nativeOutcome ?? null,
      handoffCache: {
        summaryHits: record.handoff?.summaryHits ?? 0,
        continuationHits: record.handoff?.continuationHits ?? 0
      }
    })
    const result = repeatsFor(record, date, config)
    repeats.push(...result.repeats)
    const allAssistants = record.sequence.filter(
      (step) => step.type === "assistant"
    ).length
    if (
      config.sessionAssistantMessages &&
      allAssistants >= config.sessionAssistantMessages
    )
      warn(
        "long-session",
        record.sessionID,
        allAssistants,
        config.sessionAssistantMessages
      )
    if (
      config.sessionCompactions &&
      summary.compactions >= config.sessionCompactions
    )
      warn(
        "session-compactions",
        record.sessionID,
        summary.compactions,
        config.sessionCompactions
      )
    if (
      config.consecutiveFailures &&
      result.longestFailureStreak >= config.consecutiveFailures
    )
      warn(
        "failure-streak",
        record.sessionID,
        result.longestFailureStreak,
        config.consecutiveFailures
      )
    if (result.repeats.length)
      warn(
        "repeated-tool-result",
        record.sessionID,
        result.repeats.length,
        config.repeatedToolCalls
      )
  }
  const providerBilling = billing
    .map(validateBilling)
    .filter((point) => point.date === date)
  for (const point of providerBilling)
    if (
      point.currency === "CNY" &&
      config.dailyProviderCNY &&
      point.cost >= config.dailyProviderCNY
    )
      warn(
        "provider-budget",
        point.accountScope,
        point.cost,
        config.dailyProviderCNY
      )
  if (
    config.dailyNativeUSD &&
    totals.recomputedUSD >= config.dailyNativeUSD
  )
    warn(
      "native-estimate-budget",
      null,
      totals.recomputedUSD,
      config.dailyNativeUSD
    )
  const billedRequests = providerBilling.reduce(
    (sum, point) => (numeric(point.apiRequests) ? sum + point.apiRequests : sum),
    0
  )
  const requestDiscrepancy =
    billedRequests > 0
      ? Math.round(
          (Math.abs(billedRequests - totals.messages) / billedRequests) *
            1000
        ) / 10
      : null
  if (
    requestDiscrepancy !== null &&
    config.billingDiscrepancyPercent &&
    requestDiscrepancy > config.billingDiscrepancyPercent
  )
    warn(
      "billing-discrepancy",
      null,
      requestDiscrepancy,
      config.billingDiscrepancyPercent
    )
  const models = new Map()
  for (const step of unique.steps) {
    const key = JSON.stringify({
      provider: step.model?.providerID ?? null,
      model: step.model?.id ?? null,
      variant: step.model?.variant ?? null,
      agent: step.agent ?? null
    })
    if (!models.has(key)) models.set(key, [])
    models.get(key).push(step)
  }
  const modelRows = [...models].map(([key, steps]) => {
    const row = { ...JSON.parse(key), ...usage(steps) }
    row.proInBuild =
      row.provider === deepseekModels.pro.providerID &&
      row.model === deepseekModels.pro.id &&
      row.agent === "build"
    row.usdPerRequest =
      row.messages && row.recomputedUSD !== null
        ? row.recomputedUSD / row.messages
        : null
    return row
  })
  for (const row of modelRows)
    if (row.proInBuild) warn("pro-in-build", null, row.messages, 0)
  if (totals.pricingWindowMismatches > 0)
    warn("pricing-window-mismatch", null, totals.pricingWindowMismatches, 0)
  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    date,
    timeZone: config.timeZone,
    usage: totals,
    providerBilling,
    coverage: {
      observedSessions: sessions.length,
      completeHistory:
        sessions.every(
          (session) => session.messageCoverage === "complete-pages"
        ) &&
        !totals.unknownTokenMessages &&
        !unique.conflictingMessages &&
        !unique.undatedMessages,
      conflictingMessages: unique.conflictingMessages,
      undatedMessages: unique.undatedMessages,
      scope: "locally observed sessions; provider account coverage unverified"
    },
    models: modelRows,
    expensiveSessions: sessions
      .sort(
        (a, b) =>
          (b.nativeRequestReportedUSD ?? -1) -
            (a.nativeRequestReportedUSD ?? -1) || b.messages - a.messages
      )
      .slice(0, 10),
    repeats,
    families: sessionFamilies(records, date, config.timeZone),
    comparisons: comparisons(records, config.timeZone),
    warnings
  }
}

async function entries(directory) {
  try {
    return await fs.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
}

const sessionReadBatchSize = 8

async function readSessionRecord(directory, name) {
  const record = await readJSON(path.join(directory, name))
  if (
    ![1, 2].includes(record?.schemaVersion) ||
    record.client !== "opencode" ||
    !Array.isArray(record.sequence) ||
    !record.project ||
    `${record.sessionID}.json` !== name
  )
    throw new Error("Unsupported record")
  return record
}

export async function readCostEvidence({ stateDirectory } = {}) {
  const root = costStateRoot(stateDirectory)
  const records = []
  const billing = []
  const errors = []
  for (const folder of await entries(root)) {
    if (!folder.isDirectory() || !/^[a-f0-9]{16}$/.test(folder.name)) continue
    const base = path.join(root, folder.name)
    const sessions = path.join(base, "sessions")
    const files = (await entries(sessions)).filter(
      (file) => file.isFile() && /^ses_[a-zA-Z0-9_-]+\.json$/.test(file.name)
    )
    for (let offset = 0; offset < files.length; offset += sessionReadBatchSize) {
      const batch = files.slice(offset, offset + sessionReadBatchSize)
      const results = await Promise.allSettled(
        batch.map((file) => readSessionRecord(sessions, file.name))
      )
      for (const [index, result] of results.entries())
        if (result.status === "fulfilled") records.push(result.value)
        else
          errors.push({
            projectKey: folder.name,
            file: batch[index].name,
            kind: "invalid-session-record"
          })
    }
    for (const file of await entries(base))
      if (file.isFile() && /^billing-baseline-.*\.json$/.test(file.name)) {
        try {
          billing.push(
            validateBilling(await readJSON(path.join(base, file.name)))
          )
        } catch {
          errors.push({
            projectKey: folder.name,
            file: file.name,
            kind: "invalid-billing-record"
          })
        }
      }
  }
  for (const file of await entries(path.join(root, "billing")))
    if (file.isFile() && file.name.endsWith(".json")) {
      try {
        billing.push(
          validateBilling(await readJSON(path.join(root, "billing", file.name)))
        )
      } catch {
        errors.push({ file: file.name, kind: "invalid-billing-record" })
      }
    }
  return { records, billing, errors }
}

export async function refreshCostReport(options = {}) {
  const key = costStateRoot(options.stateDirectory)
  return reports(key, () => writeCostReport(options))
}

async function writeCostReport(options) {
  const config = validateCostConfig(
    options.config ?? (await loadCostConfig())
  )
  const evidence = await readCostEvidence(options)
  const report = buildCostReport(evidence.records, {
    date: options.date,
    config,
    billing: evidence.billing
  })
  report.balanceVerification = options.balanceVerification ??
    await readJSON(path.join(costStateRoot(options.stateDirectory), "balance", "latest.json"), { status: "not-checked" })
  report.coverage.readErrors = evidence.errors
  if (evidence.errors.length) report.coverage.completeHistory = false
  const root = costStateRoot(options.stateDirectory)
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  await fs.chmod(root, 0o700)
  const file = await writePrivateJSON(
    path.join(root, "reports", `${report.date}.json`),
    report
  )
  await writePrivateText(
    path.join(root, "reports", `${report.date}.md`),
    formatCostReport(report)
  )
  const warningsFile = path.join(
    root,
    "reports",
    `${report.date}.warnings.json`
  )
  const emitted = new Set(await readJSON(warningsFile, []))
  const newWarnings = report.warnings.filter(
    (warning) =>
      !emitted.has(
        JSON.stringify([warning.code, warning.sessionID, warning.limit])
      )
  )
  for (const warning of newWarnings)
    emitted.add(
      JSON.stringify([warning.code, warning.sessionID, warning.limit])
    )
  await writePrivateJSON(warningsFile, [...emitted])
  return { report, file, newWarnings }
}

export async function updateAssessment(sessionID, patch, options = {}) {
  if (!/^ses_[a-zA-Z0-9_-]+$/.test(sessionID))
    throw new Error("Invalid session ID")
  const allowed = [
    "accepted",
    "workload",
    "comparisonKey",
    "phase",
    "checksPassed",
    "checksFailed",
    "correctionCount"
  ]
  if (
    !patch ||
    typeof patch !== "object" ||
    Array.isArray(patch) ||
    Object.keys(patch).some((key) => !allowed.includes(key))
  )
    throw new Error("Invalid assessment fields")
  for (const [key, value] of Object.entries(patch)) {
    if (
      key === "accepted"
        ? value !== null && typeof value !== "boolean"
        : ["checksPassed", "checksFailed", "correctionCount"].includes(key)
          ? !Number.isSafeInteger(value) || value < 0
          : key === "phase"
            ? !["before", "after"].includes(value)
            : typeof value !== "string" || !value.trim() || value.length > 200
    )
      throw new Error("Invalid assessment value")
  }
  const { records } = await readCostEvidence(options)
  const matches = records.filter((record) => record.sessionID === sessionID)
  if (matches.length !== 1) throw new Error("Unknown or ambiguous session ID")
  const { observationDirectory, updateObservationFile } = await import("./observations.mjs")
  const file = path.join(
    observationDirectory(matches[0].project, options.stateDirectory),
    "sessions",
    `${sessionID}.json`
  )
  return updateObservationFile(file, (record) => {
    if (!record) throw new Error("Unknown session ID")
    return {
      ...record,
      assessment: { ...record.assessment, ...patch, updatedAt: new Date().toISOString() }
    }
  })
}

export function formatCostReport(report) {
  const value = (number) =>
    number === null
      ? "неизвестно"
      : typeof number === "number"
        ? String(Math.round(number * 1000000) / 1000000)
        : String(number)
  const percent = (fraction) =>
    fraction === null || fraction === undefined
      ? "неизвестно"
      : `${Math.round(fraction * 1000) / 10}%`
  const lines = [
    `OpenCode: ${report.date} (${report.timeZone})`,
    `Наблюдаемых сессий: ${report.coverage.observedSessions}; сообщений с расходом: ${report.usage.messages}; компактаций: ${report.usage.compactions}.`,
    `Нативная оценка по сообщениям: ${value(report.usage.nativeRequestReportedUSD)} USD; подтверждённый расход: неизвестно.`,
    `Пересчёт по тарифу на момент сообщения: ${value(report.usage.recomputedUSD)} USD; без тарифа: ${report.usage.unpricedMessages}; расхождение с нативной оценкой: ${value(report.usage.recomputedDeltaUSD)} USD.`,
    `Пересчёт по компонентам: input ${value(report.usage.recomputedInputUSD)}, cacheRead ${value(report.usage.recomputedCacheReadUSD)}, output ${value(report.usage.recomputedOutputUSD)} USD.`,
    `История: ${report.coverage.completeHistory ? "полные страницы наблюдаемых сессий" : "неполное покрытие"}; покрытие аккаунта провайдера не проверено.`,
    `Токены (известная часть${report.usage.unknownTokenMessages ? `; без usage: ${report.usage.unknownTokenMessages}` : ""}): ${report.usage.tokens ? counterKeys.map((key) => `${key}=${report.usage.tokens[key]}`).join(", ") : "неизвестно"}.`,
    `Кеш-промахи (input): ${value(report.usage.cacheMissTokens)}; вызовов инструментов: ${report.usage.toolCalls ?? 0}; суммарная длительность запросов: ${report.usage.durationMs ?? 0} мс.`,
    `Кэш: наблюдаемое попадание ${percent(report.usage.cacheHitRate)} по ${report.usage.cacheHitSteps ?? 0}/${report.usage.messages} запросам; покрытие ${percent(report.usage.cacheCoverage)}${report.usage.cacheComplete ? " (полное)" : " (неполное)"}; input от компактаций: ${percent(report.usage.compactionInputShare)} (${value(report.usage.compactionInputTokens ?? null)}); вывод инструментов: ${value(report.usage.toolOutputBytes ?? 0)} байт, из них >${largeToolOutputBytes / 1024} KB: ${value(report.usage.largeToolOutputBytes ?? 0)} байт в ${report.usage.largeToolOutputs ?? 0} вызовах.`,
    `Кэш по типам: ${Object.entries(report.usage.cacheByRequestType ?? {}).map(([type, cache]) => `${type}=${percent(cache.hitRate)} (${percent(cache.coverage)} покрытия)`).join(", ") || "нет данных"}.`,
    `Наблюдаемость: кэш-попадание ${percent(report.usage.cacheHitRate)}; некэшируемый input/известный запрос ${value(report.usage.uncachedInputPerStep)}; graph/line-вызовов ${report.usage.graphCalls ?? 0}/${report.usage.lineCalls ?? 0}; компактаций ${report.usage.compactions}; повторов-кандидатов ${report.repeats.length}; ошибок инструментов ${report.usage.toolErrors ?? 0}.`,
    `Типы запросов: ${Object.entries(report.usage.requestTypes ?? {}).map(([type, count]) => `${type}=${count}`).join(", ") || "неизвестно"}; тарифные окна: ${Object.entries(report.usage.pricingWindows ?? {}).map(([window, count]) => `${window}=${count}`).join(", ") || "неизвестно"}; расхождений с тарифом: ${report.usage.pricingWindowMismatches ?? 0}.`,
    `Семейства задач: ${report.families.length}; неполных: ${report.families.filter((family) => !family.complete).length}.`,
    ""
  ]
  const toolRows = Object.entries(report.usage.toolOutputByTool ?? {}).sort(
    (a, b) => b[1].bytes - a[1].bytes
  )
  if (toolRows.length) {
    lines.push(
      `Инструмент | вызовов | байт | вызовов >${largeToolOutputBytes / 1024}KB | байт >${largeToolOutputBytes / 1024}KB`,
      "--- | ---: | ---: | ---: | ---:"
    )
    for (const [name, stats] of toolRows.slice(0, 10))
      lines.push(
        `${name} | ${stats.calls} | ${stats.bytes} | ${stats.largeCalls} | ${stats.largeBytes}`
      )
    lines.push("")
  }
  if (report.balanceVerification?.status === "verified")
    lines.push(
      `Остаток DeepSeek: ${report.balanceVerification.balances.map((item) => `${item.totalBalance} ${item.currency} (гранты ${item.grantedBalance}, пополнение ${item.toppedUpBalance})`).join(", ")}; проверено: ${report.balanceVerification.checkedAt}. Это состояние аккаунта, не расходы сессии.`
    )
  for (const point of report.providerBilling)
    lines.push(
      `Провайдер (введено вручную): ${point.cost} ${point.currency}; запросов: ${value(point.apiRequests)}; токенов: ${value(point.tokens)}; область: ${point.accountScope ?? "неизвестна"}.`
    )
  const billedRequests = report.providerBilling.reduce(
    (sum, point) => (numeric(point.apiRequests) ? sum + point.apiRequests : sum),
    0
  )
  if (billedRequests && report.usage.messages)
    lines.push(
      `Кабинет против локальных сообщений: запросов ${billedRequests}, локальных ${report.usage.messages}; расхождение ${Math.round((Math.abs(billedRequests - report.usage.messages) / billedRequests) * 1000) / 10}% — локально видны не все запросы аккаунта.`
    )
  lines.push(
    "",
    "Модель / вариант / агент | сообщений | нативная оценка USD | пересчёт USD | USD/сообщение | pro-in-build",
    "--- | ---: | ---: | ---: | ---: | :---:"
  )
  for (const model of report.models)
    lines.push(
      `${model.provider}/${model.model} / ${model.variant ?? "по умолчанию"} / ${model.agent ?? "неизвестен"} | ${model.messages} | ${value(model.nativeRequestReportedUSD)} | ${value(model.recomputedUSD)} | ${value(model.usdPerRequest)} | ${model.proInBuild ? "да" : "нет"}`
    )
  lines.push(
    "",
    "Сессия | сообщений за день | нативная оценка USD | пересчёт USD",
    "--- | ---: | ---: | ---:"
  )
  for (const session of report.expensiveSessions)
    lines.push(
      `${session.sessionID} | ${session.messages} | ${value(session.nativeRequestReportedUSD)} | ${value(session.recomputedUSD)}`
    )
  lines.push(
    "",
    `Кандидатов повторного вывода: ${report.repeats.length}; это не доказательство лишней работы.`,
    `Предупреждений: ${report.warnings.length}.`
  )
  for (const warning of report.warnings)
    lines.push(
      `- ${warning.code}: ${warning.sessionID ?? "день/аккаунт"}, значение=${warning.observed}, порог=${warning.limit}`
    )
  if (report.warnings.some((warning) => warning.code === "cache-telemetry-incomplete"))
    lines.push(
      "Шаги без usage (прерванные или неуспешные) не дают счётчиков кэша; их число указано в поле «без тарифа»."
    )
  lines.push(
    "",
    `Групп сравнения качества: ${report.comparisons.length}; сопоставимость задаётся вручную, процент экономии не вычисляется.`
  )
  for (const group of report.comparisons)
    for (const phase of ["before", "after"])
      lines.push(
        `- ${group.workload}/${group.comparisonKey}/${phase}: задач=${group[phase].sessions}, принято=${group[phase].accepted}, отклонено=${group[phase].rejected}, приёмка неизвестна=${group[phase].unknownAcceptance}, средняя нативная оценка USD=${value(group[phase].nativeMeanUSD)}.`
      )
  return `${lines.join("\n")}\n`
}
