import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"
import { deduplicateContext } from "../../opencode/context-cache.mjs"
import { harnessInstructionFiles, projectHarnessInstructions } from "../../opencode/instructions.mjs"
import { continuationSummaryPrompt } from "../bin/context-policy.mjs"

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

function numberedRead(file, start, digest = "a".repeat(64)) {
  const rows = Array.from({ length: 60 }, (_, index) => `${start + index}\tsource evidence`).join("\n")
  return `file: ${file}\nmode: lines\ndigest: ${digest}\ntoken_count: 600\n\n${rows}`
}

test("reuses exact reads across different Execute batches and preserves the other results", (t) => {
  const shared = numberedRead("source.mjs", 4)
  const metrics = "\n\ntokensave_metrics: before=20 after=20 result=15 saved=0"
  const firstValue = JSON.stringify([shared, numberedRead("other.mjs", 1)])
  const secondValue = [
    { status: "fulfilled", value: shared + metrics },
    { status: "fulfilled", value: numberedRead("source.mjs", 5) },
    { status: "rejected", reason: "catalog unavailable" }
  ]
  return Promise.all(["text", "content"].map(type => t.test(type, () => {
    const first = result("first", firstValue)
    const second = result("second", JSON.stringify(secondValue))
    if (type === "content") {
      for (const { content: [part] } of [first, second])
        part.result = { type, value: [{ type: "text", text: part.result.value }] }
    }
    const before = structuredClone([first, second])

    const projected = deduplicateContext([first, second])
    const { value } = projected[1].content[0].result
    const output = JSON.parse(type === "text" ? value : value[0].text)

    assert.deepEqual(projected[0], first)
    assert.equal(output[0].status, "fulfilled")
    assert.match(output[0].value, /source\.mjs.*lines 4–63.*tool call first/)
    assert.deepEqual(output.slice(1), secondValue.slice(1))
    assert.ok(JSON.stringify(projected).length < JSON.stringify([first, second]).length)
    assert.deepEqual([first, second], before)
  })))
})

test("Execute batches do not reuse reads across different graph scopes", () => {
  const shared = numberedRead("source.mjs", 4)
  const batch = (id, code) => [
    { role: "assistant", content: [{ type: "tool-call", name: "execute", id, input: { code } }] },
    result(id, JSON.stringify([shared]))
  ]
  const first = batch("first", "return tools.tokensave.tokensave_read({ file: 'source.mjs', graph_root: '/repoA' })")
  const second = batch("second", "return tools.tokensave.tokensave_read({ file: 'source.mjs', graph_root: '/repoB' })")

  const projected = deduplicateContext([...first, ...second])
  assert.deepEqual(projected[3], second[1])
})

test("reuses a whole identical Execute batch even when its individual reads are small", () => {
  const shortRead = numberedRead("source.mjs", 4).split("\n").slice(0, 7).join("\n")
  const batch = JSON.stringify(Array.from({ length: 5 }, () => shortRead))
  const first = result("first", batch)
  const second = result("second", batch)
  const [original, repeated] = deduplicateContext([first, second])
  assert.deepEqual(original, first)
  assert.match(repeated.content[0].result.value, /retained in tool call first/)
})

