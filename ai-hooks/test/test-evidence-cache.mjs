import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { test } from "node:test"
import { contextCacheKey, registerContextCache } from "../../opencode/evidence-cache.mjs"
import { adoptPlan, createPlan, planIndexKey, planKey } from "../../opencode/plan-store.mjs"
import { observationAPI } from "../../opencode/observations.mjs"
import { cachePolicy } from "../../opencode/cache-policy.mjs"
import { writePrivateText } from "../../opencode/local-state.mjs"

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-evidence-cache-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const source = "first\nsecond\nthird\n"
  fs.writeFileSync(path.join(directory, "source.mjs"), source)
  const text = `file: source.mjs\nmode: full\ndigest: ${"a".repeat(64)}\n\n     1\tfirst\n     2\tsecond\n     3\tthird\n\ntokensave_metrics: before=10 after=10 result=10 saved=0`
  const stored = new Map()
  const hooks = new Map()
  const writes = []
  const tools = new Map()
  const context = {
    app: { version: "2.2.6" },
    location: { directory },
    storage: {
      get: async key => stored.get(key),
      set: async (key, value) => {
        if (key.startsWith("context-cache:")) writes.push(key)
        stored.set(key, value)
      },
      remove: async key => stored.delete(key)
    },
    tool: { transform: async edit => edit({ add: tool => tools.set(tool.name, tool) }) },
    session: {
      get: async ({ sessionID }) => ({ id: sessionID }),
      hook: async (name, hook) => hooks.set(name, hook),
      context: async () => [{ type: "assistant", content: [{ type: "tool", name: "execute", state: { status: "completed", content: [{ type: "text", text: JSON.stringify({ source: text }) }] } }] }]
    }
  }
  const memory = await registerContextCache(context)
  const run = (args, sessionID = "source") => tools.get("context_cache").execute(args, { sessionID })
  const save = () => run({ action: "save", sources: [{ file: "source.mjs", lines: "2-3" }] })
  const scan = async ({ prefix = "", limit = 100, after } = {}) => {
    let entries = [...stored.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value }))
    if (after) entries = entries.slice(entries.findIndex(value => value.key === after) + 1)
    return { entries: entries.slice(0, limit), next: entries.length > limit ? entries[limit].key : null }
  }
  return { directory, context, hooks, memory, run, save, scan, stored, tools, writes }
}

test("context cache survives a transfer and restores only selected unchanged evidence", async t => {
  const f = await fixture(t)
  execFileSync("git", ["init", "--quiet", f.directory])
  await f.save()
  await f.memory.transfer("source", "target")
  await registerContextCache(f.context)

  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2-3" }] }, "target")

  assert.match(restored.content, /2\tsecond\n3\tthird/)
  assert.doesNotMatch(restored.content, /1\tfirst/)
  assert.doesNotMatch(restored.content, /checkpoint/i)
  const directory = path.join(f.directory, ".opencode/context-cache")
  const file = path.join(directory, fs.readdirSync(directory)[0])
  assert.equal(execFileSync("git", ["-C", f.directory, "check-ignore", file], { encoding: "utf8" }).trim(), file)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700)
})

test("a research child restores its compacted evidence without reading or clearing the parent cache", async t => {
  const f = await fixture(t)
  await f.save()
  const parent = f.stored.get(contextCacheKey("source"))
  const restore = f.tools.get("context_cache_restore")
  assert.ok(restore)
  assert.deepEqual(Object.keys(restore.input.properties), ["sources", "status"])
  const ranges = { sources: [{ file: "source.mjs", lines: "1" }] }

  assert.match((await restore.execute(ranges, { sessionID: "child" })).content, /No saved context cache/)
  const messages = await f.context.session.context()
  await f.memory.prepare("child", messages)
  assert.match((await restore.execute(ranges, { sessionID: "child" })).content, /1\tfirst/)
  assert.match((await restore.execute({ action: "complete", ...ranges }, { sessionID: "child" })).content, /1\tfirst/)
  assert.equal(f.stored.get(contextCacheKey("source")), parent)
  assert.notEqual(f.stored.get(contextCacheKey("child")), parent)
})

test("a subagent shares the parent cached ranges without consuming them", async t => {
  const f = await fixture(t)
  await f.save()
  const parent = f.stored.get(contextCacheKey("source"))

  await f.memory.share("source", "child")

  assert.equal(f.stored.get(contextCacheKey("source")), parent)
  const child = f.stored.get(contextCacheKey("child"))
  assert.ok(child)
  assert.notEqual(child, parent)

  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2-3" }] }, "child")
  assert.match(restored.content, /2\tsecond\n3\tthird/)
  assert.equal(f.stored.get(contextCacheKey("source")), parent)
})

test("a subagent keeps its own compacted reads when the inherited explicit cache is full", async t => {
  const f = await fixture(t)
  const parentLines = Array.from({ length: cachePolicy.taskSourceEntries }, (_, index) => `parent evidence ${index + 1}`)
  fs.writeFileSync(path.join(f.directory, "source.mjs"), parentLines.join("\n"))
  const parentRead = `file: source.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n` +
    parentLines.map((text, index) => `${index + 1}\t${text}`).join("\n")
  const history = (content) => [{
    type: "assistant",
    content: [{ type: "tool", name: "execute", state: { status: "completed", content } }]
  }]
  f.context.session.context = async () => history(parentRead)
  await f.run({
    action: "save",
    sources: parentLines.map((_, index) => ({ file: "source.mjs", lines: String(index + 1) }))
  })
  await f.memory.share("source", "child")
  fs.writeFileSync(path.join(f.directory, "child.mjs"), "child evidence\n")
  const read = `file: child.mjs\nmode: lines\ndigest: ${"b".repeat(64)}\n\n1\tchild evidence`
  f.context.session.context = async () => history(read)

  await f.hooks.get("compaction")({ sessionID: "child", messages: [] })

  const sources = [{ file: "child.mjs", lines: "1" }, { file: "source.mjs", lines: "2-3" }]
  const restore = f.tools.get("context_cache_restore")
  const child = await restore.execute({ sources }, { sessionID: "child" })
  const parent = await restore.execute({ sources }, { sessionID: "source" })
  assert.match(child.content, /1\tchild evidence/)
  assert.match(child.content, /2\tparent evidence 2\n3\tparent evidence 3/)
  assert.doesNotMatch(parent.content, /1\tchild evidence/)

  await f.run({ action: "save", sources: [sources[0]] }, "child")
  await f.memory.share("source", "child")
  const chosen = await restore.execute({}, { sessionID: "child" })
  assert.match(chosen.content, /Cached ranges: child\.mjs:1-1/)
  assert.doesNotMatch(chosen.content, /source\.mjs/)
})

test("sharing replaces a child binding whose cache file is gone", async t => {
  const f = await fixture(t)
  await f.save()
  await f.memory.share("source", "child")
  const childKey = contextCacheKey("child")
  const stale = f.stored.get(childKey)
  fs.unlinkSync(path.join(f.directory, ".opencode/context-cache", `${stale}.json`))

  await f.memory.share("source", "child")

  assert.notEqual(f.stored.get(childKey), stale)
  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2-3" }] }, "child")
  assert.match(restored.content, /2\tsecond\n3\tthird/)
})

for (const action of ["save", "complete"]) {
  test(`a child cache cleared with ${action} stays clear on the next prompt`, async t => {
    const f = await fixture(t)
    f.context.session.get = async ({ sessionID }) => ({
      id: sessionID,
      ...(sessionID === "child" && { parentID: "source" })
    })
    await f.save()
    await f.memory.share("source", "child")
    await f.run({ action, ...(action === "save" && { sources: [] }) }, "child")

    const memory = await registerContextCache(f.context)
    await memory.share("source", "child")

    assert.match((await f.run({ action: "restore" }, "child")).content, /No saved context cache/)
    assert.match((await f.run({ action: "restore" })).content, /Cached ranges: source\.mjs:2-3/)
  })
}

test("two simultaneous shares create only one child cache file", async t => {
  const f = await fixture(t)
  await f.save()

  await Promise.all([f.memory.share("source", "child"), f.memory.share("source", "child")])

  const bindings = ["source", "child"].map(sessionID => `${f.stored.get(contextCacheKey(sessionID))}.json`)
  assert.deepEqual(fs.readdirSync(path.join(f.directory, ".opencode/context-cache")).sort(), bindings.sort())
})

