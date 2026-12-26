import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { applyIndexedRetrievalDirective, registerRetrievalRouting } from "../../opencode/retrieval-routing.mjs"

test("retrieval guidance reaches native tools without changing execution or schemas", async () => {
  const execute = async () => ({ content: "original result" })
  const tools = new Map(["read", "grep", "glob", "shell", "skill", "execute", "tokensave_tokensave_read", "edit"].map(name => [name, { name, description: `Original ${name}`, input: { type: "object" }, execute }]))
  const context = { tool: { hook: async () => {}, transform: async transform => transform({ get: name => tools.get(name), update: (name, update) => update(tools.get(name)) }) } }

  await registerRetrievalRouting(context)

  for (const name of ["read", "grep", "glob", "shell", "execute"]) {
    const { description } = tools.get(name)
    assert.doesNotMatch(description, /call tokensave_status|demonstrated MCP\/coverage limitation/, name)
    assert.match(description, /^Exact lookup: native\. Structural \(TokenSave\) and semantic \(RAGSave\): load tokensave-routing\./)
    assert.ok(description.endsWith(`\n\nOriginal ${name}`))
  }
  assert.match(tools.get("shell").description, /never scan \/ or the home tree/)
  assert.match(tools.get("shell").description, /never a placeholder or background shell/)
  assert.match(tools.get("shell").description, /Prefer bounded native read\/grep\/glob/)
  assert.match(tools.get("shell").description, /use shell for pipelines, scripting, git and temporary or outside files/)
  assert.match(tools.get("skill").description, /Load only a skill whose described scope this task actually touches/)
  assert.equal(tools.get("skill").description.includes("before project exploration"), false)
  assert.match(tools.get("skill").description, /returned Base directory/)
  assert.match(tools.get("execute").description, /discover only missing operations and reuse known schemas/)
  assert.match(tools.get("execute").description, /Narrow paths, ranges and limits before the call; do not slice serialized MCP results/)
  for (const name of ["execute", "tokensave_tokensave_read"]) {
    assert.match(tools.get(name).description, /Locate unknown file paths before reading/)
    assert.match(tools.get(name).description, /Resolve skill links from the skill's Base directory, not the project root/)
  }
  assert.equal(tools.get("edit").description, "Original edit")
  for (const tool of tools.values()) {
    assert.equal(tool.execute, execute)
    assert.deepEqual(tool.input, { type: "object" })
    assert.deepEqual(await tool.execute(), { content: "original result" })
  }
  const before = structuredClone([...tools.values()].map(({ name, description }) => ({ name, description })))
  await registerRetrievalRouting(context)
  assert.deepEqual([...tools.values()].map(({ name, description }) => ({ name, description })), before)
})

test("routing supports clients with only a subset of native tools", async () => {
  await registerRetrievalRouting({ tool: { hook: async () => {}, transform: async transform => transform({ get: () => undefined, update: () => assert.fail("missing tool updated") }) } })
})

test("the TokenSave namespace repair preserves regular Code Mode programs", async () => {
  const hooks = new Map()
  await registerRetrievalRouting({
    tool: { transform: async () => {}, hook: async (name, hook) => hooks.set(name, hook) }
  })
  const before = hooks.get("execute.before")

  for (const [tool, code] of [
    ["execute", 'return await tools.tokensave.tokensave_read({file:"source.mjs"});'],
    ["execute", 'return "tools.tokensave_read({})";'],
    ["execute", "/* tools.tokensave_read({}) */\nreturn 42;"],
    ["execute", "/*\n  tools.tokensave_read({})\n*/\nreturn 42;"],
    ["execute", 'const text = `\n  tools.tokensave_read({file:"a"})\n`;\nreturn text;'],
    ["execute", "return /tools.tokensave_read()/.source;"],
    ["execute", "const tools = { tokensave_read: () => 42 };\nreturn tools.tokensave_read();"],
    ["execute", "const { tools } = source;\nreturn tools.tokensave_read();"],
    ["execute", "function run(tools) {\n  return tools.tokensave_read();\n}"],
    ["execute", "const run = tools => tools.tokensave_read();"],
    ["execute", "const service = { run(tools) { return tools.tokensave_read(); } };"],
    ["execute", "function run(...tools) { return tools.tokensave_read(); }"],
    ["execute", "return service . tools.tokensave_read();"],
    ["execute", "return tools.tokensave_read_other({});"],
    ["execute", "return tools.rag_index({});"],
    ["shell", "return await tools.tokensave_read({});"]
  ]) {
    const input = { code }
    const event = { tool, input }
    await before(event)
    assert.deepEqual(event.input, { code })
  }
})

test("the namespace repair qualifies multiline, search and RAG calls", async () => {
  const hooks = new Map()
  await registerRetrievalRouting({
    tool: { transform: async () => {}, hook: async (name, hook) => hooks.set(name, hook) }
  })
  const before = hooks.get("execute.before")

  for (const [code, expected] of [
    ['return tools.tokensave_read({file:"a"});', 'return tools.tokensave.tokensave_read({file:"a"});'],
    ['return await tools.tokensave_search({query:"a"});', 'return await tools.tokensave.tokensave_search({query:"a"});'],
    ['const a = 1\n  return tools.tokensave_status({});', 'const a = 1\n  return tools.tokensave.tokensave_status({});'],
    ['return tools.rag_search({query:"a"});', 'return tools.ragsave.rag_search({query:"a"});'],
    ['return tools.tokensave_tokensave_read({file:"a"});', 'return tools.tokensave.tokensave_read({file:"a"});'],
    ['tools.rag_status({});', 'tools.ragsave.rag_status({});'],
    ['const hit = await tools.tokensave_read({file:"a"});', 'const hit = await tools.tokensave.tokensave_read({file:"a"});'],
    ['if (ok) return tools.tokensave_search({query:"a"});', 'if (ok) return tools.tokensave.tokensave_search({query:"a"});'],
    ['const a = tools.tokensave_status({}), b = tools.rag_status({});', 'const a = tools.tokensave.tokensave_status({}), b = tools.ragsave.rag_status({});'],
    ['return tools.tokensave_tokensave_context({task:"a"});', 'return tools.tokensave.tokensave_context({task:"a"});'],
    ['return tools.tokensave_diff({});', 'return tools.tokensave.tokensave_diff({});'],
    ['return `${tools.tokensave_read({file:"a"})}`;', 'return `${tools.tokensave.tokensave_read({file:"a"})}`;'],
    ['return tools.tokensave_read ({file:"a"});', 'return tools.tokensave.tokensave_read ({file:"a"});']
  ]) {
    const event = { tool: "execute", input: { code } }
    await before(event)
    assert.equal(event.input.code, expected)
  }

  const shell = { tool: "shell", input: { code: 'return tools.tokensave_read({});' } }
  await before(shell)
  assert.equal(shell.input.code, 'return tools.tokensave_read({});')
})

test("retrieval routing advertises both exact and indexed routes without repeated discovery", async () => {
  const names = ["read", "grep", "glob", "shell", "skill", "execute"]
  const tools = new Map(names.map(name => [name, { description: name }]))
  const editor = { get: name => tools.get(name), update: (name, fn) => fn(tools.get(name)) }
  let hook
  const context = { tool: {
    transform: async fn => { fn(editor); fn(editor) },
    hook: async (name, fn) => { assert.equal(name, "execute.before"); hook = fn }
  } }
  await registerRetrievalRouting(context)
  for (const name of ["read", "grep", "glob", "shell", "execute"]) {
    const description = tools.get(name).description
    assert.match(description, /Exact lookup: native/)
    assert.match(description, /Structural \(TokenSave\) and semantic \(RAGSave\): load tokensave-routing/)
    assert.equal(description.split("load tokensave-routing").length, 2)
  }
  assert.match(tools.get("execute").description, /discover only missing operations and reuse known schemas/)
  const cases = [
    ["return await tools.tokensave.tokensave_callers({symbol:'x'})", "return await tools.tokensave.tokensave_callers({symbol:'x'})"],
    ["return await tools.tokensave_callers({symbol:'x'})", "return await tools.tokensave.tokensave_callers({symbol:'x'})"],
    ["return await tools.rag_search({query:'x'})", "return await tools.ragsave.rag_search({query:'x'})"],
    ["return await tools.tokensave.tokensave_diff_context({})", "return await tools.tokensave.tokensave_diff_context({})"],
    ["return 'tools.tokensave_callers({})'", "return 'tools.tokensave_callers({})'"]
  ]
  for (const [code, expected] of cases) {
    const event = { tool: "execute", input: { code, other: true } }
    hook(event)
    assert.deepEqual(event.input, { code: expected, other: true })
  }
})

const skillBody = () => fs.readFileSync(new URL("../../skills/tokensave-routing/SKILL.md", import.meta.url), "utf8")
  .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
  .trim()

async function routingFixture(t, markers = { tokensave: true, ragsave: true }, get) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-retrieval-routing-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  if (markers.tokensave) {
    fs.mkdirSync(path.join(directory, ".tokensave"))
    fs.writeFileSync(path.join(directory, ".tokensave/tokensave.db"), "")
  }
  if (markers.ragsave) {
    fs.mkdirSync(path.join(directory, ".ragsave"))
    fs.writeFileSync(path.join(directory, ".ragsave/rag.db"), "")
  }
  const sessionHooks = new Map()
  const toolHooks = new Map()
  await registerRetrievalRouting({
    location: { directory },
    session: { get, hook: async (name, hook) => sessionHooks.set(name, hook) },
    tool: {
      transform: async () => {},
      hook: async (name, hook) => toolHooks.set(name, hook)
    }
  })
  const contextHook = async (event = {}) => {
    const handler = sessionHooks.get("context")
    assert.equal(typeof handler, "function", "indexed routing must register a context hook")
    const result = {
      sessionID: "session",
      system: [],
      messages: [{ role: "user", content: "Explain callers of parseSource and the semantic parser design." }],
      tools: { read: {}, grep: {}, glob: {}, skill: {}, execute: {} },
      ...event
    }
    await handler(result)
    return result
  }
  return { directory, contextHook, toolHooks }
}

