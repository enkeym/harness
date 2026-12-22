import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { collectObservations, summarizeSession, observationDirectory, requestObservation } from "../../opencode/observations.mjs"

const tokens = (input = 10) => ({ input, output: 2, reasoning: 3, cache: { read: 5, write: 0 } })
const info = (id = "ses_root") => ({ id, location: { directory: "/project" }, time: { created: 1, updated: 10 }, cost: 0, tokens: tokens(12), outcome: "succeeded" })
const message = (id = "msg_1") => ({ id, type: "assistant", model: { providerID: "deepseek", id: "deepseek-v4-pro" }, agent: "build", time: { created: 2, completed: 5 }, cost: 0, tokens: tokens(), content: [{ type: "reasoning", text: "private reasoning" }, { type: "tool", id: "tool_1", name: "read", state: { status: "completed", input: { file: "private.txt" }, content: [{ type: "text", text: "secret output" }] }, time: { created: 3, completed: 4 } }] })

test("observations keep unknown prices and usage differences without counting reasoning twice", () => {
  const record = summarizeSession({ info: info(), messages: [message()] }, "2.2.5")

  assert.equal(record.money.validatedUSD, null)
  assert.equal(record.money.nativeReportedUSD, 0)
  assert.equal(record.accounting.delta.tokens.input, 2)
  assert.equal(record.accounting.messageSum.tokens.output, 2)
  assert.equal(record.accounting.messageSum.tokens.reasoning, 3)
  assert.ok(record.gaps.includes("zero-cost-with-usage"))
  assert.ok(record.gaps.includes("session-message-usage-mismatch"))
  assert.equal(record.assessment.accepted, null)
  assert.equal(record.readyForOptimization, false)
  assert.equal(record.sequence[0].tools[0].durationMs, 1)
  assert.doesNotMatch(JSON.stringify(record), /private reasoning|secret output|private.txt/)
})

test("observations distinguish direct indexed results from unobserved execute internals", () => {
  const cases = [
    ["tokensave_tokensave_coupling", { status: "completed", isError: false, content: [{ type: "text", text: "private graph" }] }],
    ["tokensave_tokensave_dead_code", { status: "completed", isError: true, content: [{ type: "text", text: "private error" }] }],
    ["tokensave_tokensave_impact", { status: "completed", content: [{ type: "text", text: "private graph" }] }],
    ["tokensave_tokensave_circular", { status: "error" }],
    ["execute", { status: "completed", input: { code: "if (false) tools.tokensave.tokensave_callers({}); return 1" }, content: [{ type: "text", text: "1" }] }]
  ]
  const msg = message()
  msg.content = cases.map(([name, state], index) => ({ type: "tool", id: "indexed-" + index, name, state }))
  const record = summarizeSession({ info: info(), messages: [msg] }, "2.2.5")
  const results = record.sequence[0].tools.map(tool => tool.retrieval)
  assert.deepEqual(results.slice(0, 4).map(r => r.directCall.result), [
    "returned-without-reported-error", "failed", "unverified", "failed"
  ])
  assert.equal(results[4].directCall, null)
  assert.equal(results[4].nestedCalls, null)
  assert.equal(results[4].nestedCoverage, "unobserved")
  assert.equal(results[4].mentionsAreExecutionProof, false)
  assert.deepEqual(results[4].mentionedTools, ["tokensave_callers"])
  assert.doesNotMatch(JSON.stringify(record), /private graph|private error|if \(false\)/)
})