test("sharing into a legacy child migrates it without deadlocking the binding lock", async t => {
  const f = await fixture(t)
  await f.save()
  const root = fs.realpathSync(f.directory)
  const id = "c".repeat(64)
  const legacyDirectory = path.join(root, ".opencode/task-context")
  fs.mkdirSync(legacyDirectory, { recursive: true })
  fs.writeFileSync(path.join(legacyDirectory, `${id}.json`), JSON.stringify({
    version: 1,
    root,
    checkpoint: "Legacy child step",
    sources: []
  }))
  f.stored.set("task-context:child", id)

  await Promise.race([
    f.memory.share("source", "child"),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("share deadlocked")), 500))
  ])

  assert.ok(f.stored.has(contextCacheKey("child")))
  assert.equal(f.stored.has("task-context:child"), false)
})

test("clearing a stale saved cache after transfer keeps the recipient file", async t => {
  const f = await fixture(t)
  await f.save()
  await f.memory.share("source", "child")
  const childID = f.stored.get(contextCacheKey("child"))
  const file = path.join(f.directory, ".opencode/context-cache", `${childID}.json`)

  const clearing = f.run({ action: "save", sources: [] }, "child")
  const moving = f.memory.transfer("child", "target")
  await Promise.all([clearing, moving])

  assert.equal(f.stored.get(contextCacheKey("target")), childID)
  assert.equal(fs.existsSync(file), true)
  assert.equal(f.stored.has(contextCacheKey("child")), false)
})

test("explicit clear does not delete a changed binding file it did not validate", async t => {
  const f = await fixture(t)
  await f.save()
  await f.memory.share("source", "child")
  await f.run({
    action: "save",
    sources: [{ file: "source.mjs", lines: "2-3" }]
  }, "target")
  const targetID = f.stored.get(contextCacheKey("target"))
  const targetFile = path.join(f.directory, ".opencode/context-cache", `${targetID}.json`)

  const clearing = f.run({ action: "save", sources: [] }, "child")
  const moving = f.memory.transfer("target", "child")
  await Promise.all([clearing, moving])

  const restored = await f.run({
    action: "restore",
    sources: [{ file: "source.mjs", lines: "2-3" }]
  }, "child")
  assert.match(restored.content, /2\tsecond\n3\tthird/)
  assert.equal(fs.existsSync(targetFile), true)
  assert.equal(f.stored.get(contextCacheKey("child")), targetID)
  assert.equal(f.stored.has(contextCacheKey("target")), false)
})

test("context cache restores verified file contents even if the saved text is damaged", async t => {
  const f = await fixture(t)
  await f.save()
  const id = f.stored.get(contextCacheKey("source"))
  const file = path.join(f.directory, ".opencode", "context-cache", `${id}.json`)
  const saved = JSON.parse(fs.readFileSync(file, "utf8"))
  saved.sources[0].text = "2\tunverified\n3\tunverified"
  fs.writeFileSync(file, JSON.stringify(saved))

  const restored = await f.run({
    action: "restore",
    sources: [{ file: "source.mjs", lines: "2" }]
  })

  assert.match(restored.content, /2\tsecond/)
  assert.doesNotMatch(restored.content, /unverified|3\tthird/)
})

test("one parent shares concurrently with different children without cross-binding", async t => {
  const f = await fixture(t)
  await f.save()
  const parent = f.stored.get(contextCacheKey("source"))

  await Promise.all([
    f.memory.share("source", "child-a"),
    f.memory.share("source", "child-b")
  ])

  assert.equal(f.stored.get(contextCacheKey("source")), parent)
  const first = f.stored.get(contextCacheKey("child-a"))
  const second = f.stored.get(contextCacheKey("child-b"))
  assert.ok(first)
  assert.ok(second)
  assert.notEqual(first, second)
  for (const child of ["child-a", "child-b"]) {
    const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2-3" }] }, child)
    assert.match(restored.content, /2\tsecond\n3\tthird/)
  }
})

test("a concurrent child save keeps its binding when parent share is in flight", async t => {
  const f = await fixture(t)
  await f.save()
  fs.writeFileSync(path.join(f.directory, "child.mjs"), "childline\n")
  const childText = `file: child.mjs\nmode: lines\ndigest: ${"b".repeat(64)}\n\n1\tchildline`
  f.context.session.context = async () => [{
    type: "assistant",
    content: [{
      type: "tool",
      name: "execute",
      state: {
        status: "completed",
        content: [{ type: "text", text: JSON.stringify({ source: childText }) }]
      }
    }]
  }]
  const sourceKey = contextCacheKey("source")
  const targetKey = contextCacheKey("child")
  const paused = Promise.withResolvers()
  const release = Promise.withResolvers()
  const originalGet = f.context.storage.get.bind(f.context.storage)
  let armed = true
  f.context.storage.get = async key => {
    if (key === sourceKey && armed) {
      armed = false
      paused.resolve()
      await release.promise
    }
    return originalGet(key)
  }

  const share = f.memory.share("source", "child")
  await paused.promise
  const save = f.run({
    action: "save",
    sources: [{ file: "child.mjs", lines: "1" }]
  }, "child")
  await new Promise(resolve => setTimeout(resolve, 50))
  release.resolve()
  await Promise.all([share, save])

  const restored = await f.run({
    action: "restore",
    sources: [{ file: "child.mjs", lines: "1" }]
  }, "child")
  assert.match(restored.content, /1\tchildline/)
  assert.notEqual(f.stored.get(targetKey), f.stored.get(contextCacheKey("source")))
})

test("a concurrent child clear keeps the cleared binding when parent share is in flight", async t => {
  const f = await fixture(t)
  await f.save()
  f.context.session.get = async ({ sessionID }) =>
    sessionID === "child" ? { id: "child", parentID: "source" } : { id: sessionID }
  const sourceKey = contextCacheKey("source")
  const targetKey = contextCacheKey("child")
  const paused = Promise.withResolvers()
  const release = Promise.withResolvers()
  const originalGet = f.context.storage.get.bind(f.context.storage)
  let armed = true
  f.context.storage.get = async key => {
    if (key === sourceKey && armed) {
      armed = false
      paused.resolve()
      await release.promise
    }
    return originalGet(key)
  }

  const share = f.memory.share("source", "child")
  await paused.promise
  const clear = f.run({ action: "save", sources: [] }, "child")
  await new Promise(resolve => setTimeout(resolve, 50))
  release.resolve()
  await Promise.all([share, clear])

  assert.equal(f.stored.get(targetKey), "cleared")
  const restored = await f.run({
    action: "restore",
    sources: [{ file: "source.mjs", lines: "2" }]
  }, "child")
  assert.match(restored.content, /No saved context cache/)
})

test("a shared child cache does not inherit the parent plan binding", async t => {
  const f = await fixture(t)
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Parent plan stays with the parent",
    stage: "implementation"
  })
  await f.save()
  await f.memory.share("source", "child")

  const childId = f.stored.get(contextCacheKey("child"))
  const child = JSON.parse(
    fs.readFileSync(
      path.join(f.directory, ".opencode/context-cache", `${childId}.json`),
      "utf8"
    )
  )
  assert.equal(child.plan, null)
  assert.equal(child.planID, null)
  assert.equal(child.selection, "automatic")
  assert.ok(child.sources.every(source => source.automatic))
  assert.ok(f.stored.get(contextCacheKey("source")))
})

test("a parent plan change blocks sharing its stale cached ranges", async t => {
  const f = await fixture(t)
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Original active plan",
    stage: "implementation"
  })
  await f.save()
  const userPlan = path.join(f.directory, ".opencode/plans", "user-owned.md")
  fs.mkdirSync(path.dirname(userPlan), { recursive: true })
  fs.writeFileSync(userPlan, "## Objective\n\nChanged parent plan\n")
  await adoptPlan(f.context, { sessionID: "source", directory: f.directory, file: userPlan })

  await f.memory.share("source", "child")

  assert.equal(f.stored.get(contextCacheKey("child")), undefined)
  const restored = await f.run({
    action: "restore",
    sources: [{ file: "source.mjs", lines: "2" }]
  }, "child")
  assert.match(restored.content, /No saved context cache/)
})

test("context cache written after a move references the plan by an absolute path", async t => {
  const f = await fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Managed plan stays the single source after a move",
    stage: "implementation"
  })
  await f.save()
  const original = path.join(f.directory, ".opencode/context-cache")
  const before = JSON.parse(fs.readFileSync(path.join(original, fs.readdirSync(original)[0]), "utf8"))
  assert.equal(before.plan, path.relative(f.directory, plan.file))

  const moved = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-evidence-moved-")))
  t.after(() => fs.rmSync(moved, { recursive: true, force: true }))
  fs.writeFileSync(path.join(moved, "source.mjs"), "first\nsecond\nthird\n")
  fs.mkdirSync(path.join(moved, ".opencode"))
  fs.renameSync(original, path.join(moved, ".opencode/context-cache"))
  f.context.location.directory = moved
  await registerContextCache(f.context)

  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2-3" }] })
  assert.match(restored.content, /No saved context cache/)
  assert.equal(f.stored.has(contextCacheKey("source")), false)

  await f.save()

  const cacheID = f.stored.get(contextCacheKey("source"))
  const saved = JSON.parse(fs.readFileSync(path.join(moved, ".opencode/context-cache", `${cacheID}.json`), "utf8"))
  assert.equal(saved.root, moved)
  assert.equal(saved.plan, plan.file)
})

