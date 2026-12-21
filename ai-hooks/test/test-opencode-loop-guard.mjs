import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { contextPolicy } from "../bin/context-policy.mjs"
import { registerLoopGuard } from "../../opencode/loop-guard.mjs"
import { createPlan, planKey } from "../../opencode/plan-store.mjs"
import { registerContextCache } from "../../opencode/evidence-cache.mjs"
import { executeResearchEvidence, isUnchangedRead, nativeReadContinuation, readTexts, indexedReadActions, isIndexedResearchTool } from "../../opencode/read-results.mjs"

async function fixture(
  t,
  referenceText = [
    "Cached context: .opencode/context-cache/aa.json",
    "Cached ranges: source.mjs:2-3",
    "Resume the next unfinished step. Do not rebuild the plan."
  ].join("\n"),
  { outputDir } = {}
) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "harness-loop-guard-")
  )
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const sessionHooks = new Map()
  const toolHooks = new Map()
  const nativeTools = new Map()
  const references = []
  const stored = new Map()
  const context = {
    location: { directory },
    storage: {
      get: async (key) => stored.get(key),
      set: async (key, value) => stored.set(key, value)
    },
    session: { hook: async (name, hook) => sessionHooks.set(name, hook) },
    tool: {
      hook: async (name, hook) => toolHooks.set(name, hook),
      transform: async (handler) => handler({ add: (tool) => nativeTools.set(tool.name, tool) })
    }
  }
  const contextCache = {
    reference: async (sessionID) => {
      references.push({ sessionID })
      return referenceText
    }
  }
  const guard = await registerLoopGuard(
    context,
    contextCache,
    outputDir === undefined ? {} : { outputDir }
  )
  let callCount = 0
  const after = (
    tool,
    input,
    result = {},
    sessionID = "session",
    status = "completed",
    id = `call-${++callCount}`
  ) =>
    toolHooks.get("execute.after")({
      tool,
      sessionID,
      agent: "build",
      messageID: "message",
      id,
      input,
      status,
      ...(status === "completed" ? { result } : { error: result })
    })
  const notice = (result) =>
    Array.isArray(result.content)
      ? result.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
      : ""
  const contextHook = async (options = {}) => {
    const event = {
      sessionID: "session",
      agent: "build",
      system: [],
      messages: [],
      options: {},
      tools: {
        edit: {},
        write: {},
        read: {},
        grep: {},
        glob: {},
        skill: {},
        shell: {},
        execute: {}
      },
      ...options
    }
    await sessionHooks.get("context")(event)
    event.guidance = event.messages
      .filter((message) =>
        message.role === "user" &&
        (message.content?.[0]?.text?.startsWith("Harness research:") ||
          message.content?.[0]?.text?.startsWith("Harness retrieval:")))
      .map((message) => ({ type: "text", text: message.content[0].text }))
    return event
  }
  const before = (options = {}) =>
    toolHooks.get("execute.before")({
      sessionID: "session",
      agent: "build",
      tool: "read",
      input: { path: "a.mjs" },
      ...options
    })
  return {
    after,
    before,
    contextHook,
    guard,
    notice,
    sessionHooks,
    toolHooks,
    nativeTools,
    directory,
    context,
    references
  }
}

test("the guard adds a short review reminder once per turn after a successful source edit", async (t) => {
  const f = await fixture(t)
  const after = f.toolHooks.get("execute.after")
  const edit = { tool: "edit", input: { path: "src/source.mjs" }, agent: "build" }
  const cases = [
    { ...edit, tool: "read" },
    { ...edit, status: "error", error: { message: "edit failed" } },
    { ...edit, result: { isError: true } },
    { ...edit, input: { path: "docs/checks.md" } },
    { ...edit, input: { path: ".opencode/plans/workflow.md" } },
    { ...edit, agent: "ask" },
    { ...edit, agent: "plan" },
    { ...edit, agent: "harness-explore-high" },
    { ...edit, sessionID: undefined }
  ]
  const reminder = /review-pass\.md/

  await f.contextHook()
  for (const event of cases) {
    const result = { output: "tool result", ...event.result }
    await after({ sessionID: "session", status: "completed", ...event, result })
    assert.equal(result.output, "tool result", JSON.stringify(event))
    assert.doesNotMatch(f.notice(result), reminder)
  }

  const patch = { patchText: "*** Begin Patch\n*** Update File: docs/checks.md\n*** Add File: src/new.ts\n*** End Patch" }
  const first = { output: "patched" }
  await f.after("patch", patch, first)
  assert.match(first.output, /^patched\n\n.*review-pass\.md/)

  const second = { output: "edited again" }
  await f.after("edit", edit.input, second)
  assert.equal(second.output, "edited again")

  const otherSession = { content: [{ type: "text", text: "edited" }] }
  await f.after("edit", edit.input, otherSession, "other")
  assert.match(f.notice(otherSession), /^edited\n.*review-pass\.md/)

  f.guard.finishTurn("session")
  const nextTurn = {}
  await f.after("write", { path: "src/next.py" }, nextTurn)
  assert.match(f.notice(nextTurn), reminder)
})

test("TokenSave 7.19.1 unchanged responses contain no newly read source", () => {
  const file = "source.mjs"
  const digest = "a".repeat(64)
  const metrics = "\n\ntokensave_metrics: before=92 after=99 result=37 saved=0\n"
  const header = `file: ${file}\nmode: lines\ndigest: ${digest}\n`
  const responses = [
    `${header}unchanged: true\n`,
    `file: ${file}\nunchanged: true\nmode: lines\ndigest: ${digest}\ntoken_count: 23\n`,
    JSON.stringify({ unchanged: true, file, mode: "lines", mtime_ns: 100, digest, token_count: 23 }, null, 2)
  ]
  for (const response of responses) {
    const value = response + metrics
    assert.equal(isUnchangedRead({ type: "text", value }), true)
    assert.deepEqual(readTexts(value), [])
  }
  const source = `${header}\n1\tunchanged: true\n${metrics}`
  assert.equal(isUnchangedRead({ type: "text", value: source }), false)
  assert.deepEqual(readTexts(source), [source])
})

test("native research continuation marks an unannounced partial read incomplete", () => {
  const partial = {
    type: "text",
    value: "Read file source.txt, lines 1-10\n1: one\n2: two"
  }
  const range = nativeReadContinuation(partial, true)
  assert.equal(range?.next, 3)
  assert.equal(range?.end, 2)
  assert.deepEqual(range?.observed, ["one", "two"])

  const complete = {
    type: "text",
    value: "Read file source.txt, lines 1-2\n1: one\n2: two"
  }
  assert.equal(nativeReadContinuation(complete, true)?.next, undefined)
})

test("native research continuation preserves a partially visible line", () => {
  const result = {
    type: "content",
    value: [
      { type: "text", text: "Read file source.txt, lines 3-10\n3: complete\n4: partial\n[Output truncated. Continue reading with offset: 4]" },
      { type: "text", text: "Harness repeat guard: this exact read call already ran as tool call prior since the last file change. Reuse that result instead of repeating it." }
    ]
  }
  assert.equal(nativeReadContinuation(result)?.next, 4)
  result.value.splice(1, 0, {
    type: "text",
    text: "\n[full_result=/fixture/result.json; bytes=8000; read with harness_read_result(path, offset, bytes)]"
  })
  assert.equal(nativeReadContinuation(result)?.next, 4)
})

test("research guidance continues bounded MCP reads from the first unseen line", async (t) => {
  const f = await fixture(t)
  fs.writeFileSync(path.join(f.directory, "source.mjs"), "\n\ncomplete\npartial line\n")
  const prefix = `file: source.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\ntoken_count: 4\n\n     3\tcomplete\n     4\tpartial`
  const marker = "\n[full_result=/fixture/result.json; bytes=8000; read with harness_read_result(path, offset, bytes)]"
  const setup = Array.from({ length: 7 }, (_, index) => ({
    type: "tool-result", name: "grep", id: `grep-${index}`, result: { type: "text", value: "Relevant hit" }
  }))
  const cases = [
    ["tokensave_tokensave_read", { type: "content", value: [{ type: "text", text: prefix + marker }] }],
    ["execute", { type: "text", value: prefix + marker.replace("harness_read_result", "harness_read_artifact") }]
  ]
  for (const [name, result] of cases) {
    const { guidance: system } = await f.contextHook({
      messages: [
        { role: "user", content: "Research the source." },
        { role: "tool", content: setup },
        { role: "assistant", content: [{ type: "tool-call", name, id: "bounded" }] },
        { role: "tool", content: [{ type: "tool-result", name, id: "bounded", result }] }
      ]
    })
    assert.match(system[0]?.text ?? "", /Indexed evidence.*continue the same graph\/range at line 4/, name)
  }
})

test("research guidance does not claim coverage when the first MCP line is partial", async (t) => {
  const f = await fixture(t)
  fs.writeFileSync(path.join(f.directory, "source.mjs"), "\n\npartial line\n")
  const output = `file: source.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n     3\tpartial\n[full_result=/fixture/result.json; bytes=8000; read with harness_read_result(path, offset, bytes)]`
  const { guidance: system } = await f.contextHook({
    messages: [
      { role: "user", content: "Research the source." },
      { role: "tool", content: Array.from({ length: 8 }, (_, index) => ({
        type: "tool-result", name: "tokensave_tokensave_read", id: `read-${index}`,
        result: { type: "text", value: output }
      })) }
    ]
  })
  assert.match(system[0]?.text ?? "", /Indexed evidence.*continue the same graph\/range at line 3.*full_result/)
  assert.doesNotMatch(system[0].text, /already shows/)
})

test("research guidance joins verified ranges and keeps changed lines unresolved", async (t) => {
  const f = await fixture(t)
  const file = path.join(f.directory, "source.txt")
  const toolResult = (id, value) => ({ type: "tool-result", name: "read", id, result: { type: "text", value } })
  const read = (id, value) => [
    { role: "assistant", content: [{ type: "tool-call", name: "read", id }] },
    { role: "tool", content: [toolResult(id, value)] }
  ]
  const messages = [
    { role: "user", content: "Research the source." },
    { role: "tool", content: Array.from({ length: 5 }, (_, index) => toolResult(`notes-${index}`, `Note ${index}`)) },
    ...read("farther", "Read file source.txt, lines 3-4\n3: third\n4: fourth"),
    ...read("nearer", `Read file ${file}, lines 2-3\n2: second\n3: third`),
    ...read("bounded", `Read file ${file}, lines 1-10\n1: first\n2: second\n3: par\n[Output truncated. Continue reading with offset: 3]`)
  ]
  fs.writeFileSync(file, "first\nsecond\nthird\nfourth\n")
  const current = await f.contextHook({ messages })
  assert.match(current.guidance[0]?.text ?? "", /nearer.*farther.*continue at line 5/)

  const parallel = await f.contextHook({
    messages: [
      ...messages.slice(0, 4),
      { role: "tool", content: [...messages[5].content, ...messages[7].content] }
    ]
  })
  assert.match(parallel.guidance[0]?.text ?? "", /nearer.*farther.*continue at line 5/)

  fs.writeFileSync(file, "first\nsecond\nchanged\nfourth\n")
  const changed = await f.contextHook({ messages })
  assert.match(changed.guidance[0]?.text ?? "", /continue at line 3/)
  assert.doesNotMatch(changed.guidance[0].text, /also shows/)

  fs.renameSync(file, path.join(f.directory, "renamed.txt"))
  const missing = await f.contextHook({ messages })
  assert.match(missing.guidance[0]?.text ?? "", /verify the current source/)
  assert.doesNotMatch(missing.guidance[0].text, /already shows|continue at line/)
})

test("Explore receives a non-blocking alternative after a denied or unavailable tool", async (t) => {
  const f = await fixture(t)
  const messages = (error, name = "execute") => [
    { role: "user", content: "Trace the affected consumers." },
    { role: "assistant", content: [{ type: "tool-call", name, id: "probe" }] },
    { role: "tool", content: [{
      type: "tool-result",
      name,
      id: "probe",
      result: typeof error === "string" ? { type: "error-text", value: error } : error
    }] }
  ]
  const nonInteractiveDenial = "This non-interactive run cannot ask the user for permission, so the request was rejected. Continue without this action."
  const deniedRead = await f.contextHook({ agent: "explore", messages: messages(nonInteractiveDenial, "read") })
  assert.match(deniedRead.guidance[0]?.text ?? "", /ask the coordinator for the missing authorized evidence/)

  for (const agent of ["explore", "explore-high", "explore-max", "harness-explore-high"]) {
    for (const error of ["Permission denied", nonInteractiveDenial, "Unknown tool 'tokensave.tokensave_callers'"]) {
      const event = await f.contextHook({ agent, messages: messages(error) })
      assert.match(event.guidance[0]?.text ?? "", /Do not retry the same route/)
      assert.match(event.guidance[0]?.text ?? "", /Continue the assigned task/)
      assert.ok(event.tools.read)
      assert.ok(event.tools.execute)
    }
  }
  const direct = await f.contextHook({ agent: "explore", messages: messages("Unknown tool", "tokensave_tokensave_call_chain") })
  assert.match(direct.guidance[0]?.text ?? "", /Do not retry the same route/)
  for (const [tool, error] of [
    ["tokensave_tokensave_status", 'MCP server "tokensave" lost its connection: write EPIPE. It reconnects on the next call; try again shortly.'],
    ["ragsave_rag_status", 'MCP server "ragsave" lost its connection: MCP backend exited (1). It reconnects on the next call; try again shortly.'],
    ["tokensave_tokensave_status", {
      type: "error",
      value: {
        error: {
          type: "tool.execution",
          message: 'MCP tool "tokensave_status" on server "tokensave" failed: MCP backend exited (1)'
        },
        content: []
      }
    }]
  ]) {
    const disconnected = await f.contextHook({ agent: "explore", messages: messages(error, tool) })
    assert.match(disconnected.guidance[0]?.text ?? "", /Do not retry the same route/)
    assert.ok(disconnected.tools.read)
  }
  assert.deepEqual((await f.contextHook({ agent: "explore", messages: messages("Invalid arguments") })).guidance, [])
  assert.deepEqual((await f.contextHook({ agent: "build", messages: messages("Permission denied") })).guidance, [])
})

test("research guidance skips empty results and preserves a worker's next action", async (t) => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate and fix the issue." }]
  const addRead = (id, result) => messages.push(
    { role: "assistant", content: [{ type: "tool-call", name: "read", id }] },
    { role: "tool", content: [{ type: "tool-result", name: "read", id, result }] }
  )
  for (let index = 1; index < contextPolicy.opencode.researchActionAfter; index++)
    addRead(`read-${index}`, { type: "text", value: `Observed line ${index}` })
  addRead("empty-read", { type: "text", value: "  " })
  addRead("failed-read", { type: "error-text", value: "File not found" })
  messages.push(
    { role: "assistant", content: [{ type: "tool-call", name: "tokensave_tokensave_read", id: "stub" }] },
    { role: "tool", content: [{
      type: "tool-result", name: "tokensave_tokensave_read", id: "stub",
      result: { type: "text", value: `file: source.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\nunchanged: true` }
    }] }
  )
  const project = () => f.contextHook({ agent: "general", messages })

  assert.deepEqual((await project()).guidance, [])
  addRead("confirmed-read", { type: "text", value: "Confirmed calling code" })
  const { guidance: system } = await project()
  assert.equal(system.length, 1)
  assert.match(system[0].text, /confirmed-read.*next authorized action/)
  addRead("necessary-read", { type: "text", value: "Additional evidence" })
  assert.match((await project()).guidance[0].text, /research rounds? remaining/)
})