test("observations summarize confirmed plan-control calls without claiming effects or leaking inputs", () => {
  const msg = message()
  msg.content = [
    {
      type: "tool", id: "exec-1", name: "execute", time: { created: 3, completed: 4 },
      state: {
        status: "completed",
        input: { code: "return tools.brief_transition" },
        metadata: {
          toolCalls: [
            { tool: "brief_transition", status: "completed", input: { stage: "plan", handoff: "private plan handoff", trackAcceptance: true } },
            { tool: "brief_transition", status: "completed", input: { stage: "implement", handoff: "private implement handoff" } },
            { tool: "brief_transition", status: "completed", isError: true, input: { stage: "plan", handoff: "private isError handoff" } },
            { tool: "brief_transition", status: "completed", error: { message: "private call error" }, input: { stage: "implement", handoff: "private error handoff" } },
            { tool: "brief_transition", status: "error", input: { stage: "plan", handoff: "private failed handoff" } },
            { tool: "context_cache", status: "completed", input: { action: "complete", cancelled: "private cancelled token" } },
            { tool: "context_cache", status: "completed", isError: true, input: { action: "complete" } },
            { tool: "context_cache", status: "completed", input: { action: "verify", criterion: "private criterion" } },
            { tool: "context_cache", status: "error", input: { action: "complete" } },
            { tool: "playwright.browser_tabs", status: "completed", input: { action: "list", secret: "private mcp argument" } },
            { tool: "read", status: "completed", input: { file: "private path" } }
          ]
        },
        content: [{ type: "text", text: "No context cache file was removed. private execute output" }]
      }
    },
    {
      type: "tool", id: "exec-outer-error", name: "execute", time: { created: 5, completed: 6 },
      state: {
        status: "error", error: { message: "private outer error" },
        input: { code: "return tools.brief_transition" },
        metadata: {
          toolCalls: [
            { tool: "brief_transition", status: "completed", input: { stage: "plan", handoff: "private outer handoff" } }
          ]
        }
      }
    },
    {
      type: "tool", id: "exec-unobserved", name: "execute", time: { created: 7, completed: 8 },
      state: { status: "completed", input: { code: "return 1" }, content: [{ type: "text", text: "private unknown output" }] }
    },
    {
      type: "tool", id: "exec-invalid", name: "execute", time: { created: 9, completed: 10 },
      state: { status: "completed", input: { code: "return 2" }, metadata: { toolCalls: "private malformed list" } }
    },
    {
      type: "tool", id: "exec-unknown-status", name: "execute", time: { created: 11, completed: 12 },
      state: {
        status: "completed", input: { code: "return 3" },
        metadata: {
          toolCalls: [
            { tool: "context_cache", status: "private unknown status", input: { action: "complete" } }
          ]
        }
      }
    },
    {
      type: "tool", id: "exec-known-none", name: "execute", time: { created: 13, completed: 14 },
      state: {
        status: "completed", input: { code: "return 4" },
        metadata: {
          toolCalls: [
            { tool: "read", status: "completed", input: { file: "private file" } },
            { tool: "context_cache", status: "completed", input: { action: "verify" } }
          ]
        }
      }
    },
    {
      type: "tool", id: "direct-1", name: "context_cache", time: { created: 15, completed: 16 },
      state: { status: "completed", input: { action: "complete", criterion: "private direct criterion" }, content: [{ type: "text", text: "No context cache file was removed. Plan marked cancelled: private plan." }] }
    },
    {
      type: "tool", id: "direct-error", name: "context_cache", time: { created: 17, completed: 18 },
      state: { status: "completed", isError: true, input: { action: "complete" } }
    },
    {
      type: "tool", id: "direct-verify", name: "context_cache", time: { created: 19, completed: 20 },
      state: { status: "completed", input: { action: "verify" } }
    },
    {
      type: "tool", id: "direct-brief", name: "brief_transition", time: { created: 21, completed: 22 },
      state: { status: "completed", input: { stage: "implement", handoff: "private direct handoff" } }
    },
    {
      type: "tool", id: "direct-unknown", name: "brief_transition", time: { created: 23, completed: 24 },
      state: { status: "in_progress", input: { stage: "plan", handoff: "private arbitrary handoff" } }
    },
    {
      type: "tool", id: "direct-read", name: "read", time: { created: 25, completed: 26 },
      state: { status: "completed", input: { file: "private read" }, content: [{ type: "text", text: "private read output" }] }
    }
  ]
  const record = summarizeSession({ info: info(), messages: [msg] }, "2.6.6")
  const tools = record.sequence[0].tools

  assert.deepEqual(tools[0].planControlCalls, {
    observation: "observed",
    calls: [
      { tool: "brief_transition", status: "completed", stage: "plan" },
      { tool: "brief_transition", status: "completed", stage: "implement" },
      { tool: "context_cache", status: "completed", action: "complete" }
    ]
  })
  assert.deepEqual(tools[1].planControlCalls, {
    observation: "observed",
    calls: [{ tool: "brief_transition", status: "completed", stage: "plan" }]
  })
  assert.deepEqual(tools[2].planControlCalls, { observation: "unobserved", calls: [] })
  assert.deepEqual(tools[3].planControlCalls, { observation: "invalid", calls: [] })
  assert.deepEqual(tools[4].planControlCalls, { observation: "unknown", calls: [] })
  assert.deepEqual(tools[5].planControlCalls, { observation: "observed", calls: [] })
  assert.deepEqual(tools[6].planControlCalls, {
    observation: "observed",
    calls: [{ tool: "context_cache", status: "completed", action: "complete" }]
  })
  assert.deepEqual(tools[7].planControlCalls, { observation: "observed", calls: [] })
  assert.equal("planControlCalls" in tools[8], false)
  assert.deepEqual(tools[9].planControlCalls, {
    observation: "observed",
    calls: [{ tool: "brief_transition", status: "completed", stage: "implement" }]
  })
  assert.deepEqual(tools[10].planControlCalls, { observation: "unknown", calls: [] })
  assert.equal("planControlCalls" in tools[11], false)
  assert.equal(tools[0].id, "exec-1")
  assert.equal(tools[0].retrieval.nestedCalls, null)
  assert.equal(tools[0].retrieval.nestedCoverage, "unobserved")
  assert.doesNotMatch(
    JSON.stringify(record),
    /private|No context cache file was removed|Plan marked|cancelled|playwright|browser_tabs/
  )
})