test("context cache explains oversized restore ranges and lists cached ranges without a checkpoint", async t => {
  const f = await fixture(t)
  await f.save()

  await assert.rejects(
    f.run({ action: "restore", sources: [{ file: "source.mjs", lines: `1-${cachePolicy.taskSourceLines + 1}` }] }),
    new RegExp(`maximum ${cachePolicy.taskSourceLines} lines.*Restore without sources`)
  )
  assert.match((await f.run({ action: "restore" })).content, /Cached ranges: source.mjs:2-3/)
})

test("JSON TokenSave results retain selected and automatic evidence through transfers", async t => {
  const f = await fixture(t)
  const source = { file: "source.mjs", mode: "lines", digest: "a".repeat(64), body: "     2\tsecond\n     3\tthird" }
  for (const [index, content] of [
    [{ type: "text", text: JSON.stringify(source, null, 2) }],
    [{ type: "text", text: `${JSON.stringify(source, null, 2)}\n\ntokensave_metrics: before=10 after=20 result=15 saved=0` }],
    [{ type: "text", text: JSON.stringify({ result: { content: [{ type: "text", text: JSON.stringify(source) }] } }) }]
  ].entries()) {
    f.context.session.context = async () => [{ content: [{ type: "tool", name: "execute", state: { status: "completed", content } }] }]

    await f.save()
    const sessionID = `automatic-json-${index}`
    await f.hooks.get("compaction")({ sessionID, system: [] })
    await f.memory.transfer(sessionID, `target-json-${index}`)
    const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2-3" }] }, `target-json-${index}`)

    assert.match(restored.content, /2\tsecond\n3\tthird/)
    assert.doesNotMatch(restored.content, /1\tfirst/)
  }
})

test("a TokenSave version notice preserves observed JSON and text ranges", async t => {
  const f = await fixture(t)
  const notice = "⚠️ tokensave v7.17.3 is installed, but v7.18.0 is available. Run `tokensave upgrade` to update.\n"
  const body = "     2\tsecond\n     3\tthird"
  const digest = "a".repeat(64)
  for (const result of [
    `${JSON.stringify({ file: "source.mjs", mode: "lines", digest, body })}\n\ntokensave_metrics: before=201 after=159 result=91 saved=42`,
    `file: source.mjs\nmode: lines\ndigest: ${digest}\n\n${body}`
  ]) {
    f.context.session.context = async () => [{
      content: [{ type: "tool", name: "execute", state: {
        status: "completed", content: [{ type: "text", text: JSON.stringify({ read: notice + result }) }]
      } }]
    }]
    assert.match((await f.save()).content, /Context cache saved/)
    const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "3" }] })
    assert.match(restored.content, /3\tthird/)
  }
})

test("JSON cache observation rejects invalid, unchanged and truncated read results", async t => {
  const f = await fixture(t)
  const source = { file: "source.mjs", mode: "lines", digest: "a".repeat(64), body: "     2\tsecond\n     3\tthird" }
  for (const text of [
    JSON.stringify({ ...source, mode: "map" }),
    JSON.stringify({ ...source, unchanged: true }),
    JSON.stringify({ ...source, digest: "invalid" }),
    `${JSON.stringify(source)}\n[full_result=/tmp/truncated.json]`
  ]) {
    f.context.session.context = async () => [{ content: [{ type: "tool", name: "execute", state: { status: "completed", content: [{ type: "text", text }] } }] }]
    await assert.rejects(f.save(), /observed/)
  }
})

test("native compaction persists observed evidence without an agent save and restores it after reload", async t => {
  const f = await fixture(t)
  const observed = await f.context.session.context()
  f.context.session.context = async () => [
    { type: "user", text: "Continue step 2 in .opencode/plans/task.md" },
    ...observed
  ]
  const event = { sessionID: "source", system: [] }

  await f.hooks.get("compaction")(event)
  await registerContextCache(f.context)
  f.context.session.context = async () => [{ type: "compaction", summary: "Step 2 remains active" }]
  await f.hooks.get("compaction")({ sessionID: "source", system: [] })

  assert.equal(fs.readdirSync(path.join(f.directory, ".opencode/context-cache")).length, 1)
  assert.equal(f.writes.length, 2, "each compaction writes one cache binding")
  assert.match(event.messages[0].content[0].text, /Cached context:/)
  assert.match(event.messages[0].content[0].text, /Cached ranges: source.mjs:1-3/)
  assert.doesNotMatch(event.messages[0].content[0].text, /Continue step 2/)
  assert.doesNotMatch(event.messages[0].content[0].text, /1\tfirst/)
  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })
  assert.match(restored.content, /2\tsecond/)
  assert.doesNotMatch(restored.content, /Continue step 2/)
})

test("native Read evidence survives compaction without requiring MCP for stale ranges", async t => {
  const f = await fixture(t)
  f.context.session.context = async () => [{
    type: "assistant",
    content: [{
      type: "tool",
      name: "read",
      state: {
        status: "completed",
        content: [{ type: "text", text: "Read file source.mjs, lines 1-3\n1: first\n2: second\n3: third" }]
      }
    }]
  }]
  const event = { sessionID: "source", system: [] }
  await f.hooks.get("compaction")(event)

  assert.match(f.tools.get("context_cache").description, /observed native Read and TokenSave/)
  assert.match(event.messages[0].content[0].text, /read changed files with bounded native Read/)
  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })
  assert.match(restored.content, /2\tsecond/)
  fs.writeFileSync(path.join(f.directory, "source.mjs"), "first\nchanged\nthird\n")
  const stale = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })
  assert.match(stale.content, /stale: source\.mjs; read the changed range with bounded native Read/)
  assert.doesNotMatch(stale.content, /2\tsecond/)
  const partial = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "1-3" }] })
  assert.match(partial.content, /Missing cached range: source\.mjs:2; use bounded native Read/)
  const empty = await f.run({ action: "restore" }, "other")
  assert.match(empty.content, /Read the needed ranges with bounded native Read/)
})

test("native compaction caches evidence without a second checkpoint", async t => {
  const f = await fixture(t)
  await f.save()
  f.writes.length = 0
  const prepare = f.memory.prepare
  f.memory.prepare = async (...args) => {
    const reference = await prepare(...args)
    return reference ? `${reference}\nprepared once` : ""
  }
  const event = { sessionID: "source", system: [] }
  await f.hooks.get("compaction")(event)
  assert.equal(f.writes.length, 1, "one compaction writes one cache binding")
  assert.match(event.messages[0].content[0].text, /prepared once/)
  const restored = await f.run({ action: "restore" })
  assert.match(restored.content, /Cached ranges: source.mjs:2-3/)
  assert.doesNotMatch(restored.content, /checkpoint/i)

  f.context.session.context = async () => [{ type: "user", text: "Analyze the pending migration" }]
  const planless = { sessionID: "other", system: [] }
  await f.hooks.get("compaction")(planless)
  const other = await f.run({ action: "restore" }, "other")
  assert.match(other.content, /No saved context cache/)
  assert.equal(f.stored.has(contextCacheKey("other")), false)
  assert.equal(planless.messages?.length ?? 0, 0)
})

test("context cache keeps conversation text out of evidence and references", async t => {
  const f = await fixture(t)
  f.context.session.context = async () => [{ type: "user", text: "PRIVATE_TOKEN=example-value\nContinue setup" }]

  await f.hooks.get("compaction")({ sessionID: "source", system: [] })

  const restored = await f.run({ action: "restore" })
  assert.doesNotMatch(restored.content, /example-value/)
  assert.match(restored.content, /No saved context cache/)
})

test("context cache restores unchanged ranges and never fabricates unobserved ranges", async t => {
  const f = await fixture(t)
  await f.save()
  fs.writeFileSync(path.join(f.directory, "source.mjs"), "changed\nsecond\nthird\n")

  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2-3" }] })

  assert.match(restored.content, /2\tsecond\n3\tthird/)
  assert.doesNotMatch(restored.content, /1\tchanged/)
  for (const file of ["./source.mjs", path.join(f.directory, "source.mjs")]) {
    const alias = await f.run({ action: "restore", sources: [{ file, lines: "2-3" }] })
    assert.match(alias.content, /2\tsecond\n3\tthird/)
  }
  await assert.rejects(f.run({ action: "save", sources: [{ file: "source.mjs", lines: "1-3" }] }), /observed/)
})

