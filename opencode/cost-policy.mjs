import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { numeric } from "../ai-hooks/bin/cache-metrics.mjs"

export const deepseekTokenRates = {
  "deepseek-flash": {
    peak: { input: 0.3, cacheRead: 0.006, output: 1.2 },
    offPeak: { input: 0.15, cacheRead: 0.003, output: 0.6 }
  },
  "deepseek-v4-pro": {
    peak: { input: 1.32, cacheRead: 0.044, output: 3.96 },
    offPeak: { input: 0.66, cacheRead: 0.022, output: 1.98 }
  }
}

export const deepseekPricing = {
  source: "https://api-docs.deepseek.com/quick_start/pricing/",
  checkedAt: "2026-11-03",
  peakWindowsUTC: [[1, 4], [6, 10]],
  holidayCalendar: {
    year: 2027,
    timezone: "Asia/Shanghai",
    source: "https://english.www.gov.cn/policies/latestreleases/202611/06/content_WS6aed74dcc6d00ca5f9a0e22e.html",
    checkedAt: "2026-12-10",
    days: [
      ["2026-01-01", "2026-01-03"],
      ["2026-02-15", "2026-02-23"],
      ["2026-04-04", "2026-04-06"],
      ["2026-05-01", "2026-05-05"],
      ["2026-06-19", "2026-06-21"],
      ["2026-09-25", "2026-09-27"],
      ["2026-10-01", "2026-10-07"],
      ["2027-01-01", "2027-01-03"],
      ["2027-02-05", "2027-02-13"],
      ["2027-04-03", "2027-04-05"],
      ["2027-05-01", "2027-05-05"],
      ["2027-06-09", "2027-06-09"],
      ["2027-09-15", "2027-09-15"],
      ["2027-10-01", "2027-10-07"]
    ]
  },
  validatedForBilling: true
}

const billingFile = () =>
  process.env.HARNESS_BILLING_FILE ||
  path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "harness/opencode-billing.json"
  )

const validRate = (rate) =>
  rate &&
  ["input", "cacheRead", "output"].every(
    (key) => Number.isFinite(rate[key]) && rate[key] >= 0
  )

const validTokenRates = (rates) =>
  rates &&
  typeof rates === "object" &&
  !Array.isArray(rates) &&
  Object.keys(rates).length > 0 &&
  Object.values(rates).every(
    (model) => validRate(model?.peak) && validRate(model?.offPeak)
  )

const validPeakWindows = (windows) =>
  Array.isArray(windows) &&
  windows.length > 0 &&
  windows.every(
    ([start, end]) =>
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      start < end &&
      end <= 24
  )

const validHolidayCalendar = (calendar) =>
  calendar &&
  Number.isInteger(calendar.year) &&
  typeof calendar.timezone === "string" &&
  Array.isArray(calendar.days) &&
  calendar.days.every(
    ([start, end]) =>
      /^\d{4}-\d{2}-\d{2}$/.test(start) &&
      /^\d{4}-\d{2}-\d{2}$/.test(end) &&
      start <= end
  )

let billingCache

function resolveBillingPolicy(overrides) {
  return {
    tokenRates: overrides.tokenRates ?? deepseekTokenRates,
    pricing: { ...deepseekPricing, ...overrides.pricing }
  }
}

function readBillingPolicy() {
  const file = billingFile()
  let stamp
  let present = true
  try {
    const stat = fs.statSync(file)
    stamp = `${file}:${stat.mtimeMs}:${stat.size}`
  } catch {
    stamp = `${file}:missing`
    present = false
  }
  if (billingCache?.stamp === stamp) return billingCache.policy
  const value = {}
  if (present) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
      if (validTokenRates(parsed?.tokenRates))
        value.tokenRates = parsed.tokenRates
      if (parsed?.pricing && typeof parsed.pricing === "object") {
        const pricing = {}
        if (validPeakWindows(parsed.pricing.peakWindowsUTC))
          pricing.peakWindowsUTC = parsed.pricing.peakWindowsUTC
        if (validHolidayCalendar(parsed.pricing.holidayCalendar))
          pricing.holidayCalendar = parsed.pricing.holidayCalendar
        if (typeof parsed.pricing.source === "string")
          pricing.source = parsed.pricing.source
        if (typeof parsed.pricing.checkedAt === "string")
          pricing.checkedAt = parsed.pricing.checkedAt
        if (typeof parsed.pricing.validatedForBilling === "boolean")
          pricing.validatedForBilling = parsed.pricing.validatedForBilling
        value.pricing = pricing
      }
    } catch {}
  }
  const policy = resolveBillingPolicy(value)
  billingCache = { stamp, policy }
  return policy
}