test("focused execute ignores lookup syntax while action still limits repeated recovery", async (t) => {
  const f = await fixture(t)
  const readRound = (id) => [
    { role: "assistant", content: [{ type: "tool-call", name: "read", id }] },
    { role: "tool", content: [{ type: "tool-result", name: "read", id, result: { type: "text", value: `Observed ${id}` } }] }
  ]
  const messages = [
    { role: "user", content: "Trace finishCompaction." },
    ...readRound("focused-1"),
    ...readRound("focused-2")
  ]
  const focused = await f.contextHook({ agent: "explore-high", messages })
  assert.ok(focused.tools.execute)
  const call = (code) => f.before({
    tool: "execute",
    agent: "explore-high",
    sessionID: "session",
    input: { code }
  })
  const callersCall = 'tools.tokensave.tokensave_callers({symbol:"finishCompaction", limit:3})'
  const impactCall = 'tools.tokensave.tokensave_impact({symbol:"finishCompaction", limit:3, max_depth:1})'
  await assert.doesNotReject(call(`return await ${callersCall}`))
  await assert.doesNotReject(call(`return await ${impactCall}`))
  await assert.doesNotReject(call(`return await Promise.all([${callersCall}, ${impactCall}])`))

  for (const code of [
    `return await Promise.all([${callersCall}, tools.tokensave.tokensave_search({query:"finishCompaction"})])`,
    'return await tools.tokensave.tokensave_search({query:"finishCompaction"})',
    'return await tools.tokensave.tokensave_callers({symbol:"finishCompaction", limit:4})',
    'return await tools.tokensave.tokensave_impact({symbol:"finishCompaction", limit:3, max_depth:2})',
    'return await tools.tokensave.tokensave_callers({symbol:"finishCompaction"})',
    'return await tools.tokensave.tokensave_callers({symbols:["finishCompaction"], limit:3})',
    'return await tools.tokensave.tokensave_callers({symbol:"finishCompaction", symbols:["other"], limit:3})',
    'return await tools.tokensave.tokensave_callers({symbol:"finishCompaction", limit:3, limit:100})',
    'return await tools.tokensave.tokensave_callers({symbol:"finishCompaction", opts:{limit:3}})',
    'return await tools.tokensave.tokensave_callers({symbol:"finishCompaction", note:",limit:3"})',
    'return await tools.tokensave.tokensave_callers({...{symbol:"finishCompaction", limit:3}})',
    'return await tools.tokensave.tokensave_callers({...opts, symbol:"finishCompaction", limit:3})',
    'return await tools.tokensave.tokensave_impact({symbol:"finishCompaction", limit:3, max_depth:depth})'
  ]) await assert.doesNotReject(call(code))
  await assert.doesNotReject(call(
    'return await tools.tokensave.tokensave_callers({symbol:"finishCompaction", limit:100, limit:3})'
  ))

  const action = await fixture(t)
  const actionMessages = [{ role: "user", content: "Trace finishCompaction." }]
  for (let index = 1; index <= contextPolicy.opencode.researchStopAfter; index++)
    actionMessages.push(...readRound(`action-${index}`))
  await action.contextHook({ agent: "explore-high", messages: actionMessages })
  const actionCall = () => action.before({
    tool: "execute",
    agent: "explore-high",
    sessionID: "session",
    input: { code: `return await ${callersCall}` }
  })
  await assert.doesNotReject(actionCall())
  await assert.rejects(actionCall(), /Harness research/)
})

test("loop guard ignores duplicate and stale terminal events for a new compaction", async (t) => {
  const f = await fixture(t)
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  assert.equal(
    f.guard.finishCompaction("session", true, {
      id: "old-end",
      created: 10,
      durable: { aggregateID: "session:source", seq: 1 }
    }),
    true
  )
  const resumed = await f.contextHook()
  assert.match(JSON.stringify(resumed.messages), /Harness resume after compaction/)

  f.guard.startCompaction("session", {
    id: "new-start",
    created: 20,
    durable: { aggregateID: "session:source", seq: 2 }
  })
  for (const event of [
    { id: "old-end", created: 10, durable: { aggregateID: "session:source", seq: 1 } },
    { id: "stale-end", created: 15, durable: { aggregateID: "session:source", seq: 1 } }
  ])
    assert.equal(f.guard.finishCompaction("session", true, event), false)
  const during = await f.contextHook()
  assert.doesNotMatch(JSON.stringify(during.messages), /Harness resume after compaction/)

  assert.equal(
    f.guard.finishCompaction("session", false, {
      id: "new-end",
      created: 30,
      durable: { aggregateID: "session:source", seq: 3 }
    }),
    true
  )
  const after = await f.contextHook()
  assert.doesNotMatch(JSON.stringify(after.messages), /Harness resume after compaction/)
  assert.equal(f.guard.finishCompaction("session", true, { id: "old-end" }), false)
})

test("loop guard does not create state for foreign compaction events or revive finished ones", async (t) => {
  const f = await fixture(t)
  assert.equal(
    f.guard.startCompaction("foreign", {
      id: "foreign-start",
      created: 10,
      durable: { aggregateID: "session:foreign", seq: 1 }
    }),
    false
  )
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  const meta = (id, seq) => ({
    id,
    created: 100 + seq,
    durable: { aggregateID: "session:source", seq }
  })
  assert.equal(f.guard.startCompaction("session", meta("start-2", 2)), true)
  assert.equal(f.guard.startCompaction("session", meta("start-1", 1)), false)
  assert.equal(f.guard.startCompaction("session", meta("start-3", 3)), true)
  assert.equal(f.guard.finishCompaction("session", true, meta("finish-2", 2)), false)
  assert.equal(f.guard.finishCompaction("session", true, meta("finish-4", 4)), true)
  assert.equal(f.guard.startCompaction("session", meta("stale-2", 2)), false)
  assert.equal(f.guard.finishCompaction("session", true, meta("revived-5", 5)), false)
})

test("focused repeated narrow execute lookups keep repeat guidance", async (t) => {
  const f = await fixture(t)
  const code = 'return await tools.tokensave.tokensave_callers({symbol:"finishCompaction", limit:3})'
  const messages = [
    { role: "user", content: "Trace finishCompaction." },
    { role: "assistant", content: [{ type: "tool-call", name: "read", id: "read-1" }] },
    { role: "tool", content: [{ type: "tool-result", name: "read", id: "read-1", result: { type: "text", value: "Observed one" } }] },
    { role: "assistant", content: [{ type: "tool-call", name: "read", id: "read-2" }] },
    { role: "tool", content: [{ type: "tool-result", name: "read", id: "read-2", result: { type: "text", value: "Observed two" } }] }
  ]
  for (const id of ["lookup-1", "lookup-2"]) messages.push(
    { role: "assistant", content: [{ type: "tool-call", name: "execute", id, input: { code } }] },
    { role: "tool", content: [{
      type: "tool-result",
      name: "execute",
      id,
      result: { type: "text", value: "finishCompaction callers unchanged" }
    }] }
  )
  const { guidance } = await f.contextHook({ agent: "explore-high", messages })
  assert.match(guidance[0]?.text ?? "", /Repeated approach|same complete evidence|repeated the failure/)
})

test("A1 unique reads do not trigger a budget in Build or review, including after a plan edit", async (t) => {
  const f = await fixture(t)
  const baseline = await f.contextHook()
  const unexpected = []

  for (const phase of ["review", "implementation"]) {
    if (phase === "implementation") {
      f.guard.finishTurn("session")
      const plan = await createPlan(f.context, {
        sessionID: "session",
        directory: f.directory,
        objective: "Verify cancellation",
        stage: "implementation"
      })
      fs.appendFileSync(plan.file, "\n- Check cancellation during a successful read.\n")
      await f.after("edit", { file: plan.file })
    }

    for (let count = 1; count <= 80; count++) {
      const file = `${phase}-${count}.mjs`
      const result = {}
      if (count % 2 === 0) await f.after("read", { file }, result)
      else
        await f.after(
          "execute",
          {
            code: `return await tools.tokensave.tokensave_read({ file: "${file}", mode: "lines", lines: "1-2" })`
          },
          result
        )
      const notice = f.notice(result)
      if (notice) unexpected.push(`${phase}, read ${count}: ${notice}`)
      if ([20, 40, 60, 64, 80].includes(count)) {
        const event = await f.contextHook()
        assert.deepEqual(event.tools, baseline.tools, `${phase}, read ${count}`)
        assert.deepEqual(
          event.guidance,
          baseline.guidance,
          `${phase}, read ${count}`
        )
      }
    }
  }

  assert.deepEqual(unexpected, [])
})

const observedCall = (messages, name, id, input, value, type = "text") => messages.push(
  { role: "assistant", content: [{ type: "tool-call", name, id, input }] },
  { role: "tool", content: [{ type: "tool-result", name, id, result: { type, value } }] }
)

test("one progress hint covers repeated checks, reads, skills and artifact ranges without altering results", async t => {
  const f = await fixture(t)
  for (const [name, input] of [
    ["shell", { command: "npm test" }],
    ["ragsave_rag_search", { query: "task checkpoint" }],
    ["read", { file: "a.mjs" }],
    ["skill", { id: "review" }],
    ["harness_read_artifact", { path: "/fixture/result.json", offset: 15097, bytes: 8000 }],
    ["tokensave_harness_read_result", { path: "/fixture/result.json", offset: 15097, bytes: 8000 }]
  ]) {
    const messages = [{ role: "user", content: "Investigate." }]
    observedCall(messages, name, "first", input, "Observed result")
    observedCall(messages, name, "second", input, "Observed result")
    const event = await f.contextHook({ messages })
    assert.equal(event.guidance.filter(part => part.text.startsWith("Harness research:")).length, 1, name)
    assert.match(event.guidance[0].text, /same complete evidence as first/, name)
    assert.equal(messages.at(-1).content[0].result.value, "Observed result")
    assert.ok(event.tools.execute)
  }
  const result = { content: "Observed result" }
  await f.after("read", { path: "a.mjs" }, result)
  await f.after("read", { path: "a.mjs" }, result)
  assert.equal(result.content, "Observed result")
})

test("a failed edit preserves evidence; a successful source edit resets the epoch", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Fix." }]
  const input = { file: "a.mjs" }
  observedCall(messages, "read", "first", input, "Original")
  observedCall(messages, "edit", "failed", input, "oldString not found", "error-text")
  observedCall(messages, "read", "second", input, "Original")
  assert.match((await f.contextHook({ messages })).guidance[0].text, /same complete evidence as first/)
  observedCall(messages, "edit", "changed", input, "Applied")
  observedCall(messages, "read", "third", input, "Original")
  assert.match((await f.contextHook({ messages })).guidance[0].text, /same complete evidence as first/)
})

test("worker profiles and aliases receive worker next-action wording", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate and fix." }]
  observedCall(messages, "grep", "g1", { pattern: "one" }, "One")
  observedCall(messages, "grep", "g2", { pattern: "two" }, "Two")
  for (const agent of ["general", "general-high", "general-max", "harness-general-high", "harness-general-max", "build"]) {
    const event = await f.contextHook({ agent, messages })
    assert.match(event.guidance[0]?.text ?? "", /implementation or delegation/, agent)
  }
  for (const agent of ["explore", "explore-high", "explore-max", "harness-explore-high", "harness-explore-max", "ask"]) {
    const event = await f.contextHook({ agent, messages })
    assert.match(event.guidance[0]?.text ?? "", /answer the supported read-only question/, agent)
    assert.doesNotMatch(event.guidance[0]?.text ?? "", /implementation or delegation/, agent)
  }
})

test("execute-wrapped source edits reset progress while managed plan edits do not", async (t) => {
  const f = await fixture(t)
  const stop = contextPolicy.opencode.researchStopAfter
  const messages = [{ role: "user", content: "Fix the source." }]
  for (let i = 1; i <= stop; i++)
    observedCall(messages, "grep", "g" + i, { pattern: `symbol${i}` }, `Finding ${i}`)
  const sourceEdit = { code: "return await tools.edit({ path: 'hud/component.tsx', oldString: 'a', newString: 'b' })" }
  observedCall(messages, "execute", "source-edit", sourceEdit, "Applied")
  const reset = await f.contextHook({ agent: "build", messages })
  assert.deepEqual(reset.guidance, [])
  assert.ok(reset.tools.grep)
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "grep", input: { pattern: "next" } })
  )
})

test("execute-wrapped managed plan edits do not count as implementation progress", async (t) => {
  const f = await fixture(t)
  const planFile = path.join(f.directory, ".opencode", "plans", "task-1.md")
  const edit = { path: planFile, oldString: "old", newString: "new" }
  const code = `return await tools.edit(${JSON.stringify(edit)})`
  const messages = [{ role: "user", content: "Investigate." }]
  observedCall(messages, "grep", "g1", { pattern: "one" }, "One")
  observedCall(messages, "grep", "g2", { pattern: "two" }, "Two")
  assert.match((await f.contextHook({ messages })).guidance[0].text, /2 research rounds/)
  observedCall(messages, "execute", "plan-edit", { code }, "Applied")
  observedCall(messages, "grep", "g3", { pattern: "three" }, "Three")
  assert.match((await f.contextHook({ messages })).guidance[0].text, /3 research rounds/)

  const repeats = [{ role: "user", content: "Investigate." }]
  observedCall(repeats, "grep", "r1", { pattern: "same" }, "Same")
  observedCall(repeats, "execute", "plan-edit-2", { code }, "Applied")
  observedCall(repeats, "grep", "r2", { pattern: "same" }, "Same")
  assert.match((await f.contextHook({ messages: repeats })).guidance[0].text, /same complete evidence as r1/)
})

test("different ranges, corrected arguments and changed results are not confirmed repeats", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Research." }]
  observedCall(messages, "read", "a", { path: "a.mjs", offset: 1 }, "Same text")
  observedCall(messages, "read", "b", { path: "a.mjs", offset: 3 }, "Same text")
  assert.doesNotMatch((await f.contextHook({ messages })).guidance[0].text, /same complete evidence/)
  observedCall(messages, "read", "c", { path: "a.mjs", offset: 1 }, "Changed text")
  assert.doesNotMatch((await f.contextHook({ messages })).guidance[0].text, /same complete evidence/)
  observedCall(messages, "read", "d", { path: "a.mjs", offset: 1 }, "Changed text")
  assert.match((await f.contextHook({ messages })).guidance[0].text, /same complete evidence as c/)
})

test("confirmed cross-tool source ranges count as repeats only in the same explicitly scoped checkout", async t => {
  const f = await fixture(t)
  const file = path.join(f.directory, "same.mjs")
  fs.writeFileSync(file, "const x = 1\n")
  const messages = [{ role: "user", content: "Research." }]
  observedCall(messages, "read", "native", { path: file }, `Read file ${file}, lines 1-1\n1: const x = 1`)
  const input = { file: "same.mjs", graph_root: f.directory, mode: "lines", lines: "1-1" }
  const indexed = `file: same.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n1\tconst x = 1`
  observedCall(messages, "tokensave_tokensave_read", "indexed", input, indexed)
  assert.match((await f.contextHook({ messages })).guidance[0].text, /same complete evidence as native/)
  const other = [messages[0], ...messages.slice(1, 3)]
  observedCall(other, "tokensave_tokensave_read", "foreign", { ...input, graph_root: "/other" }, indexed)
  assert.doesNotMatch((await f.contextHook({ messages: other })).guidance[0].text, /same complete evidence/)
})

