import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { registerRetrievalRouting } from "../../opencode/retrieval-routing.mjs"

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
  assert.match(tools.get("shell").description, /Prefer bounded native tools to shell reads/)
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
    ['return tools.rag_index({});', 'return tools.ragsave.rag_index({});'],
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

const skillDirectory = new URL("../../skills/tokensave-routing/", import.meta.url).pathname.replace(/\/$/, "")
const skillBody = () => fs.readFileSync(new URL("../../skills/tokensave-routing/SKILL.md", import.meta.url), "utf8")
  .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
  .trim()

async function routingFixture(t, markers = { tokensave: true, ragsave: true }) {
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
    session: { hook: async (name, hook) => sessionHooks.set(name, hook) },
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

test("an indexed project supplies the current routing policy before and after compaction", async (t) => {
  const { contextHook } = await routingFixture(t)
  const body = skillBody()

  const first = await contextHook()
  const route = routeText(first)
  assert.match(route, /TokenSave \(\.tokensave\/\)/)
  assert.match(route, /RAGSave \(\.ragsave\/rag\.db\)/)
  assert.match(route, /Exact path\/text lookup stays native/)
  assert.ok(route.includes(body), "current tokensave-routing body must be supplied")
  assert.ok(route.includes(skillDirectory), "skill base directory must be supplied")
  assert.equal(routeText(await contextHook()).includes(body), true)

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
          value: `<skill_content name="tokensave-routing">\n# Skill: tokensave-routing\n\n${body}\n\nBase directory for this skill: ${skillDirectory}\n</skill_content>`
        }
      }]
    }
  ]
  const alreadyLoaded = await contextHook({ messages: loaded })
  const loadedRoute = routeText(alreadyLoaded)
  assert.match(loadedRoute, /Harness indexed retrieval route:/)
  assert.equal(loadedRoute.includes(body), false, "resident skill body must not be duplicated")
  const messageBodies = loaded.flatMap(message => message.content)
    .filter(part => part.type === "tool-result")
    .map(part => part.result.value)
    .join("\n")
  assert.equal(messageBodies.split(body).length - 1, 1)

  const compacted = await contextHook({
    messages: [{
      role: "user",
      content: [{ type: "text", text: "Harness resume after compaction:\nActive skills before compaction: tokensave-routing. Reload only a skill whose text is missing from the current context or has changed; a name alone does not prove its text is loaded." }]
    }]
  })
  assert.ok(routeText(compacted).includes(body), "compaction must restore the current skill body")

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
  assert.ok(routeText(stale).includes(body), "a stale projection cannot count as loaded policy")
})

test("index markers decide the indexed route while exact lookup remains native", async (t) => {
  const tokensaveOnly = await routingFixture(t, { tokensave: true, ragsave: false })
  const tsRoute = routeText(await tokensaveOnly.contextHook())
  assert.match(tsRoute, /TokenSave \(\.tokensave\/\) is available for structural questions/)
  assert.match(tsRoute, /no RAGSave marker/)
  assert.doesNotMatch(tsRoute, /RAGSave \(\.ragsave\/rag\.db\) is available/)

  const ragsaveOnly = await routingFixture(t, { tokensave: false, ragsave: true })
  const ragRoute = routeText(await ragsaveOnly.contextHook())
  assert.match(ragRoute, /RAGSave \(\.ragsave\/rag\.db\) is available for semantic questions/)
  assert.match(ragRoute, /no TokenSave marker/)
  assert.doesNotMatch(ragRoute, /TokenSave \(\.tokensave\/\) is available/)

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