test("context cache completes through the native storage removal API and can be completed again", async t => {
  const f = await fixture(t)
  const stored = new Map()
  f.context.storage = {
    get: async key => stored.get(key),
    set: async (key, value) => {
      if (value == null) throw new Error("kv.value must not be SQL NULL")
      stored.set(key, value)
    },
    remove: async key => stored.delete(key)
  }
  await f.run(
    { action: "save", sources: [{ file: "source.mjs", lines: "2" }] },
    "other"
  )
  const plans = path.join(f.directory, ".opencode/plans")
  fs.mkdirSync(plans, { recursive: true })
  fs.writeFileSync(
    path.join(plans, "user-plan.md"),
    "## Checkpoint\n\n- Keep the user plan\n"
  )
  const plan = await adoptPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    file: ".opencode/plans/user-plan.md",
    stage: "implementation"
  })
  await f.save()
  const content = fs.readFileSync(plan.file, "utf8")
  fs.unlinkSync(plan.file)
  await assert.rejects(f.run({ action: "complete" }), /plan file is missing/i)
  fs.writeFileSync(plan.file, content)

  const first = await f.run({ action: "complete" })
  const second = await f.run({ action: "complete" })

  assert.match(first.content, /Plan marked complete:/)
  assert.match(first.content, /Context cache cleared/)
  assert.match(second.content, /No context cache file was removed/)
  assert.match(second.content, /Plan marked complete:/)
  assert.equal(stored.has(contextCacheKey("source")), false)
  assert.match((await f.run({ action: "restore" })).content, /No saved/)
  assert.match(
    (await f.run({ action: "restore" }, "other")).content,
    /Cached ranges: source.mjs:2-2/
  )
  assert.ok(fs.existsSync(path.join(plans, "user-plan.md")))
})

test("an explicit scope change replaces finished evidence with the active range", async t => {
  const f = await fixture(t)
  fs.writeFileSync(path.join(f.directory, "finished.mjs"), "done one\ndone two\n")
  fs.writeFileSync(path.join(f.directory, "active.mjs"), "open one\nopen two\n")
  const text = (file, digest, lines) =>
    `file: ${file}\nmode: full\ndigest: ${digest.repeat(64)}\n\n` +
    lines.map((line, index) => `     ${index + 1}\t${line}`).join("\n") +
    "\n\ntokensave_metrics: before=10 after=10 result=10 saved=0"
  f.context.session.context = async () => [
    {
      content: [
        {
          type: "tool",
          name: "execute",
          state: {
            status: "completed",
            content: text("finished.mjs", "b", ["done one", "done two"])
          }
        }
      ]
    },
    {
      content: [
        {
          type: "tool",
          name: "execute",
          state: {
            status: "completed",
            content: text("active.mjs", "c", ["open one", "open two"])
          }
        }
      ]
    }
  ]

  await f.run({ action: "save", sources: [{ file: "finished.mjs", lines: "1-2" }] })
  await f.run({ action: "save", sources: [{ file: "active.mjs", lines: "1-2" }] })

  const directory = path.join(f.directory, ".opencode/context-cache")
  const saved = JSON.parse(
    fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), "utf8")
  )
  assert.deepEqual(saved.sources.map(source => source.file), ["active.mjs"])
  assert.match(
    (await f.run({ action: "restore", sources: [{ file: "active.mjs", lines: "1-2" }] })).content,
    /open one/
  )
  assert.match(
    (await f.run({ action: "restore", sources: [{ file: "finished.mjs", lines: "1-2" }] })).content,
    /Missing cached range/
  )

  await f.hooks.get("compaction")({ sessionID: "source", system: [] })
  const afterCompaction = JSON.parse(
    fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), "utf8")
  )
  assert.deepEqual(
    afterCompaction.sources.map(source => source.file),
    ["active.mjs"]
  )
  assert.match(
    (await f.run({ action: "restore", sources: [{ file: "finished.mjs", lines: "1-2" }] })).content,
    /Missing cached range/
  )

  fs.writeFileSync(path.join(f.directory, "active.mjs"), "open one changed\nopen two\n")
  await f.hooks.get("compaction")({ sessionID: "source", system: [] })
  const afterEdit = JSON.parse(
    fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), "utf8")
  )
  assert.deepEqual(afterEdit.sources.map(source => source.file), ["active.mjs"])
  assert.doesNotMatch(afterEdit.sources[0].text, /open one changed/)
  const restored = await f.run({ action: "restore", sources: [{ file: "active.mjs", lines: "1-2" }] })
  assert.match(restored.content, /Missing cached range: active\.mjs:1;/)
  assert.match(restored.content, /Cached source data: active\.mjs:2\n2\topen two/)
  assert.doesNotMatch(restored.content, /1\topen one/)
  assert.match(
    (await f.run({ action: "restore", sources: [{ file: "finished.mjs", lines: "1-2" }] })).content,
    /Missing cached range/
  )
})

test("save without sources keeps the selection and an empty array clears it", async t => {
  const f = await fixture(t)
  await f.save()

  const kept = await f.run({ action: "save" })
  assert.match(kept.content, /Cached ranges: source.mjs:2-3/)
  assert.match(
    (await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })).content,
    /2\tsecond/
  )
  const cleared = await f.run({ action: "save", sources: [] })
  assert.match(cleared.content, /selection cleared/i)
  assert.match(
    (await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })).content,
    /No saved/
  )
  assert.equal(
    fs.readdirSync(path.join(f.directory, ".opencode/context-cache")).length,
    0
  )
})

test("context cache storage key stays shared with observations", async t => {
  const f = await fixture(t)
  await f.save()

  assert.equal(contextCacheKey("source"), "context-cache:source")
  const [storedKey, storedID] = [...f.stored.entries()][0]
  assert.equal(storedKey, contextCacheKey("source"))
  assert.equal(await observationAPI(f.context).task("source"), storedID)
  assert.equal(await observationAPI(f.context).task("other"), null)
  f.stored.set("task-context:legacy", "b".repeat(64))
  assert.equal(await observationAPI(f.context).task("legacy"), "b".repeat(64))
})

test("context cache keeps active work until explicit completion", async t => {
  const f = await fixture(t)
  await f.save()
  assert.match((await f.run({ action: "restore" })).content, /Cached ranges: source.mjs:2-3/)
  await f.memory.transfer("source", "target")

  await f.run({ action: "complete" }, "target")

  assert.equal(fs.readdirSync(path.join(f.directory, ".opencode/context-cache")).length, 0)
  assert.match((await f.run({ action: "restore" })).content, /No saved/)
})

test("context cache excludes truncated results, outside paths and oversized selections", async t => {
  const f = await fixture(t)
  const original = f.context.session.context
  f.context.session.context = async () => {
    const messages = await original()
    messages[0].content[0].state.content[0].text += "\nfull_result=/tmp/truncated"
    return messages
  }
  await assert.rejects(f.save(), /observed/)
  f.context.session.context = async () => []
  await assert.rejects(f.save(), /observed/)
  await assert.rejects(f.run({ action: "save", sources: [{ file: "../outside", lines: "1-2" }] }), /project/)
  await assert.rejects(f.run({ action: "save", sources: [{ file: "source.mjs", lines: "1-1000" }] }), /range/)
  assert.match((await f.run({ action: "restore" })).content, /No saved/)
})

test("context cache rejects a replaced cache directory and preserves other tasks on completion", async t => {
  const f = await fixture(t)
  await f.save()
  await f.run({ action: "save", sources: [{ file: "source.mjs", lines: "1" }] }, "other")
  await f.run({ action: "complete" })
  assert.match((await f.run({ action: "restore" }, "other")).content, /Cached ranges: source.mjs:1-1/)
  const directory = path.join(f.directory, ".opencode/context-cache")
  fs.renameSync(directory, `${directory}-moved`)
  fs.symlinkSync(`${directory}-moved`, directory)

  await assert.rejects(f.run({ action: "restore" }, "other"), /symlink/)
  await assert.rejects(f.run({ action: "complete" }, "other"), /symlink/)
})

test("context cache does not reconnect completed continuations to a later task", async t => {
  const f = await fixture(t)
  await f.save()
  await f.memory.transfer("source", "old-target")
  await f.run({ action: "complete" })
  await f.run({ action: "save", sources: [{ file: "source.mjs", lines: "3" }] })

  await f.run({ action: "complete" }, "old-target")

  assert.match((await f.run({ action: "restore" })).content, /Cached ranges: source.mjs:3-3/)
})