test("execute-wrapped TokenSave reads match native evidence only in the same explicit checkout", async t => {
  const f = await fixture(t)
  const file = path.join(f.directory, "same.mjs")
  fs.writeFileSync(file, "const x = 1\n")
  const messages = [{ role: "user", content: "Research." }]
  observedCall(messages, "read", "native", { path: file }, `Read file ${file}, lines 1-1\n1: const x = 1`)
  const input = { file: "same.mjs", graph_root: f.directory, mode: "lines", lines: "1-1" }
  const indexed = `file: same.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n1\tconst x = 1`
  observedCall(messages, "execute", "wrapped", {
    code: `return await tools.tokensave.tokensave_read(${JSON.stringify(input)})`
  }, indexed)
  assert.match((await f.contextHook({ messages })).guidance[0].text, /same complete evidence as native/)

  const other = [messages[0], ...messages.slice(1, 3)]
  const foreignInput = { ...input, graph_root: "/other" }
  observedCall(other, "execute", "foreign", {
    code: `return await tools.tokensave.tokensave_read(${JSON.stringify(foreignInput)})`
  }, indexed)
  assert.doesNotMatch((await f.contextHook({ messages: other })).guidance[0].text, /same complete evidence/)

  const branched = [messages[0], ...messages.slice(1, 3)]
  const branchInput = { ...input, branch: "feature" }
  observedCall(branched, "execute", "branch", {
    code: `return await tools.tokensave.tokensave_read(${JSON.stringify(branchInput)})`
  }, indexed)
  assert.doesNotMatch((await f.contextHook({ messages: branched })).guidance[0].text, /same complete evidence/)
})

test("a repeated failed route triggers a change of approach, but corrected arguments are not repeats", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Read a file." }]
  observedCall(messages, "read", "bad", { path: "wrong" }, "File not found", "error-text")
  assert.deepEqual((await f.contextHook({ messages })).guidance, [])
  observedCall(messages, "read", "again", { path: "wrong" }, "File not found", "error-text")
  assert.match((await f.contextHook({ messages })).guidance[0].text, /repeated the failure from bad/)
  observedCall(messages, "read", "corrected", { path: "right" }, "Source")
  assert.deepEqual((await f.contextHook({ messages })).guidance, [])
})

test("large repeated tool results keep a bounded prefix and artifact without a second output reminder", async (t) => {
  const outputDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "harness-output-bounds-")
  )
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }))
  const f = await fixture(t, undefined, { outputDir })
  const input = { command: "cat big.log" }
  await f.after("shell", input, {}, "session", "completed", "call-log")

  const text = "output line\n".repeat(4000)
  const result = { output: text }
  await f.after("shell", input, result)
  const kept = result.content.map((part) => part.text).join("")
  assert.ok(Buffer.byteLength(kept) <= 20 * 1024 + 1024)
  assert.doesNotMatch(kept, /Harness repeat guard:/)
  const marker = /full_result=([^;]+); bytes=(\d+);/.exec(kept)
  assert.ok(marker, "the bounded result must name its artifact")
  assert.equal(Number(marker[2]), Buffer.byteLength(text))
  assert.equal(fs.statSync(marker[1]).mode & 0o777, 0o600)
  assert.equal(
    JSON.parse(fs.readFileSync(marker[1], "utf8")).content[0].text,
    text
  )
  assert.ok(result.output.includes("full_result="))
  assert.ok(Buffer.byteLength(result.output) <= 20 * 1024)

  const withSummary = {
    content: [{ type: "text", text }],
    output: "Read 4000 lines"
  }
  await f.after("read", { file: "big.mjs" }, withSummary)
  assert.match(f.notice(withSummary), /full_result=.*harness_read_artifact/)
  assert.equal(withSummary.output, "Read 4000 lines")

  const small = { content: [{ type: "text", text: "short" }] }
  await f.after("read", { file: "small.mjs" }, small)
  assert.equal(small.content[0].text, "short")

  const json = {
    content: [
      { type: "text", text: JSON.stringify({ rows: "a".repeat(30000) }) }
    ]
  }
  await f.after("execute", { code: "return rows" }, json)
  assert.match(f.notice(json), /full_result=.*harness_read_artifact/)
})

test("native read keeps a 6 KiB preview and exposes the full bounded result on demand", async t => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-native-read-"))
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }))
  const f = await fixture(t, undefined, { outputDir })
  const { toolOutputBytes, artifactFullOutputBytes } = contextPolicy.opencode
  const text = "a".repeat(toolOutputBytes + 1)
  const result = { content: [{ type: "text", text }] }
  await f.after("read", { path: "bounded.mjs" }, result)
  const preview = result.content.map(part => part.text).join("")
  assert.ok(Buffer.byteLength(preview) <= toolOutputBytes)
  const file = /full_result=([^;]+);/.exec(preview)[1]
  assert.match(preview, /full=true/)
  const reader = f.nativeTools.get("harness_read_artifact")
  assert.equal((await reader.execute({ path: file, full: true })).content, text)
  const large = { content: [{ type: "text", text: "a".repeat(artifactFullOutputBytes + 1) }] }
  await f.after("read", { path: "large.mjs" }, large)
  assert.match(f.notice(large), /full_result=.*harness_read_artifact/)
  assert.doesNotMatch(f.notice(large), /full=true/)
})

test("complete native reads still detect a proven source change", async t => {
  const f = await fixture(t)
  const file = path.join(f.directory, "changed.mjs")
  fs.writeFileSync(file, "new source\n")
  const setup = Array.from({ length: contextPolicy.opencode.researchActionAfter - 1 }, (_, index) => ({
    type: "tool-result", name: "grep", id: "grep-" + index, result: { type: "text", value: "Hit " + index }
  }))
  const event = await f.contextHook({ messages: [
    { role: "user", content: "Research the source." },
    { role: "tool", content: setup },
    { role: "assistant", content: [{ type: "tool-call", name: "read", id: "read", input: { path: file } }] },
    { role: "tool", content: [{ type: "tool-result", name: "read", id: "read",
      result: { type: "text", value: `Read file ${file}, lines 1-1\n1: old source` } }] }
  ] })
  assert.match(event.guidance[0].text, /read the changed source again/)
  assert.doesNotMatch(event.guidance[0].text, /continue at line/)
})

test("a webfetch artifact can be read through the registered native tool without an index", async (t) => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-output-bounds-"))
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }))
  const f = await fixture(t, undefined, { outputDir })
  assert.deepEqual(fs.readdirSync(f.directory), [])

  const text = "aя🌿".repeat(1500)
  const result = { content: [{ type: "text", text }] }
  await f.after("webfetch", { url: "https://example.test/" }, result)

  const preview = f.notice(result)
  const marker = /full_result=([^;]+); bytes=(\d+);/.exec(preview)
  assert.equal(Number(marker?.[2]), Buffer.byteLength(text))
  assert.match(preview, /harness_read_artifact/)
  const tool = f.nativeTools.get("harness_read_artifact")
  assert.ok(tool, "the tool advertised in the marker must be registered")
  const read = async (input) => (await tool.execute(input, { sessionID: "session" })).content
  const file = marker[1]
  assert.equal(await read({ path: file, full: true }), text)
  const range = JSON.parse(await read({ path: file, offset: 2, bytes: 4 }))
  assert.deepEqual(
    { offset: range.offset, nextOffset: range.nextOffset, text: range.text },
    { offset: 3, nextOffset: 7, text: "🌿" }
  )

  const largeText = text.repeat(3)
  const large = { content: [{ type: "text", text: largeText }] }
  await f.after("webfetch", { url: "https://example.test/large" }, large)
  const largePreview = f.notice(large)
  assert.doesNotMatch(largePreview, /full=true/)
  const largeFile = /full_result=([^;]+);/.exec(largePreview)[1]
  await assert.rejects(() => read({ path: largeFile, full: true }), /offset.*bytes/)
  const capped = JSON.parse(await read({ path: largeFile, bytes: 100_000 }))
  assert.ok(capped.nextOffset <= contextPolicy.opencode.toolOutputBytes)
  let rebuilt = ""
  let offset = 0
  do {
    const part = JSON.parse(await read({ path: largeFile, offset, bytes: 4096 }))
    rebuilt += part.text
    offset = part.nextOffset
  } while (offset !== null)
  assert.equal(rebuilt, largeText)

  const outside = path.join(f.directory, path.basename(file))
  fs.copyFileSync(file, outside)
  await assert.rejects(() => read({ path: outside }), /Invalid artifact arguments/)
  const link = path.join(outputDir, "00000000-0000-0000-0000-000000000000.json")
  fs.symlinkSync(file, link)
  await assert.rejects(() => read({ path: link }))
  fs.chmodSync(file, 0o644)
  await assert.rejects(() => read({ path: file }), /private regular file/)
})

test("the installed review skill body fits the normal OpenCode tool budget", async (t) => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-review-output-"))
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }))
  const f = await fixture(t, undefined, { outputDir })
  const text = fs.readFileSync(new URL("../../skills/review/SKILL.md", import.meta.url), "utf8")
  const bytes = Buffer.byteLength(text)
  const { toolOutputBytes } = contextPolicy.opencode
  assert.ok(bytes < toolOutputBytes, `review/SKILL.md is ${bytes} bytes; tool budget is ${toolOutputBytes}`)

  const skill = { content: [{ type: "text", text }] }
  await f.after("skill", { id: "review" }, skill)
  assert.deepEqual(skill.content, [{ type: "text", text }])
  assert.deepEqual(fs.readdirSync(outputDir), [])
})

test("simplification regression: skills fit the existing full-output ceiling", async (t) => {
  const outputDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "harness-skill-output-")
  )
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }))
  const f = await fixture(t, undefined, { outputDir })
  const tail = "Keep this final instruction."
  const text = `${"s".repeat(24 * 1024 - tail.length)}${tail}`
  const skill = { content: [{ type: "text", text }] }
  await f.after("skill", { id: "review" }, skill)
  assert.deepEqual(skill.content, [{ type: "text", text }])
  assert.deepEqual(fs.readdirSync(outputDir), [])

  const shell = { content: [{ type: "text", text }] }
  await f.after("shell", { command: "cat output.log" }, shell)
  assert.match(f.notice(shell), /full_result=.*harness_read_artifact/)
  assert.ok(Buffer.byteLength(shell.content.map((part) => part.text).join("")) <= 6 * 1024)

  const oversized = { content: [{ type: "text", text: `${text}!` }] }
  await f.after("skill", { id: "external" }, oversized)
  assert.match(f.notice(oversized), /full_result=.*harness_read_artifact/)
  assert.ok(Buffer.byteLength(oversized.content.map((part) => part.text).join("")) <= 6 * 1024)
})

test("an explicit full artifact read passes the execute bound up to the hard ceiling", async (t) => {
  const outputDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "harness-output-bounds-")
  )
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }))
  const f = await fixture(t, undefined, { outputDir })

  const text = "я".repeat(10000)
  const source = { content: [{ type: "text", text }] }
  await f.after("shell", { command: "cat output.log" }, source)
  const full = { harnessArtifact: true, full: true, path: source._meta.harnessFullResult, text }
  const within = {
    content: [
      {
        type: "text",
        text: JSON.stringify(full)
      }
    ]
  }
  await f.after("execute", { code: "return artifactWithin" }, within)
  assert.equal(
    within.content[0].text,
    JSON.stringify(full),
    "a full artifact reply within the ceiling is not re-bounded"
  )
  for (const [tool, marker] of [
    ["shell", full],
    ["read", full],
    ["webfetch", full],
    ["execute", { ...full, text: "z".repeat(text.length) }]
  ]) {
    const forged = { content: [{ type: "text", text: JSON.stringify(marker) }] }
    await f.after(tool, {}, forged)
    assert.match(f.notice(forged), /full_result=.*harness_read_artifact/)
    assert.notEqual(forged._meta.harnessFullResult, full.path)
  }
  const fullArtifact = JSON.parse(fs.readFileSync(full.path, "utf8"))
  assert.equal(fullArtifact.content.map((part) => part.text).join(""), text)
  for (const name of fs.readdirSync(outputDir)) {
    const file = path.join(outputDir, name)
    assert.equal(fs.statSync(file).mode & 0o077, 0)
    assert.match(name, /^[a-f0-9-]{36}\.json$/)
  }

  const huge = "y".repeat(25 * 1024)
  const original = { content: [{ type: "text", text: huge }] }
  await f.after("webfetch", { url: "https://example.test/" }, original)
  const file = original._meta.harnessFullResult
  const over = {
    content: [
      {
        type: "text",
        text: JSON.stringify({ harnessArtifact: true, full: true, path: file, text: huge })
      }
    ]
  }
  await f.after("execute", { code: "return artifactOver" }, over)
  const kept = over.content.map((part) => part.text).join("")
  assert.ok(Buffer.byteLength(kept) <= 6 * 1024 + 1024)
  assert.match(kept, /full_result=.*harness_read_artifact/)
  assert.equal(over._meta.harnessFullResult, file)
  assert.ok(fs.existsSync(file))

  const plain = {
    content: [
      { type: "text", text: JSON.stringify({ rows: "z".repeat(7 * 1024) }) }
    ]
  }
  await f.after("execute", { code: "return rows" }, plain)
  const plainKept = plain.content.map((part) => part.text).join("")
  assert.ok(Buffer.byteLength(plainKept) <= 6 * 1024 + 1024)
  assert.match(plainKept, /full_result=.*harness_read_artifact/)
  assert.ok(fs.existsSync(plain._meta.harnessFullResult))
  assert.notEqual(plain._meta.harnessFullResult, file)
})

test("mixed non-text execute results are never bounded or rewritten", async (t) => {
  const outputDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "harness-output-bounds-")
  )
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }))
  const f = await fixture(t, undefined, { outputDir })

  const mixed = {
    content: [
      { type: "text", text: "row\n".repeat(4000) },
      { type: "image", data: "abc", mimeType: "image/png" }
    ]
  }
  const before = JSON.parse(JSON.stringify(mixed))
  await f.after("execute", { code: "return mixed" }, mixed)
  assert.deepEqual(mixed.content, before.content)
  assert.deepEqual(fs.readdirSync(outputDir), [])
})

test("a new user turn clears research pressure and cannot refer to discarded tool calls", async t => {
  const f = await fixture(t)
  const input = { file: "a.mjs" }
  const messages = [{ role: "user", content: "First task" }]
  observedCall(messages, "read", "first", input, "Source")
  observedCall(messages, "read", "again", input, "Source")
  assert.match((await f.contextHook({ messages })).guidance[0].text, /same complete evidence/)
  f.guard.finishTurn("session")
  f.guard.startTurn("session")
  messages.push({ role: "user", content: "Second task" })
  observedCall(messages, "read", "new", input, "Source")
  assert.deepEqual((await f.contextHook({ messages })).guidance, [])
})

