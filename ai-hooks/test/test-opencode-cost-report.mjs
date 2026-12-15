import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { buildCostReport, refreshCostReport, updateAssessment, defaultCostConfig, formatCostReport, readCostEvidence, checkDeepSeekBalance, costStateRoot, localDate } from "../../opencode/cost-report.mjs"
import { observationDirectory } from "../../opencode/observations.mjs"
import { deepseekCostBreakdownAt } from "../../opencode/cost-policy.mjs"

const stamp = Date.parse("2026-11-02T12:00:00Z")
const tokens = { input: 10, output: 2, reasoning: 1, cacheRead: 5, cacheWrite: 0 }
const step = (id, extra = {}) => ({ id, type: "assistant", time: { created: stamp }, tokens, nativeReportedUSD: 0.1, model: { providerID: "deepseek", id: "flash", variant: "high" }, tools: [], ...extra })
const record = (id, sequence, extra = {}) => ({ schemaVersion: 1, client: "opencode", clientVersion: "2.2.5", project: "/project", sessionID: id, messageCoverage: "complete-pages", sequence, accounting: { native: { cost: 9, tokens } }, delegation: { childIDs: [], childrenComplete: true }, assessment: {}, ...extra })
const report = (records, extra = {}) => buildCostReport(records, { date: "2026-11-02", config: defaultCostConfig, ...extra })

test("balance verification stores only valid currency snapshots and never exposes the key", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-balance-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const keyFile = path.join(state, "key")
  await fs.writeFile(keyFile, "secret-for-test\n")
  const balance = (currency, total) => ({
    currency, total_balance: total, granted_balance: "0.00", topped_up_balance: total
  })
  const fetcher = async (url, options) => {
    assert.equal(url, "https://api.deepseek.com/user/balance")
    assert.equal(options.headers.Authorization, "Bearer secret-for-test")
    return { ok: true, json: async () => ({
      is_available: true,
      balance_infos: [
        { ...balance("CNY", "-12.34"), topped_up_balance: "-12.34" },
        balance("USD", "2.00")
      ]
    }) }
  }
  const result = await checkDeepSeekBalance({ stateDirectory: state, keyFile, fetcher })
  const snapshot = JSON.parse(await fs.readFile(path.join(costStateRoot(state), "balance", "latest.json"), "utf8"))
  const refreshed = await refreshCostReport({ stateDirectory: state, config: defaultCostConfig })

  assert.equal(result.status, "verified")
  assert.deepEqual(snapshot.balances.map((item) => item.currency), ["CNY", "USD"])
  assert.equal(refreshed.report.balanceVerification.balances[0].totalBalance, "-12.34")
  assert.doesNotMatch(JSON.stringify(refreshed.report), /secret-for-test/)
  assert.equal((await fs.stat(path.join(costStateRoot(state), "balance", "latest.json"))).mode & 0o777, 0o600)
})

test("balance verification never overwrites a previous snapshot after missing keys or invalid replies", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-balance-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const keyFile = path.join(state, "key")
  await fs.writeFile(keyFile, "secret-for-test")
  const opts = { stateDirectory: state, keyFile }
  const fetcher = async () => ({ ok: true, json: async () => ({
    is_available: false, balance_infos: [{ currency: "CNY", total_balance: "1.00", granted_balance: "0", topped_up_balance: "1.00" }]
  }) })
  await checkDeepSeekBalance({ ...opts, fetcher })
  const snapshotPath = path.join(costStateRoot(state), "balance", "latest.json")
  const before = await fs.readFile(snapshotPath, "utf8")

  assert.equal((await checkDeepSeekBalance({ ...opts, keyFile: path.join(state, "missing") })).status, "key-unavailable")
  assert.deepEqual(await checkDeepSeekBalance({ ...opts, fetcher: async () => ({ ok: false, status: 401 }) }), { status: "http-error", httpStatus: 401 })
  for (const body of [
    { is_available: true, balance_infos: [] },
    { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "1", granted_balance: "0" }] },
    { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "1", granted_balance: "0", topped_up_balance: "1" }, { currency: "CNY", total_balance: "2", granted_balance: "0", topped_up_balance: "2" }] }
  ]) {
    const result = await checkDeepSeekBalance({ ...opts, fetcher: async () => ({ ok: true, json: async () => body }) })
    assert.equal(result.status, "invalid-response")
  }
  assert.equal((await checkDeepSeekBalance({ ...opts, fetcher: async () => { throw new Error("secret-for-test") } })).status, "request-failed")
  assert.equal(await fs.readFile(snapshotPath, "utf8"), before)
})