test("automatic preparation bounds recent evidence and refreshes automatic ranges", async t => {
  const f = await fixture(t)
  const messages = []
  for (let index = 0; index < cachePolicy.taskSourceEntries + 2; index++) {
    const file = `source-${index}.mjs`
    const lines = Array.from({ length: cachePolicy.taskSourceLines + 5 }, (_, line) => `value ${line}`)
    fs.writeFileSync(path.join(f.directory, file), lines.join("\n"))
    const text = `file: ${file}\nmode: full\ndigest: ${"b".repeat(64)}\n\n` + lines.map((text, line) => `${line + 1}\t${text}`).join("\n") + "\n\ntokensave_metrics: before=10 after=10 result=10 saved=0"
    messages.push({ content: [{ type: "tool", name: "execute", state: { status: "completed", content: text } }] })
  }

  await f.memory.prepare("source", messages)
  await f.memory.prepare("source", [])
  const directory = path.join(f.directory, ".opencode/context-cache")
  const saved = JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), "utf8"))

  assert.equal(Object.hasOwn(saved, "checkpoint"), false)
  assert.ok(saved.sources.length > 0 && saved.sources.length <= cachePolicy.taskSourceEntries)
  assert.equal(saved.sources[0].file, "source-9.mjs")
  assert.ok(saved.sources.every(source => source.end - source.start < cachePolicy.taskSourceLines))
  assert.ok(Buffer.byteLength(JSON.stringify(saved.sources)) <= cachePolicy.taskSourceBytes)
  assert.doesNotMatch(await f.memory.reference("source"), /1\tvalue/)
  const latest = [{ content: [{ type: "tool", name: "execute", state: { status: "completed", content: `file: source.mjs\nmode: lines\ndigest: ${"c".repeat(64)}\n\n2\tsecond` } }] }]
  await f.memory.prepare("source", latest)
  const refreshed = JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), "utf8"))
  assert.equal(refreshed.sources[0].file, "source.mjs")
  assert.match((await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })).content, /2\tsecond/)

  fs.writeFileSync(path.join(f.directory, "source.mjs"), "changed elsewhere\nsecond\nthird\n")
  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })
  assert.match(restored.content, /Cached source data: source\.mjs:2\n2\tsecond/)
  fs.writeFileSync(path.join(f.directory, "source-9.mjs"), "changed inside the retained range\n")
  const carried = await f.memory.prepare("source", [])
  assert.match(carried, /source\.mjs:2-2/)
  assert.doesNotMatch(carried, /source-9\.mjs/)
  assert.match((await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })).content, /2\tsecond/)

  await f.run({ action: "complete" })
  assert.equal(fs.readdirSync(directory).length, 0)
})

test("automatic preparation skips truncated, changed, missing and outside source data", async t => {
  const f = await fixture(t)
  const messages = await f.context.session.context()
  const text = JSON.parse(messages[0].content[0].state.content[0].text).source
  const part = content => ({ content: [{ type: "tool", name: "execute", state: { status: "completed", content } }] })
  const candidates = [part(text + "\nfull_result=/tmp/truncated"), part(text.replace("source.mjs", "../outside")), part(text.replace("source.mjs", "missing.mjs")), part(text)]
  fs.writeFileSync(path.join(f.directory, "source.mjs"), "changed\naltered\nreplaced\n")

  await f.memory.prepare("source", candidates)

  assert.equal(await f.memory.reference("source"), "")
  assert.match((await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })).content, /No saved context cache/)
})

test("a transfer releases the source binding and keeps the continuation pointed at the cache", async t => {
  const f = await fixture(t)
  await f.save()
  const id = f.stored.get(contextCacheKey("source"))
  assert.match(id, /^[a-f0-9]{64}$/)

  await f.memory.transfer("source", "target")

  assert.equal(f.stored.get(contextCacheKey("target")), id)
  assert.equal(f.stored.has(contextCacheKey("source")), false)
  assert.match((await f.run({ action: "restore" }, "source")).content, /No saved/)
  assert.match((await f.run({ action: "restore" }, "target")).content, /Cached ranges: source.mjs:2-3/)
})

test("ordinary turns do not load cache while compaction adds its reference", async t => {
  const f = await fixture(t)
  await f.save()

  assert.equal(f.hooks.has("context"), false)

  const compaction = { sessionID: "source", system: [] }
  await f.hooks.get("compaction")(compaction)
  assert.match(compaction.messages[0].content[0].text, /Cached context:/)
  assert.match(compaction.messages[0].content[0].text, /Cached ranges: source.mjs:2-3/)
  assert.doesNotMatch(compaction.messages[0].content[0].text, /2\tsecond/)
})

test("plugin startup prunes orphaned caches older than the retention window", async t => {
  const f = await fixture(t)
  await f.save()
  const directory = path.join(f.directory, ".opencode/context-cache")
  const live = f.stored.get(contextCacheKey("source"))
  const orphan = "b".repeat(64)
  const recent = "c".repeat(64)
  fs.writeFileSync(path.join(directory, `${orphan}.json`), "{}")
  fs.writeFileSync(path.join(directory, `${recent}.json`), "{}")
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(path.join(directory, `${orphan}.json`), old, old)
  f.context.storage.scan = async ({ prefix = "" } = {}) => ({
    entries: [...f.stored.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value })),
    next: null
  })

  await registerContextCache(f.context)

  assert.deepEqual(
    fs.readdirSync(directory).sort(),
    [`${live}.json`, `${recent}.json`].sort()
  )
})

test("plugin startup clears an expired cache even when a closed session still has a binding", async t => {
  const f = await fixture(t)
  await f.save()
  f.context.session.get = async () => {
    throw Object.assign(new Error("Session not found"), { status: 404 })
  }
  const directory = path.join(f.directory, ".opencode/context-cache")
  const id = f.stored.get(contextCacheKey("source"))
  const file = path.join(directory, `${id}.json`)
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(file, old, old)
  f.context.storage.scan = async ({ prefix = "" } = {}) => ({
    entries: [...f.stored.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value })),
    next: null
  })

  await registerContextCache(f.context)

  assert.equal(fs.existsSync(file), false)
  assert.equal(f.stored.has(contextCacheKey("source")), false)
  assert.match((await f.run({ action: "restore" })).content, /No saved/)
})

test("live session binding keeps an expired cache and managed plan while a user plan is untouched", async t => {
  const f = await fixture(t)
  await f.save()
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Keep the active plan",
    stage: "implementation"
  })
  const directory = path.join(f.directory, ".opencode/context-cache")
  const id = f.stored.get(contextCacheKey("source"))
  const file = path.join(directory, `${id}.json`)
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(file, old, old)
  fs.utimesSync(plan.file, old, old)
  const userPlan = path.join(f.directory, ".opencode/plans", "user-owned.md")
  fs.writeFileSync(userPlan, "## Objective\n\nUser plan\n")
  fs.utimesSync(userPlan, old, old)
  await adoptPlan(f.context, { sessionID: "source", directory: f.directory, file: userPlan })
  f.context.storage.scan = f.scan

  await registerContextCache(f.context)

  assert.equal(fs.existsSync(file), true)
  assert.ok(Date.now() - fs.statSync(file).mtimeMs < cachePolicy.taskContextMs)
  assert.equal(fs.existsSync(plan.file), true)
  assert.ok(Date.now() - fs.statSync(plan.file).mtimeMs < cachePolicy.taskContextMs)
  assert.equal(fs.existsSync(userPlan), true)
  assert.equal(f.stored.has(planKey("source")), true)
  assert.equal(f.stored.has(planIndexKey(plan.file)), true)
})

test("compaction keeps the selected evidence of a live task past the orphan retention window", async t => {
  const f = await fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Resume the active task",
    stage: "implementation"
  })
  await f.save()
  const id = f.stored.get(contextCacheKey("source"))
  const file = path.join(f.directory, ".opencode/context-cache", `${id}.json`)
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(file, old, old)
  f.context.session.context = async () => []

  const compaction = { sessionID: "source", system: [] }
  await f.hooks.get("compaction")(compaction)
  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2-3" }] })

  const reference = compaction.messages[0].content[0].text
  assert.ok(reference.includes(`Task plan: ${path.relative(f.directory, plan.file)}`))
  assert.match(restored.content, /2\tsecond\n3\tthird/)
  assert.equal(f.stored.get(contextCacheKey("source")), id)
})

test("compaction rebuilds truncated evidence without restoring a missing plan", async t => {
  const f = await fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Continue after incomplete files",
    stage: "implementation"
  })
  await f.save()
  const id = f.stored.get(contextCacheKey("source"))
  const file = path.join(f.directory, ".opencode/context-cache", `${id}.json`)
  fs.writeFileSync(file, '{"version":2,')
  fs.unlinkSync(plan.file)

  const compaction = { sessionID: "source", system: [] }
  await f.hooks.get("compaction")(compaction)

  const reference = compaction.messages?.[0].content[0].text ?? ""
  assert.match(reference, /Cached ranges: source\.mjs:1-3/)
  assert.doesNotMatch(reference, /Task plan:/)
  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "1-3" }] })
  assert.match(restored.content, /1\tfirst\n2\tsecond\n3\tthird/)
  assert.equal(fs.existsSync(file), false)
  f.context.storage.scan = f.scan
  await f.memory.prune(true)
  assert.equal(f.stored.get(planKey("source")).id, plan.id)
  assert.equal(f.stored.get(planIndexKey(plan.file)).file, plan.file)
  await assert.rejects(f.run({ action: "complete" }), /plan file is missing/i)
})

