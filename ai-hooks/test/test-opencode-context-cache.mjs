import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"
import { deduplicateContext } from "../../opencode/context-cache.mjs"
import { harnessInstructionFiles } from "../../opencode/instructions.mjs"
import { continuationSummaryPrompt, readHandoffPrompt } from "../bin/context-policy.mjs"

const source = `file: source.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n${"source evidence\n".repeat(60)}`
const result = (id, value = source, name = "execute") => ({ role: "tool", content: [{ type: "tool-result", id, name, result: { type: "text", value } }] })

test("context keeps one complete identical MCP read without mutating stored history", () => {
  const messages = [result("first"), result("second")]
  const before = structuredClone(messages)

  const projected = deduplicateContext(messages)

  assert.equal(projected[0].content[0].result.value, source)
  assert.match(projected[1].content[0].result.value, /retained in tool call first/)
  assert.ok(JSON.stringify(projected).length < JSON.stringify(messages).length)
  assert.deepEqual(messages, before)
})

test("read reuse ignores changing TokenSave metrics and keeps a resolvable original", () => {
  const first = `${source}\n\ntokensave_metrics: before=10 after=20 result=15 saved=0`
  const second = `${source}\n\ntokensave_metrics: before=20 after=20 result=15 saved=0`
  const projected = deduplicateContext([result(undefined, first), result("first", first), result("second", second)])
  assert.equal(projected[0].content[0].result.value, first)
  assert.equal(projected[1].content[0].result.value, first)
  assert.match(projected[2].content[0].result.value, /retained in tool call first/)
})

test("JSON MCP reads with native metrics deduplicate only complete identical results", () => {
  const body = Array.from({ length: 60 }, (_, index) => `${index + 1}\tsource evidence`).join("\n")
  const value = { file: "source.mjs", mode: "lines", digest: "a".repeat(64), body }
  const json = `${JSON.stringify(value, null, 2)}\n\ntokensave_metrics: before=10 after=20 result=15 saved=0`
  const messages = [result("first", json), result("second", json)]

  assert.match(deduplicateContext(messages)[1].content[0].result.value, /tool call first/)
  assert.equal(messages[1].content[0].result.value, json)
  for (const changed of [JSON.stringify({ ...value, unchanged: true }), json + "\n[full_result=/tmp/truncated]"]) {
    assert.equal(deduplicateContext([result("a", changed), result("b", changed)])[1].content[0].result.value, changed)
  }
  const changed = JSON.stringify({ ...value, body: body + "changed" })
  assert.equal(deduplicateContext([result("first", json), result("changed", changed)])[1].content[0].result.value, changed)
})

test("changed, truncated, uncertain and generic tool outputs remain complete", () => {
  for (const [value, name] of [[source.replace("source evidence", "changed evidence"), "execute"], [source + "\nfull_result=/tmp/log", "execute"], ["ordinary shell output".repeat(60), "shell"]]) {
    const messages = [result("first"), result("second", value, name)]
    assert.equal(deduplicateContext(messages)[1].content[0].result.value, value)
  }
  const providerExecuted = result("remote")
  providerExecuted.content[0].providerExecuted = true
  assert.deepEqual(deduplicateContext([result("first"), providerExecuted])[1], providerExecuted)
})

test("compaction, handoff and separate sessions cannot retain a missing original", () => {
  deduplicateContext([result("old"), result("duplicate")])

  for (const messages of [[result("duplicate")], [result("new-session")], [result("after-handoff")]]) {
    assert.equal(deduplicateContext(messages)[0].content[0].result.value, source)
  }
})

test("multi-block read results are deduplicated while file and JSON results remain untouched", () => {
  const first = result("first")
  first.content[0].result = { type: "content", value: [{ type: "text", text: source }, { type: "text", text: "Relevant metadata" }] }
  const second = structuredClone(first)
  second.content[0].id = "second"
  assert.match(deduplicateContext([first, second])[1].content[0].result.value, /tool call first/)
  for (const value of [{ type: "json", value: { source } }, { type: "content", value: [{ type: "text", text: source }, { type: "file", uri: "file:///image", mime: "image/png" }] }]) {
    first.content[0].result = value
    second.content[0].result = structuredClone(value)
    assert.deepEqual(deduplicateContext([first, second])[1], second)
  }
})

test("identical skill text is elided only while its complete version remains in the request", () => {
  const text = "Applicable skill instructions\n".repeat(40)
  const messages = [result("skill-first", text, "skill"), result("skill-second", text, "skill")]

  assert.match(deduplicateContext(messages)[1].content[0].result.value, /skill-first/)
  assert.equal(deduplicateContext(messages.slice(1))[0].content[0].result.value, text)
  assert.equal(deduplicateContext([messages[0], result("updated", text + "changed", "skill")])[1].content[0].result.value, text + "changed")
})

test("OpenCode native instructions deliver the skill policy once without the client-specific reminder", () => {
  const core = fs.readFileSync(harnessInstructionFiles[0], "utf8")
  const agents = fs.readFileSync(harnessInstructionFiles[1], "utf8")
  assert.match(core, /## Skills and hooks/)
  assert.match(core, /Never load the same skill twice in a session/)
  assert.equal(core.includes("## Skill reminder"), false)
  assert.match(agents, /## Subagent delegation/)
})

test("the continuation prompt stays policy owned", () => {
  assert.equal(readHandoffPrompt(), continuationSummaryPrompt)
  assert.doesNotMatch(
    readHandoffPrompt(),
    /Base directory for this skill|name: handoff/
  )
})
