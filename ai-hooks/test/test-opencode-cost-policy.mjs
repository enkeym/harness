import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { applyDeepSeekBudget, deepseekBudgetFallback, deepseekModels } from "../../opencode/model-routing.mjs"
import {
  billingCalendarAge,
  nextOffPeakAt,
  isPeakAt,
  deepseekCostAt,
  deepseekCostBreakdownAt
} from "../../opencode/cost-policy.mjs"

test("the native DeepSeek budget does not change models from other providers", () => {
  const pro = { ...deepseekModels.pro, enabled: true, limit: { output: 8192 } }
  const flash = { ...deepseekModels.flash, enabled: true, limit: { output: 8192 } }
  const smaller = { ...flash, limit: { output: 1000 } }
  const other = { ...pro, providerID: "opencode-go", limit: { output: 8192 } }
  const subscription = {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    enabled: true,
    limit: { output: 8192 }
  }
  for (const model of [pro, flash, smaller, other, subscription]) applyDeepSeekBudget(model)
  assert.equal(pro.enabled, false)
  assert.equal(flash.limit.output, 2048)
  assert.equal(smaller.limit.output, 1000)
  assert.equal(other.enabled, true)
  assert.equal(other.limit.output, 8192)
  assert.equal(subscription.enabled, true)
  assert.equal(subscription.limit.output, 8192)
  assert.deepEqual(deepseekBudgetFallback(pro), deepseekModels.flash)
  assert.equal(deepseekBudgetFallback(other), null)
  assert.equal(deepseekBudgetFallback(subscription), null)
  assert.equal(deepseekBudgetFallback(flash), null)
})

test("DeepSeek batch scheduling waits through weekday peak windows and keeps off-peak starts", () => {
  for (const [input, expected] of [
    ["2026-11-02T00:59:59.999Z", "2026-11-02T00:59:59.999Z"],
    ["2026-11-02T01:00:00.000Z", "2026-11-02T04:00:00.000Z"],
    ["2026-11-02T03:59:59.999Z", "2026-11-02T04:00:00.000Z"],
    ["2026-11-02T04:00:00.000Z", "2026-11-02T04:00:00.000Z"],
    ["2026-11-02T06:00:00.000Z", "2026-11-02T10:00:00.000Z"],
    ["2026-11-02T10:00:00.000Z", "2026-11-02T10:00:00.000Z"],
    ["2026-11-01T02:00:00.000Z", "2026-11-01T02:00:00.000Z"],
    ["2026-11-07T07:00:00.000Z", "2026-11-07T07:00:00.000Z"],
    ["2026-01-01T02:00:00.000Z", "2026-01-01T02:00:00.000Z"],
    ["2026-02-19T06:30:00.000Z", "2026-02-19T06:30:00.000Z"],
    ["2026-05-04T01:30:00.000Z", "2026-05-04T01:30:00.000Z"],
    ["2026-10-01T07:00:00.000Z", "2026-10-01T07:00:00.000Z"],
    ["2026-02-24T02:00:00.000Z", "2026-02-24T04:00:00.000Z"]
  ])
    assert.equal(nextOffPeakAt(new Date(input)).toISOString(), expected)
  assert.throws(() => nextOffPeakAt(new Date("invalid")), /Invalid/)
})

test("DeepSeek peak windows cover weekday hours except weekends and holidays", () => {
  for (const [input, expected] of [
    ["2026-11-02T01:00:00.000Z", true],
    ["2026-11-02T03:59:59.999Z", true],
    ["2026-11-02T04:00:00.000Z", false],
    ["2026-11-02T06:00:00.000Z", true],
    ["2026-11-02T09:59:59.999Z", true],
    ["2026-11-02T10:00:00.000Z", false],
    ["2026-11-01T02:00:00.000Z", false],
    ["2026-11-07T07:00:00.000Z", false],
    ["2026-01-01T02:00:00.000Z", false],
    ["2026-02-24T02:00:00.000Z", true]
  ])
    assert.equal(isPeakAt(new Date(input)), expected, input)
  assert.throws(() => isPeakAt(new Date("invalid")), /Invalid/)
})