export function billingPolicy() {
  return readBillingPolicy()
}

export function billingCalendarAge(now = new Date()) {
  const { pricing } = billingPolicy()
  const year = pricing.holidayCalendar?.year
  const currentYear = Number(new Date(now.getTime() + beijingOffsetMs).toISOString().slice(0, 4))
  return {
    year: Number.isInteger(year) ? year : null,
    currentYear,
    stale: Number.isInteger(year) && year < currentYear
  }
}

const beijingOffsetMs = 8 * 60 * 60 * 1000

function isHoliday(now) {
  const calendar = billingPolicy().pricing.holidayCalendar
  if (!calendar || !Array.isArray(calendar.days)) return false
  const date = new Date(now.getTime() + beijingOffsetMs).toISOString().slice(0, 10)
  return calendar.days.some(([start, end]) => date >= start && date <= end)
}

export function isPeakAt(now = new Date()) {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid pricing time")
  if (isHoliday(now)) return false
  if (now.getUTCDay() === 0 || now.getUTCDay() === 6) return false
  const hour = now.getUTCHours()
  return billingPolicy().pricing.peakWindowsUTC.some(
    ([start, end]) => hour >= start && hour < end
  )
}

function breakdownAtRates(tokens, rates) {
  const reasoning = numeric(tokens.reasoning) ? tokens.reasoning : 0
  const input = (tokens.input * rates.input) / 1e6
  const cacheRead = (tokens.cacheRead * rates.cacheRead) / 1e6
  const output = ((tokens.output + reasoning) * rates.output) / 1e6
  return { input, cacheRead, output, total: input + cacheRead + output }
}

function pricedTokens(modelId, tokens, createdAt) {
  const id = typeof modelId === "string" ? modelId.replace(/-(offpeak|peak)$/, "") : ""
  const model = billingPolicy().tokenRates[id]
  if (!model) return null
  const time = createdAt instanceof Date ? createdAt : new Date(createdAt)
  if (!Number.isFinite(time.getTime())) return null
  if (!tokens || !["input", "cacheRead", "output"].every((key) => numeric(tokens[key])))
    return null
  return { model, time }
}

export function deepseekCostBreakdownAt(modelId, tokens, createdAt) {
  const priced = pricedTokens(modelId, tokens, createdAt)
  if (!priced) return null
  return breakdownAtRates(tokens, isPeakAt(priced.time) ? priced.model.peak : priced.model.offPeak)
}

export function deepseekPricingWindowAt(modelId, tokens, costUSD, createdAt) {
  const priced = pricedTokens(modelId, tokens, createdAt)
  if (!priced) return null
  const clockPeak = isPeakAt(priced.time)
  const window = clockPeak ? "peak" : "offPeak"
  if (!numeric(costUSD)) return { window, source: "clock", agreesWithClock: null }
  const near = (value) =>
    Math.abs(value - costUSD) <= Math.max(1e-9, Math.abs(costUSD) * 0.005)
  const peak = breakdownAtRates(tokens, priced.model.peak).total
  const offPeak = breakdownAtRates(tokens, priced.model.offPeak).total
  const expected = clockPeak ? peak : offPeak
  const other = clockPeak ? offPeak : peak
  if (near(expected) && !near(other))
    return { window, source: "native-cost", agreesWithClock: true }
  if (near(other) && !near(expected))
    return { window, source: "native-cost", agreesWithClock: false }
  return { window, source: "clock", agreesWithClock: null }
}

export function deepseekCostAt(modelId, tokens, createdAt) {
  const breakdown = deepseekCostBreakdownAt(modelId, tokens, createdAt)
  return breakdown ? breakdown.total : null
}

export function nextOffPeakAt(now = new Date()) {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid scheduling time")
  const next = new Date(now)
  if (isHoliday(now)) return next
  if (now.getUTCDay() === 0 || now.getUTCDay() === 6) return next
  const hour = now.getUTCHours()
  const window = billingPolicy().pricing.peakWindowsUTC.find(([start, end]) => hour >= start && hour < end)
  if (window) next.setUTCHours(window[1], 0, 0, 0)
  return next
}
