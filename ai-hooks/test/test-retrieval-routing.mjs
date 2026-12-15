import assert from "node:assert/strict"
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