test("observations keep stop, length and missing finish distinct", () => {
  const messages = [
    { ...message("msg_length"), finish: "length" },
    { ...message("msg_stop"), finish: "stop" },
    message("msg_missing")
  ]
  const record = summarizeSession({ info: info(), messages }, "2.2.5")
  const finish = new Map(record.sequence.map((step) => [step.id, step.finish]))

  assert.equal(finish.get("msg_length"), "length")
  assert.equal(finish.get("msg_stop"), "stop")
  assert.equal(finish.get("msg_missing"), null)
})

test("observations reject unsupported schemas and duplicate messages instead of plausible totals", () => {
  assert.throws(() => summarizeSession({ info: info(), messages: [message(), message()] }, "2.2.5"), /Duplicate/)
  assert.throws(
    () => summarizeSession({ info: { ...info(), location: {} }, messages: [message()] }, "2.4.0"),
    /Unsupported OpenCode session schema/
  )
  const partial = message()
  delete partial.tokens.cache.write
  assert.throws(() => summarizeSession({ info: info(), messages: [partial] }, "2.2.5"), /tokens/)
})

test("observations allocate compaction usage and leave unexplained native usage separate", () => {
  const auxiliary = { ...message("msg_compaction"), type: "compaction", status: "succeeded", reason: "context", summary: "private summary" }
  const record = summarizeSession({ info: { ...info(), tokens: tokens(25) }, messages: [message(), auxiliary] }, "2.2.5")

  assert.equal(record.accounting.messageSum.tokens.input, 10)
  assert.equal(record.accounting.auxiliarySum.tokens.input, 10)
  assert.equal(record.accounting.observedSum.tokens.input, 20)
  assert.equal(record.accounting.residual.tokens.input, 5)
  assert.equal(record.sequence[1].status, "succeeded")
  assert.ok(record.gaps.includes("unallocated-native-usage"))
  assert.doesNotMatch(JSON.stringify(record), /private summary|secret output/)
})