const routeText = (event) => event.system
  .filter(part => part.type === "text" && part.text.startsWith("Harness indexed retrieval route:"))
  .map(part => part.text)
  .join("\n")

test("routing follows the session directory for context and child prompts", async t => {
  const { directory } = await routingFixture(t, { ragsave: true })
  const { contextHook, toolHooks } = await routingFixture(t, { tokensave: true }, async () => ({ location: { directory } }))
  const child = { sessionID: "session", tool: "subagent", input: { prompt: "Locate behavior" } }
  await toolHooks.get("execute.before")(child)
  for (const text of [routeText(await contextHook()), child.input.prompt]) {
    assert.match(text, /rag_search first/)
    assert.doesNotMatch(text, /tools\.tokensave/)
  }
})

test("an indexed project keeps one stable compact routing block independent of skill state", async (t) => {
  const { contextHook } = await routingFixture(t)
  const body = skillBody()

  const first = await contextHook()
  const route = routeText(first)
  assert.match(route, /TokenSave \(\.tokensave\/\)/)
  assert.match(route, /RAGSave \(\.ragsave\/rag\.db\)/)
  assert.match(route, /Exact path\/text lookup stays native/)
  assert.match(route, /Prefer native read\/grep\/glob over shell sed\/cat\/head\/tail for simple bounded reads/)
  assert.match(route, /tools\.tokensave\.tokensave_status/)
  assert.match(route, /tools\.tokensave\.tokensave_search/)
  assert.match(route, /tools\.tokensave\.tokensave_callers/)
  assert.match(route, /tools\.tokensave\.tokensave_impact/)
  assert.match(route, /tools\.ragsave\.rag_status/)
  assert.match(route, /tools\.ragsave\.rag_search/)
  assert.match(route, /behavior or symptom.*rag_search first.*TokenSave.*callers/)
  assert.match(route, /load tokensave-routing once when its current instructions are missing/)
  assert.match(route, /Do not repeat status\/discovery, re-read evidence already in context, or reload a skill whose current text is retained/)
  assert.equal(route.includes(body), false, "full tokensave-routing body must not be injected into the system route")
  assert.equal(route.includes("## Tool selection"), false)
  assert.ok(route.length < 1200, `route block must stay compact: ${route.length}`)
  assert.equal(routeText(await contextHook()), route, "route block must be stable across identical calls")

  const loaded = [
    { role: "assistant", content: [{ type: "tool-call", name: "skill", id: "skill-1", input: { id: "tokensave-routing" } }] },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        name: "skill",
        id: "skill-1",
        result: {
          type: "text",
          value: `<skill_content name="tokensave-routing">\n# Skill: tokensave-routing\n\n${body}\n</skill_content>`
        }
      }]
    }
  ]
  assert.equal(routeText(await contextHook({ messages: loaded })), route, "loaded skill must not change the system route")

  const compacted = await contextHook({
    messages: [{
      role: "user",
      content: [{ type: "text", text: "Harness resume after compaction:\nActive skills before compaction: tokensave-routing. Reload only a skill whose text is missing from the current context or has changed; a name alone does not prove its text is loaded." }]
    }]
  })
  assert.equal(routeText(compacted), route, "compaction must not change the system route")

  const stale = await contextHook({
    messages: [
      {
        role: "tool",
        content: [{
          type: "tool-result",
          name: "skill",
          id: "stale",
          result: { type: "text", value: "[harness: current skill instructions retained in tool call compacted-skill; use that version.]" }
        }]
      }
    ]
  })
  assert.equal(routeText(stale), route, "stale projection must not change the system route")

  const duplicate = await contextHook({
    system: [
      { type: "text", text: route },
      { type: "text", text: "Keep unrelated system text." }
    ]
  })
  assert.equal(duplicate.system.filter(part => part.text?.startsWith("Harness indexed retrieval route:")).length, 1)
  assert.ok(duplicate.system.some(part => part.text === "Keep unrelated system text."))
  assert.equal(routeText(duplicate), route)
})