test("expired plans tracked by git stay while untracked plans expire", async t => {
  const f = await fixture(t)
  execFileSync("git", ["init", "--quiet", f.directory])
  const plans = path.join(f.directory, ".opencode/plans")
  fs.mkdirSync(plans, { recursive: true })
  const tracked = path.join(plans, "committed.md")
  const untracked = path.join(plans, "brief-b8f4541be93801a5.md")
  fs.writeFileSync(tracked, "## Objective\n\nCommitted plan\n")
  fs.writeFileSync(untracked, "Implementation only\n")
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  for (const file of [tracked, untracked]) fs.utimesSync(file, old, old)
  execFileSync("git", ["-C", f.directory, "add", ".opencode/plans/committed.md"])
  execFileSync("git", [
    "-C",
    f.directory,
    "-c",
    "user.email=harness@example.invalid",
    "-c",
    "user.name=Harness",
    "commit",
    "--quiet",
    "-m",
    "add plan"
  ])
  f.context.storage.scan = f.scan

  await registerContextCache(f.context)

  assert.equal(fs.existsSync(tracked), true)
  assert.equal(fs.existsSync(untracked), false)
})

test("orphaned plan diffs expire after the artifact window while fresh ones stay", async t => {
  const f = await fixture(t)
  execFileSync("git", ["init", "--quiet", f.directory])
  const plans = path.join(f.directory, ".opencode/plans")
  fs.mkdirSync(plans, { recursive: true })
  const stale = path.join(plans, "review.diff")
  const fresh = path.join(plans, "review.patch")
  fs.writeFileSync(stale, "diff --git a b\n")
  fs.writeFileSync(fresh, "diff --git a b\n")
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  fs.utimesSync(stale, old, old)
  f.context.storage.scan = f.scan

  await registerContextCache(f.context)

  assert.equal(fs.existsSync(stale), false)
  assert.equal(fs.existsSync(fresh), true)
})

test("a plan artifact bound to a completed plan keeps the artifact window", async t => {
  const f = await fixture(t)
  const plans = path.join(f.directory, ".opencode/plans")
  fs.mkdirSync(plans, { recursive: true })
  const artifact = path.join(plans, "review.diff")
  fs.writeFileSync(artifact, "diff --git a b\n")
  f.stored.set(planKey("source"), {
    version: 1,
    id: "review",
    file: artifact,
    root: f.directory,
    sessionID: "source",
    ownership: "managed",
    stage: "implementation",
    updatedAt: Date.now(),
    completedAt: new Date().toISOString()
  })
  const between = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
  fs.utimesSync(artifact, between, between)
  f.context.storage.scan = f.scan

  await f.memory.prune(true)
  assert.equal(fs.existsSync(artifact), true)

  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  fs.utimesSync(artifact, old, old)
  await f.memory.prune(true)
  assert.equal(fs.existsSync(artifact), false)
})

test("expired plans without a live binding are removed while user-owned plans stay", async t => {
  const f = await fixture(t)
  await f.save()
  const plans = path.join(f.directory, ".opencode/plans")
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  const closed = await createPlan(f.context, {
    sessionID: "closed",
    directory: f.directory,
    objective: "Drop the closed plan",
    stage: "implementation"
  })
  const orphan = path.join(plans, "brief-b8f4541be93801a5.md")
  fs.writeFileSync(orphan, "Implementation only\n")
  const userPlan = path.join(plans, "user-owned.md")
  const unknownPlan = path.join(plans, "another-task.md")
  fs.writeFileSync(userPlan, "## Objective\n\nUser plan\n")
  fs.writeFileSync(unknownPlan, "## Objective\n\nWork in another tool\n")
  for (const file of [closed.file, orphan, userPlan, unknownPlan]) fs.utimesSync(file, old, old)
  await adoptPlan(f.context, { sessionID: "closed", directory: f.directory, file: userPlan })
  f.context.session.get = async ({ sessionID }) => {
    if (sessionID === "closed")
      throw Object.assign(new Error("Session not found"), { status: 404 })
    return { id: sessionID }
  }
  f.context.storage.scan = f.scan

  await registerContextCache(f.context)

  assert.equal(fs.existsSync(closed.file), false)
  assert.equal(fs.existsSync(orphan), false)
  assert.equal(fs.existsSync(userPlan), true)
  assert.equal(fs.existsSync(unknownPlan), true)
  assert.equal(f.stored.get(planKey("closed"))?.file, userPlan)
  assert.equal(f.stored.has(planIndexKey(closed.file)), false)
})

test("pruning expires both indexes of a completed plan without touching a same-named plan elsewhere", async t => {
  const f = await fixture(t)
  const other = await fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Finish the active task",
    stage: "implementation"
  })
  await f.save()
  const directory = path.join(f.directory, ".opencode/context-cache")
  const file = path.join(directory, `${f.stored.get(contextCacheKey("source"))}.json`)
  f.context.storage.scan = f.scan

  await f.run({ action: "complete" })
  assert.equal(fs.existsSync(file), false)
  const indexKey = planIndexKey(plan.file)
  const legacyKey = planIndexKey(plan.id)
  const index = f.stored.get(indexKey)
  const { ownership, ...legacyIndex } = index
  f.stored.set(legacyKey, legacyIndex)
  other.context.storage = f.context.storage
  const otherFile = path.join(other.directory, path.relative(f.directory, plan.file))
  fs.mkdirSync(path.dirname(otherFile), { recursive: true })
  fs.writeFileSync(otherFile, "## Objective\n\nKeep work from the other project.\n")
  await adoptPlan(other.context, { sessionID: "other", directory: other.directory, file: otherFile })
  await other.run({ action: "complete" }, "other")
  const otherKey = planIndexKey(otherFile)
  const otherIndex = f.stored.get(otherKey)
  assert.equal(otherIndex.file, otherFile)

  await f.memory.prune(true)
  assert.equal(f.stored.get(indexKey), index)
  assert.equal(f.stored.get(legacyKey), legacyIndex)

  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(plan.file, old, old)
  await f.memory.prune(true)

  assert.equal(fs.existsSync(plan.file), false)
  assert.equal(f.stored.has(indexKey), false)
  assert.equal(f.stored.has(legacyKey), false)
  assert.equal(f.stored.get(otherKey), otherIndex)
  assert.equal(fs.existsSync(otherFile), true)
  assert.match((await f.run({ action: "complete" })).content, /Plan marked complete:/)
})

test("pruning preserves a legacy user plan whose index does not record ownership", async t => {
  const f = await fixture(t)
  const binding = { sessionID: "source", directory: f.directory }
  const file = path.join(f.directory, ".opencode/plans/release.md")
  const text = "## Objective\n\nReview the release.\n"
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  const userPlan = await adoptPlan(f.context, { ...binding, file })
  await f.run({ action: "complete" })
  const active = await createPlan(f.context, { ...binding, objective: "Check another release", stage: "implementation" })
  const legacyKey = planIndexKey(userPlan.id)
  const { ownership, completedAt, ...legacyIndex } = f.stored.get(planIndexKey(file))
  f.stored.delete(planIndexKey(file))
  f.stored.set(legacyKey, legacyIndex)
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(file, old, old)
  f.context.storage.scan = f.scan
  f.context.session.get = async () => {
    throw Object.assign(new Error("Session not found"), { status: 404 })
  }

  await f.memory.prune(true)

  assert.equal(fs.existsSync(file), true)
  assert.equal(fs.readFileSync(file, "utf8"), text)
  assert.equal(f.stored.get(legacyKey), legacyIndex)
  assert.equal(f.stored.get(planKey("source"))?.file, active.file)
})

test("pruning a completed plan leaves its newer live binding in place", async t => {
  const f = await fixture(t)
  const newPlan = (objective) => createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective,
    stage: "implementation"
  })
  const completed = await newPlan("Finished task")
  await f.run({ action: "complete" })
  const active = await newPlan("Active task")
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(completed.file, old, old)
  f.context.storage.scan = f.scan

  await f.memory.prune(true)

  assert.equal(fs.existsSync(completed.file), false)
  assert.equal(f.stored.has(planIndexKey(completed.file)), false)
  assert.equal(fs.existsSync(active.file), true)
  assert.equal(f.stored.get(planKey("source"))?.id, active.id)
})