test("DeepSeek token costs follow the message time, model and cache split", () => {
  const tokens = { input: 10, output: 2, reasoning: 1, cacheRead: 5 }
  assert.ok(
    Math.abs(deepseekCostAt("deepseek-flash", tokens, "2026-11-02T12:00:00Z") - 0.000003315) < 1e-15
  )
  assert.ok(
    Math.abs(deepseekCostAt("deepseek-flash", tokens, "2026-11-02T02:00:00Z") - 0.00000663) < 1e-15
  )
  assert.ok(
    Math.abs(deepseekCostAt("deepseek-v4-pro", tokens, "2026-11-02T12:00:00Z") - 0.00001265) < 1e-15
  )
  assert.equal(
    deepseekCostAt("deepseek-flash-offpeak", tokens, "2026-11-02T12:00:00Z"),
    deepseekCostAt("deepseek-flash", tokens, "2026-11-02T12:00:00Z")
  )
  const breakdown = deepseekCostBreakdownAt("deepseek-flash", tokens, "2026-11-02T12:00:00Z")
  assert.ok(Math.abs(breakdown.input - 0.0000015) < 1e-15)
  assert.ok(Math.abs(breakdown.cacheRead - 0.000000015) < 1e-15)
  assert.ok(Math.abs(breakdown.output - 0.0000018) < 1e-15)
  assert.ok(Math.abs(breakdown.total - 0.000003315) < 1e-15)
  assert.equal(deepseekCostAt("unknown-model", tokens, "2026-11-02T12:00:00Z"), null)
  assert.equal(deepseekCostAt("deepseek-flash", tokens, "invalid"), null)
  assert.equal(deepseekCostAt("deepseek-flash", null, "2026-11-02T12:00:00Z"), null)
})

test("off-peak launcher schedules an off-peak start and keeps the selected model", async () => {
  const script = path.resolve(import.meta.dirname, "../../bin/opencode-offpeak.mjs")
  const run = promisify(execFile)
  const { stdout } = await run(process.execPath, [
    script,
    "--check",
    "--",
    "--model",
    "deepseek/deepseek-v4-pro#max"
  ])
  const result = JSON.parse(stdout)
  assert.equal(result.model, "deepseek/deepseek-v4-pro#max")
  assert.equal(result.pricing.validatedForBilling, true)
  assert.equal(isPeakAt(new Date(result.scheduledAt)), false)
  const fallback = await run(process.execPath, [script, "--check", "--", "task"])
  assert.equal(JSON.parse(fallback.stdout).model, "deepseek/deepseek-flash#high")
})

test("billing overrides reload from a file and flag a stale holiday calendar", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "billing-policy-"))
  const file = path.join(directory, "billing.json")
  process.env.HARNESS_BILLING_FILE = file
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        pricing: {
          peakWindowsUTC: [[0, 1]],
          holidayCalendar: {
            year: 2025,
            timezone: "Asia/Shanghai",
            days: []
          }
        }
      })
    )
    assert.equal(isPeakAt(new Date("2026-11-02T00:30:00.000Z")), true)
    assert.equal(isPeakAt(new Date("2026-11-02T02:00:00.000Z")), false)
    assert.deepEqual(
      billingCalendarAge(new Date("2026-11-02T00:00:00.000Z")),
      { year: 2025, currentYear: 2026, stale: true }
    )
  } finally {
    delete process.env.HARNESS_BILLING_FILE
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("bundled holiday calendar preserves 2026 and covers 2027", () => {
  for (const date of ["2026-02-19", "2027-02-05", "2027-06-09", "2027-09-15", "2027-10-07"])
    assert.equal(isPeakAt(new Date(date + "T02:00:00Z")), false, date)
  assert.equal(isPeakAt(new Date("2027-02-15T02:00:00Z")), true)
  assert.deepEqual(billingCalendarAge(new Date("2027-12-31T16:00:00Z")), {
    year: 2027, currentYear: 2028, stale: true
  })
})