test("observations omit usage and cost mismatch only when auxiliary usage fully explains delta with zero residual", () => {
  const assistant = { ...message(), cost: 0.25 }
  const auxiliary = { ...message("msg_compaction"), type: "compaction", status: "succeeded", reason: "context", tokens: tokens(10), cost: 0.5 }
  const nativeTokens = { ...tokens(20), output: 4, reasoning: 6, cache: { read: 10, write: 0 } }
  const record = summarizeSession({
    info: { ...info(), tokens: nativeTokens, cost: 0.75 },
    messages: [assistant, auxiliary]
  }, "2.6.6")

  assert.equal(record.accounting.auxiliarySum.tokens.input, 10)
  assert.equal(record.accounting.auxiliarySum.cost, 0.5)
  assert.deepEqual(record.accounting.delta.tokens, {
    input: 10, output: 2, reasoning: 3, cacheRead: 5, cacheWrite: 0
  })
  assert.deepEqual(record.accounting.residual.tokens, {
    input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0
  })
  assert.equal(record.accounting.delta.cost, 0.5)
  assert.equal(record.accounting.residual.cost, 0)
  assert.ok(!record.gaps.includes("session-message-usage-mismatch"))
  assert.ok(!record.gaps.includes("session-message-cost-mismatch"))
  assert.ok(!record.gaps.includes("unallocated-native-usage"))

  const tolerance = summarizeSession({
    info: { ...info(), tokens: nativeTokens, cost: 0.75 + 5e-11 },
    messages: [assistant, auxiliary]
  }, "2.6.6")
  assert.ok(Math.abs(tolerance.accounting.delta.cost - 0.5) > 0)
  assert.ok(Math.abs(tolerance.accounting.residual.cost) <= 1e-10)
  assert.ok(!tolerance.gaps.includes("session-message-cost-mismatch"))
  assert.ok(!tolerance.gaps.includes("unallocated-native-usage"))

  const unknown = summarizeSession({
    info: { ...info(), tokens: nativeTokens, cost: 0.75 },
    messages: [assistant, { ...auxiliary, tokens: undefined, cost: undefined }]
  }, "2.6.6")
  assert.equal(unknown.accounting.delta.tokens.input, 10)
  assert.equal(unknown.accounting.residual.tokens, null)
  assert.equal(unknown.accounting.delta.cost, 0.5)
  assert.equal(unknown.accounting.residual.cost, null)
  assert.ok(unknown.gaps.includes("auxiliary-usage-missing"))
  assert.ok(unknown.gaps.includes("session-message-usage-mismatch"))
  assert.ok(unknown.gaps.includes("session-message-cost-mismatch"))

  const real = summarizeSession({
    info: { ...info(), tokens: nativeTokens, cost: 1 },
    messages: [assistant, auxiliary]
  }, "2.6.6")
  assert.equal(real.accounting.delta.cost, 0.75)
  assert.equal(real.accounting.residual.cost, 0.25)
  assert.ok(real.gaps.includes("session-message-cost-mismatch"))
  assert.ok(real.gaps.includes("unallocated-native-usage"))
})

test("observations retain known usage when failed answers have no counters", () => {
  const failed = [1, 2, 3].map((n) => ({
    ...message(`msg_failed_${n}`),
    tokens: undefined,
    cost: undefined,
    finish: "error",
    error: { name: "ProviderError" }
  }))
  const record = summarizeSession({
    info: info(),
    messages: [message(), ...failed]
  }, "2.3.0")

  assert.equal(record.accounting.messageSum.tokens.input, 10)
  assert.equal(record.accounting.messageSum.cost, 0)
  assert.deepEqual(record.accounting.messageSum.missingTokens, failed.map((step) => step.id))
  assert.deepEqual(record.accounting.messageSum.missingCost, failed.map((step) => step.id))
  assert.equal(record.accounting.delta.tokens, null)
  assert.equal(record.accounting.delta.cost, null)
  assert.ok(record.gaps.includes("message-usage-missing"))
  assert.ok(!record.gaps.includes("session-message-usage-mismatch"))
})

test("collector preserves verified pages until an unseen message requires another full pass", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-observations-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const recordPath = path.join(observationDirectory("/project", state), "sessions", "ses_root.json")
  let visible = [message("msg_1"), message("msg_2")]
  const api = {
    version: "2.3.0",
    messageCoverage: "complete-pages",
    get: async () => info(),
    messages: async () => ({ data: visible, cursor: {} }),
    children: async () => ({ data: [], cursor: {} })
  }
  const readRecord = async () => JSON.parse(await fs.readFile(recordPath, "utf8"))

  await collectObservations(api, "ses_root", { stateDirectory: state })
  visible = [message("msg_2")]
  api.messageCoverage = "active-context"
  await collectObservations(api, "ses_root", { stateDirectory: state })
  assert.equal((await readRecord()).messageCoverage, "complete-pages")
  assert.deepEqual((await readRecord()).sequence.map((step) => step.id), ["msg_1", "msg_2"])

  visible = [message("msg_3")]
  await collectObservations(api, "ses_root", { stateDirectory: state })
  assert.equal((await readRecord()).messageCoverage, "active-context")
  assert.deepEqual((await readRecord()).sequence.map((step) => step.id), ["msg_1", "msg_2", "msg_3"])

  visible = [message("msg_2"), message("msg_3")]
  api.messageCoverage = "complete-pages"
  await collectObservations(api, "ses_root", { stateDirectory: state })
  assert.equal((await readRecord()).messageCoverage, "complete-pages")
  assert.deepEqual((await readRecord()).sequence.map((step) => step.id), ["msg_2", "msg_3"])
})