test("Execute batches keep changed and truncated reads and reads after edits or context loss", () => {
  const shared = numberedRead("source.mjs", 4)
  const batch = (id, read) => result(id, JSON.stringify([read, "another result"]))
  const first = batch("first", shared)
  const again = batch("again", shared)
  const edited = { role: "assistant", content: [{ type: "tool-call", name: "patch" }] }
  const changed = batch("changed", numberedRead("source.mjs", 4, "b".repeat(64)))
  const partial = batch("partial", shared + "\n[full_result=/fixture/truncated]")

  assert.deepEqual(deduplicateContext([first, changed])[1], changed)
  assert.deepEqual(deduplicateContext([first, partial])[1], partial)
  assert.deepEqual(deduplicateContext([partial, again])[1], again)
  assert.deepEqual(deduplicateContext([first, edited, again])[2], again)
  assert.deepEqual(deduplicateContext([again])[0], again)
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

test("a command log that resembles indexed source is never substituted by a read reference", () => {
  const first = result("first", source, "shell")
  const second = result("second", source, "shell")
  assert.deepEqual(deduplicateContext([first, second]), [first, second])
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
  assert.match(agents, /\/tmp\/opencode/)
  assert.match(agents, /finish=length/)
  assert.match(agents, /remove temporary files/)
})

test("the continuation prompt stays policy owned", () => {
  assert.doesNotMatch(
    continuationSummaryPrompt,
    /Base directory for this skill|name: handoff/
  )
})


const skillPair = (id, body, base = "/fixture/skills/demo", suffix = "") => [
  { role: "assistant", content: [{ type: "tool-call", name: "skill", id, input: { id: "demo" } }] },
  result(id, '<skill_content name="demo">\n# Skill: demo\n\n' + body + '\n\nBase directory for this skill: ' + base + '\n</skill_content>' + suffix, "skill")
]

test("skill projection keeps the latest complete version and preserves calls and history", () => {
  const messages = [...skillPair("old", "old"), ...skillPair("new", "current"),
    ...skillPair("repeat", "current", "/fixture/skills/demo", "\n\nHarness repeat guard: this exact skill call already ran as tool call new. Use the current result. Reuse earlier findings only where the evidence still matches."),
    ...skillPair("other", "other", "/other/skills/demo")]
  const original = structuredClone(messages)
  const projected = deduplicateContext(messages)
  assert.match(projected[1].content[0].result.value, /tool call new/)
  assert.equal(projected[3].content[0].result.value, messages[3].content[0].result.value)
  assert.match(projected[5].content[0].result.value, /tool call new/)
  assert.deepEqual(projected[7], messages[7])
  assert.deepEqual(projected[0], messages[0])
  assert.deepEqual(messages, original)
  assert.deepEqual(deduplicateContext(messages.slice(2, 4)), messages.slice(2, 4))
})

test("completed task skill bodies retire only after a new user request", () => {
  const close = [
    { role: "assistant", content: [{ type: "tool-call", name: "context_cache", id: "close", input: { action: "complete" } }] },
    result("close", "Context cache cleared. Plan marked complete: task-1. Other tasks and plan files were preserved.", "context_cache")
  ]
  const messages = [...skillPair("old", "old"), ...close]
  assert.deepEqual(deduplicateContext(messages), messages)
  const user = { role: "user", content: [{ type: "text", text: "Harness skill instructions:\nmy actual request" }] }
  const projected = deduplicateContext([...messages, user])
  assert.match(projected[1].content[0].result.value, /completed task/)
  assert.deepEqual(projected.at(-1), user)
  assert.deepEqual(projected[3], close[1])
})

test("system projection removes only known managed duplicates and stale versions", () => {
  const file = harnessInstructionFiles[0]
  const current = { type: "text", text: "Instructions from: " + file + "\n" + fs.readFileSync(file, "utf8") }
  const old = { type: "text", text: "Instructions from: " + file + "\nold version" }
  const unknown = { type: "text", text: "Instructions from: /other/AGENTS.md\nkeep" }
  const legacy = { type: "text", text: "Harness skill instructions:\nold" }
  const parts = [old, current, unknown, current, legacy, unknown]
  assert.deepEqual(projectHarnessInstructions(parts), [current, unknown, unknown])
  assert.deepEqual(projectHarnessInstructions([old, unknown]), [old, unknown])
})

test("managed skill freshness follows the actual source, not a stored body", () => {
  const base = new URL("../../skills/skill-authoring/", import.meta.url)
  const source = fs.readFileSync(new URL("SKILL.md", base), "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
  const pair = (id, body) => skillPair(id, body, base.href).map(message => ({
    ...message, content: message.content.map(part => part.type === "tool-call"
      ? { ...part, input: { id: "skill-authoring" } }
      : { ...part, result: { ...part.result, value: part.result.value.replace('name="demo"', 'name="skill-authoring"').replace("# Skill: demo", "# Skill: skill-authoring") } })
  }))
  const old = pair("old", "stale body")
  assert.match(deduplicateContext(old)[1].content[0].result.value, /managed skill has changed/)
  const current = pair("current", source.trim())
  assert.deepEqual(deduplicateContext(current), current)
})


test("stale projected skill references cannot target a compacted-away tool call", () => {
  const [call, current] = skillPair("current", "current")
  const staleResult = [{
    role: "tool",
    content: [{
      type: "tool-result",
      id: "stale",
      name: "skill",
      result: { type: "text", value: "[harness: current skill instructions retained in tool call compacted-skill; use that version.]" }
    }]
  }]
  const stale = deduplicateContext([call, ...staleResult])
  assert.doesNotMatch(JSON.stringify(stale), /retained in tool call compacted-skill/)
  assert.match(JSON.stringify(stale), /reload the current skill/i)

  const live = structuredClone(staleResult)
  live[0].content[0].result.value = "[harness: current skill instructions retained in tool call current; use that version.]"
  assert.match(JSON.stringify(deduplicateContext([call, ...live])), /retained in tool call current/)
})

test("direct structural result projection preserves distinct scopes and incomplete evidence", () => {
  const name = "tokensave_tokensave_call_chain"
  const full = "Observed graph evidence ".repeat(80)
  const pair = (id, value, input = { symbol: "x", graph_root: "/project" }) => [
    { role: "assistant", content: [{ type: "tool-call", name, id, input }] },
    result(id, value, name)
  ]
  const a = pair("a", full)
  const b = pair("b", full)
  const projected = deduplicateContext([...a, ...b])
  assert.match(projected[3].content[0].result.value, /tool call a/)
  assert.equal(b[1].content[0].result.value, full)
  const changed = pair("changed", full + "new edge")
  assert.deepEqual(deduplicateContext([...a, ...changed])[3], changed[1])
  const scope = pair("scope", full, { symbol: "x", graph_root: "/other" })
  assert.deepEqual(deduplicateContext([...a, ...scope])[3], scope[1])
  const partial = pair("partial", full + "\n[Output truncated. Continue reading with offset: 4]")
  assert.deepEqual(deduplicateContext([...partial, ...partial])[3], partial[1])
})