test("index markers decide the indexed route while exact lookup remains native", async (t) => {
  const tokensaveOnly = await routingFixture(t, { tokensave: true, ragsave: false })
  const tsRoute = routeText(await tokensaveOnly.contextHook())
  assert.match(tsRoute, /TokenSave \(\.tokensave\/\) is available for structural questions/)
  assert.match(tsRoute, /no RAGSave marker/)
  assert.doesNotMatch(tsRoute, /RAGSave \(\.ragsave\/rag\.db\) is available/)
  assert.match(tsRoute, /tools\.tokensave\.tokensave_search/)
  assert.doesNotMatch(tsRoute, /tools\.ragsave\.rag_search/)

  const ragsaveOnly = await routingFixture(t, { tokensave: false, ragsave: true })
  const ragRoute = routeText(await ragsaveOnly.contextHook())
  assert.match(ragRoute, /RAGSave \(\.ragsave\/rag\.db\) is available for semantic questions/)
  assert.match(ragRoute, /no TokenSave marker/)
  assert.doesNotMatch(ragRoute, /TokenSave \(\.tokensave\/\) is available/)
  assert.match(ragRoute, /tools\.ragsave\.rag_search/)
  assert.doesNotMatch(ragRoute, /tools\.tokensave\.tokensave_search/)

  const unindexed = await routingFixture(t, { tokensave: false, ragsave: false })
  const exactTools = { read: {}, grep: {}, glob: {}, skill: {}, execute: {} }
  const event = await unindexed.contextHook({ tools: exactTools })
  assert.equal(routeText(event), "")
  assert.equal(event.system.length, 0)
  assert.deepEqual(event.tools, exactTools)
  const before = unindexed.toolHooks.get("execute.before")
  const native = { tool: "read", input: { path: "source.mjs" } }
  await before(native)
  assert.deepEqual(native.input, { path: "source.mjs" })

  const indexed = await routingFixture(t)
  const indexedEvent = await indexed.contextHook()
  assert.match(routeText(indexedEvent), /Exact path\/text lookup stays native/)
  assert.ok(indexedEvent.tools.read && indexedEvent.tools.grep && indexedEvent.tools.execute)
})