test("a delayed parent collection cannot overwrite a newer child observation", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-observations-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const child = "ses_child"
  const captured = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const api = {
    version: "2.4.4",
    messageCoverage: "active-context",
    get: async (id) => info(id),
    messages: async (id) => ({ data: [message(id === child ? "msg_old" : "msg_root")], cursor: {} }),
    children: async (id) => ({ data: id === child ? [] : [{ id: child, parentID: id }], cursor: {} }),
    prices: async () => [],
    task: async (id) => {
      if (id === child) {
        captured.resolve()
        await resume.promise
      }
      return null
    }
  }
  const older = collectObservations(api, "ses_root", { stateDirectory: state })

  await captured.promise
  await collectObservations({
    ...api,
    task: undefined,
    messages: async () => ({ data: [message("msg_old"), message("msg_new")], cursor: {} })
  }, child, { stateDirectory: state })
  resume.resolve()
  await older

  const recordPath = path.join(observationDirectory("/project", state), "sessions", `${child}.json`)
  const record = JSON.parse(await fs.readFile(recordPath, "utf8"))
  assert.deepEqual(record.sequence.map(step => step.id), ["msg_old", "msg_new"])
})

test("overlapping active snapshots merge messages, prices and handoffs at save time", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-observations-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const root = "ses_root"
  const olderStep = message("msg_old")
  const newerStep = { ...message("msg_new"), model: { ...olderStep.model, id: "deepseek-v4-flash" } }
  const start = (step, targetID) => {
    const captured = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const collection = collectObservations({
      version: "2.4.4",
      messageCoverage: "active-context",
      get: async (id) => info(id),
      messages: async (id) => ({ data: id === root ? [step] : [], cursor: {} }),
      children: async () => ({ data: [], cursor: {} }),
      prices: async () => [olderStep.model, newerStep.model],
      handoff: async (id) => id === root ? { targetID } : null,
      task: async (id) => {
        if (id === root) {
          captured.resolve()
          await resume.promise
        }
        return null
      }
    }, root, { stateDirectory: state })
    return { captured: captured.promise, resume: resume.resolve, collection }
  }
  const older = start(olderStep, "ses_first")
  await older.captured
  const newer = start(newerStep, "ses_second")
  await newer.captured

  older.resume()
  await older.collection
  newer.resume()
  await newer.collection

  const file = path.join(observationDirectory("/project", state), "sessions", `${root}.json`)
  const record = JSON.parse(await fs.readFile(file, "utf8"))
  assert.deepEqual(record.sequence.map(step => step.id), ["msg_old", "msg_new"])
  assert.deepEqual(record.priceSnapshot.models.map(model => model.id), [olderStep.model.id, newerStep.model.id])
  assert.deepEqual(record.handoff.targetIDs, ["ses_first", "ses_second"])
})

test("a cancelled collection writes no late session record", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-observations-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const recordPath = path.join(observationDirectory("/project", state), "sessions", "ses_root.json")
  let expired = false
  const api = {
    version: "2.3.0",
    messageCoverage: "complete-pages",
    get: async () => {
      expired = true
      return info()
    },
    messages: async () => ({ data: [message()], cursor: {} }),
    children: async () => ({ data: [], cursor: {} })
  }

  const files = await collectObservations(api, "ses_root", {
    stateDirectory: state,
    cancelled: () => expired
  })

  assert.deepEqual(files, [], "a timeout that expired mid-collection reports no saved file")
  await assert.rejects(fs.readFile(recordPath), /ENOENT/, "the timed-out collection leaves no record behind")
})