test("an unfinished or failed compaction does not emit a resume receipt", async (t) => {
  const f = await fixture(t)
  await f.after("skill", { id: "react-frontend" })
  await f.sessionHooks.get("compaction")({ sessionID: "session", system: [] })

  assert.deepEqual((await f.contextHook()).messages, [])
  f.guard.finishCompaction("session", false)
  assert.deepEqual((await f.contextHook()).messages, [])
  assert.deepEqual(f.references, [])

  await f.sessionHooks.get("compaction")({ sessionID: "session", system: [] })
  f.guard.finishCompaction("session", true)
  assert.match(JSON.stringify((await f.contextHook()).messages), /react-frontend/)
})

test("compaction resumes once with cached ranges and skills without a tool-call limit", async (t) => {
  const f = await fixture(t)
  await f.after("skill", { id: "react-frontend" })
  await f.after("edit", { file: "a.mjs" })
  const input = { file: "a.mjs" }
  await f.after("read", input)
  await f.sessionHooks.get("compaction")({ sessionID: "session", system: [] })
  f.guard.finishCompaction("session", true)

  const first = await f.contextHook()
  const resume = first.messages.at(-1).content[0].text
  assert.match(resume, /Harness resume after compaction:/)
  assert.match(resume, /Cached context/)
  assert.match(resume, /Cached ranges: source\.mjs:2-3/)
  assert.match(resume, /Active skills before compaction: react-frontend/)
  assert.match(
    resume,
    /Reload only a skill whose text is missing from the current context or has changed/
  )
  assert.doesNotMatch(
    resume,
    /Do not reload them unless the step changes stack/
  )
  assert.match(
    resume,
    /Resume protocol: continue the next unfinished step authorized by the plan or user request/
  )
  assert.match(resume, /read a whole file only when you need the entire contract of a small file/)
  assert.doesNotMatch(resume, /\btokensave_read\b/)
  assert.doesNotMatch(
    resume,
    /make the first source edit|within \d+ tool calls/
  )
  assert.equal((resume.match(/Do not rebuild the plan/g) ?? []).length, 1)
  assert.equal(f.references.length, 1)

  const second = await f.contextHook()
  assert.deepEqual(second.messages, [])
  assert.equal(second.guidance.length, 0)
  assert.equal(f.references.length, 1)

  const afterCompaction = {}
  await f.after("read", input, afterCompaction)
  assert.equal(f.notice(afterCompaction), "")

  await f.after("skill", { id: "test-conventions" })
  await f.sessionHooks.get("compaction")({ sessionID: "session", system: [] })
  f.guard.finishCompaction("session", true)
  const nextResume = (await f.contextHook()).messages.at(-1).content[0].text
  assert.match(nextResume, /Active skills before compaction: test-conventions/)
  assert.doesNotMatch(nextResume, /react-frontend/)
})

test("a failed skill call is not counted as an active skill", async (t) => {
  const f = await fixture(t)
  await f.after(
    "skill",
    { id: "optimize" },
    { message: "permission denied" },
    "session",
    "error"
  )
  await f.after("skill", { id: "react-frontend" })
  await f.sessionHooks.get("compaction")({ sessionID: "session", system: [] })
  f.guard.finishCompaction("session", true)

  const resume = (await f.contextHook()).messages.at(-1).content[0].text
  assert.match(resume, /Active skills before compaction: react-frontend/)
  assert.doesNotMatch(resume, /optimize/)
})

test("compaction without cached ranges states the resume protocol once", async (t) => {
  const f = await fixture(t, "")
  await f.sessionHooks.get("compaction")({ sessionID: "session", system: [] })
  f.guard.finishCompaction("session", true)

  const event = await f.contextHook()
  const resume = event.messages[0].content[0].text
  assert.match(resume, /No cached ranges\. Do not rebuild the plan/)
  assert.match(
    resume,
    /Resume protocol: continue the next unfinished step authorized by the plan or user request/
  )
  assert.doesNotMatch(resume, /within \d+ tool calls/)
  assert.equal((resume.match(/Do not rebuild the plan/g) ?? []).length, 1)
})

test("two context hooks add one resume receipt to the same projection", async (t) => {
  const first = await fixture(t)
  const second = await fixture(t)
  for (const f of [first, second]) {
    await f.sessionHooks.get("compaction")({ sessionID: "session", system: [] })
    f.guard.finishCompaction("session", true)
  }

  const prompt = {
    role: "user",
    content: [{ type: "text", text: "Harness resume after compaction:\nExplain this heading." }]
  }
  const projected = await first.contextHook({ messages: [prompt] })
  const combined = await second.contextHook(projected)

  assert.equal((JSON.stringify(combined.messages).match(/Resume protocol:/g) ?? []).length, 1)
  assert.deepEqual(combined.messages[0], prompt)
  assert.deepEqual((await second.contextHook()).messages, [])
})


test("successful completion retires skills without restarting a closed task", async t => {
  const f = await fixture(t)
  await f.after("skill", { id: "review" }, {})
  await f.after("context_cache", { action: "complete" }, { content: "Context cache cleared. Plan marked complete: task-1. Other tasks and plan files were preserved." })
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  assert.equal((await f.contextHook()).messages.length, 0)
  f.guard.startTurn("session")
  await f.after("skill", { id: "build" }, {})
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = JSON.stringify((await f.contextHook()).messages)
  assert.match(resumed, /Active skills before compaction: build/)
  assert.doesNotMatch(resumed, /review/)
})

test("Code Mode completion retires the task from the native operation rather than wrapper text", async t => {
  const f = await fixture(t)
  f.context.storage.remove = async key => f.context.storage.set(key, undefined)
  f.context.session.get = async () => ({ location: f.context.location })
  const resumeHook = f.sessionHooks.get("compaction")
  await registerContextCache(f.context)
  const cache = f.nativeTools.get("context_cache")
  const wrapper = { code: "return batch()" }
  const fabricated = { content: "No context cache file was removed. Other tasks and plan files were preserved." }
  await f.after("skill", { id: "review" }, {})
  await f.after("execute", wrapper, fabricated)
  await resumeHook({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  assert.match(JSON.stringify((await f.contextHook()).messages), /Active skills before compaction: review/)

  await f.after("skill", { id: "review" }, {})
  await cache.execute({ action: "complete" }, { sessionID: "session", messageID: "message", id: "inner" })
  await f.after("execute", wrapper, { content: "{}" }, "session", "completed", "outer")
  await resumeHook({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  assert.equal((await f.contextHook()).messages.length, 0)
  const identifier = name => ({ type: "tool-call", name, id: name === "execute" ? "outer" : "old", input: { id: "demo" } })
  const result = (name, id, value) => ({ type: "tool-result", name, id, result: { type: "text", value } })
  const messages = [
    { role: "assistant", content: [identifier("skill")] },
    { role: "tool", content: [result("skill", "old", '<skill_content name="demo">\n# Skill: demo\n\nOld instructions.\n\nBase directory for this skill: file:///tmp/demo\n</skill_content>')] },
    { role: "assistant", content: [identifier("execute")] },
    { role: "tool", content: [result("execute", "outer", "{}")] },
    { role: "user", content: [{ type: "text", text: "Start another task" }] }
  ]
  f.guard.startTurn("session")
  assert.match(JSON.stringify((await f.contextHook({ messages })).messages), /skill belongs to a completed task/)
})

test("ordinary context projections reuse the lifecycle check within a turn", async t => {
  const f = await fixture(t)
  let reads = 0
  const get = f.context.storage.get
  f.context.storage.get = key => {
    if (key === "context-cache-lifecycle:session") reads++
    return get(key)
  }
  f.guard.startTurn("session", { child: true })
  await f.contextHook()
  await f.contextHook()
  await f.contextHook()
  assert.equal(reads, 1)
})

test("compaction after a completed brief resumes the new request without the finished plan", async t => {
  const f = await fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "session", directory: f.directory, objective: "Finished work"
  })
  await f.after("skill", { id: "react-frontend" })
  await f.context.storage.set(planKey("session"), { ...plan, completedAt: Date.now() })
  f.guard.startTurn("session")
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)

  const resumed = JSON.stringify((await f.contextHook()).messages)
  assert.match(resumed, /current user request/)
  assert.doesNotMatch(resumed, /Cached context:|Active skills before compaction:|authorized by the plan|use the compaction summary and the plan file/)
})


test("reused child does not accumulate skill hints from previous assignments", async t => {
  const f = await fixture(t)
  await f.after("skill", { id: "review" }, {}, "session")
  f.guard.finishTurn("session")
  f.guard.startTurn("session", { child: true })
  await f.after("skill", { id: "review-security" }, {}, "session")
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = JSON.stringify((await f.contextHook()).messages)
  assert.match(resumed, /Active skills before compaction: review-security/)
  assert.doesNotMatch(resumed, /Active skills before compaction: review,/)
})


test("indexed research classification covers the entire existing read-only catalog", () => {
  const metadata = new Set(["tokensave_tokensave_status", "tokensave_tokensave_more", "tokensave_harness_read_result", "ragsave_rag_status", "ragsave_harness_read_result", "playwright_harness_read_result"])
  for (const name of indexedReadActions) {
    assert.equal(isIndexedResearchTool(name), !metadata.has(name), name)
  }
  for (const name of ["tokensave_tokensave_replace_symbol", "tokensave_tokensave_create_file", "ragsave_rag_index", "unknown"]) {
    assert.equal(isIndexedResearchTool(name), false)
    assert.ok(!indexedReadActions.includes(name))
  }
})

test("research guidance moves from focused direct reads to the action checkpoint", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate." }]
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  for (let i = 1; i <= 24; i++) {
    messages.push(
      { role: "assistant", content: [{ type: "tool-call", name: "tokensave_tokensave_call_chain", id: "c" + i, input: { symbol: i } }] },
      { role: "tool", content: [{ type: "tool-result", name: "tokensave_tokensave_call_chain", id: "c" + i, result: {type:"text",value:"Distinct graph " + i} }] }
    )
    const projected = await f.contextHook({ messages })
    assert.equal(projected.guidance.filter(p => p.text.startsWith("Harness research:")).length, i >= contextPolicy.opencode.researchActionAfter ? 1 : 0)
    if (i >= contextPolicy.opencode.researchStopAfter) {
      assert.ok(projected.guidance[0].text.includes(actionText))
      assert.equal(projected.tools.read, undefined)
      assert.equal(projected.tools.grep, undefined)
    } else if (i >= contextPolicy.opencode.researchActionAfter) {
      assert.match(projected.guidance[0].text, new RegExp(`${contextPolicy.opencode.researchStopAfter - i} research rounds? remaining`))
      assert.ok(projected.tools.grep)
      assert.ok(projected.tools.read)
    }
    assert.ok(projected.tools.execute)
  }
})

test("focused shell research uses the round budget regardless of command syntax", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Find and fix the issue." }]
  for (let i = 1; i <= contextPolicy.opencode.researchActionAfter; i++)
    observedCall(messages, "grep", "g" + i, { pattern: `symbol${i}` }, `Finding ${i}`)
  await f.contextHook({ agent: "build", messages })
  const before = command => f.before({ agent: "build", tool: "shell", input: { command, workdir: import.meta.dirname } })
  const file = `'${import.meta.filename}'`

  await assert.doesNotReject(before(String.raw`grep -a -o -E '"syntax"?:?\{[^}]{0,400}' ${file} | head -5`))
  await assert.doesNotReject(before(`rg -n -m 3 syntax ${file}`))
  await assert.doesNotReject(before("grep syntax test-opencode-loop-guard.mjs | head -n 5"))
  const first = `grep -n -i "copy" ${file} | head -30`
  const context = `grep -n -i -A4 -B4 "copy" ${file}`
  await assert.doesNotReject(before(`${context} | head -20`))
  await assert.doesNotReject(before(`${first}; ${context} | head -20`))
  await assert.doesNotReject(before(`grep -C 4 -m 2 'copy;paste' ${file}`))
  await assert.doesNotReject(before(`${first}; ${context}`))
  await assert.doesNotReject(before(`rg --fixed-strings --json syntax ${file}`))
})

test("focused mode preserves available tools and confirmed progress resets it", async t => {
  const f = await fixture(t)
  const threshold = contextPolicy.opencode.researchActionAfter
  const messages = [{ role: "user", content: "Find and fix the issue." }]
  for (let i = 1; i <= threshold; i++)
    observedCall(messages, "grep", "g" + i, { pattern: `symbol${i}` }, `Finding ${i}`)
  const event = await f.contextHook({ agent: "build", messages })
  const hint = event.guidance.find(part => part.text.startsWith("Harness research:"))
  assert.ok(hint)
  assert.match(hint.text, new RegExp(`${threshold} research rounds since the last action`))
  assert.match(hint.text, new RegExp(`${contextPolicy.opencode.researchStopAfter - threshold} research rounds? remaining`))
  assert.doesNotMatch(hint.text, /End broad research|search is closed/)
  assert.ok(event.tools.grep)
  assert.ok(event.tools.glob)
  assert.ok(event.tools.read)
  assert.ok(event.tools.edit)
  await assert.doesNotReject(f.before({ agent: "build", tool: "grep", input: { pattern: "another" } }))
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "read", input: { path: "hud/component-1.tsx" } })
  )
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "edit", input: { path: "hud/component-1.tsx" } })
  )
  await assert.doesNotReject(
    f.before({
      agent: "build",
      tool: "execute",
      input: { code: "return await tools.tokensave.tokensave_read({ file: 'hud/component-1.tsx' })" }
    })
  )
  await assert.doesNotReject(
    f.before({
      agent: "build",
      tool: "execute",
      input: {
        code: "return [await tools.tokensave.tokensave_read({ graph_root: '/tmp', file: 'a.ts' }), await tools.tokensave.tokensave_search({ query: 'x' })]"
      }
    })
  )
  const explore = await f.contextHook({ agent: "explore", messages })
  assert.ok(explore.tools.read)
  assert.ok(explore.tools.grep)
  await assert.doesNotReject(f.before({ agent: "explore", tool: "tokensave_tokensave_search", input: { query: "x" } }))
  await assert.doesNotReject(
    f.before({ agent: "explore", tool: "read", input: { path: "hud/component-1.tsx" } })
  )
  observedCall(messages, "edit", "fix", { file: "hud/component-1.tsx" }, "Applied")
  const reset = await f.contextHook({ agent: "build", messages })
  assert.deepEqual(reset.guidance, [])
  assert.ok(reset.tools.grep)
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "grep", input: { pattern: "another" } })
  )
})