test("daily report attributes messages by timezone and never sums native parent totals", () => {
  const data = report([
    record("ses_parent", [step("shared"), step("prior", { time: { created: Date.parse("2026-11-01T20:59:00Z") } })], { delegation: { childIDs: ["ses_child"], childrenComplete: true } }),
    record("ses_child", [step("shared"), step("unique")], { parentID: "ses_parent", handoff: { targetID: "ses_missing" } })
  ])

  assert.equal(data.usage.messages, 2)
  assert.equal(data.usage.tokens.input, 20)
  assert.equal(data.usage.nativeRequestReportedUSD, 0.2)
  assert.equal(data.usage.validatedUSD, null)
  assert.equal(data.families.length, 1)
  assert.equal(data.families[0].nativeFamilyTotalUSD, null)
  assert.deepEqual(data.families[0].missingSessionIDs, ["ses_missing"])
  assert.equal(data.families[0].complete, false)
})

test("localDate reuses a bounded formatter with exact timezone and DST output", () => {
  const Original = Intl.DateTimeFormat
  const expected = (timestamp, timeZone) => {
    const parts = new Original("en", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date(timestamp))
    return ["year", "month", "day"]
      .map((key) => parts.find((part) => part.type === key).value)
      .join("-")
  }
  let constructed = 0
  class CountingDateTimeFormat extends Original {
    constructor(locale, options) {
      super(locale, options)
      constructed++
    }
  }
  Intl.DateTimeFormat = CountingDateTimeFormat
  try {
    const zone = "Asia/Kathmandu"
    const base = Date.parse("2026-11-02T18:14:59Z")
    const first = constructed
    for (let hour = 0; hour < 48; hour++)
      assert.equal(
        localDate(base + hour * 3600000, zone),
        expected(base + hour * 3600000, zone)
      )
    assert.ok(
      constructed - first <= 1,
      "one formatter is created for a time zone"
    )
    const reused = constructed
    for (let hour = 0; hour < 48; hour++)
      localDate(base + hour * 3600000, zone)
    assert.equal(constructed, reused, "later calls reuse the cached formatter")

    for (const [timestamp, timeZone] of [
      [Date.parse("2026-11-02T20:59:59Z"), "Europe/Moscow"],
      [Date.parse("2026-11-02T21:00:00Z"), "Europe/Moscow"],
      [Date.parse("2026-03-08T06:59:59Z"), "America/New_York"],
      [Date.parse("2026-03-08T07:00:00Z"), "America/New_York"],
      [Date.parse("2026-11-01T05:59:59Z"), "America/New_York"],
      [Date.parse("2026-11-01T06:00:00Z"), "America/New_York"]
    ])
      assert.equal(
        localDate(timestamp, timeZone),
        expected(timestamp, timeZone),
        `${timeZone} ${timestamp}`
      )

    assert.throws(() => localDate(base, "Not/AZone"), RangeError)
    assert.throws(() => localDate(base, "Not/AZone"), RangeError)
  } finally {
    Intl.DateTimeFormat = Original
  }
})

test("report keeps known token totals separate from missing usage", () => {
  const data = report([record("ses_partial", [
    step("known"),
    step("failed", { tokens: null, nativeReportedUSD: null, finish: "error" })
  ])])

  assert.equal(data.usage.tokens.input, 10)
  assert.equal(data.usage.unknownTokenMessages, 1)
  assert.equal(data.usage.nativeRequestReportedUSD, null)
  assert.equal(data.coverage.completeHistory, false)
})