test("subagent prompts get the indexed retrieval directive only in indexed projects", async (t) => {
  const indexedDirectory = await routingFixture(t, { tokensave: true, ragsave: true })
  const indexedEvent = {
    tool: "subagent",
    input: { agent: "explore", prompt: "Find callers of parseSource." }
  }
  assert.equal(applyIndexedRetrievalDirective(indexedEvent, indexedDirectory.directory), true)
  assert.match(indexedEvent.input.prompt, /Find callers of parseSource\./)
  assert.match(indexedEvent.input.prompt, /Harness indexed retrieval:/)
  assert.match(indexedEvent.input.prompt, /tools\.tokensave\.tokensave_callers/)
  assert.match(indexedEvent.input.prompt, /tools\.ragsave\.rag_search/)
  assert.match(indexedEvent.input.prompt, /behavior or symptom.*rag_search first.*TokenSave.*callers/)
  assert.match(indexedEvent.input.prompt, /prefer native read\/grep\/glob over shell commands such as sed -n/)
  assert.match(indexedEvent.input.prompt, /Do not re-read evidence already in context/)
  const applied = indexedEvent.input
  assert.equal(applyIndexedRetrievalDirective(indexedEvent, indexedDirectory.directory), false)
  assert.deepEqual(indexedEvent.input, applied, "directive must not be appended twice")

  const resumed = {
    tool: "subagent",
    input: { agent: "explore", prompt: "Continue child work.", sessionID: "ses_child" }
  }
  assert.equal(applyIndexedRetrievalDirective(resumed, indexedDirectory.directory), false)
  assert.equal(resumed.input.prompt, "Continue child work.")

  const tokensaveOnly = await routingFixture(t, { tokensave: true, ragsave: false })
  const tsEvent = { tool: "subagent", input: { agent: "explore", prompt: "Trace callers." } }
  assert.equal(applyIndexedRetrievalDirective(tsEvent, tokensaveOnly.directory), true)
  assert.match(tsEvent.input.prompt, /tools\.tokensave\.tokensave_callers/)
  assert.doesNotMatch(tsEvent.input.prompt, /tools\.ragsave/)

  const unindexed = await routingFixture(t, { tokensave: false, ragsave: false })
  const nativeEvent = { tool: "subagent", input: { agent: "explore", prompt: "Plain task." } }
  assert.equal(applyIndexedRetrievalDirective(nativeEvent, unindexed.directory), false)
  assert.deepEqual(nativeEvent.input, { agent: "explore", prompt: "Plain task." })
})