test("a collection that expires during the final write leaves no late session record", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-observations-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const recordPath = path.join(observationDirectory("/project", state), "sessions", "ses_root.json")
  let checks = 0
  const api = {
    version: "2.3.0",
    messageCoverage: "complete-pages",
    get: async () => info(),
    messages: async () => ({ data: [message()], cursor: {} }),
    children: async () => ({ data: [], cursor: {} })
  }

  const files = await collectObservations(api, "ses_root", {
    stateDirectory: state,
    cancelled: () => ++checks >= 4
  })

  assert.deepEqual(files, [], "an expiry during the final write reports no saved file")
  await assert.rejects(fs.readFile(recordPath), /ENOENT/, "the expired final write leaves no record behind")
})

test("native observation requests shrink malformed pages without swallowing command errors", async () => {
  const run = async (command, args) => {
    const limit = args.find(value => value.startsWith("limit="))
    return { stdout: limit === "limit=1" ? '{"data":[{"id":"last"}],"cursor":{}}' : '{"data":[' }
  }

  const page = await requestObservation(run, "session.message.list", { sessionID: "ses_root", limit: 100, cursor: "previous" })
  assert.equal(page.data[0].id, "last")
  assert.deepEqual(page.cursor, {})
  await assert.rejects(requestObservation(async () => { throw new Error("permission denied") }, "session.message.list", { limit: 100 }), /permission denied/)
  await assert.rejects(requestObservation(async () => ({ stdout: "{" }), "session.message.list", { limit: 1 }), SyntaxError)
})

test("collector paginates children and messages, upserts private records and preserves assessment", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-observations-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const api = {
    version: "2.2.5",
    get: async (id) => ({ ...info(id), ...(id === "ses_child" ? { parentID: "ses_root" } : {}) }),
    messages: async (id, cursor) => cursor
      ? { data: [{ id: `${id}_switch`, type: "model-switched", time: { created: 6 }, model: { providerID: "deepseek", id: "deepseek-flash" } }], cursor: {} }
      : { data: [message(`${id}_msg`)], cursor: { next: "page2" } },
    children: async (id, cursor) => id !== "ses_root" || cursor
      ? { data: [], cursor: {} }
      : { data: [{ ...info("ses_child"), parentID: "ses_root" }], cursor: { next: "page2" } }
  }

  const paths = await collectObservations(api, "ses_root", { stateDirectory: state })
  assert.equal(paths.length, 2)
  const rootPath = path.join(observationDirectory("/project", state), "sessions", "ses_root.json")
  const record = JSON.parse(await fs.readFile(rootPath, "utf8"))
  assert.equal(record.messageCoverage, "complete-pages")
  assert.deepEqual(record.delegation.childIDs, ["ses_child"])
  assert.equal(record.delegation.childrenComplete, true)
  assert.equal(record.sequence.length, 2)
  assert.equal(record.accounting.familyTotal, null)
  record.assessment.accepted = true
  record.handoff = { targetID: "ses_next", targetIDs: ["ses_next"], submitted: true }
  await fs.writeFile(rootPath, JSON.stringify(record))
  const refreshed = await collectObservations(api, "ses_root", { stateDirectory: state })
  assert.equal(refreshed.length, 3)
  assert.ok(refreshed.some(file => file.endsWith("ses_next.json")))
  assert.equal(JSON.parse(await fs.readFile(rootPath)).handoff.targetID, "ses_next")
  assert.equal(JSON.parse(await fs.readFile(rootPath)).assessment.accepted, true)
  assert.equal((await fs.stat(rootPath)).mode & 0o777, 0o600)
  assert.equal((await fs.stat(path.dirname(rootPath))).mode & 0o777, 0o700)
  api.handoff = async id => id === "ses_root" ? { targetID: "ses_latest", targetIDs: ["ses_latest"], submitted: true } : null

  await collectObservations(api, "ses_root", { stateDirectory: state })

  const bounded = JSON.parse(await fs.readFile(rootPath))
  assert.deepEqual(bounded.handoff.targetIDs, ["ses_next", "ses_latest"])
  assert.equal(bounded.handoff.targetID, "ses_latest")
})

test("collector links the task-context id to records and requests", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-observations-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const api = {
    version: "2.2.6",
    task: async (id) => (id === "ses_root" ? "task-hash" : null),
    get: async () => info(),
    messages: async () => ({ data: [message()], cursor: {} }),
    children: async () => ({ data: [], cursor: {} })
  }

  const [file] = await collectObservations(api, "ses_root", { stateDirectory: state })
  const record = JSON.parse(await fs.readFile(file))
  assert.equal(record.taskId, "task-hash")
  assert.equal(record.sequence[0].request.taskId, "task-hash")

  api.task = async () => { throw new Error("unavailable") }
  await collectObservations(api, "ses_root", { stateDirectory: state })
  const fallback = JSON.parse(await fs.readFile(file))
  assert.equal(fallback.taskId, null)
  assert.equal(fallback.sequence[0].request.taskId, null)
})