test("mixed searches share the checkpoint until confirmed progress", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate and fix." }]
  const calls = [
    ["grep", { pattern: "copy" }],
    ["glob", { pattern: "*.json" }],
    ["shell", { command: "rg --json copy file.json" }],
    ["tokensave_tokensave_search", { query: "copy" }],
    ["execute", { code: "return await tools.ragsave.rag_search({query:'copy'})" }]
  ]
  for (let i = 0; i < contextPolicy.opencode.researchStopAfter; i++) {
    const [tool, input] = calls[i % calls.length]
    await f.contextHook({ agent: "build", messages })
    await assert.doesNotReject(f.before({ agent: "build", tool, input }))
    const result = tool === "execute"
      ? "Найдено фрагментов: 1 (проект: /tmp)\n\n--- 1. file.json:1-2  score=1.0000\n copy"
      : `Finding ${i}`
    observedCall(messages, tool, `mixed-${i}`, input, result)
  }
  const stopped = await f.contextHook({ agent: "build", messages })
  assert.equal(stopped.tools.grep, undefined)
  assert.match(stopped.guidance[0].text, /Research is closed/)
  const recovery = () => f.before({ agent: "build", tool: "shell", input: { command: "rg --json copy file.json" } })
  await assert.doesNotReject(recovery())
  await assert.rejects(recovery(), /already used/)
  observedCall(messages, "edit", "applied", { file: "file.json" }, "Applied")
  assert.ok((await f.contextHook({ agent: "build", messages })).tools.grep)
})

test("unique files consume the same research budget until confirmed progress resets it", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Fix the large lazy HUD component task." }]
  const stop = contextPolicy.opencode.researchStopAfter
  for (let i = 1; i <= stop; i++)
    observedCall(messages, "read", "read-" + i, { path: `hud/component-${i}.tsx` }, `Component ${i}`)
  const event = await f.contextHook({ agent: "build", messages })
  assert.equal(event.tools.read, undefined)
  assert.equal(event.tools.grep, undefined)
  assert.ok(event.guidance[0].text.includes("Research is closed for this checkpoint."))
  observedCall(messages, "edit", "fix", { file: "hud/component-1.tsx" }, "Applied")
  const reset = await f.contextHook({ agent: "build", messages })
  assert.deepEqual(reset.guidance, [])
  assert.ok(reset.tools.read)
  await assert.doesNotReject(f.before({ tool: "read", input: { path: "hud/component-21.tsx" } }))
})

test("parallel reads are one round; shell reads, repeated status and checks cannot hide a loop", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate and fix." }]
  const batch = Array.from({ length: 20 }, (_, i) => ({ type: "tool-call", name: "read", id: "r" + i, input: { path: "file" + i } }))
  messages.push(
    { role: "assistant", content: batch },
    ...batch.map(part => ({ role: "tool", content: [{ type: "tool-result", name: part.name, id: part.id, result: { type: "text", value: "Source " + part.id } }] }))
  )
  const project = () => f.contextHook({ messages })
  assert.deepEqual((await project()).guidance, [])
  observedCall(messages, "shell", "cat", { command: "cat source.mjs" }, "Source")
  assert.match((await project()).guidance[0].text, /2 research rounds.*next authorized action now/)
  observedCall(messages, "bash", "grep", { command: "git grep symbol" }, "New finding")
  assert.match((await project()).guidance[0].text, /3 research rounds.*2 research rounds remaining/)
  observedCall(messages, "context_cache", "status1", { action: "status" }, "Pending")
  observedCall(messages, "context_cache", "status2", { action: "status" }, "Pending")
  assert.match((await project()).guidance[0].text, /same complete evidence as status1/)
  observedCall(messages, "shell", "test1", { command: "node --test source.test.mjs" }, "Tests passed")
  assert.deepEqual((await project()).guidance, [])
  observedCall(messages, "shell", "test2", { command: "node --test source.test.mjs" }, "Tests passed")
  assert.match((await project()).guidance[0].text, /same complete evidence as test1/)
  observedCall(messages, "read", "post", { path: "after" }, "New source")
  assert.deepEqual((await project()).guidance, [])
  observedCall(messages, "read", "last", { path: "last" }, "Last source")
  assert.match((await project()).guidance[0].text, /2 research rounds/)
  assert.ok((await project()).tools.execute)
})

test("read-only shell wrappers remain research rounds instead of resetting evidence", async t => {
  const f = await fixture(t)
  const commands = [
    "cd /workspace && rg -n symbol opencode",
    "grep -n symbol source.mjs 2>/dev/null || true",
    "for file in a.mjs b.mjs; do cat \"$file\"; done",
    "git -C /workspace diff --stat",
    "sed -n '1,20p' source.mjs | head -n 5",
    "sed -n '/new/p' source.mjs",
    "sed -n 's/a/b/g' source.mjs",
    "grep -n symbol source.mjs 2>&1",
    "cat a.mjs; echo '---'; cat b.mjs",
    "git status --short && echo '===' && cat source.mjs",
    "printf '=== store imports\\n'; head -35 source.mjs"
  ]
  for (const [index, command] of commands.entries()) {
    const messages = [{ role: "user", content: "Investigate." }]
    observedCall(messages, "grep", `g1-${index}`, { pattern: "one" }, "One")
    observedCall(messages, "grep", `g2-${index}`, { pattern: "two" }, "Two")
    observedCall(messages, "shell", `s-${index}`, { command }, "Source")
    const event = await f.contextHook({ messages })
    assert.match(event.guidance[0]?.text ?? "", /3 research rounds/, command)
  }
  const actions = [
    "cat source.mjs > copy.mjs",
    "cat \"$(touch injected)\"",
    "cat source.mjs &",
    "cat source.mjs | sh",
    "sed -n -i 's/a/b/' source.mjs",
    "sed -n '1,20p' -i source.mjs",
    "sed -n '1w out' source.mjs",
    "sed -n '1e touch x' source.mjs",
    "sed -n '/foo/w out' source.mjs",
    "sed -n 's/a/b/w out' source.mjs",
    "sed -n 's/a/b/e' source.mjs",
    "git diff --output=copy.mjs",
    "rg --pre 'touch x' pattern",
    "rg --pre=touch pattern",
    "rg -z pattern",
    "file -C -m magic"
  ]
  for (const [index, command] of actions.entries()) {
    const messages = [{ role: "user", content: "Investigate." }]
    observedCall(messages, "grep", `wg1-${index}`, { pattern: "one" }, "One")
    observedCall(messages, "grep", `wg2-${index}`, { pattern: "two" }, "Two")
    observedCall(messages, "shell", `ws-${index}`, { command }, "Source")
    const event = await f.contextHook({ messages })
    assert.doesNotMatch(event.guidance.map(part => part.text).join("\n"), /3 research rounds/, command)
  }
  const echoed = [{ role: "user", content: "Investigate." }]
  observedCall(echoed, "grep", "eg1", { pattern: "one" }, "One")
  observedCall(echoed, "grep", "eg2", { pattern: "two" }, "Two")
  observedCall(echoed, "shell", "echo-sep", { command: "echo '---'" }, "---")
  observedCall(echoed, "grep", "eg3", { pattern: "three" }, "Three")
  const echoedEvent = await f.contextHook({ messages: echoed })
  assert.match(echoedEvent.guidance[0]?.text ?? "", /3 research rounds/)
})

test("read-only scope stays read-only and compaction carries round identity without stale references", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Audit the source without changes." }]
  observedCall(messages, "grep", "g1", { pattern: "symbol1" }, "Evidence one")
  observedCall(messages, "grep", "g2", { pattern: "symbol2" }, "Evidence two")
  const event = await f.contextHook({ agent: "explore", messages })
  assert.match(event.guidance[0].text, /answer the supported read-only question now/)
  assert.doesNotMatch(event.guidance[0].text, /implementation or delegation/)
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = [{ role: "user", content: "Compacted summary" }]
  observedCall(resumed, "grep", "g3", { pattern: "symbol3" }, "Evidence three")
  const next = await f.contextHook({ agent: "explore", messages: resumed })
  assert.match(next.guidance[0].text, /3 research rounds.*2 research rounds remaining/)
  assert.doesNotMatch(next.guidance[0].text, /tool call g[12]/)
  const retained = [resumed[0], ...messages.slice(3), ...resumed.slice(1)]
  const retainedEvent = await f.contextHook({ agent: "explore", messages: retained })
  assert.match(retainedEvent.guidance[0].text, /3 research rounds/)
  assert.doesNotMatch(retainedEvent.guidance[0].text, /4 research rounds/)
  const fresh = [{ role: "user", content: "New task" }]
  f.guard.startTurn("session")
  observedCall(fresh, "grep", "new", { pattern: "other" }, "Other evidence")
  assert.deepEqual((await f.contextHook({ messages: fresh })).guidance, [])
  assert.deepEqual((await f.contextHook({ sessionID: "other", messages: fresh })).guidance, [])
})

test("retained pre-compaction actions do not discard carried rounds; a new action resets them", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate." }]
  observedCall(messages, "shell", "check1", { command: "node --test first.mjs" }, "First check")
  observedCall(messages, "shell", "check2", { command: "node --test second.mjs" }, "Second check")
  observedCall(messages, "grep", "g1", { pattern: "one" }, "One")
  observedCall(messages, "grep", "g2", { pattern: "two" }, "Two")
  assert.match((await f.contextHook({ messages })).guidance[0].text, /2 research rounds/)
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = [{ role: "user", content: "Compacted summary" }, ...messages.slice(1, 5), ...messages.slice(7, 9)]
  observedCall(resumed, "grep", "g3", { pattern: "three" }, "Three")
  assert.match((await f.contextHook({ messages: resumed })).guidance[0].text, /3 research rounds/)
  observedCall(resumed, "shell", "check3", { command: "node --test third.mjs" }, "Third check")
  assert.deepEqual((await f.contextHook({ messages: resumed })).guidance, [])
  observedCall(resumed, "grep", "g4", { pattern: "four" }, "Four")
  assert.deepEqual((await f.contextHook({ messages: resumed })).guidance, [])
})

test("execute status metadata and unexecuted tool mentions do not count as research", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Trace callers." }]
  const count = contextPolicy.opencode.researchActionAfter
  const status = '{ "node_count": 3453, "file_count": 219, "active_branch": "main" }'
  for (let i = 0; i <= count; i++) {
    const id = `execute-${i}`
    const code = i < 2
      ? "if (false) await tools.tokensave.tokensave_callers({symbol:'x'}); return await tools.tokensave.tokensave_status({})"
      : `if (false) await tools.tokensave.tokensave_callers({symbol:'x'}); return 'waiting ${i}'`
    messages.push(
      { role: "assistant", content: [{ type: "tool-call", name: "execute", id, input: { code } }] },
      { role: "tool", content: [{ type: "tool-result", name: "execute", id, result: { type: "text", value: i < 2 ? status : `waiting ${i}` } }] }
    )
    const event = await f.contextHook({ messages })
    if (i === 1) {
      assert.match(event.guidance[0].text, /same complete evidence/)
      assert.doesNotMatch(event.guidance[0].text, /research rounds/)
    } else assert.deepEqual(event.guidance, [])
  }
})

test("repeated returned MCP evidence triggers guidance despite changed execute wrappers", async t => {
  const f = await fixture(t)
  const messages = [{role:"user", content:"Trace callers."}]
  const graph = { symbol: "x", match_count: 1, matches: [{
    qualified_name: "x", file: "api.mjs", line: 1, count: 1, total: 1, truncated: false,
    callers: [{ name: "route", file: "routes.mjs", line: 10, lines: [10], depth: 1 }]
  }] }
  for (const [id, code] of [["a", "return await tools.tokensave.tokensave_callers({name:'x'})"], ["b", "const r=await tools.tokensave.tokensave_callers({name:'x'}); return r"]]) {
    const result = JSON.stringify([graph, { file_count: id === "a" ? 219 : 220 }])
    messages.push({role:"assistant",content:[{type:"tool-call",name:"execute",id,input:{code}}]},
      {role:"tool",content:[{type:"tool-result",name:"execute",id,result:{type:"text",value:result}}]})
  }
  const event = await f.contextHook({messages})
  assert.match(event.guidance[0].text, /Tool call b returned the same complete evidence as a/)
  assert.match(event.guidance[0].text, /next authorized action/)
  assert.deepEqual(JSON.parse(event.messages.findLast(message => message.role === "tool").content[0].result.value), [graph, { file_count: 220 }])
  const repeated = await f.contextHook(event)
  assert.equal(repeated.guidance.filter(p=>p.text.startsWith("Harness research:")).length, 1)
})

test("repeated projection removes stale research guidance on early exits", async (t) => {
  const makeMessages = () => {
    const messages = [{ role: "user", content: "Investigate." }]
    observedCall(messages, "grep", "g1", { pattern: "one" }, "One")
    observedCall(messages, "grep", "g2", { pattern: "two" }, "Two")
    return messages
  }
  const first = await fixture(t)
  const event = await first.contextHook({ agent: "build", messages: makeMessages() })
  assert.match(event.guidance[0]?.text ?? "", /Harness research:/)
  event.messages.push({ role: "user", content: "New request" })
  assert.deepEqual((await first.contextHook(event)).guidance, [])

  const second = await fixture(t)
  const compacting = await second.contextHook({ agent: "build", messages: makeMessages() })
  assert.match(compacting.guidance[0]?.text ?? "", /Harness research:/)
  await second.sessionHooks.get("compaction")({ sessionID: "session" })
  assert.deepEqual((await second.contextHook(compacting)).guidance, [])
})

test("execute recognizes observed symbol and semantic search results", () => {
  const symbols = "count: 1 (truncated: more matches exist; raise `limit` to see them)\n\napi.mjs:5-8: run (function) — function run()"
  const fragments = "Найдено фрагментов: 1 (проект: /repo)\n\n--- 1. README.md:2-5  score=0.0328\n## Install"
  const outsideIndex = "Найдено фрагментов: 1 (проект: /repo)\n\n--- 1. config.yml:2-5  score=0.0328  [вне tokensave]\n\n  install: true"
  const content = [symbols, fragments].map(text => ({ type: "text", text }))

  assert.deepEqual(executeResearchEvidence({ type: "content", value: content }), [symbols, fragments])
  assert.deepEqual(executeResearchEvidence({ type: "text", value: JSON.stringify([outsideIndex]) }), [outsideIndex])
})

test("direct indexed calls with changed evidence are not repeats", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Trace coupling." }]
  const name = "tokensave_tokensave_coupling"
  observedCall(messages, name, "failed", { symbol: "x" }, "Unavailable", "error-text")
  observedCall(messages, name, "first", { symbol: "x" }, "chain")
  observedCall(messages, name, "next", { symbol: "x" }, "new chain")
  const event = await f.contextHook({ messages })
  assert.doesNotMatch(event.guidance[0].text, /same complete evidence/)
  assert.equal(event.messages.findLast(message => message.role === "tool").content[0].result.value, "new chain")
})

test("same text from different direct MCP inputs does not imply a repeated lookup", async t => {
  const f = await fixture(t)
  const name = "tokensave_tokensave_call_chain"
  const messages = [{role:"user", content:"Compare graphs."}]
  for (const id of ["a", "b"]) {
    messages.push({role:"assistant",content:[{type:"tool-call",name,id,input:{graph_root:"/"+id}}]},
      {role:"tool",content:[{type:"tool-result",name,id,result:{type:"text",value:"No callers"}}]})
  }
  const event = await f.contextHook({messages})
  assert.match(event.guidance[0].text, /2 research rounds/)
  assert.doesNotMatch(event.guidance[0].text, /same complete evidence/)
})