test("recomputed cost follows message time and separates input, cache and output", () => {
  const peak = step("peak", { time: { created: Date.parse("2026-11-02T02:00:00Z") }, model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" } })
  const off = step("off", { time: { created: Date.parse("2026-11-02T12:00:00Z") }, model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" } })
  const data = report([record("ses_priced", [peak, off])])

  assert.equal(data.usage.recomputedMessages, 2)
  assert.equal(data.usage.unpricedMessages, 0)
  assert.equal(data.usage.recomputedComplete, true)
  assert.ok(Math.abs(data.usage.recomputedUSD - 0.000009945) < 1e-15)
  assert.ok(Math.abs(data.usage.recomputedInputUSD - 0.0000045) < 1e-15)
  assert.ok(Math.abs(data.usage.recomputedCacheReadUSD - 0.000000045) < 1e-15)
  assert.ok(Math.abs(data.usage.recomputedOutputUSD - 0.0000054) < 1e-15)
  assert.ok(Math.abs(data.usage.recomputedDeltaUSD + 0.199990055) < 1e-12)
  assert.match(formatCostReport(data), /Пересчёт по тарифу/)
})

test("report prices a message by model and agent and shows the cabinet request gap", () => {
  const priced = step("priced", { agent: "build", model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" }, time: { created: Date.parse("2026-11-02T12:00:00Z") } })
  const data = report([record("ses_model", [priced])], { billing: [{ date: "2026-11-02", currency: "CNY", cost: 26, apiRequests: 4, tokens: 100, source: "user-provided", accountScope: null }] })
  const text = formatCostReport(data)

  assert.match(text, /USD\/сообщение/)
  assert.match(text, /deepseek\/deepseek-flash \/ high \/ build \| 1 \| 0\.1 \| 0\.000003 \| 0\.000003/)
  assert.match(text, /Кабинет против локальных сообщений: запросов 4, локальных 1; расхождение 75%/)
})

test("flags Pro in build and cabinet request discrepancy", () => {
  const data = report([
    record("ses_pro", [step("pro", { agent: "build", model: { providerID: "deepseek", id: "deepseek-v4-pro", variant: "high" } })])
  ], { billing: [{ date: "2026-11-02", currency: "CNY", cost: 26, apiRequests: 10, tokens: 100, source: "user-provided", accountScope: null }] })

  assert.equal(data.models[0].proInBuild, true)
  assert.ok(data.warnings.some(w => w.code === "pro-in-build"))
  assert.ok(data.warnings.some(w => w.code === "billing-discrepancy" && w.observed === 90 && w.limit === 5))
  assert.match(formatCostReport(data), /pro-in-build/)
})

test("missing usage has a zero known subtotal but remains incomplete", () => {
  const data = report([record("ses_partial", [step("unknown", { tokens: null, nativeReportedUSD: null })], { messageCoverage: "active-context" })])

  assert.equal(data.usage.tokens.input, 0)
  assert.equal(data.usage.unknownTokenMessages, 1)
  assert.equal(data.usage.nativeRequestReportedUSD, null)
  assert.equal(data.coverage.completeHistory, false)
  assert.equal(data.usage.unknownMessages, 1)
})

test("cache hit rate states incomplete native counter coverage", () => {
  const data = report([record("ses_partial_cache", [step("known"), step("unknown", { tokens: null, nativeReportedUSD: null })])])

  assert.ok(Math.abs(data.usage.cacheHitRate - 1 / 3) < 1e-12)
  assert.equal(data.usage.cacheCoverage, 0.5)
  assert.equal(data.usage.cacheComplete, false)
  assert.equal(data.usage.cacheUnknownSteps, 1)
  assert.ok(data.warnings.some(w => w.code === "cache-telemetry-incomplete"))
  assert.match(formatCostReport(data), /покрытие 50% \(неполное\)/)
  assert.match(formatCostReport(data), /Шаги без usage \(прерванные или неуспешные\)/)
})

test("quality comparisons include worker and handoff requests once per task", () => {
  const assessment = { workload: "implementation", comparisonKey: "scope", phase: "after", accepted: true }
  const data = report([
    record("ses_root", [step("root")], { assessment, delegation: { childIDs: ["ses_worker"], childrenComplete: true }, handoff: { targetID: "ses_next" } }),
    record("ses_worker", [step("worker")], { parentID: "ses_root" }),
    record("ses_next", [step("next")])
  ])

  assert.equal(data.comparisons[0].after.sessions, 1)
  assert.ok(Math.abs(data.comparisons[0].after.nativeMeanUSD - 0.3) < 1e-10)
})

test("repeat candidates require matching fingerprints and reset after compaction", () => {
  const tool = { name: "execute", status: "completed", inputFingerprint: "input", outputFingerprint: "output" }
  const sequence = [step("a", { tools: [tool, tool, tool] }), { id: "compact", type: "compaction", time: { created: stamp }, tokens, nativeReportedUSD: 0.1 }, step("b", { tools: [tool] })]
  const data = report([record("ses_repeat", sequence)])

  assert.equal(data.repeats.length, 1)
  assert.equal(data.repeats[0].occurrences, 3)
  assert.equal(data.repeats[0].verifiedWaste, false)
  assert.ok(data.warnings.some(w => w.code === "repeated-tool-result"))
})

test("repeat candidates match identical inputs even when the output differs", () => {
  const first = { name: "read", status: "completed", inputFingerprint: "same", outputFingerprint: "one" }
  const second = { name: "read", status: "completed", inputFingerprint: "same", outputFingerprint: "two" }
  const data = report([record("ses_repeat_output", [step("a", { tools: [first] }), step("b", { tools: [second] })])])

  assert.equal(data.repeats.length, 1)
  assert.equal(data.repeats[0].occurrences, 2)
})

test("a failed edit keeps the repeat epoch while a completed edit resets it", () => {
  const read = { name: "read", status: "completed", inputFingerprint: "same", outputFingerprint: "same" }
  const failed = report([record("ses_failed_edit", [step("a", { tools: [read, { name: "edit", status: "error" }] }), step("b", { tools: [read] })])])

  assert.equal(failed.repeats.length, 1)
  assert.equal(failed.repeats[0].occurrences, 2)

  const completed = report([record("ses_completed_edit", [step("a", { tools: [read, { name: "edit", status: "completed" }] }), step("b", { tools: [read] })])])
  assert.equal(completed.repeats.length, 0)
})

test("large tool outputs are measured separately on the trimmed text basis", () => {
  const small = { name: "read", outputTextBytes: 6 * 1024 - 1 }
  const bounded = { name: "read", outputTextBytes: 6 * 1024 }
  const leaked = { name: "read", outputTextBytes: 8 * 1024 }
  const legacy = { name: "read", outputBytes: 9 * 1024 }
  const data = report([record("ses_large", [step("a", { tools: [small, bounded, leaked, legacy] })])])

  assert.equal(data.usage.toolOutputBytes, 29695)
  assert.equal(data.usage.largeToolOutputs, 2)
  assert.equal(data.usage.largeToolOutputBytes, 17408)
  assert.ok(Math.abs(data.usage.largeToolOutputShare - 17408 / 29695) < 1e-12)
  assert.match(formatCostReport(data), />6 KB: 17408 байт в 2 вызовах/)
})

test("native cost budget ignores subscription and other-provider messages", () => {
  const native = step("native", {
    model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" },
    time: { created: Date.parse("2026-11-02T12:00:00Z") }
  })
  const subscription = step("subscription", {
    model: { providerID: "opencode-go", id: "deepseek-flash", variant: "high" },
    time: { created: Date.parse("2026-11-02T12:00:00Z") }
  })
  const other = step("other", {
    model: { providerID: "openai", id: "deepseek-flash", variant: "high" },
    time: { created: Date.parse("2026-11-02T12:00:00Z") }
  })
  const data = report([record("ses_daily", [native, subscription, other])], {
    config: { ...defaultCostConfig, dailyNativeUSD: 0.000001 }
  })

  assert.equal(data.usage.recomputedMessages, 1)
  assert.equal(data.usage.unpricedMessages, 2)
  assert.ok(data.usage.recomputedUSD > 0)
  assert.ok(Math.abs(data.usage.recomputedUSD - deepseekCostBreakdownAt("deepseek-flash", tokens, Date.parse("2026-11-02T12:00:00Z")).total) < 1e-15)
  assert.ok(data.warnings.some(warning => warning.code === "native-estimate-budget"))

  const subscriptionOnly = report([record("ses_subscription", [subscription, other])], {
    config: { ...defaultCostConfig, dailyNativeUSD: 0.000001 }
  })
  assert.equal(subscriptionOnly.usage.recomputedMessages, 0)
  assert.equal(subscriptionOnly.usage.unpricedMessages, 2)
  assert.equal(subscriptionOnly.usage.recomputedUSD, 0)
  assert.equal(subscriptionOnly.warnings.some(warning => warning.code === "native-estimate-budget"), false)
})

test("per-tool output bytes aggregate into a histogram sorted by bytes", () => {
  const readSmall = { name: "read", outputBytes: 1024 }
  const readLarge = { name: "read", outputBytes: 8 * 1024 }
  const shellLarge = { name: "shell", outputBytes: 20 * 1024 }
  const anonymous = { outputBytes: 2 * 1024 }
  const data = report([
    record("ses_histogram", [step("a", { tools: [readSmall, readLarge, shellLarge, anonymous] })])
  ])

  assert.deepEqual(data.usage.toolOutputByTool.read, { calls: 2, bytes: 9216, largeCalls: 1, largeBytes: 8192 })
  assert.deepEqual(data.usage.toolOutputByTool.shell, { calls: 1, bytes: 20480, largeCalls: 1, largeBytes: 20480 })
  assert.equal(data.usage.toolOutputByTool.unknown.calls, 1)

  const md = formatCostReport(data)
  const shellRow = md.indexOf("shell | 1 | 20480 | 1 | 20480")
  const readRow = md.indexOf("read | 2 | 9216 | 1 | 8192")
  assert.ok(shellRow >= 0)
  assert.ok(readRow > shellRow)
  assert.match(md, /Инструмент \| вызовов \| байт/)
})

test("cost report exposes graph and line calls, tool errors and uncached input per step", () => {
  const tools = [
    { name: "read", outputBytes: 100 },
    { name: "grep", outputBytes: 100, status: "error" },
    { name: "tokensave_tokensave_callers", outputBytes: 20 },
    { name: "execute", outputBytes: 30, retrieval: { mentionedTools: ["tokensave_search"], mentionsAreExecutionProof: false } },
    { name: "execute", outputBytes: 10, retrieval: { mentionedTools: [] } }
  ]
  const data = report([
    record("ses_routes", [
      step("a", { tools }),
      step("b", { tools: [{ name: "ragsave_rag_search", outputBytes: 50 }] })
    ])
  ])

  assert.equal(data.usage.graphCalls, 3)
  assert.equal(data.usage.lineCalls, 2)
  assert.equal(data.usage.toolErrors, 1)
  assert.equal(data.usage.uncachedInputPerStep, 10)
  const md = formatCostReport(data)
  assert.match(md, /graph\/line-вызовов 3\/2/)
  assert.match(md, /некэшируемый input\/известный запрос 10/)
  assert.match(md, /ошибок инструментов 1/)

  const partial = report([
    record("ses_partial", [
      step("known", { tokens: { ...tokens, input: 10, cacheRead: 0 } }),
      step("unknown", { tokens: {} })
    ])
  ])
  assert.equal(partial.usage.cacheMissTokens, 10)
  assert.equal(partial.usage.uncachedInputPerStep, 10)
})

test("cache, compaction and tool-output controls warn only from complete measurements", () => {
  const compact = (id) => ({ id, type: "compaction", time: { created: stamp }, tokens, nativeReportedUSD: 0.1, tools: [] })
  const data = report([record("ses_controls", [step("assistant", { tokens: { ...tokens, input: 10, cacheRead: 0 }, tools: [{ name: "read", outputBytes: 20 * 1024 }] }), compact("compact_one"), compact("compact_two")])])

  assert.equal(data.usage.cacheByRequestType.assistant.complete, true)
  assert.equal(data.usage.cacheByRequestType.compaction.knownSteps, 2)
  assert.ok(data.warnings.some(w => w.code === "assistant-cache-hit-rate"))
  assert.ok(data.warnings.some(w => w.code === "compaction-input-share"))
  assert.ok(data.warnings.some(w => w.code === "large-tool-output-share"))
  assert.ok(data.warnings.some(w => w.code === "session-compactions"))
  assert.match(formatCostReport(data), /Кэш по типам: assistant=0%/)
})

test("provider budgets stay separate from native USD and quality cohorts retain unknown acceptance", () => {
  const before = { workload: "implementation", comparisonKey: "same-scope", phase: "before", accepted: true, checksPassed: 2, checksFailed: 0, correctionCount: 0 }
  const data = report([
    record("ses_before", [step("a")], { assessment: before }),
    record("ses_after", [step("b")], { assessment: { ...before, phase: "after", accepted: null } })
  ], { billing: [{ date: "2026-11-02", currency: "CNY", cost: 26, apiRequests: 1383, tokens: 79889099, source: "user-provided", accountScope: null }] })

  assert.equal(data.providerBilling[0].cost, 26)
  assert.equal(data.usage.nativeRequestReportedUSD, 0.2)
  assert.ok(data.warnings.some(w => w.code === "provider-budget"))
  assert.equal(data.comparisons[0].before.accepted, 1)
  assert.equal(data.comparisons[0].after.unknownAcceptance, 1)
  assert.equal(data.comparisons[0].savingsPercent, null)
})

test("pricing aggregates expose required usage fields per window and request type", () => {
  const withRequest = (id, extra = {}) => step(id, {
    request: {
      requestType: "assistant",
      pricingWindow: "offPeak",
      pricingWindowClockAgrees: true
    },
    tools: [{ name: "read", outputBytes: 100 }, { name: "grep", outputBytes: 50 }],
    time: { created: stamp, completed: stamp + 250 },
    ...extra
  })
  const data = report([
    record("ses_aggregates", [
      withRequest("a"),
      withRequest("b", { request: { requestType: "assistant", pricingWindow: "peak", pricingWindowClockAgrees: false } })
    ])
  ])

  assert.equal(data.usage.cacheMissTokens, 20)
  assert.ok(Math.abs(data.usage.cacheHitRate - 1 / 3) < 1e-12)
  assert.equal(data.usage.cacheHitSteps, 2)
  assert.equal(data.usage.cacheCoverage, 1)
  assert.equal(data.usage.cacheComplete, true)
  assert.equal(data.usage.cacheUnknownSteps, 0)
  assert.equal(data.usage.compactionInputTokens, 0)
  assert.equal(data.usage.compactionInputShare, 0)
  assert.equal(data.usage.toolOutputBytes, 300)
  assert.equal(data.usage.largeToolOutputs, 0)
  assert.equal(data.usage.largeToolOutputBytes, 0)
  assert.equal(data.usage.largeToolOutputShare, 0)
  assert.equal(data.usage.toolCalls, 4)
  assert.equal(data.usage.durationMs, 500)
  assert.deepEqual(data.usage.requestTypes, { assistant: 2 })
  assert.deepEqual(data.usage.pricingWindows, { offPeak: 1, peak: 1 })
  assert.equal(data.usage.pricingWindowMismatches, 1)
  assert.ok(data.warnings.some((warning) => warning.code === "pricing-window-mismatch"))
  assert.match(formatCostReport(data), /Типы запросов: assistant=2/)
  assert.match(formatCostReport(data), /тарифные окна: offPeak=1, peak=1/)
  assert.match(formatCostReport(data), /Кэш: наблюдаемое попадание 33\.3%/)
  assert.match(formatCostReport(data), /вывод инструментов: 300 байт/)
})

test("evidence accepts schema 2 records regardless of client version and rejects unsupported schemas", async t => {
  const stateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "cost-report-version-"))
  t.after(() => fs.rm(stateDirectory, { recursive: true, force: true }))
  const base = observationDirectory("/project", stateDirectory)
  await fs.mkdir(path.join(base, "sessions"), { recursive: true })
  const write = (name, value) =>
    fs.writeFile(path.join(base, "sessions", name), JSON.stringify(value))

  await write("ses_v2.json", record("ses_v2", [step("v2")], { schemaVersion: 2, clientVersion: "2.2.6" }))
  await write("ses_v3.json", record("ses_v3", [step("v3")], { schemaVersion: 2, clientVersion: "2.3.0" }))
  await write("ses_new.json", record("ses_new", [step("new")], { schemaVersion: 2, clientVersion: "2.4.0" }))
  await write("ses_future.json", record("ses_future", [step("future")], { schemaVersion: 3, clientVersion: "2.2.6" }))

  const { records, errors } = await readCostEvidence({ stateDirectory })

  assert.deepEqual(records.map((entry) => entry.sessionID).sort(), ["ses_new", "ses_v2", "ses_v3"])
  assert.deepEqual(errors.map((entry) => entry.file).sort(), ["ses_future.json"])
})

test("evidence reads session files concurrently without losing order or errors", async t => {
  const stateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "cost-report-session-reads-"))
  t.after(() => fs.rm(stateDirectory, { recursive: true, force: true }))
  const base = observationDirectory("/project", stateDirectory)
  const sessions = path.join(base, "sessions")
  await fs.mkdir(sessions, { recursive: true })
  const invalidFile = "ses_04.json"
  for (let i = 0; i < 12; i++) {
    const id = `ses_${String(i).padStart(2, "0")}`
    const file = `${id}.json`
    await fs.writeFile(
      path.join(sessions, file),
      file === invalidFile ? "{" : JSON.stringify(record(id, [step(id)]))
    )
  }
  const names = await fs.readdir(sessions)
  const readFile = fs.readFile
  let active = 0
  let peak = 0
  t.mock.method(fs, "readFile", async (file, ...args) => {
    if (path.dirname(file) !== sessions) return readFile(file, ...args)
    active++
    peak = Math.max(peak, active)
    try {
      await new Promise(resolve => setImmediate(resolve))
      return await readFile(file, ...args)
    } finally {
      active--
    }
  })

  const { records, errors } = await readCostEvidence({ stateDirectory })

  assert.ok(peak > 1 && peak <= 8, `expected bounded concurrency, observed ${peak}`)
  assert.deepEqual(records.map(({ sessionID }) => sessionID),
    names.filter(name => name !== invalidFile).map(name => path.basename(name, ".json")))
  assert.deepEqual(errors, [{
    projectKey: path.basename(base),
    file: invalidFile,
    kind: "invalid-session-record"
  }])
})

test("reports and assessments persist privately, reject invalid edits and deduplicate notifications", async t => {
  const stateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "cost-report-"))
  t.after(() => fs.rm(stateDirectory, { recursive: true, force: true }))
  const base = observationDirectory("/project", stateDirectory)
  await fs.mkdir(path.join(base, "sessions"), { recursive: true })
  const file = path.join(base, "sessions/ses_long.json")
  await fs.writeFile(file, JSON.stringify(record("ses_long", Array.from({ length: 100 }, (_, i) => step(`msg_${i}`, { model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" } })))))
  const options = { stateDirectory, date: "2026-11-02", config: { ...defaultCostConfig, dailyNativeUSD: 0.0001, sessionCompactions: null, minimumAssistantCacheHitRate: null, maximumCompactionInputShare: null, maximumLargeToolOutputShare: null } }

  const first = await refreshCostReport(options)
  assert.equal(first.newWarnings.length, 2)
  assert.equal((await refreshCostReport(options)).newWarnings.length, 0)
  assert.equal((await fs.stat(first.file)).mode & 0o777, 0o600)
  assert.equal((await fs.stat(path.dirname(first.file))).mode & 0o777, 0o700)
  await updateAssessment("ses_long", { accepted: true, workload: "implementation", comparisonKey: "scope", phase: "after", checksPassed: 1, checksFailed: 0, correctionCount: 0 }, { stateDirectory })
  assert.equal(JSON.parse(await fs.readFile(file)).assessment.accepted, true)
  await assert.rejects(updateAssessment("ses_long", { accepted: "yes" }, { stateDirectory }), /assessment/)
  await assert.rejects(updateAssessment("../escape", {}, { stateDirectory }), /session/)
})

test("four concurrent refreshes report each new warning once", async t => {
  const stateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "cost-report-"))
  t.after(() => fs.rm(stateDirectory, { recursive: true, force: true }))
  const base = observationDirectory("/project", stateDirectory)
  await fs.mkdir(path.join(base, "sessions"), { recursive: true })
  await fs.writeFile(path.join(base, "sessions/ses_long.json"), JSON.stringify(record("ses_long", Array.from({ length: 100 }, (_, i) => step(`msg_${i}`, { model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" } })))))
  const options = { stateDirectory, date: "2026-11-02", config: { ...defaultCostConfig, dailyNativeUSD: 0.0001, sessionCompactions: null, minimumAssistantCacheHitRate: null, maximumCompactionInputShare: null, maximumLargeToolOutputShare: null } }

  const results = await Promise.all(Array.from({ length: 4 }, () => refreshCostReport(options)))
  const warnings = results.flatMap((result) =>
    result.newWarnings.map((warning) => JSON.stringify([warning.code, warning.sessionID, warning.limit]))
  )

  assert.equal(warnings.length, 2, "the shared report is updated once, not once per parallel caller")
  assert.equal(new Set(warnings).size, 2)
  assert.equal(
    JSON.parse(await fs.readFile(path.join(costStateRoot(stateDirectory), "reports", "2026-11-02.warnings.json"))).length,
    2
  )
})