test("collector does not certify missing children or cyclic pagination", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-observations-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  const api = {
    version: "2.2.5",
    get: async () => info(),
    messages: async () => ({ data: [message()], cursor: {} }),
    children: async () => { throw new Error("unavailable") }
  }
  const [file] = await collectObservations(api, "ses_root", { stateDirectory: state })
  const record = JSON.parse(await fs.readFile(file))
  assert.equal(record.delegation.childrenComplete, false)
  assert.ok(record.gaps.includes("children-unavailable"))
  api.messages = async () => ({ data: [], cursor: { next: "repeated" } })
  await assert.rejects(collectObservations(api, "ses_root", { stateDirectory: state }), /pagination/)
})

test("context snapshots preserve earlier steps across compaction and full pages replace stale history", async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "harness-observations-"))
  t.after(() => fs.rm(state, { recursive: true, force: true }))
  let messages = [message()]
  const api = {
    version: "2.2.5", messageCoverage: "active-context",
    get: async () => info(),
    messages: async () => ({ data: messages, cursor: {} }),
    children: async () => ({ data: [], cursor: {} }),
    prices: async () => [{ providerID: "deepseek", id: "deepseek-v4-pro", cost: [{ input: 1, output: 2 }], settings: { apiKey: "private-key" } }]
  }
  const [file] = await collectObservations(api, "ses_root", { stateDirectory: state })
  messages = [message("msg_2")]
  await collectObservations(api, "ses_root", { stateDirectory: state })
  let record = JSON.parse(await fs.readFile(file))
  assert.deepEqual(record.sequence.map((step) => step.id), ["msg_1", "msg_2"])
  assert.equal(record.accounting.messageSum.tokens.input, 20)
  assert.equal(record.priceSnapshot.validatedForBilling, true)
  assert.equal(record.priceSnapshot.models[0].cost[0].output, 2)
  assert.doesNotMatch(JSON.stringify(record), /private-key/)
  assert.ok(record.gaps.includes("context-snapshots-need-full-history-check"))
  delete api.messageCoverage
  await collectObservations(api, "ses_root", { stateDirectory: state })
  record = JSON.parse(await fs.readFile(file))
  assert.deepEqual(record.sequence.map((step) => step.id), ["msg_2"])
  assert.equal(record.messageCoverage, "complete-pages")
})

test("observations accept a new OpenCode version when its reported schema is valid", () => {
  const record = summarizeSession(
    { info: info(), messages: [message()] },
    "2.4.0"
  )
  assert.equal(record.clientVersion, "2.4.0")
  assert.equal(record.sequence.length, 1)
  assert.throws(
    () =>
      summarizeSession(
        { info: { ...info(), location: {} }, messages: [message()] },
        "2.4.0"
      ),
    /Unsupported OpenCode session schema/
  )
})