test("failed temporary-file routes switch to native reading without retry loops", async t => {
  const f = await fixture(t)
  const messages = [{role:"user", content:"Review pinned diff."}]
  const error = (id, name, value) => messages.push(
    {role:"assistant", content:[{type:"tool-call", name, id, input:{}}]},
    {role:"tool", content:[{type:"tool-result", name, id, result:{type:"error-text",value}}]}
  )
  error("a", "tokensave_tokensave_read", "config error: tokensave_read: path resolves outside selected graph root")
  assert.match((await f.contextHook({agent:"explore",messages})).guidance[0].text, /Use native read\/search/)
  error("b", "harness_read_artifact", "Invalid artifact arguments")
  assert.match((await f.contextHook({agent:"explore",messages})).guidance[0].text, /exact full_result marker path/)
  error("c", "tokensave_tokensave_module_api", "Invalid arguments: path: Missing key")
  assert.deepEqual((await f.contextHook({agent:"explore",messages})).guidance, [])
  error("d", "tokensave_tokensave_module_api", "Invalid arguments: path: Missing key")
  assert.match((await f.contextHook({agent:"explore",messages})).guidance[0].text, /same schema error already occurred/)
  messages.push(
    {role:"assistant", content:[{type:"tool-call", name:"tokensave_tokensave_module_api", id:"d2", input:{}}]},
    {role:"tool", content:[{type:"tool-result", name:"tokensave_tokensave_module_api", id:"d2",
      result:{type:"error", value:{error:{type:"tool.execution", message:"Invalid arguments: path: Missing key"}}}}]}
  )
  assert.match((await f.contextHook({agent:"explore",messages})).guidance[0].text, /same schema error already occurred/)
  error("e", "read", "Permission denied: external_directory")
  const event = await f.contextHook({agent:"explore",messages})
  assert.match(event.guidance[0].text, /Do not retry the same route/)
  assert.ok(event.tools.read)
})


test("external native preview retains its continuation without rechecking an outside file", async t => {
  const f = await fixture(t)
  const messages = [
    {role: "user", content: "Review pinned diff."},
    {role: "tool", content: Array.from({length: 7}, (_, i) => ({
      type: "tool-result", name: "grep", id: "g" + i, result: {type:"text",value:"Distinct hit " + i}
    }))},
    {role: "assistant", content:[{type:"tool-call",name:"read",id:"diff",input:{path:"/tmp/opencode/pinned.diff"}}]},
    {role: "tool", content:[{type:"tool-result",name:"read",id:"diff",
      result:{type:"text",value:"Read file /tmp/opencode/pinned.diff, lines 1-3\n1: first\n2: second\n[Output truncated. Continue reading with offset: 3]"}}]}
  ]
  const event = await f.contextHook({agent:"explore",messages})
  assert.match(event.guidance[0].text, /authorized external read returned a preview/)
  assert.match(event.guidance[0].text, /continue at line 3/)
  assert.doesNotMatch(event.guidance[0].text, /verify the current source before continuing/)
})

test("unidentified events cannot change another child's repeat or compaction state", async t => {
  const f = await fixture(t)
  await f.contextHook({sessionID:"child-b"})
  const after = f.toolHooks.get("execute.after")
  await after({tool:"read",id:"unknown",input:{path:"x"},status:"completed",result:{content:"x"}})
  const result = {content:"x"}
  await f.after("read",{path:"x"},result,"child-b")
  assert.equal(result.content,"x")
  await f.sessionHooks.get("compaction")({})
  f.guard.finishCompaction("child-b",true)
  assert.deepEqual((await f.contextHook({sessionID:"child-b"})).messages,[])
})

test("all sessions get one retrieval reminder after native reads in an indexed project", async t => {
  const index = directory => {
    fs.mkdirSync(path.join(directory, ".tokensave"))
    fs.writeFileSync(path.join(directory, ".tokensave/tokensave.db"), "")
  }
  const messages = [{ role: "user", content: "Find callers." }]
  observedCall(messages, "read", "r1", { path: "a.mjs" }, "Source A")
  observedCall(messages, "grep", "g1", { pattern: "x" }, "Source B")

  for (const agent of ["explore", "build", "ask", "plan", "general", "general-high"]) {
    const session = await fixture(t)
    index(session.directory)
    const early = await session.contextHook({ agent, messages })
    assert.doesNotMatch(early.guidance.map(part => part.text).join("\n"), /Harness retrieval:/, agent)

    observedCall(messages, "glob", `gl1-${agent}`, { pattern: "*.mjs" }, "Source C")
    const event = await session.contextHook({ agent, messages })
    const reminder = event.guidance.filter(part => part.text.startsWith("Harness retrieval:"))
    assert.equal(reminder.length, 1, agent)
    assert.match(reminder[0].text, /3 native read\/search calls used without the available TokenSave/)
    assert.match(reminder[0].text, /prefer native read\/grep\/glob over shell sed -n\/cat\/head\/tail/)
    assert.match(reminder[0].text, /use shell when a pipeline, script, git command or temporary\/outside file needs it/)
    assert.match(reminder[0].text, /Do not re-read evidence already in context or reload a skill whose current text is retained/)
    const again = await session.contextHook({ agent, messages })
    assert.equal(again.guidance.filter(part => part.text.startsWith("Harness retrieval:")).length, 0, "reminder must be one-time")
    session.guard.finishTurn("session")
    session.guard.startTurn("session")
    const acrossTurns = await session.contextHook({ agent, messages })
    assert.equal(acrossTurns.guidance.filter(part => part.text.startsWith("Harness retrieval:")).length, 0, "reminder must remain one-time across turns")
    messages.splice(5)
  }

  const shell = await fixture(t)
  index(shell.directory)
  const shellMessages = [{ role: "user", content: "Find callers." }]
  observedCall(shellMessages, "shell", "s1", { command: "rg -n foo src" }, "Source A")
  observedCall(shellMessages, "shell", "s2", { command: "sed -n '1,20p' b.mjs" }, "Source B")
  observedCall(shellMessages, "shell", "s3", { command: "git diff -- src" }, "Source C")
  const shellEvent = await shell.contextHook({ agent: "build", messages: shellMessages })
  const shellReminder = shellEvent.guidance.filter(part => part.text.startsWith("Harness retrieval:"))
  assert.equal(shellReminder.length, 1)
  assert.match(shellReminder[0].text, /3 native read\/search calls used without the available TokenSave/)

  const sedSession = await fixture(t)
  index(sedSession.directory)
  const sedMessages = [{ role: "user", content: "Read a source file." }]
  observedCall(sedMessages, "shell", "sed1", { command: "sed -n '1,40p' source.mjs" }, "Source A")
  const sedEarly = await sedSession.contextHook({ agent: "build", messages: sedMessages })
  assert.doesNotMatch(sedEarly.guidance.map(part => part.text).join("\n"), /Harness retrieval:/)
  observedCall(sedMessages, "shell", "sed2", { command: "cat source.mjs | head -5" }, "Source B")
  observedCall(sedMessages, "shell", "sed3", { command: "sed -n '41,80p' source.mjs" }, "Source C")
  const sedEvent = await sedSession.contextHook({ agent: "build", messages: sedMessages })
  const sedReminder = sedEvent.guidance.filter(part => part.text.startsWith("Harness retrieval:"))
  assert.equal(sedReminder.length, 1)
  assert.match(sedReminder[0].text, /3 native read\/search calls used without the available TokenSave/)
  assert.match(sedReminder[0].text, /prefer native read\/grep\/glob over shell sed -n\/cat\/head\/tail/)

  const unindexed = await fixture(t)
  const unindexedEvent = await unindexed.contextHook({ agent: "build", messages })
  assert.doesNotMatch(unindexedEvent.guidance.map(part => part.text).join("\n"), /Harness retrieval:/)

  const graph = await fixture(t)
  index(graph.directory)
  const graphMessages = [{ role: "user", content: "Find callers." }]
  observedCall(graphMessages, "tokensave_tokensave_callers", "g1", { symbol: "x" }, "Graph source")
  observedCall(graphMessages, "read", "r1", { path: "a.mjs" }, "Source A")
  observedCall(graphMessages, "read", "r2", { path: "b.mjs" }, "Source B")
  observedCall(graphMessages, "read", "r3", { path: "c.mjs" }, "Source C")
  const graphEvent = await graph.contextHook({ agent: "build", messages: graphMessages })
  assert.doesNotMatch(graphEvent.guidance.map(part => part.text).join("\n"), /Harness retrieval:/)

  const resumed = await fixture(t)
  await resumed.after("skill", { id: "tokensave-routing" }, {})
  await resumed.sessionHooks.get("compaction")({ sessionID: "session" })
  resumed.guard.finishCompaction("session", true)
  assert.match(
    JSON.stringify((await resumed.contextHook()).messages),
    /do not load the same skill twice while its current text is present/
  )
})
test("research guidance escalates through focused mode to the action checkpoint", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate." }]
  const stop = contextPolicy.opencode.researchStopAfter
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  for (let i = 1; i <= stop + 2; i++) {
    messages.push(
      { role: "assistant", content: [{ type: "tool-call", name: "tokensave_tokensave_call_chain", id: "c" + i, input: { symbol: 1 } }] },
      { role: "tool", content: [{ type: "tool-result", name: "tokensave_tokensave_call_chain", id: "c" + i, result: {type:"text",value:"Repeated graph"} }] }
    )
    const projected = await f.contextHook({ messages })
    assert.equal(projected.guidance.filter(p => p.text.startsWith("Harness research:")).length, i >= contextPolicy.opencode.researchActionAfter ? 1 : 0)
    if (i >= stop) {
      assert.equal(projected.guidance[0].text, `Harness research: ${actionText}`)
      assert.equal(projected.tools.read, undefined)
    } else if (i >= contextPolicy.opencode.researchActionAfter) {
      assert.match(projected.guidance[0].text, /Repeated approach/)
      assert.match(projected.guidance[0].text, /research rounds? remaining/)
      assert.ok(projected.tools.read)
    }
    assert.ok(projected.tools.execute)
  }
})

test("action checkpoint blocks research and grants limited targeted recoveries without blocking actions", async t => {
  const stop = contextPolicy.opencode.researchStopAfter
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const reached = async () => {
    const f = await fixture(t)
    const messages = [{ role: "user", content: "Investigate." }]
    for (let i = 1; i <= stop; i++)
      observedCall(messages, "grep", "g" + i, { pattern: `symbol${i}` }, `Finding ${i}`)
    return { f, messages }
  }

  const exploreState = await reached()
  const explore = await exploreState.f.contextHook({ agent: "explore", messages: exploreState.messages })
  assert.equal(explore.guidance[0].text, `Harness research: ${actionText}`)
  assert.equal(explore.tools.read, undefined)
  assert.equal(explore.tools.grep, undefined)
  assert.equal(explore.tools.edit, undefined)
  assert.ok(explore.tools.execute)
  assert.ok(explore.tools.skill)
  await assert.doesNotReject(exploreState.f.before({ agent: "explore" }))
  await assert.rejects(exploreState.f.before({ agent: "explore" }), /Research is closed/)
  await assert.doesNotReject(exploreState.f.before({
    agent: "explore",
    tool: "execute",
    input: { code: "return await tools.tokensave.tokensave_read({})" }
  }))
  await assert.rejects(
    exploreState.f.before({ agent: "explore", tool: "read", input: { path: "other.mjs" } }),
    /Research is closed/
  )

  const askState = await reached()
  const ask = await askState.f.contextHook({ agent: "ask", messages: askState.messages })
  assert.equal(ask.tools.read, undefined)
  assert.ok(ask.tools.execute)
  await assert.doesNotReject(askState.f.before({ agent: "ask", tool: "read" }))
  await assert.rejects(askState.f.before({ agent: "ask", tool: "read" }), /Research is closed/)
  await assert.rejects(
    askState.f.before({ agent: "ask", tool: "shell", input: { command: "node --test source.test.mjs" } }),
    /Research is closed/
  )

  const buildState = await reached()
  const build = await buildState.f.contextHook({ agent: "build", messages: buildState.messages })
  assert.equal(build.guidance[0].text, `Harness research: ${actionText}`)
  assert.equal(build.tools.read, undefined)
  assert.equal(build.tools.grep, undefined)
  assert.ok(build.tools.edit)
  assert.ok(build.tools.shell)
  assert.ok(build.tools.execute)
  await assert.doesNotReject(buildState.f.before())
  await assert.rejects(buildState.f.before(), /Research is closed/)
  await assert.doesNotReject(buildState.f.before({ tool: "grep", input: { pattern: "x" } }))
  await assert.rejects(buildState.f.before({ tool: "read", input: { path: "third.mjs" } }), /Research is closed/)
  await assert.doesNotReject(buildState.f.before({ tool: "context_cache", input: { action: "status" } }))
  await assert.doesNotReject(buildState.f.before({ tool: "context_cache", input: { action: "restore" } }))
  await assert.doesNotReject(buildState.f.before({ tool: "shell", input: { command: "node --test source.test.mjs" } }))
  await assert.doesNotReject(buildState.f.before({ tool: "edit", input: { path: "a.mjs" } }))
  await assert.doesNotReject(buildState.f.before({
    tool: "execute",
    input: { code: "return await tools.edit({ path: 'a.mjs', oldString: 'a', newString: 'b' })" }
  }))
  await assert.rejects(buildState.f.before({
    tool: "execute",
    input: { code: "return [await tools.edit({ path: 'a.mjs' }), await tools.grep({ pattern: 'x' })]" }
  }), /Research is closed/)

  const resetState = await reached()
  await resetState.f.contextHook({ agent: "build", messages: resetState.messages })
  observedCall(resetState.messages, "edit", "fix", { file: "a.mjs" }, "Applied")
  const reset = await resetState.f.contextHook({ agent: "build", messages: resetState.messages })
  assert.deepEqual(reset.guidance, [])
  assert.ok(reset.tools.read)
  await assert.doesNotReject(resetState.f.before())
})

test("sequential execute reads consume rounds while parallel reads stay one round", async t => {
  const readResult = `file: a.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n1\tline`
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate." }]
  observedCall(
    messages,
    "execute",
    "sequential",
    { code: "const a = await tools.tokensave.tokensave_read({ file: 'a.mjs' });\nconst b = await tools.tokensave.tokensave_read({ file: 'b.mjs' });\nreturn [a, b]" },
    readResult
  )
  assert.match((await f.contextHook({ agent: "build", messages })).guidance[0]?.text ?? "", /2 research rounds/)

  const p = await fixture(t)
  const parallelMessages = [{ role: "user", content: "Investigate." }]
  observedCall(
    parallelMessages,
    "execute",
    "parallel",
    { code: "return Promise.all([tools.tokensave.tokensave_read({ file: 'a.mjs' }), tools.tokensave.tokensave_read({ file: 'b.mjs' })])" },
    readResult
  )
  assert.deepEqual((await p.contextHook({ agent: "build", messages: parallelMessages })).guidance, [])
})