test("pruning one project does not invalidate the evidence binding of another", async t => {
  const first = await fixture(t)
  const second = await fixture(t)
  await first.save()
  const key = contextCacheKey("source")
  const id = first.stored.get(key)
  second.context.storage = first.context.storage
  await second.run({
    action: "save",
    sources: [{ file: "source.mjs", lines: "2" }]
  }, "second")
  second.context.storage.scan = first.scan

  await second.memory.prune(true)

  assert.equal(first.stored.get(key), id)
  assert.match((await first.run({ action: "restore" })).content, /source\.mjs:2-3/)
})

test("cleanup preserves evidence when session status is unavailable and still removes orphans", async t => {
  const f = await fixture(t)
  await f.save()
  const directory = path.join(f.directory, ".opencode/context-cache")
  const file = path.join(directory, `${f.stored.get(contextCacheKey("source"))}.json`)
  const orphan = path.join(directory, `${"f".repeat(64)}.json`)
  fs.writeFileSync(orphan, "{}")
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  for (const expired of [file, orphan]) fs.utimesSync(expired, old, old)
  f.context.storage.scan = f.scan
  f.context.session.get = async () => { throw Object.assign(new Error("Unavailable"), { status: 503 }) }

  await registerContextCache(f.context)

  assert.equal(fs.existsSync(file), true)
  assert.equal(fs.statSync(file).mtimeMs, old.getTime())
  assert.equal(fs.existsSync(orphan), false)
})

test("private writes keep private modes and do not follow a destination symlink", async t => {
  const f = await fixture(t)
  const directory = path.join(f.directory, "private")
  const file = path.join(directory, "state.md")
  fs.mkdirSync(directory, { mode: 0o755 })
  fs.writeFileSync(file, "previous", { mode: 0o644 })

  assert.equal(await writePrivateText(file, "complete"), file)
  assert.equal(fs.readFileSync(file, "utf8"), "complete")
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700)

  const link = path.join(directory, "link.md")
  fs.symlinkSync(file, link)
  await assert.rejects(writePrivateText(link, "unexpected"), /symlink/)
  assert.equal(fs.readFileSync(file, "utf8"), "complete")
  assert.deepEqual(fs.readdirSync(directory).sort(), ["link.md", "state.md"])
})

test("cleanup removes only expired temporary files from atomic writes", async t => {
  const f = await fixture(t)
  const state = path.join(f.directory, ".opencode")
  const suffix = ".9241284c-1a03-4825-a2a7-f0db036339d2.tmp"
  const stale = [
    path.join(state, "plans", "closed.md" + suffix),
    path.join(state, "context-cache", `${"c".repeat(64)}.json${suffix}`),
    path.join(state, "plans", "closed-8ff3ee70.md.4294967295"),
    path.join(state, "context-cache", `${"d".repeat(64)}.json.123456789`)
  ]
  const fresh = path.join(state, "plans", "active.md" + suffix)
  const unknown = ["draft.tmp", "notes.md.123"].map(name => path.join(state, "plans", name))
  for (const file of [...stale, fresh, ...unknown]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "partial evidence")
  }
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  for (const file of [...stale, ...unknown]) fs.utimesSync(file, old, old)
  f.context.storage.scan = f.scan

  await f.memory.prune(true)

  for (const file of stale) assert.equal(fs.existsSync(file), false, file)
  for (const file of [fresh, ...unknown]) assert.equal(fs.existsSync(file), true, file)
})

test("expired legacy handoff briefs are removed while fresh briefs and HANDOFF.md stay", async t => {
  const f = await fixture(t)
  await f.save()
  const directory = path.join(f.directory, ".opencode/handoffs")
  fs.mkdirSync(directory, { recursive: true })
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  const stale = path.join(directory, "brief-8ff3ee70ec5bd92a.md")
  const fresh = path.join(directory, "brief-ffffffffffffffff.md")
  const note = path.join(f.directory, ".opencode/HANDOFF.md")
  for (const file of [stale, fresh, note]) fs.writeFileSync(file, "handoff\n")
  fs.utimesSync(stale, old, old)
  fs.utimesSync(note, old, old)
  f.context.storage.scan = f.scan

  await registerContextCache(f.context)

  assert.equal(fs.existsSync(stale), false)
  assert.equal(fs.existsSync(fresh), true)
  assert.equal(fs.existsSync(note), true)
})

test("expired managed plans and caches of a closed session are removed", async t => {
  const f = await fixture(t)
  await f.save()
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Drop the closed plan",
    stage: "implementation"
  })
  const directory = path.join(f.directory, ".opencode/context-cache")
  const id = f.stored.get(contextCacheKey("source"))
  const file = path.join(directory, `${id}.json`)
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(file, old, old)
  fs.utimesSync(plan.file, old, old)
  f.context.session.get = async () => {
    throw Object.assign(new Error("Session not found"), { status: 404 })
  }
  f.context.storage.scan = f.scan

  await registerContextCache(f.context)

  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.existsSync(plan.file), false)
  assert.equal(f.stored.has(contextCacheKey("source")), false)
  assert.equal(f.stored.has(planKey("source")), false)
  assert.equal(f.stored.has(planIndexKey(plan.file)), false)
})

test("active context cache refreshes its idle window and a missing file clears its binding", async t => {
  const f = await fixture(t)
  await f.save()
  const directory = path.join(f.directory, ".opencode/context-cache")
  const id = f.stored.get(contextCacheKey("source"))
  const file = path.join(directory, `${id}.json`)
  const old = new Date(Date.now() - cachePolicy.taskPruneMs - 1000)
  fs.utimesSync(file, old, old)

  await f.run({ action: "restore" })

  assert.ok(Date.now() - fs.statSync(file).mtimeMs < cachePolicy.taskPruneMs)
  fs.unlinkSync(file)
  await f.run({ action: "restore" })
  assert.equal(f.stored.has(contextCacheKey("source")), false)
})

test("completion prune removes orphaned caches and honors the throttle window", async t => {
  const f = await fixture(t)
  await f.save()
  const directory = path.join(f.directory, ".opencode/context-cache")
  const live = f.stored.get(contextCacheKey("source"))
  f.context.storage.scan = async ({ prefix = "" } = {}) => ({
    entries: [...f.stored.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value })),
    next: null
  })
  await f.memory.prune(true)
  const orphan = "e".repeat(64)
  const file = path.join(directory, `${orphan}.json`)
  fs.writeFileSync(file, "{}")
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(file, old, old)

  await f.memory.prune()
  assert.equal(fs.existsSync(file), true)

  await f.memory.prune(true)
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.existsSync(path.join(directory, `${live}.json`)), true)
})

test("plugin startup never prunes through a symlinked cache directory", async t => {
  const f = await fixture(t)
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-evidence-cache-outside-"))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  const orphan = "d".repeat(64)
  const file = path.join(outside, `${orphan}.json`)
  fs.writeFileSync(file, "{}")
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(file, old, old)
  const directory = path.join(f.directory, ".opencode/context-cache")
  fs.mkdirSync(path.dirname(directory), { recursive: true })
  fs.symlinkSync(outside, directory)
  f.context.storage.scan = async () => ({ entries: [], next: null })

  await registerContextCache(f.context)

  assert.equal(fs.existsSync(file), true)
})

test("legacy task context migrates evidence without creating a plan", async t => {
  const f = await fixture(t)
  const root = fs.realpathSync(f.directory)
  const id = "f".repeat(64)
  const legacyDirectory = path.join(root, ".opencode/task-context")
  fs.mkdirSync(legacyDirectory, { recursive: true })
  const legacyFile = path.join(legacyDirectory, `${id}.json`)
  fs.writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    root,
    checkpoint: "Legacy step 2; continue the migration",
    checkpointSource: "agent",
    sources: []
  }))
  f.stored.set("task-context:source", id)

  await f.run({ action: "restore" })

  assert.equal(fs.existsSync(legacyFile), true)
  assert.equal(f.stored.has("task-context:source"), false)
  assert.ok(f.stored.has(contextCacheKey("source")))
  assert.equal(fs.existsSync(path.join(root, ".opencode/plans")), false)
  const cacheDirectory = path.join(root, ".opencode/context-cache")
  const saved = JSON.parse(fs.readFileSync(path.join(cacheDirectory, fs.readdirSync(cacheDirectory)[0]), "utf8"))
  assert.equal(saved.version, 2)
  assert.equal(Object.hasOwn(saved, "checkpoint"), false)
  assert.equal(saved.plan, null)
  assert.doesNotMatch(await f.memory.reference("source"), /Legacy step 2/)
})