test("request records carry every required usage field without leaking content", () => {
  const messageWithRequest = {
    ...message(),
    native: { responseId: "resp_abc" },
    model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" },
    cost: 0.3,
    tokens: { input: 1000000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  }
  const record = summarizeSession(
    { info: info(), messages: [messageWithRequest], taskId: "task-hash" },
    "2.2.6"
  )
  const request = record.sequence[0].request
  const time = new Date(message().time.created).toISOString()

  assert.equal(record.schemaVersion, 2)
  assert.equal(record.clientVersion, "2.2.6")
  assert.equal(record.taskId, "task-hash")
  assert.deepEqual(Object.keys(request).sort(), [
    "cacheMissTokens",
    "cacheReadTokens",
    "compactionEvent",
    "costUSD",
    "durationMs",
    "inputTokens",
    "model",
    "outputTokens",
    "pricingWindow",
    "pricingWindowClockAgrees",
    "pricingWindowSource",
    "reasoningTokens",
    "reasoningVariant",
    "requestId",
    "requestType",
    "sessionId",
    "taskId",
    "timestamp",
    "toolCalls"
  ])
  assert.equal(request.requestId, "resp_abc")
  assert.equal(request.sessionId, "ses_root")
  assert.equal(request.taskId, "task-hash")
  assert.equal(request.model, "deepseek/deepseek-flash")
  assert.equal(request.reasoningVariant, "high")
  assert.equal(request.inputTokens, 1000000)
  assert.equal(request.cacheMissTokens, 1000000)
  assert.equal(request.cacheReadTokens, 0)
  assert.equal(request.outputTokens, 0)
  assert.equal(request.reasoningTokens, 0)
  assert.equal(request.costUSD, 0.3)
  assert.equal(request.requestType, "assistant")
  assert.equal(request.toolCalls, 1)
  assert.equal(request.durationMs, 3)
  assert.equal(request.compactionEvent, false)
  assert.equal(request.timestamp, time)
  assert.doesNotMatch(JSON.stringify(record), /private reasoning|secret output|private.txt/)
})

test("pricing window follows the billing clock and flags a native estimate that disagrees", () => {
  const saturday = Date.parse("2026-11-07T12:00:00Z")
  const messageWithMismatch = {
    ...message(),
    time: { created: saturday, completed: saturday + 3 },
    model: { providerID: "deepseek", id: "deepseek-flash" },
    cost: 0.3,
    tokens: { input: 1000000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  }
  const record = summarizeSession({ info: info(), messages: [messageWithMismatch] }, "2.2.6")
  const request = record.sequence[0].request

  assert.equal(request.pricingWindow, "offPeak")
  assert.equal(request.pricingWindowSource, "native-cost")
  assert.equal(request.pricingWindowClockAgrees, false)
  assert.ok(!record.gaps.includes("pricing-window-mismatch"))
})

test("peak clock wins over a native estimate priced from the off-peak column", () => {
  const peakHour = Date.parse("2026-11-10T02:00:00Z")
  const messageWithOffPeakEstimate = {
    ...message(),
    time: { created: peakHour, completed: peakHour + 3 },
    model: { providerID: "deepseek", id: "deepseek-flash" },
    cost: 0.15,
    tokens: { input: 1000000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  }
  const record = summarizeSession({ info: info(), messages: [messageWithOffPeakEstimate] }, "2.2.6")
  const request = record.sequence[0].request

  assert.equal(request.pricingWindow, "peak")
  assert.equal(request.pricingWindowSource, "native-cost")
  assert.equal(request.pricingWindowClockAgrees, false)
})

test("an unclassifiable native estimate leaves the clock window without claiming agreement", () => {
  const peakHour = Date.parse("2026-11-10T02:00:00Z")
  const messageWithUnknownCost = {
    ...message(),
    time: { created: peakHour, completed: peakHour + 3 },
    model: { providerID: "deepseek", id: "deepseek-flash" },
    cost: 0.2,
    tokens: { input: 1000000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  }
  const record = summarizeSession({ info: info(), messages: [messageWithUnknownCost] }, "2.2.6")
  const request = record.sequence[0].request

  assert.equal(request.pricingWindow, "peak")
  assert.equal(request.pricingWindowSource, "clock")
  assert.equal(request.pricingWindowClockAgrees, null)
})

test("compaction steps expose an explicit compaction event", () => {
  const auxiliary = { ...message("msg_compaction"), type: "compaction", status: "succeeded", reason: "context" }
  const record = summarizeSession({ info: info(), messages: [auxiliary] }, "2.2.6")
  const request = record.sequence[0].request

  assert.equal(request.requestType, "compaction")
  assert.equal(request.compactionEvent, true)
  assert.equal(request.toolCalls, 0)
})

test("subagent observations distinguish requested effort from observed variant", () => {
  const messages = ["high", "max", undefined].map((variant, index) => ({
    ...message(`msg_child_${index}`), agent: "explore-max",
    model: { providerID: "deepseek", id: "deepseek-flash", variant }
  }))
  const record = summarizeSession({ info: info("ses_child"), messages }, "2.4.0")
  assert.deepEqual(record.sequence.map(({ request }) => [request.requestedEffort, request.reasoningVariant, request.effortMatch]), [
    ["max", "high", false], ["max", "max", true], ["max", null, null]
  ])
})