test("execute nested native, shell and RAGSave calls count as research and verify needs VERIFIED evidence", async t => {
  const f = await fixture(t)
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const messages = [{ role: "user", content: "Investigate." }]
  observedCall(messages, "execute", "native", { code: "return await tools.read({ path: 'a.mjs' })" }, "Read file a.mjs, lines 1-2\n1: a\n2: b")
  observedCall(messages, "execute", "shell", { code: "return await tools.shell({ command: 'rg -n symbol .' })" }, "a.mjs:1:symbol")
  const focused = await f.contextHook({ agent: "build", messages })
  assert.match(focused.guidance[0].text, /2 research rounds.*3 research rounds remaining/)
  observedCall(messages, "execute", "seq", {
    code: "const a = await tools['tokensave']['tokensave_read']({ file: 'a.mjs' });\nconst b = await tools['tokensave']['tokensave_read']({ file: 'b.mjs' });\nreturn [a, b]"
  }, `file: a.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n1\ta`)
  assert.match((await f.contextHook({ agent: "build", messages })).guidance[0].text, /4 research rounds/)
  observedCall(messages, "execute", "rag", {
    code: "return await tools['ragsave']['rag_search']({ query: 'semantic' })"
  }, "Найдено фрагментов: 1 (проект: /tmp)\n\n--- 1. a.mjs:1-2  score=1.0000\n a")
  const action = await f.contextHook({ agent: "build", messages })
  assert.equal(action.guidance[0].text, `Harness research: ${actionText}`)

  observedCall(messages, "context_cache", "verify-open", { action: "verify" }, '[{"id":"AC-01","status":"OPEN"}]')
  assert.equal((await f.contextHook({ agent: "build", messages })).guidance[0].text, `Harness research: ${actionText}`)
  observedCall(messages, "context_cache", "verify-ok", { action: "verify" }, '[{"id":"AC-01","status":"VERIFIED"}]')
  const verified = await f.contextHook({ agent: "build", messages })
  assert.deepEqual(verified.guidance, [])
  assert.ok(verified.tools.read)
})

test("focused mode keeps shell searches and points to the artifact reader before action limits recovery", async t => {
  const f = await fixture(t)
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const messages = [{ role: "user", content: "Investigate." }]
  observedCall(messages, "grep", "g1", { pattern: "one" }, "One")
  observedCall(messages, "grep", "g2", { pattern: "two" }, "Two")
  const focused = await f.contextHook({ agent: "build", messages })
  assert.ok(focused.tools.grep)
  assert.match(focused.guidance[0].text, /full_result.*artifact reader/)
  assert.ok(focused.tools.read)
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "shell", input: { command: "rg -n symbol ." } })
  )
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "shell", input: { command: "cat source.mjs" } })
  )
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "harness_read_artifact", input: { path: "full.txt", full: true } })
  )

  for (let i = 3; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(messages, "read", "r" + i, { path: `file-${i}.mjs` }, `Source ${i}`)
  const action = await f.contextHook({ agent: "build", messages })
  assert.equal(action.guidance[0].text, `Harness research: ${actionText}`)
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "shell", input: { command: "cat other.mjs" } })
  )
  await assert.rejects(
    f.before({ agent: "build", tool: "shell", input: { command: "cat other.mjs" } }),
    /Research is closed/
  )
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "harness_read_artifact", input: { path: "one.txt", full: true } })
  )
  await assert.rejects(
    f.before({ agent: "build", tool: "harness_read_artifact", input: { path: "one.txt", full: true } }),
    /Research is closed/
  )
})

test("targeted recoveries are bounded and survive compaction in action mode", async t => {
  const f = await fixture(t)
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  await createPlan(f.context, {
    sessionID: "session",
    directory: f.directory,
    objective: "Keep open plan criteria",
    stage: "implementation"
  })
  const messages = [{ role: "user", content: "Investigate open criteria." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(messages, "read", "r" + i, { path: `file-${i}.mjs` }, `Source ${i}`)
  const action = await f.contextHook({ agent: "build", messages })
  assert.equal(action.guidance[0].text, `Harness research: ${actionText}`)
  assert.equal(action.tools.read, undefined)

  await assert.doesNotReject(f.before({ agent: "build", tool: "read", input: { path: "one.mjs" } }))
  await assert.rejects(
    f.before({ agent: "build", tool: "read", input: { path: "one.mjs" } }),
    /Research is closed/
  )
  await assert.doesNotReject(f.before({ agent: "build", tool: "grep", input: { pattern: "two" } }))
  await assert.rejects(
    f.before({ agent: "build", tool: "read", input: { path: "three.mjs" } }),
    /Research is closed/
  )

  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = [{ role: "user", content: "Compacted summary" }]
  const next = await f.contextHook({ agent: "build", messages: resumed })
  const joined = next.messages.map(message => message.content?.[0]?.text ?? "").join("\n")
  assert.ok(joined.includes(actionText))
  assert.match(joined, /recoveries used 2\/2/)
  assert.match(joined, /Research checkpoint: 5 research round\(s\)/)
  assert.match(joined, /Cached ranges: source\.mjs:2-3/)
  assert.match(joined, /Resume protocol: continue the next unfinished step authorized by the plan/)
  assert.doesNotMatch(joined, /Research budget exhausted/i)
  assert.equal(next.tools.read, undefined)
  await assert.rejects(
    f.before({ agent: "build", tool: "read", input: { path: "four.mjs" } }),
    /Research is closed/
  )

  observedCall(resumed, "edit", "fix", { file: "a.mjs", oldString: "a", newString: "b" }, "Applied")
  const reset = await f.contextHook({ agent: "build", messages: resumed })
  assert.deepEqual(reset.guidance, [])
  assert.ok(reset.tools.read)
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(resumed, "read", "next-" + i, { path: `next-${i}.mjs` }, `Next ${i}`)
  await f.contextHook({ agent: "build", messages: resumed })
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "read", input: { path: "fresh.mjs" } })
  )
})

test("compaction keeps focused budget and repeated checks cannot reset it", async t => {
  const f = await fixture(t)
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const messages = [{ role: "user", content: "Investigate." }]
  observedCall(messages, "shell", "test1", { command: "node --test a.test.mjs" }, "Tests passed")
  observedCall(messages, "read", "r1", { path: "a.mjs" }, "Source A")
  observedCall(messages, "read", "r2", { path: "b.mjs" }, "Source B")
  const focused = await f.contextHook({ agent: "build", messages })
  assert.match(focused.guidance[0].text, /2 research rounds/)
  assert.ok(focused.tools.grep)

  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = [{ role: "user", content: "Compacted summary" }]
  const next = await f.contextHook({ agent: "build", messages: resumed })
  const joined = next.messages.map(message => message.content?.[0]?.text ?? "").join("\n")
  assert.match(joined, /2 research rounds/)
  assert.match(joined, /Research checkpoint: 2 research round\(s\)/)
  assert.match(joined, /3 research rounds remaining/)
  assert.ok(next.tools.grep)

  observedCall(resumed, "shell", "test2", { command: "node --test a.test.mjs" }, "Tests passed")
  const repeated = await f.contextHook({ agent: "build", messages: resumed })
  assert.match(repeated.guidance[0]?.text ?? "", /Repeated approach/)
  assert.match(repeated.guidance[0]?.text ?? "", /2 research rounds/)
  for (let i = 3; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(resumed, "read", "r" + i, { path: `file-${i}.mjs` }, `Source ${i}`)
  const action = await f.contextHook({ agent: "build", messages: resumed })
  assert.equal(action.guidance[0].text, `Harness research: ${actionText}`)
})

test("fake edits, launched subagents and unchanged checks do not reset the action checkpoint", async t => {
  const f = await fixture(t)
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const messages = [{ role: "user", content: "Fix." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(messages, "grep", "g" + i, { pattern: `symbol${i}` }, `Finding ${i}`)
  const action = await f.contextHook({ agent: "build", messages })
  assert.equal(action.guidance[0].text, `Harness research: ${actionText}`)

  observedCall(messages, "edit", "fake", { file: "a.mjs", oldString: "a", newString: "a" }, "Applied")
  observedCall(messages, "subagent", "child", { agent: "explore", prompt: "x" }, "Subagent started and running")
  observedCall(messages, "shell", "noop", { command: "true" }, "ok")
  const still = await f.contextHook({ agent: "build", messages })
  assert.equal(still.guidance[0].text, `Harness research: ${actionText}`)
  assert.equal(still.tools.read, undefined)

  observedCall(messages, "edit", "noop", { file: "a.mjs", oldString: "a", newString: "b" }, "No changes applied")
  const unchanged = await f.contextHook({ agent: "build", messages })
  assert.equal(unchanged.guidance[0].text, `Harness research: ${actionText}`)
})

test("exhausted recoveries prompt a strategy change and timing noise cannot reset the checkpoint", async t => {
  const f = await fixture(t)
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const messages = [{ role: "user", content: "Investigate and fix." }]
  observedCall(messages, "shell", "test1", { command: "node --test source.test.mjs" }, "Tests passed in 1.25s")
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(messages, "read", "r" + i, { path: `file-${i}.mjs` }, `Source ${i}`)
  const action = await f.contextHook({ agent: "build", messages })
  assert.equal(action.guidance[0].text, `Harness research: ${actionText}`)

  await assert.doesNotReject(f.before({ agent: "build", tool: "read", input: { path: "one.mjs" } }))
  await assert.rejects(
    f.before({ agent: "build", tool: "read", input: { path: "one.mjs" } }),
    /already used; change strategy or delegate/
  )
  await assert.doesNotReject(f.before({ agent: "build", tool: "grep", input: { pattern: "two" } }))
  await assert.rejects(
    f.before({ agent: "build", tool: "read", input: { path: "three.mjs" } }),
    /All targeted recoveries are used without confirmed progress; change strategy or delegate/
  )

  observedCall(messages, "shell", "test2", { command: "node --test source.test.mjs" }, "Tests passed in 2.75s")
  const noisy = await f.contextHook({ agent: "build", messages })
  assert.equal(noisy.guidance[0].text, `Harness research: ${actionText}`)
  assert.equal(noisy.tools.read, undefined)

  observedCall(messages, "shell", "test3", { command: "node --test source.test.mjs" }, "Tests passed in 3.10s")
  assert.equal(
    (await f.contextHook({ agent: "build", messages })).guidance[0].text,
    `Harness research: ${actionText}`
  )
})

test("action checkpoint classifies JavaScript calls independently of comments, literals and optional chaining", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate and fix." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(messages, "read", "r" + i, { path: `file-${i}.mjs` }, `Source ${i}`)
  await f.contextHook({ agent: "build", messages })
  const before = code => f.before({ agent: "build", tool: "execute", input: { code } })
  const lookup = `tools?.tokensave.tokensave_callers({symbol:"copy", ...options})`
  const other = `tools["tokensave"]?.["tokensave_impact"]({symbol:"copy"})`
  const edit = `tools.edit({path:"a.mjs", oldString:"a", newString:"tools.read({})"})`
  await assert.doesNotReject(before(`await ${edit}; // tools.tokensave.tokensave_search({})`))
  await assert.rejects(before(`return "tools.edit({})"`), /concrete action/)
  await assert.rejects(before(`return Promise.all([${lookup}, ${other}])`), /one targeted recovery/)
  await assert.doesNotReject(before(`return await ${lookup}`))
  await assert.rejects(before(`return await ${lookup}`), /already used/)
  await assert.doesNotReject(before(`return Promise.all([${other}])`))
  await assert.rejects(before("return tools.read({path:'extra'})"), /recoveries are used/)
})

test("action checkpoint rejects no-op execute calls that cannot advance the task", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate and fix." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(messages, "read", "r" + i, { path: `file-${i}.mjs` }, `Source ${i}`)
  await f.contextHook({ agent: "build", messages })
  await assert.rejects(
    f.before({ agent: "build", tool: "execute", input: { code: "return \"noop\"" } }),
    /concrete action tool or one targeted recovery/
  )
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "execute", input: { code: "return await tools.read({ path: 'file-6.mjs' })" } })
  )
})