test("A10 the cache stays bound to the current plan across reload and a foreign plan gets nothing", async t => {
  const f = await fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Keep the same task across two compactions",
    stage: "implementation"
  })
  await f.save()
  const firstID = f.stored.get(contextCacheKey("source"))
  await f.save()
  const secondID = f.stored.get(contextCacheKey("source"))
  assert.equal(secondID, firstID)

  const cacheDirectory = path.join(f.directory, ".opencode/context-cache")
  const saved = JSON.parse(fs.readFileSync(path.join(cacheDirectory, `${secondID}.json`), "utf8"))
  assert.equal(saved.planID, plan.id)
  assert.equal(saved.plan, path.relative(f.directory, plan.file))

  await registerContextCache(f.context)
  const restored = await f.run({
    action: "restore",
    sources: [{ file: "source.mjs", lines: "2-3" }]
  })
  assert.match(restored.content, /2\tsecond\n3\tthird/)

  f.stored.set(planKey("foreign"), { ...plan, id: "foreign-plan", sessionID: "foreign" })
  f.stored.set(contextCacheKey("foreign"), secondID)
  const foreign = await f.run({
    action: "restore",
    sources: [{ file: "source.mjs", lines: "2-3" }]
  }, "foreign")

  assert.match(foreign.content, /No saved context cache/)
  assert.equal(f.stored.has(contextCacheKey("foreign")), false)
  assert.equal(f.stored.has(contextCacheKey("source")), true)
})

test("A11 explicit evidence wins while a needed automatic range survives unrelated reads", async t => {
  const f = await fixture(t)
  const messages = await f.context.session.context()
  const text = JSON.parse(messages[0].content[0].state.content[0].text).source
  const part = content => ({ content: [{ type: "tool", name: "execute", state: { status: "completed", content } }] })

  await f.run({ action: "save", sources: [{ file: "source.mjs", lines: "2" }] })
  fs.writeFileSync(path.join(f.directory, "other.mjs"), "other\n")
  await f.memory.prepare("source", [part(`file: other.mjs\nmode: lines\ndigest: ${"d".repeat(64)}\n\n1\tother`)])
  const directory = path.join(f.directory, ".opencode/context-cache")
  const explicit = JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), "utf8"))
  assert.equal(explicit.selection, "explicit")
  assert.deepEqual(explicit.sources.map(source => [source.file, source.start, source.end]), [["source.mjs", 2, 2]])

  const catalog = await f.run({ action: "restore" })
  assert.match(catalog.content, /Cached ranges: source\.mjs:2-2/)
  assert.doesNotMatch(catalog.content, /2\tsecond/)
  const restored = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })
  assert.match(restored.content, /2\tsecond/)
  fs.writeFileSync(path.join(f.directory, "source.mjs"), "first\nCHANGED\nthird\n")
  const stale = await f.run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] })
  assert.match(stale.content, /stale: source\.mjs/)

  const automatic = await fixture(t)
  const source = await automatic.context.session.context()
  const sourceText = JSON.parse(source[0].content[0].state.content[0].text).source
  await automatic.memory.prepare("source", [part(sourceText)])
  fs.writeFileSync(path.join(automatic.directory, "other.mjs"), "other\n")
  await automatic.memory.prepare("source", [part(`file: other.mjs\nmode: lines\ndigest: ${"e".repeat(64)}\n\n1\tother`)])
  const kept = await automatic.run({ action: "restore", sources: [{ file: "source.mjs", lines: "1-2" }] })
  assert.match(kept.content, /1\tfirst\n2\tsecond/)
  assert.match((await automatic.run({ action: "restore" })).content, /source\.mjs:1-3/)

  fs.writeFileSync(path.join(automatic.directory, "source.mjs"), "first\nCHANGED\nthird\n")
  await automatic.memory.prepare("source", [])
  const partial = await automatic.run({ action: "restore", sources: [{ file: "source.mjs", lines: "1-3" }] })
  assert.match(partial.content, /Cached source data: source\.mjs:1\n1\tfirst/)
  assert.match(partial.content, /Missing cached range: source\.mjs:2;/)
  assert.match(partial.content, /Cached source data: source\.mjs:3\n3\tthird/)
  assert.doesNotMatch(partial.content, /2\t(second|CHANGED)/)
})

test("A12 complete, prune, expiry and legacy migration stay scoped to their own task", async t => {
  const f = await fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Unfinished source task",
    stage: "implementation"
  })
  const other = await createPlan(f.context, {
    sessionID: "other",
    directory: f.directory,
    objective: "Parallel task",
    stage: "implementation"
  })
  await f.save()
  await f.run({ action: "save", sources: [{ file: "source.mjs", lines: "1" }] }, "other")
  const sourceID = f.stored.get(contextCacheKey("source"))
  const otherID = f.stored.get(contextCacheKey("other"))
  await f.run({ action: "complete" })
  assert.equal(fs.existsSync(path.join(f.directory, ".opencode/context-cache", `${sourceID}.json`)), false)
  assert.ok(fs.existsSync(path.join(f.directory, ".opencode/context-cache", `${otherID}.json`)))
  assert.ok(fs.existsSync(plan.file))
  assert.ok(fs.existsSync(other.file))

  const staleID = "e".repeat(64)
  const cacheDirectory = path.join(f.directory, ".opencode/context-cache")
  const staleFile = path.join(cacheDirectory, `${staleID}.json`)
  fs.writeFileSync(staleFile, JSON.stringify({
    version: 2,
    root: fs.realpathSync(f.directory),
    plan: null,
    planID: null,
    sources: [],
    selection: "automatic"
  }))
  const old = new Date(Date.now() - cachePolicy.taskContextMs - 1000)
  fs.utimesSync(staleFile, old, old)
  f.stored.set(contextCacheKey("stale"), staleID)
  f.context.session.get = async ({ sessionID }) => {
    if (sessionID === "stale") throw Object.assign(new Error("Session not found"), { status: 404 })
    return { id: sessionID }
  }
  f.context.storage.scan = f.scan

  await f.memory.prune(true)

  assert.equal(fs.existsSync(staleFile), false)
  assert.equal(f.stored.has(contextCacheKey("stale")), false)
  assert.equal(fs.existsSync(path.join(cacheDirectory, `${sourceID}.json`)), false)
  assert.equal(fs.existsSync(path.join(cacheDirectory, `${otherID}.json`)), true)
  assert.equal(f.stored.has(contextCacheKey("source")), false)
  assert.equal(f.stored.has(contextCacheKey("other")), true)

  const legacy = await fixture(t)
  const root = fs.realpathSync(legacy.directory)
  const legacyID = "f".repeat(64)
  const legacyDirectory = path.join(root, ".opencode/task-context")
  fs.mkdirSync(legacyDirectory, { recursive: true })
  const legacyFile = path.join(legacyDirectory, `${legacyID}.json`)
  fs.writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    root,
    checkpoint: "Legacy open result",
    checkpointSource: "agent",
    sources: []
  }))
  legacy.stored.set("task-context:source", legacyID)

  await legacy.run({ action: "restore" })

  assert.equal(fs.existsSync(legacyFile), true)
  assert.equal(legacy.stored.has("task-context:source"), false)
  assert.ok(legacy.stored.has(contextCacheKey("source")))
  assert.equal(fs.existsSync(path.join(root, ".opencode/plans")), false)
})


test("completed evidence cannot be resurrected by later compaction", async t => {
  const f = await fixture(t)
  const earlier = await f.context.session.context()
  const receipt = await f.run({ action: "complete" })
  const history = [...earlier, { type: "assistant", content: [{
    type: "tool", name: "context_cache", state: { status: "completed", input: { action: "complete" }, content: receipt.content }
  }] }]
  assert.equal(await f.memory.prepare("source", history), "")
  assert.equal(await f.memory.prepare("source", history), "")
  await f.run({ action: "complete" })
  const { completion } = await f.memory.lifecycle("source")
  await f.memory.bindCompletionCall("source", completion.id, "outer")
  const wrapped = [...history, ...earlier, { type: "assistant", content: [{
    type: "tool", name: "execute", id: "outer", state: { status: "completed", content: "{}" }
  }] }]
  assert.equal(await f.memory.prepare("source", wrapped), "")
})

test("one compaction snapshot and no duplicate reference for deterministic summary", async t => {
  const f = await fixture(t)
  let reads = 0
  const get = f.context.session.context
  f.context.session.context = async () => { reads++; return get() }
  await registerContextCache(f.context, async (event, reference) => {
    assert.match(reference, /Cached context:/)
    event.result = { summary: reference }
  })
  const event = { sessionID: "source", system: [] }
  await f.hooks.get("compaction")(event)
  await f.hooks.get("compaction")(event)
  assert.equal(reads, 1)
  assert.equal(event.messages, undefined)
  assert.match(event.result.summary, /Cached context:/)
})