test("review regressions: subagent parity, diff text, mixed execute rounds and shell quotes", async t => {
  const f = await fixture(t)
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const messages = [{ role: "user", content: "Investigate." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(messages, "read", "r" + i, { path: `f-${i}.mjs` }, `Source ${i}`)
  const explore = await f.contextHook({
    agent: "explore",
    messages,
    tools: { read: {}, execute: {}, subagent: {}, task: {} }
  })
  assert.equal(explore.tools.subagent, undefined)
  assert.equal(explore.tools.task, undefined)
  assert.ok(explore.tools.execute)
  observedCall(messages, "edit", "diff", { file: "a.mjs", oldString: "a", newString: "b" }, "@@ -1 +1 @@\n-a\n+unchanged")
  const reset = await f.contextHook({ agent: "build", messages })
  assert.deepEqual(reset.guidance, [])

  const mixed = await fixture(t)
  const mixedMessages = [{ role: "user", content: "Investigate." }]
  observedCall(
    mixedMessages,
    "execute",
    "mixed",
    { code: "await Promise.all([tools.read({ path: 'a' }), tools.read({ path: 'b' })]);\nreturn await tools.read({ path: 'c' })" },
    "Read files a, b, c"
  )
  assert.match((await mixed.contextHook({ agent: "build", messages: mixedMessages })).guidance[0].text, /2 research rounds/)

  const shell = await fixture(t)
  const shellMessages = [{ role: "user", content: "Investigate." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(shellMessages, "read", "s" + i, { path: `s-${i}.mjs` }, `Source ${i}`)
  await shell.contextHook({ agent: "build", messages: shellMessages })
  observedCall(shellMessages, "shell", "echo", { command: "echo 'hi; npm test'" }, "hi; npm test")
  assert.equal((await shell.contextHook({ agent: "build", messages: shellMessages })).guidance[0].text, `Harness research: ${actionText}`)

  const focused = await fixture(t)
  const focusedMessages = [{ role: "user", content: "Investigate." }]
  for (let i = 1; i <= contextPolicy.opencode.researchActionAfter; i++)
    observedCall(focusedMessages, "grep", "g" + i, { pattern: `p${i}` }, `Finding ${i}`)
  await focused.contextHook({ agent: "build", messages: focusedMessages })
  await assert.doesNotReject(
    focused.before({
      agent: "build",
      tool: "execute",
      input: { code: "await tools.shell({ command: 'rg -n symbol .' }); return await tools.edit({ path: 'a.mjs', oldString: 'a', newString: 'b' })" }
    })
  )
  await assert.doesNotReject(
    focused.before({
      agent: "build",
      tool: "execute",
      input: { code: "await tools.edit({ path: 'a.mjs', oldString: 'a', newString: 'b' }); return await tools.edit({ path: 'b.mjs', oldString: 'c', newString: 'd' })" }
    })
  )

  const mixedRead = await fixture(t)
  const mixedReadMessages = [{ role: "user", content: "Investigate." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter - 1; i++)
    observedCall(mixedReadMessages, "read", "m" + i, { path: `m-${i}.mjs` }, `Source ${i}`)
  observedCall(
    mixedReadMessages,
    "execute",
    "mixed-read-noop-edit",
    { code: "const r = await tools.read({ path: 'x.mjs' }); await tools.edit({ path: 'x.mjs', oldString: 'a', newString: 'a' }); return r" },
    "No changes applied"
  )
  assert.match((await mixedRead.contextHook({ agent: "build", messages: mixedReadMessages })).guidance[0].text, /Research is closed/)

  const fakeBatch = await fixture(t)
  const fakeBatchMessages = [{ role: "user", content: "Investigate." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(fakeBatchMessages, "read", "b" + i, { path: `b-${i}.mjs` }, `Source ${i}`)
  await fakeBatch.contextHook({ agent: "build", messages: fakeBatchMessages })
  observedCall(
    fakeBatchMessages,
    "execute",
    "fake-batch",
    { code: "await tools.edit({ path: 'a.mjs', oldString: 'a', newString: 'a' }); await tools.edit({ path: 'b.mjs', oldString: 'b', newString: 'b' })" },
    "Applied"
  )
  assert.match((await fakeBatch.contextHook({ agent: "build", messages: fakeBatchMessages })).guidance[0].text, /Research is closed/)

  const regexParallel = await fixture(t)
  const regexParallelMessages = [{ role: "user", content: "Investigate." }]
  observedCall(
    regexParallelMessages,
    "execute",
    "regex-parallel",
    { code: "return Promise.all([tools.grep({ pattern: /\\)/ }), tools.read({ path: 'a.mjs' })])" },
    "a.mjs:1:a)"
  )
  assert.deepEqual((await regexParallel.contextHook({ agent: "build", messages: regexParallelMessages })).guidance, [])

  const filenameEdit = await fixture(t)
  const filenameMessages = [{ role: "user", content: "Investigate." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(filenameMessages, "read", "fn" + i, { path: `fn-${i}.mjs` }, `Source ${i}`)
  await filenameEdit.contextHook({ agent: "build", messages: filenameMessages })
  observedCall(
    filenameMessages,
    "edit",
    "filename",
    { file: "unchanged.mjs", oldString: "a", newString: "b" },
    "Applied edit to unchanged.mjs"
  )
  const afterFilename = await filenameEdit.contextHook({ agent: "build", messages: filenameMessages })
  assert.deepEqual(afterFilename.guidance, [])
  assert.ok(afterFilename.tools.read)
})

test("compaction in research mode keeps prior rounds before focused mode", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate." }]
  observedCall(messages, "read", "r1", { path: "a.mjs" }, "Source A")
  assert.deepEqual((await f.contextHook({ agent: "build", messages })).guidance, [])
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = [{ role: "user", content: "Compacted summary" }]
  const afterCompaction = await f.contextHook({ agent: "build", messages: resumed })
  assert.doesNotMatch(afterCompaction.guidance.map(part => part.text).join("\n"), /Research is closed/)
  assert.ok(afterCompaction.tools.read)
  observedCall(resumed, "read", "r2", { path: "b.mjs" }, "Source B")
  const focused = await f.contextHook({ agent: "build", messages: resumed })
  assert.match(focused.guidance[0].text, /2 research rounds/)
  assert.ok(focused.tools.grep)
})

test("RAGSave-only projects keep the suggested semantic search available in focused mode", async t => {
  const f = await fixture(t)
  fs.mkdirSync(path.join(f.directory, ".ragsave"))
  fs.writeFileSync(path.join(f.directory, ".ragsave", "rag.db"), "")
  const messages = [{ role: "user", content: "Find semantics." }]
  observedCall(messages, "read", "r1", { path: "a.mjs" }, "Source A")
  observedCall(messages, "read", "r2", { path: "b.mjs" }, "Source B")
  const second = await f.contextHook({
    agent: "build",
    messages,
    tools: { read: {}, grep: {}, glob: {}, execute: {}, ragsave_rag_search: {} }
  })
  assert.equal(second.guidance.filter(part => part.text.startsWith("Harness retrieval:")).length, 0)
  assert.ok(second.tools.ragsave_rag_search)
  assert.equal(second.tools.shell, undefined)
  observedCall(messages, "glob", "gl3", { pattern: "*.mjs" }, "Source C")
  const event = await f.contextHook({
    agent: "build",
    messages,
    tools: { read: {}, grep: {}, glob: {}, execute: {}, ragsave_rag_search: {} }
  })
  const reminder = event.guidance.find(part => part.text.startsWith("Harness retrieval:"))
  assert.ok(reminder)
  assert.match(reminder.text, /RAGSave/)
  assert.doesNotMatch(reminder.text, /TokenSave/)
  assert.match(reminder.text, /semantic/)
  assert.ok(event.tools.ragsave_rag_search)
  await assert.doesNotReject(f.before({ tool: "ragsave_rag_search", input: { query: "semantic" } }))
})

test("research state carries into a bound plan without imposing one on small tasks", async t => {
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Small fix." }]
  observedCall(messages, "read", "r1", { path: "a.mjs" }, "Source")
  const first = await f.contextHook({ agent: "build", messages })
  assert.deepEqual(first.guidance, [])
  assert.equal(fs.existsSync(path.join(f.directory, ".opencode")), false)

  const plan = await createPlan(f.context, {
    sessionID: "session",
    directory: f.directory,
    objective: "Continue with a bound plan",
    stage: "implementation"
  })
  observedCall(messages, "read", "r2", { path: "b.mjs" }, "Source B")
  const focused = await f.contextHook({ agent: "build", messages })
  assert.match(focused.guidance[0].text, /2 research rounds/)
  observedCall(messages, "edit", "plan-edit", { file: plan.file, oldString: "x", newString: "y" }, "Applied")
  observedCall(messages, "read", "r3", { path: "c.mjs" }, "Source C")
  assert.match((await f.contextHook({ agent: "build", messages })).guidance[0].text, /3 research rounds/)
})

test("auto-continuation keeps the research budget and used recoveries", async t => {
  const f = await fixture(t)
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const messages = [{ role: "user", content: "Continue the task." }]
  for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
    observedCall(messages, "read", "r" + i, { path: `file-${i}.mjs` }, `Source ${i}`)
  await f.contextHook({ agent: "build", messages })
  await assert.doesNotReject(f.before({ agent: "build", tool: "read", input: { path: "one.mjs" } }))

  f.guard.startTurn("session", { continuation: true, agent: "build" })
  assert.equal((await f.contextHook({ agent: "build", messages })).guidance[0].text, `Harness research: ${actionText}`)
  await assert.rejects(
    f.before({ agent: "build", tool: "read", input: { path: "one.mjs" } }),
    /Research is closed/
  )
  await assert.doesNotReject(
    f.before({ agent: "build", tool: "read", input: { path: "two.mjs" } })
  )

  f.guard.startTurn("session", { agent: "build" })
  const fresh = [{ role: "user", content: "New task." }, { role: "assistant", content: [{ type: "tool-call", name: "read", id: "new", input: { path: "new.mjs" } }] }, { role: "tool", content: [{ type: "tool-result", name: "read", id: "new", result: { type: "text", value: "New source" } }] }]
  assert.deepEqual((await f.contextHook({ agent: "build", messages: fresh })).guidance, [])
})

test("research and retrieval guidance stay in the message tail without changing the system prefix", async t => {
  const f = await fixture(t)
  const system = [{ type: "text", text: "Stable harness instruction prefix." }]
  const messages = [{ role: "user", content: "Investigate." }]
  observedCall(messages, "grep", "g1", { pattern: "one" }, "One")
  const first = await f.contextHook({ system, messages })
  assert.deepEqual(first.system, system)
  assert.deepEqual(first.guidance, [])

  observedCall(messages, "grep", "g2", { pattern: "two" }, "Two")
  const second = await f.contextHook({ system, messages })
  assert.deepEqual(second.system, system)
  assert.match(second.guidance[0].text, /Harness research:/)
  assert.equal(second.messages.at(-1).role, "user")
  assert.equal(second.messages.at(-1).content[0].text, second.guidance[0].text)
  assert.equal(second.messages.at(-2).role, "tool")

  const indexed = await fixture(t)
  fs.mkdirSync(path.join(indexed.directory, ".tokensave"))
  fs.writeFileSync(path.join(indexed.directory, ".tokensave/tokensave.db"), "")
  const retrievalMessages = [{ role: "user", content: "Read sources." }]
  observedCall(retrievalMessages, "read", "r1", { path: "a.mjs" }, "A")
  observedCall(retrievalMessages, "read", "r2", { path: "b.mjs" }, "B")
  observedCall(retrievalMessages, "read", "r3", { path: "c.mjs" }, "C")
  const retrieval = await indexed.contextHook({ system, messages: retrievalMessages })
  assert.deepEqual(retrieval.system, system)
  assert.ok(retrieval.guidance.some(({ text }) => text.startsWith("Harness retrieval:")))
})

test("same successful check counts again only after a real edit and never on replay", async t => {
  const f = await fixture(t)
  const stop = contextPolicy.opencode.researchStopAfter
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const messages = [{ role: "user", content: "Fix and verify." }]
  const check = id => observedCall(messages, "shell", id, { command: "node --test a.test.mjs" }, "Tests passed")
  const reads = prefix => {
    for (let i = 1; i <= stop; i++)
      observedCall(messages, "read", `${prefix}${i}`, { path: `${prefix}${i}.mjs` }, `Source ${prefix}${i}`)
  }
  check("test1")
  observedCall(messages, "edit", "fix", { file: "a.mjs", oldString: "a", newString: "b" }, "Applied")
  reads("r")
  assert.equal((await f.contextHook({ agent: "build", messages })).guidance[0].text, `Harness research: ${actionText}`)

  check("test2")
  const accepted = await f.contextHook({ agent: "build", messages })
  assert.deepEqual(accepted.guidance, [])
  assert.ok(accepted.tools.read)

  reads("s")
  assert.equal((await f.contextHook({ agent: "build", messages })).guidance[0].text, `Harness research: ${actionText}`)
  check("test3")
  assert.equal((await f.contextHook({ agent: "build", messages })).guidance[0].text, `Harness research: ${actionText}`)

  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = [{ role: "user", content: "Compacted summary" }]
  observedCall(resumed, "shell", "test1", { command: "node --test a.test.mjs" }, "Tests passed")
  observedCall(resumed, "shell", "test2", { command: "node --test a.test.mjs" }, "Tests passed")
  const replay = await f.contextHook({ agent: "build", messages: resumed })
  const replayText = replay.messages.map(message => message.content?.[0]?.text ?? "").join("\n")
  assert.equal(replay.tools.read, undefined)
  assert.ok(replayText.includes(`Harness research: ${actionText}`))
})

test("compaction resume emits one mode instruction and a closed plan does not stick", async t => {
  const stop = contextPolicy.opencode.researchStopAfter
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const f = await fixture(t)
  const messages = [{ role: "user", content: "Investigate." }]
  for (let i = 1; i <= stop; i++)
    observedCall(messages, "read", "r" + i, { path: `r-${i}.mjs` }, `Source ${i}`)
  await f.contextHook({ agent: "build", messages })
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = [{ role: "user", content: "Compacted summary" }]
  const open = await f.contextHook({ agent: "build", messages: resumed })
  const joined = open.messages.map(message => message.content?.[0]?.text ?? "").join("\n")
  assert.equal(joined.split(`Harness research: ${actionText}`).length - 1, 1)

  const closed = await fixture(t)
  const plan = await createPlan(closed.context, {
    sessionID: "session", directory: closed.directory, objective: "Finished work"
  })
  const closedMessages = [{ role: "user", content: "Investigate." }]
  for (let i = 1; i <= stop; i++)
    observedCall(closedMessages, "read", "c" + i, { path: `c-${i}.mjs` }, `Source ${i}`)
  await closed.contextHook({ agent: "build", messages: closedMessages })
  await closed.sessionHooks.get("compaction")({ sessionID: "session" })
  closed.guard.finishCompaction("session", true)
  await closed.context.storage.set(planKey("session"), { ...plan, completedAt: Date.now() })
  const closedResumed = [{ role: "user", content: "Compacted summary" }]
  const afterClose = await closed.contextHook({ agent: "build", messages: closedResumed })
  const closedJoined = afterClose.messages.map(message => message.content?.[0]?.text ?? "").join("\n")
  assert.doesNotMatch(closedJoined, /Research is closed/)
  assert.ok(afterClose.tools.read)
  assert.deepEqual((await closed.contextHook({ agent: "build", messages: closedResumed })).guidance, [])
  await assert.doesNotReject(closed.before({ agent: "build", tool: "read", input: { path: "next.mjs" } }))

  closed.guard.startTurn("session", { agent: "build" })
  const fresh = [{ role: "user", content: "New task." }]
  for (let i = 1; i <= stop; i++)
    observedCall(fresh, "read", "n" + i, { path: `n-${i}.mjs` }, `Source ${i}`)
  const freshEvent = await closed.contextHook({ agent: "build", messages: fresh })
  assert.equal(freshEvent.guidance[0].text, `Harness research: ${actionText}`)
  assert.equal(freshEvent.tools.read, undefined)
})

test("compaction resume keeps a new task protected after an older completed plan", async t => {
  const stop = contextPolicy.opencode.researchStopAfter
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const f = await fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "session", directory: f.directory, objective: "Finished work"
  })
  await f.context.storage.set(planKey("session"), { ...plan, completedAt: Date.now() - 1000 })
  f.guard.startTurn("session", { agent: "build" })
  const messages = [{ role: "user", content: "New ordinary task." }]
  for (let i = 1; i <= stop; i++)
    observedCall(messages, "read", "n" + i, { path: `n-${i}.mjs` }, `Source ${i}`)
  await f.contextHook({ agent: "build", messages })
  await f.sessionHooks.get("compaction")({ sessionID: "session" })
  f.guard.finishCompaction("session", true)
  const resumed = [{ role: "user", content: "Compacted summary" }]
  const event = await f.contextHook({ agent: "build", messages: resumed })
  assert.equal(event.guidance[0]?.text, `Harness research: ${actionText}`)
  assert.equal(event.tools.read, undefined)
})

test("execute-wrapped context_cache verify counts only VERIFIED evidence", async t => {
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const setup = async () => {
    const f = await fixture(t)
    const messages = [{ role: "user", content: "Investigate." }]
    for (let i = 1; i <= contextPolicy.opencode.researchStopAfter; i++)
      observedCall(messages, "read", "r" + i, { path: `r-${i}.mjs` }, `Source ${i}`)
    return { f, messages, action: () => f.contextHook({ agent: "build", messages }) }
  }
  const base = await setup()
  assert.equal((await base.action()).guidance[0].text, `Harness research: ${actionText}`)
  for (const [id, value] of [
    ["exec-control", '[{"id":"AC-01","status":"PENDING"}]'],
    ["exec-open", '[{"id":"AC-01","status":"OPEN"}]'],
    ["exec-arbitrary", '[{"id":"AC-01","status":"verified"}]'],
    ["exec-unverified", '[{"id":"AC-01","status":"UNVERIFIED"}]']
  ]) {
    observedCall(base.messages, "execute", id,
      { code: "return await tools.context_cache({ action: 'verify' })" }, value)
    assert.equal((await base.action()).guidance[0].text, `Harness research: ${actionText}`, id)
  }
  const verifiedEntry = [{ id: "AC-01", status: "VERIFIED" }]
  for (const [id, code, value] of [
    ["exec-array", "return await tools.context_cache({ action: 'verify' })", JSON.stringify(verifiedEntry)],
    ["exec-stringified", "return JSON.stringify(await tools.context_cache({ action: 'verify' }))", JSON.stringify(JSON.stringify(verifiedEntry))],
    ["exec-nested", "return JSON.stringify(await tools.context_cache({ action: 'verify' }))", JSON.stringify({ status: JSON.stringify(verifiedEntry) })]
  ]) {
    const scenario = await setup()
    assert.equal((await scenario.action()).guidance[0].text, `Harness research: ${actionText}`, id)
    observedCall(scenario.messages, "execute", id, { code }, value)
    const verified = await scenario.action()
    assert.deepEqual(verified.guidance, [], id)
    assert.ok(verified.tools.read, id)
  }
})
