import "./env-isolate.mjs"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { boundSubagentReports, registerDelegation } from "../../opencode/delegation.mjs"
import { handleSuccessfulTurn } from "../../opencode/harness.js"
import { planKey, readAcceptance, recordSteering, registerPlanEditor } from "../../opencode/plan-store.mjs"
import { hash } from "../bin/context-state.mjs"

const executor = { providerID: "fixture", id: "executor", capabilities: { tools: true }, variants: [{ id: "low" }, { id: "high" }] }
const controller = { providerID: "fixture", id: "controller", capabilities: { tools: true }, variants: [{ id: "high" }] }
const primary = { providerID: "fixture", id: "controller", variant: "high" }
const work = { agent: "general", description: "Implement bounded change", prompt: "Implement the agreed contract." }
const readWork = { agent: "explore", description: "Review bounded change", prompt: "Review the agreed contract." }

function barrier(holds, key) {
  let release
  let notify
  const gate = new Promise((resolve) => (release = resolve))
  const hit = new Promise((resolve) => (notify = resolve))
  holds.set(key, { gate, reached: notify })
  return { release, reached: hit }
}

function seedWorkspace(directory) {
  if (!path.isAbsolute(directory) || !fs.existsSync(directory)) return
  fs.mkdirSync(path.join(directory, "src"), { recursive: true })
  fs.writeFileSync(path.join(directory, "src/app.js"), "export const value = 1\n")
}

async function fixture({ model = "fixture/executor", catalog = [executor], agent = "build", stage, rootModel = primary, messages = [], directory = "/fixture", records = {}, holds = new Map() } = {}) {
  seedWorkspace(directory)
  const hooks = new Map()
  const tools = new Map()
  const root = { id: "ses_root", agent, model: rootModel }
  const sessions = new Map([[root.id, root]])
  const hook = (domain) => async (name, fn) => hooks.set(`${domain}:${name}`, fn)
  const context = {
    location: { directory },
    storage: {
      get: async (key) => {
        const hold = holds.get(key)
        if (hold) {
          holds.delete(key)
          hold.reached()
          await hold.gate
        }
        return records[key] ?? (stage ? { stage } : undefined)
      },
      set: async (key, value) => { records[key] = value },
      remove: async (key) => { delete records[key] }
    },
    tool: {
      hook: hook("tool"),
      transform: async (edit) => edit({
        add: (value) => tools.set(value.name, value),
        update: (name, change) => {
          const tool = tools.get(name)
          if (tool) change(tool)
        }
      })
    },
    session: {
      get: async ({ sessionID }) => sessions.get(sessionID),
      context: async () => messages,
      hook: hook("session")
    },
    permission: { hook: hook("permission") },
    agent: { list: async () => ({
      data: ["explore", "general", "plan-editor"].map(id => ({ id, mode: "subagent" }))
    }) },
    model: { list: async () => ({ data: catalog }) }
  }
  const routing = await registerDelegation(context, { OPENCODE_DEFAULT_MODEL: model })
  let generation = 0
  const configuredBase = typeof model === "string" ? model.split("#")[0] : ""
  const configuredVariants = catalog.find(
    entry => `${entry.providerID}/${entry.id}` === configuredBase
  )?.variants ?? []
  const defaultEffort =
    typeof model === "string" &&
    !model.includes("#") &&
    configuredVariants.length > 1 &&
    configuredVariants.some(variant => variant.id === "low")
      ? `${configuredBase}#low`
      : null
  const before = async (input = work, options = {}) => {
    const selected =
      defaultEffort &&
      !Object.hasOwn(input, "model") &&
      !Object.hasOwn(input, "sessionID")
        ? { ...input, model: defaultEffort }
        : input
    const event = { id: "call_1", tool: "subagent", sessionID: root.id, agent, input: selected, ...options }
    await hooks.get("tool:execute.before")?.(event)
    return event
  }
  const after = async (event, sessionID, status = "completed") => {
    const result = status === "completed" ? { output: { sessionID, status: "running" } } : undefined
    await hooks.get("tool:execute.after")?.({ ...event, status, result })
  }
  const write = async (tool, input, options = {}) => {
    const event = { id: "call_write", tool, sessionID: root.id, agent, input, ...options }
    await hooks.get("tool:execute.before")?.(event)
    return event
  }
  const tool = async (name, sessionID, input = {}, status = "completed") => {
    const event = {
      id: `call_${name}`,
      tool: name,
      sessionID,
      agent: sessions.get(sessionID)?.agent,
      input,
      status,
      result: { output: {} }
    }
    await hooks.get("tool:execute.before")?.(event)
    await hooks.get("tool:execute.after")?.(event)
    return event
  }
  const prompt = async (text = "Continue the task.") => {
    await hooks.get("session:prompt")?.({ sessionID: root.id, prompt: { text } })
  }
  const report = (childID, state, created) => routing.observeReport(root.id, {
    text: `<background-result kind="subagent" sessionID="${childID}" state="${state}">\nFixture report\n</background-result>`,
    metadata: { source: "subagent", childID, state }
  }, created)
  const job = (childID, status) => routing.observeJob({
    kind: "subagent",
    id: childID,
    sessionID: root.id,
    childSessionID: childID,
    agent: "general",
    status,
    time: { started: status === "running" ? ++generation : generation }
  })
  const afterTool = async (event, status = "completed") => {
    await hooks.get("tool:execute.after")?.({
      ...event,
      status,
      result: status === "completed" ? { output: {} } : undefined
    })
  }
  return { before, after, write, afterTool, tool, prompt, routing, root, sessions, hooks, report, job, context, tools }
}

async function delegatedFixture(options = {}) {
  const f = await fixture(options)
  const launch = await f.before(readWork)
  f.sessions.set("ses_reader", {
    id: "ses_reader",
    agent: "explore",
    parentID: f.root.id,
    model: { ...executor, variant: "low" }
  })
  await f.after(launch, "ses_reader")
  await f.tool("read", "ses_reader", { path: "src/app.js", offset: 1, limit: 10 })
  f.report("ses_reader", "completed")
  return f
}

function child(f, id = "ses_child", agent = "general", variant = "low") {
  f.sessions.set(id, {
    id,
    agent,
    parentID: f.root.id,
    model: { ...executor, variant }
  })
  return id
}

test("exact-default Build uses native reads, search and source writes without a child", async () => {
  const f = await fixture({ rootModel: { ...executor, variant: "high" } })
  await f.write("skill", { id: "task-brief" })
  await f.write("edit", { path: "src/app.js", oldString: "a", newString: "b" })
  await f.write("write", { path: "src/new.js", content: "fixture" })
  await f.write("patch", { patchText: "*** Begin Patch\n*** Delete File: src/old.js\n*** End Patch" })
  await f.write("read", { path: "src/app.js" })
  await f.write("grep", { pattern: "export", path: "src" })
  await f.write("glob", { pattern: "**/*.js", path: "src" })
  await assert.rejects(f.write("shell", { command: "true" }), /cannot call shell/)
  await assert.rejects(f.write("execute", { code: 'return await tools.shell({ "command": "true" })' }), /cannot call/)
  await assert.rejects(f.write("tokensave_tokensave_str_replace", {}), /cannot call/)
  assert.equal(f.sessions.size, 1)
})

test("root Build writes only with an exact default deployment outside formal planning", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-root-guard-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const planFile = path.join(plans, "task.md")
  fs.writeFileSync(planFile, "## Objective\n")
  const plan = {
    version: 1,
    id: "task",
    file: planFile,
    root: directory,
    sessionID: "ses_root",
    ownership: "managed",
    stage: "implementation"
  }
  const exactRoot = { providerID: "fixture", id: "executor", variant: "high" }
  const exact = () => fixture({ model: "fixture/executor", catalog: [executor], directory, rootModel: exactRoot })
  const source = { path: "src/app.js", content: "fixture" }
  const defended = /delegat|turn|task/i
  const writes = [
    ["edit", { path: "/fixture/src/app.js", oldString: "a", newString: "b" }],
    ["write", { path: "/fixture/src/app.js", content: "fixture" }],
    ["patch", { patchText: "*** Begin Patch\n*** Update File: src/app.js\n@@\n-a\n+b\n*** End Patch" }],
    ["shell", { command: "printf ok > fixture-output.txt" }],
    ["execute", { code: "await Bun.write('fixture-output.txt', 'ok')" }]
  ]
  const refused = /delegat|deploy|executor|write/i
  const attempt = async (f, [tool, input]) =>
    assert.rejects(f.write(tool, input, { id: `call_${tool}` }), refused)

  for (const model of [null, "", "   ", "fixture", "fixture/other#low"]) {
    const f = await fixture({ model, catalog: [controller, executor] })
    for (const write of writes) await attempt(f, write)
  }

  const fallback = await fixture({
    model: "fixture/controller",
    catalog: [controller, executor],
    rootModel: { providerID: "fixture", id: "executor", variant: "low" }
  })
  for (const write of writes) await attempt(fallback, write)

  const undelegated = await fixture()
  for (const write of writes) await attempt(undelegated, write)

  const writing = await fixture({ model: "fixture/controller", catalog: [controller, executor] })
  const writerLaunch = await writing.before(work)
  writing.sessions.set("ses_writer", {
    id: "ses_writer",
    agent: "general",
    parentID: writing.root.id,
    model: { ...executor, variant: "low" }
  })
  await writing.after(writerLaunch, "ses_writer")
  writing.report("ses_writer", "completed")
  await assert.rejects(
    writing.write("edit", { path: "/fixture/src/app.js", oldString: "a", newString: "b" }),
    /delegat|turn|task/i
  )

  const writerOnly = await exact()
  const exactWriterLaunch = await writerOnly.before(work)
  writerOnly.sessions.set("ses_writer_exact", {
    id: "ses_writer_exact",
    agent: "general",
    parentID: writerOnly.root.id,
    model: { ...executor, variant: "low" }
  })
  await writerOnly.after(exactWriterLaunch, "ses_writer_exact")
  writerOnly.report("ses_writer_exact", "completed")
  await assert.rejects(writerOnly.write("write", source), defended)

  const editorOnly = await fixture({
    model: "fixture/executor",
    catalog: [executor],
    directory,
    rootModel: exactRoot,
    records: { "plan:ses_root": { ...plan, stage: "planning" } }
  })
  const editorLaunch = await editorOnly.before({
    agent: "plan-editor",
    description: "Edit the bound plan",
    prompt: "Add a bounded row."
  })
  editorOnly.sessions.set("ses_editor_exact", {
    id: "ses_editor_exact",
    agent: "plan-editor",
    parentID: editorOnly.root.id,
    model: { ...executor, variant: "low" }
  })
  await editorOnly.after(editorLaunch, "ses_editor_exact")
  await assert.rejects(editorOnly.write("write", source), /planning phase/i)

  const failedRead = await exact()
  const failedLaunch = await failedRead.before(readWork)
  await failedRead.after(failedLaunch, "ses_failed_reader", "error")
  await failedRead.write("write", source)

  const unbound = await exact()
  const ghostLaunch = await unbound.before(readWork)
  await unbound.after(ghostLaunch, "ses_ghost")
  await unbound.write("write", source)

  const foreign = await exact()
  foreign.sessions.set("ses_foreign_root", { id: "ses_foreign_root", agent: "build", model: primary })
  foreign.sessions.set("ses_foreign_reader", {
    id: "ses_foreign_reader",
    agent: "explore",
    parentID: "ses_foreign_root",
    model: { ...executor, variant: "low" }
  })
  const foreignLaunch = await foreign.before(readWork, { sessionID: "ses_foreign_root" })
  await foreign.after(foreignLaunch, "ses_foreign_reader")
  await foreign.write("write", source)

  const variant = await delegatedFixture({
    model: "fixture/executor",
    catalog: [executor],
    directory,
    rootModel: exactRoot
  })
  await variant.write("write", { path: "src/variant.js", content: "fixture" }, { id: "call_variant_write" })

  const delegated = await fixture({ model: "fixture/controller", catalog: [controller, executor], directory })
  const launch = await delegated.before(readWork)
  delegated.sessions.set("ses_reader", {
    id: "ses_reader",
    agent: "explore",
    parentID: delegated.root.id,
    model: { ...executor, variant: "low" }
  })
  await delegated.after(launch, "ses_reader")
  await delegated.tool("read", "ses_reader", { path: "src/app.js", offset: 1, limit: 10 })
  delegated.report("ses_reader", "completed")
  await delegated.write("edit", { path: "/fixture/src/app.js", oldString: "a", newString: "b" }, { id: "call_delegated_edit" })
})

test("eligible Build cannot bypass the plan editor or reuse stale delegation", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-plan-guard-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const planFile = path.join(plans, "task.md")
  fs.writeFileSync(planFile, "## Objective\n")
  const alias = path.join(directory, "plan-alias.md")
  fs.symlinkSync(planFile, alias)
  const hardlink = path.join(directory, "plan-hardlink.md")
  fs.linkSync(planFile, hardlink)
  const relativePlan = path.relative(directory, planFile)
  const plan = {
    version: 1,
    id: "task",
    file: planFile,
    root: directory,
    sessionID: "ses_root",
    ownership: "managed",
    stage: "implementation"
  }
  const f = await delegatedFixture({
    model: "fixture/controller",
    catalog: [controller, executor],
    directory,
    records: { "plan:ses_root": plan }
  })
  const source = { path: "src/app.js", oldString: "a", newString: "b" }
  const refused = /plan|editor|root|write/i

  for (const target of [planFile, relativePlan, `./${relativePlan}`, plans, alias, hardlink])
    await assert.rejects(f.write("edit", { ...source, path: target }), refused)
  await assert.rejects(f.write("write", { path: alias, content: "fixture" }), refused)
  await assert.rejects(f.write("write", { path: hardlink, content: "fixture" }), refused)

  const patches = [
    ["*** Begin Patch", `*** Add File: ${plans}/new.md`, "+fixture", "*** End Patch"],
    ["*** Begin Patch", `*** Update File: ${relativePlan}`, "@@", "-a", "+b", "*** End Patch"],
    ["*** Begin Patch", `*** Delete File: ${planFile}`, "*** End Patch"],
    ["*** Begin Patch", "*** Update File: src/app.js", "@@", "-a", "+b", `*** Move to: ${alias}`, "*** End Patch"],
    ["*** Begin Patch", "*** Unknown File: src/app.js", "*** End Patch"]
  ]
  for (const lines of patches)
    await assert.rejects(f.write("patch", { patchText: lines.join("\n") }), refused)

  await f.write("edit", source, { id: "call_plan_guard_source" })
  await f.write("write", { path: "src/new.js", content: "fixture" }, { id: "call_plan_guard_source_write" })
  f.root.model = executor
  await f.prompt()
  await assert.rejects(
    f.write("read", { path: "src/app.js", limit: 10 }, { id: "call_stale_review" }),
    /delegat|turn|task/i
  )

  const failed = await fixture({ model: "fixture/executor", catalog: [controller, executor] })
  const launch = await failed.before(work)
  await failed.after(launch, "ses_failed", "error")
  await assert.rejects(failed.write("edit", source), /delegat|turn|task/i)

  const unrelated = await fixture({ model: "fixture/executor", catalog: [controller, executor] })
  unrelated.sessions.set("ses_other_root", { id: "ses_other_root", agent: "build", model: primary })
  unrelated.sessions.set("ses_foreign", {
    id: "ses_foreign",
    agent: "general",
    parentID: "ses_other_root",
    model: { ...executor, variant: "low" }
  })
  const foreign = await unrelated.before(work, { sessionID: "ses_other_root" })
  await unrelated.after(foreign, "ses_foreign")
  await assert.rejects(unrelated.write("edit", source), /delegat|turn|task/i)
})

test("delegation policy preserves executor and acceptance tools", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-acceptance-guard-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const planFile = path.join(plans, "task.md")
  fs.writeFileSync(planFile, "## Objective\n")
  const otherPlan = path.join(plans, "other.md")
  fs.writeFileSync(otherPlan, "## Objective\n")
  fs.mkdirSync(path.join(directory, "src"), { recursive: true })
  fs.writeFileSync(path.join(directory, "src", "app.js"), "export const app = 1\n")
  fs.writeFileSync(path.join(directory, "notes.md"), "fixture\n")
  const plan = {
    version: 1,
    id: "task",
    file: planFile,
    root: directory,
    sessionID: "ses_root",
    ownership: "managed",
    stage: "implementation"
  }
  const records = { "plan:ses_root": plan }
  const f = await delegatedFixture({ model: "fixture/controller", catalog: [controller, executor], directory, records })
  const source = { path: "src/app.js", oldString: "a", newString: "b" }
  await f.write("edit", source)
  f.root.model = executor

  await f.write("read", { path: "notes.md", offset: 1, limit: 20 }, { id: "call_root_bounded_read" })
  for (const [id, input] of [
    ["call_root_full_read", { path: "notes.md" }],
    ["call_root_wide_read", { path: "notes.md", offset: 1, limit: 201 }],
    ["call_root_zero_offset", { path: "notes.md", offset: 0, limit: 10 }],
    ["call_root_directory_read", { path: ".", offset: 1, limit: 10 }],
    ["call_root_alias_read", { path: "notes.md", offset: 1, limit: 10, filePath: "notes.md" }],
    ["call_root_missing_read", { path: "missing.md", offset: 1, limit: 10 }]
  ])
    await assert.rejects(f.write("read", input, { id }), /read|bound|range|directory|literal|malformed/i)

  const before = await fixture({ model: "fixture/executor", catalog: [controller, executor], directory, records })
  await before.write("read", { path: planFile, offset: 1, limit: 10 }, { id: "call_bound_plan_read" })
  await assert.rejects(before.write("read", { path: "notes.md", offset: 1, limit: 10 }), /delegat|read|deploy/i)
  await assert.rejects(before.write("read", { path: plans, offset: 1, limit: 10 }), /delegat|read|directory/i)
  await assert.rejects(before.write("read", { path: otherPlan, offset: 1, limit: 10 }), /delegat|read|deploy/i)

  for (const [tool, input] of [
    ["shell", { command: "true" }],
    ["grep", { pattern: "fixture" }],
    ["glob", { pattern: "*.js" }],
    ["list", { path: "." }],
    ["webfetch", { url: "https://example.invalid" }]
  ])
    await assert.rejects(f.write(tool, input), /root|delegat|executor|shell|search|read|write/i)

  for (const code of [
    'return await tools.context_cache({ "action": "complete" })',
    'return await tools.plan_ready({ "plan": "fixture" })',
    'return await tools.brief_transition({ "stage": "implement", "handoff": "fixture" })',
    'return await search({ "query": "tokensave_read" })',
    'return await tools.search({ "query": "tokensave_read" })',
    'return await tools.tokensave.tokensave_read({ "file": "opencode/delegation.mjs", "mode": "lines", "lines": "1-40" })'
  ])
    await f.write("execute", { code })

  for (const code of [
    'await fetch("https://example.invalid")',
    'return await tools.tokensave.tokensave_search({ "query": "fixture" })',
    "const value = 1; return value",
    'return await tools.tokensave.tokensave_read({ "file": "opencode/delegation.mjs", "mode": "full" })',
    'return await tools.tokensave.tokensave_read({ "file": "opencode/delegation.mjs", "mode": "lines", "lines": "1-9999" })',
    'return await tools.context_cache({ "action": "complete" }); return await tools.plan_ready({ "plan": "fixture" })'
  ])
    await assert.rejects(f.write("execute", { code }), /execute|code|root|delegat|literal|bounded|range/i)

  f.sessions.set("ses_child", { id: "ses_child", agent: "explore", parentID: f.root.id, model: { ...executor, variant: "low" } })
  await assert.rejects(
    f.write("shell", { command: "node --test src/app.test.js" }, { sessionID: "ses_child" }),
    /read-only|reader/i
  )
  await assert.rejects(f.write("edit", source, { sessionID: "ses_child" }), /read-only|reader/i)
  await f.write("grep", { pattern: "app", path: "src" }, { sessionID: "ses_child" })
  await f.write("read", { path: "src/app.js", offset: 1, limit: 10 }, { sessionID: "ses_child" })
  f.sessions.set("ses_general_child", { id: "ses_general_child", agent: "general", parentID: f.root.id, model: { ...executor, variant: "low" } })
  await f.write("shell", { command: "node --test src/app.test.js" }, { sessionID: "ses_general_child" })
  await f.write("edit", source, { sessionID: "ses_general_child" })

  const controllerRead = await delegatedFixture({
    model: "fixture/executor",
    catalog: [controller, executor],
    directory,
    records
  })
  await controllerRead.write("read", { path: "notes.md", offset: 1, limit: 20 }, { id: "call_controller_bounded_read" })
  await controllerRead.write("read", { path: planFile, offset: 1, limit: 10 }, { id: "call_controller_plan_read" })
  await controllerRead.write("execute", {
    code: 'return await tools.tokensave.tokensave_read({ "file": "opencode/delegation.mjs", "mode": "lines", "lines": "1-40" })'
  })
  for (const [id, input] of [
    ["call_controller_full_read", { path: "notes.md" }],
    ["call_controller_wide_read", { path: "notes.md", offset: 1, limit: 201 }],
    ["call_controller_directory_read", { path: ".", offset: 1, limit: 10 }],
    ["call_controller_external_read", { path: "/etc/hostname", offset: 1, limit: 1 }]
  ])
    await assert.rejects(controllerRead.write("read", input, { id }), /read|bound|range|directory|inside|project|external/i)
  await assert.rejects(
    controllerRead.write("write", { path: "src/controller.js", content: "fixture" }, { id: "call_controller_write" }),
    /deploy|executor|write/i
  )

  const editorFixture = await fixture({
    model: "fixture/controller",
    catalog: [controller, executor],
    directory,
    records: { "plan:ses_root": plan }
  })
  await registerPlanEditor(editorFixture.context, editorFixture.routing)
  const editorLaunch = await editorFixture.before({
    agent: "plan-editor",
    description: "Edit the bound plan",
    prompt: "Add a future row."
  })
  editorFixture.sessions.set("ses_editor", {
    id: "ses_editor",
    agent: "plan-editor",
    parentID: editorFixture.root.id,
    model: { ...executor, variant: "low" }
  })
  await editorFixture.after(editorLaunch, "ses_editor")
  const criteria = [{
    id: "a22.future",
    criterion: "Bound editor adds one future row",
    check: "source opencode/delegation.mjs:1"
  }]
  await assert.rejects(
    editorFixture.tools.get("plan_edit").execute({ criteria }, { sessionID: editorFixture.root.id }),
    /plan editor|binding|active plan editor/i
  )
  await editorFixture.tools.get("plan_edit").execute(
    { expectedRevision: hash(fs.readFileSync(planFile, "utf8")), criteria },
    { sessionID: "ses_editor" }
  )
  assert.match(fs.readFileSync(planFile, "utf8"), /a22\.future \[not checked\] Bound editor adds one future row/)

  await f.write("skill", { id: "opencode" })
  await f.write("question", { questions: [] })
  await assert.rejects(f.before(work, { id: "call_conflicting_writer" }), /already wrote/)

  const delegating = await fixture({ model: "fixture/controller", catalog: [controller, executor] })
  await delegating.before(work, { id: "call_next_writer" })
})

test("root refuses an unclassified tool while keeping its native controls", async () => {
  const f = await fixture()
  for (const [tool, input] of [
    ["skill", { id: "opencode" }],
    ["question", { questions: [] }],
    ["plan_edit", {}],
    ["plan_ready", { plan: "task", row: "A1" }],
    ["brief_transition", { stage: "implement", handoff: "fixture" }],
    ["context_cache", { action: "complete" }],
    ["handoff", {}]
  ])
    await assert.doesNotReject(f.write(tool, input), `${tool} stays available to the root`)
  await assert.rejects(f.write("unclassified_tool", {}), /delegate the work/)

  const alias = await f
    .write("apply_patch", { patchText: "*** Begin Patch\n*** End Patch\n" })
    .then(() => null, (error) => error.message)
  assert.ok(alias, "apply_patch must reach the approved write gate")
  assert.match(alias, /executor|delegation|write/i)
  assert.doesNotMatch(alias, /cannot call apply_patch/)

  const offline = await fixture()
  offline.context.session.get = async () => {
    throw new Error("store offline")
  }
  await assert.rejects(
    offline.write("unclassified_tool", {}),
    /cannot be verified/,
    "unverified role metadata denies an unclassified tool"
  )
  await assert.rejects(
    offline.write("skill", { id: "opencode" }),
    /cannot be verified/,
    "unverified role metadata denies known controls too"
  )
})

test("plan editor and acceptance serialize on one plan", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-plan-serial-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const planFile = path.join(plans, "task.md")
  const original = "Boundary X rejects a stale result"
  const changed = "Boundary X rejects a stale result and reports"
  const check = 'node --test --test-name-pattern "^plan editor and acceptance serialize on one plan$" ai-hooks/test/test-delegation.mjs'
  fs.writeFileSync(
    planFile,
    `## Objective\n\nSerialize the plan editor.\n\n## Acceptance criteria\n\n- A1 [not checked] ${changed} | baseline: changed | check: test ${check}\n`
  )
  const plan = {
    version: 1,
    id: "task",
    file: planFile,
    root: directory,
    sessionID: "ses_root",
    ownership: "managed",
    stage: "implementation",
    acceptanceIDs: ["A1"],
    acceptanceBaseline: [{ id: "A1", criterion: original, check: { kind: "test", anchor: check }, revision: 1 }],
    acceptanceBaselineAt: 1,
    updatedAt: 1
  }
  const f = await fixture({
    model: "fixture/controller",
    catalog: [controller, executor],
    directory,
    records: { "plan:ses_root": plan }
  })
  await registerPlanEditor(f.context, f.routing)
  const editorLaunch = await f.before({
    agent: "plan-editor",
    description: "Append an independent row",
    prompt: "Append an independent row."
  })
  f.sessions.set("ses_editor", {
    id: "ses_editor",
    agent: "plan-editor",
    parentID: f.root.id,
    model: { ...executor, variant: "low" }
  })
  await f.after(editorLaunch, "ses_editor")
  await recordSteering(f.context, "ses_root", `Change A1 to: ${changed}`)

  let release
  let reached
  const gate = new Promise((resolve) => (release = resolve))
  const hit = new Promise((resolve) => (reached = resolve))
  let armed = true
  const set = f.context.storage.set
  f.context.storage.set = async (key, value) => {
    if (key === planKey("ses_root") && armed) {
      armed = false
      reached()
      await gate
    }
    return set(key, value)
  }

  const editing = f.tools.get("plan_edit").execute(
    {
      criteria: [{
        id: "A2",
        criterion: "Boundary Y stays independent",
        check: 'test node --test ai-hooks/test/test-delegation.mjs -t "plan editor and acceptance serialize"'
      }]
    },
    { sessionID: "ses_editor" }
  )
  await hit
  const accepting = readAcceptance(f.context, "ses_root", { apply: true })
  release()
  await editing
  const applied = await accepting
  assert.deepEqual(applied.issues, [])
  assert.deepEqual(applied.changed, [])

  const text = fs.readFileSync(planFile, "utf8")
  assert.match(text, /A2 \[not checked\] Boundary Y stays independent/)
  assert.match(text, /A1 \[not checked\] Boundary X rejects a stale result and reports/)
  const persisted = await f.context.storage.get(planKey("ses_root"))
  assert.equal(persisted.acceptanceBaseline.find((row) => row.id === "A1").revision, 2)
})

test("orchestrator plans and delegates while never writing source", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-orchestrator-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  fs.writeFileSync(path.join(plans, "task.md"), "## Objective\n")
  const exactRoot = { providerID: "fixture", id: "executor", variant: "high" }
  const orchestrator = (rootModel = exactRoot) => fixture({
    model: "fixture/executor",
    catalog: [executor],
    directory,
    rootModel,
    agent: "orchestrator"
  })
  const source = { path: "src/app.js", oldString: "a", newString: "b" }
  const writes = [
    ["edit", source],
    ["write", { path: "src/orchestrator.js", content: "fixture" }],
    ["patch", { patchText: "*** Begin Patch\n*** Update File: src/app.js\n@@\n-a\n+b\n*** End Patch" }]
  ]

  for (const model of [exactRoot, { providerID: "fixture", id: "controller", variant: "high" }]) {
    const f = await orchestrator(model)
    for (const [tool, input] of writes)
      await assert.rejects(
        f.write(tool, input, { id: `call_orchestrator_${tool}` }),
        /Orchestrator cannot write source/,
        `${tool} with ${model.id}`
      )
    for (const [tool, input] of [
      ["skill", { id: "opencode" }],
      ["question", { questions: [] }],
      ["plan_ready", { plan: "task", row: "A1" }],
      ["context_cache", { action: "complete" }]
    ])
      await assert.doesNotReject(f.write(tool, input), `${tool} stays available to the orchestrator`)
    const launch = await f.before(work)
    f.sessions.set("ses_writer", {
      id: "ses_writer",
      agent: "general",
      parentID: f.root.id,
      model: { ...executor, variant: "low" }
    })
    await f.after(launch, "ses_writer")
    await assert.rejects(
      f.write("edit", source, { id: "call_orchestrator_after_delegate" }),
      /Orchestrator cannot write source/
    )
  }

  const delegated = await delegatedFixture({
    model: "fixture/executor",
    catalog: [executor],
    directory,
    rootModel: exactRoot,
    agent: "orchestrator"
  })
  await assert.rejects(
    delegated.write("edit", source, { id: "call_orchestrator_reader" }),
    /Orchestrator cannot write source/
  )

  const build = await delegatedFixture({
    model: "fixture/executor",
    catalog: [executor],
    directory,
    rootModel: exactRoot
  })
  await build.write(
    "write",
    { path: "src/build.js", content: "fixture" },
    { id: "call_build_after_reader" }
  )
})

async function requiredCheckFixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-required-check-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  fs.writeFileSync(path.join(directory, "test-fixture.mjs"), "// required check fixture\n")
  fs.writeFileSync(path.join(directory, "other-fixture.mjs"), "// required check fixture\n")
  const f = await fixture({
    model: "fixture/executor",
    catalog: [executor],
    directory,
    rootModel: { providerID: "fixture", id: "executor", variant: "high" }
  })
  const command = 'node --test --test-name-pattern "exact required test" test-fixture.mjs'
  const other = 'node --test --test-name-pattern "second required test" test-fixture.mjs'
  const synthetics = []
  let child = null
  let calls = 0
  const blocker = (source = { agent: "build" }) =>
    f.routing.verificationBlocker({
      sessionID: f.root.id,
      source,
      synthetic: async (value) => synthetics.push(value)
    })
  const declaration = (id, cmd) => `REQUIRED CHECK ${id} :: ${cmd}`
  const start = async ({ id = "C1", cmd = command, agent = "general", first } = {}) => {
    const input = {
      agent,
      description: "Required check",
      prompt: `${first ?? declaration(id, cmd)}\nRun the exact check.`
    }
    if (child) input.sessionID = child
    const launch = await f.before(input, { id: `call_check_${++calls}` })
    if (!child) {
      child = `ses_check_${calls}`
      f.sessions.set(child, {
        id: child,
        agent: "general",
        parentID: f.root.id,
        model: { ...executor, variant: "low" }
      })
    }
    await f.after(launch, child)
    return child
  }
  const tap = (ok, name) =>
    `${ok ? "ok" : "not ok"} 1 - ${name}\n` +
    `# tests 1\n# pass ${ok ? 1 : 0}\n# fail ${ok ? 0 : 1}\n` +
    "# cancelled 0\n# skipped 0\n# todo 0\n"
  const shellStart = async (sessionID, { cmd = command, id } = {}) => {
    const event = {
      id: id ?? `call_shell_${++calls}`,
      tool: "shell",
      sessionID,
      agent: "general",
      input: { command: cmd }
    }
    await f.hooks.get("tool:execute.before")?.(event)
    return event
  }
  const shellFinish = async (
    event,
    { name = "exact required test", ok = true, exitCode = ok ? 0 : 1 } = {}
  ) => {
    await f.hooks.get("tool:execute.after")?.({
      ...event,
      status: "completed",
      result: { output: { exitCode, output: tap(ok, name) } }
    })
  }
  const shell = async (sessionID, options = {}) => {
    const event = await shellStart(sessionID, options)
    await shellFinish(event, options)
  }
  const shellAfter = (sessionID, { cmd = command, id, ...options } = {}) =>
    shellFinish(
      { id: id ?? `call_shell_${++calls}`, tool: "shell", sessionID, agent: "general", input: { command: cmd } },
      options
    )
  const userPrompt = async ({ synthetic = false, text = "Next request" } = {}) => {
    await f.hooks.get("session:prompt")?.({
      sessionID: f.root.id,
      prompt: { text, synthetic }
    })
  }
  const settle = (sessionID) => f.report(sessionID, "completed")
  return {
    f,
    command,
    other,
    synthetics,
    blocker,
    start,
    shell,
    shellStart,
    shellFinish,
    shellAfter,
    settle,
    userPrompt,
    launch: (input, options) => f.before(input, options)
  }
}

test("a marked no-plan check blocks once and clears on its exact passing retry", async (t) => {
  const { f, other, blocker, start, shell, settle, synthetics } = await requiredCheckFixture(t)
  const child = await start()
  await settle(child)
  assert.equal(await blocker(), true, "a pending required check blocks the successful turn")
  assert.match(synthetics.at(-1).text, /C1/)
  assert.match(synthetics.at(-1).text, /exact required test/)
  assert.match(synthetics.at(-1).text, /no result yet/)
  assert.equal(await blocker(), false, "one nudge per unchanged outcome")

  await shell(child, { cmd: other, name: "second required test" })
  assert.equal(await blocker(), false, "a neighbouring test cannot clear the pending check")
  await shell(child, { ok: false })
  assert.equal(await blocker(), true, "the failed check blocks the successful turn")
  assert.match(synthetics.at(-1).text, /failed its exact check/)
  assert.equal(await blocker(), false, "the failed outcome is nudged only once")

  await start()
  await settle(child)
  await shell(child, { ok: true })
  assert.equal(await blocker(), false, "the exact passing retry clears the check")
  assert.equal(await blocker(), false, "a cleared check never nudges again")

  const second = await requiredCheckFixture(t)
  const secondChild = await second.start()
  await second.settle(secondChild)
  await second.shell(secondChild, { ok: false })
  assert.equal(await second.blocker(), true, "C1 blocks first")
  await second.start({ id: "C2", cmd: second.other })
  await second.settle(secondChild)
  await second.shell(secondChild, { id: "call_c2_fail", cmd: second.other, name: "second required test", ok: false })
  await second.start({ id: "C1" })
  await second.settle(secondChild)
  await second.shell(secondChild, { id: "call_c1_pass", ok: true })
  assert.equal(await second.blocker(), true, "only C1 is resolved")
  assert.match(second.synthetics.at(-1).text, /C2/, "the remaining C2 blocker is reported")
  await second.shell(secondChild, { id: "call_c2_pass", cmd: second.other, name: "second required test", ok: true })
  assert.equal(await second.blocker(), false, "the remaining check clears on its own exact pass")
})

test("unmarked, sibling and ordinary child results never clear a marked check", async (t) => {
  const { f, blocker, start, shell, shellAfter, settle, synthetics, launch } = await requiredCheckFixture(t)
  const unmarked = await launch(
    { agent: "explore", description: "Optional check", prompt: "Run the check when convenient." },
    { id: "call_unmarked" }
  )
  f.sessions.set("ses_unmarked", {
    id: "ses_unmarked",
    agent: "explore",
    parentID: f.root.id,
    model: { ...executor, variant: "low" }
  })
  await f.after(unmarked, "ses_unmarked")
  await shellAfter("ses_unmarked", { ok: false })
  await settle("ses_unmarked")
  assert.equal(await blocker(), false, "an unmarked failure does not block")
  assert.equal(synthetics.length, 0)

  const child = await start()
  await settle(child)
  assert.equal(await blocker(), true, "the marked check is pending")
  await f.tool("read", child, { path: "test-fixture.mjs", offset: 1, limit: 1 })
  assert.equal(await blocker(), false, "an ordinary completed child tool is not a pass")
  await shellAfter("ses_unmarked", { id: "call_sibling_pass", ok: true })
  assert.equal(await blocker(), false, "a sibling result cannot clear the marked check")
  await shell(child, { id: "call_marked_fail", ok: false })
  assert.equal(await blocker(), true, "the marked failure still blocks")
  assert.match(synthetics.at(-1).text, /C1/)
})

test("a stale shell from the previous attempt never clears the current check attempt", async (t) => {
  const { blocker, start, shell, shellStart, shellFinish, settle } = await requiredCheckFixture(t)
  const child = await start()
  await settle(child)
  const stale = await shellStart(child, { id: "call_stale_exact" })
  await start()
  await settle(child)
  await shellFinish(stale, { ok: true })
  assert.equal(await blocker(), true, "the first attempt's in-flight pass cannot clear the retry")
  const own = await shellStart(child, { id: "call_current_failure" })
  await shellFinish(own, { ok: false })
  assert.equal(await blocker(), true, "the retry's own failure still blocks")
  const passed = await shellStart(child, { id: "call_current_exact" })
  await shellFinish(passed, { ok: true })
  assert.equal(await blocker(), false, "the retry's own exact pass clears it")
})

test("every chat message keeps a pending required check until its exact pass", async (t) => {
  const first = await requiredCheckFixture(t)
  const child = await first.start()
  await first.settle(child)
  await first.shell(child, { ok: false })
  assert.equal(await first.blocker(), true)
  for (const text of ["Next request", "Continue with a different task", "Продолжай, но проверь другое", "Отмена", "Не продолжай."]) {
    await first.userPrompt({ text })
    await assert.rejects(
      first.start({ cmd: first.other }),
      /different command/i,
      `${text} keeps the same owned check`
    )
  }

  const second = await requiredCheckFixture(t)
  const worker = await second.start()
  await second.settle(worker)
  await second.shell(worker, { ok: false })
  await second.userPrompt({ synthetic: true })
  await assert.rejects(
    second.start({ cmd: second.other }),
    /different command/i,
    "a synthetic prompt keeps a pending check"
  )
  await second.shell(worker)
  await second.userPrompt({ text: "Start the other task now." })
  await second.start({ cmd: second.other })
  await second.settle(worker)
  assert.equal(await second.blocker(), true, "a clean batch starts after the exact pass")
  assert.match(second.synthetics.at(-1).text, /second required test/)
  assert.doesNotMatch(second.synthetics.at(-1).text, /exact required test/)
})

test("a whole-message continuation preserves the no-plan check until the same child's exact pass", async (t) => {
  const { f, start, userPrompt, settle, shell, blocker, other, synthetics } = await requiredCheckFixture(t)
  const worker = await start()
  await settle(worker)
  await shell(worker, { ok: false })
  assert.equal(await blocker(), true)
  for (const [index, text] of ["продолжай", "continue", "\n ПРОДОЛЖАЙ!? \t", " Continue … "].entries()) {
    await userPrompt({ text })
    await assert.rejects(start({ cmd: other }), /different command/i)
    assert.equal(await blocker(), false, "the unchanged outcome does not nudge again")
    assert.equal((await f.context.storage.get(`work:${f.root.id}`)).turn, index + 1)
  }
  assert.equal(synthetics.length, 1)

  const sibling = child(f, "ses_sibling")
  assert.equal(await start(), worker)
  await settle(worker)
  await shell(sibling)
  await shell(worker, { cmd: other, name: "second required test" })
  await shell(worker, { name: "neighboring result" })
  assert.equal(await blocker(), true, "no other child, command or test result resolves this retry")

  assert.equal(await start(), worker)
  await settle(worker)
  await shell(worker)
  assert.equal(await blocker(), false, "the exact passing retry clears the check")
})

test("a pending required check keeps verification with its writer after continuation", async (t) => {
  const first = await requiredCheckFixture(t)
  const worker = await first.start()
  await first.shell(worker, { ok: false })
  first.f.report(worker, "completed", Date.now() + 1000)
  assert.equal(await first.blocker(), true, "the required exact check is pending")
  await first.userPrompt({ text: "продолжай" })
  assert.equal(await first.blocker(), false, "the unchanged outcome does not nudge again")

  const edit = {
    path: "test-fixture.mjs",
    oldString: "// required check fixture",
    newString: "// root rewrite"
  }
  await assert.rejects(
    first.f.write("edit", edit, { id: "call_root_while_pending" }),
    /owns this work unit|source writer/i,
    "a pending required check keeps the write with its writer"
  )
  assert.equal(
    fs.readFileSync(
      path.join(first.f.context.location.directory, "test-fixture.mjs"),
      "utf8"
    ),
    "// required check fixture\n"
  )

  const direct = await fixture({ rootModel: { ...executor, variant: "high" } })
  await direct.write("edit", { path: "src/app.js", oldString: "a", newString: "b" })

  await first.shell(worker)
  assert.equal(await first.blocker(), false, "the same child's exact pass clears the check")
  await first.f.write("edit", edit, { id: "call_root_after_green" })

  await first.userPrompt({ text: "New request" })
  await first.f.write("edit", { ...edit, path: "other-fixture.mjs" }, { id: "call_root_new_batch" })
})

test("an ordinary chat supplement preserves a pending required check", async (t) => {
  const f = await requiredCheckFixture(t)
  const worker = await f.start()
  await f.shell(worker, { ok: false })
  f.f.report(worker, "completed", Date.now() + 1000)
  assert.equal(await f.blocker(), true, "the required exact check is pending")
  await f.userPrompt({ text: "Also update the README usage section while you are there." })
  await assert.rejects(
    f.start({ cmd: f.other }),
    /different command/i,
    "an ordinary supplement keeps the pending check with its child"
  )

  const edit = {
    path: "test-fixture.mjs",
    oldString: "// required check fixture",
    newString: "// root rewrite"
  }
  await assert.rejects(
    f.f.write("edit", edit, { id: "call_root_after_supplement" }),
    /owns this work unit|source writer/i,
    "the same owner keeps the write after an ordinary supplement"
  )
  assert.equal(
    fs.readFileSync(path.join(f.f.context.location.directory, "test-fixture.mjs"), "utf8"),
    "// required check fixture\n"
  )

  await f.start()
  await f.shell(worker)
  f.f.report(worker, "completed", Date.now() + 1000)
  assert.equal(await f.blocker(), false, "the same child's exact pass clears the check")
  await f.userPrompt({ text: "Move on to the next change." })
  await f.f.write("edit", edit, { id: "call_root_after_new_unit" })
})

test("a new writer cannot replace the owner of a pending required check", async (t) => {
  const fresh = async (fixtureValue, prompt, launchID) => {
    const launch = await fixtureValue.f.before(
      { agent: "general", description: "Fresh writer", prompt },
      { id: launchID }
    )
    const freshChild = `ses_fresh_${launchID}`
    fixtureValue.f.sessions.set(freshChild, {
      id: freshChild,
      agent: "general",
      parentID: fixtureValue.f.root.id,
      model: { ...executor, variant: "low" }
    })
    await fixtureValue.f.after(launch, freshChild)
    return freshChild
  }
  const owned = /owned by|continue that child/i

  const main = await requiredCheckFixture(t)
  const owner = await main.start()
  await main.shell(owner, { ok: false })
  main.f.report(owner, "completed", Date.now() + 1000)
  assert.equal(await main.blocker(), true)
  await main.userPrompt({ text: "Also keep the final summary short." })

  await assert.rejects(
    fresh(main, `REQUIRED CHECK C1 :: ${main.command}\nRun it.`, "call_fresh_same"),
    owned
  )
  await assert.rejects(
    fresh(main, `REQUIRED CHECK C2 :: ${main.other}\nRun it.`, "call_fresh_alt"),
    owned
  )
  await assert.rejects(fresh(main, "Continue the task.", "call_fresh_unmarked"), owned)

  assert.equal(await main.start(), owner)
  await main.settle(owner)
  await main.shell(owner)
  assert.equal(await main.blocker(), false)

  const clean = await requiredCheckFixture(t)
  const later = await fresh(clean, "Continue with a separate change.", "call_later_general")
  clean.f.report(later, "completed", Date.now() + 1000)
  await clean.userPrompt({ text: "Apply the direct follow-up" })
  await clean.f.write(
    "edit",
    { path: "test-fixture.mjs", oldString: "// required check fixture", newString: "// after green" },
    { id: "call_direct_after_green" }
  )

  const deleted = await requiredCheckFixture(t)
  const gone = await deleted.start()
  await deleted.shell(gone, { ok: false })
  deleted.f.report(gone, "completed", Date.now() + 1000)
  deleted.f.sessions.delete(gone)
  await deleted.userPrompt({ text: "Continue with the required check." })
  const recovered = await fresh(deleted, `REQUIRED CHECK C1 :: ${deleted.command}\nRun it.`, "call_recovered")
  await deleted.settle(recovered)
  await deleted.shell(recovered, { ok: false })
  assert.equal(await deleted.blocker(), true)
  await deleted.shell(recovered, { id: "call_recovered_pass", ok: true })
  assert.equal(await deleted.blocker(), false)

  const interrupted = await requiredCheckFixture(t)
  const stopped = await interrupted.start()
  await interrupted.shell(stopped, { ok: false })
  interrupted.f.report(stopped, "completed", Date.now() + 1000)
  interrupted.f.routing.finishTurn(stopped, "session.execution.interrupted")
  await interrupted.userPrompt({ text: "Continue after the interruption." })
  await assert.rejects(
    fresh(interrupted, `REQUIRED CHECK C1 :: ${interrupted.command}\nRun it.`, "call_interrupted_fresh"),
    owned
  )
  assert.equal(await interrupted.start(), stopped)
})

test("required check declarations are strict and bound to one command per id", async (t) => {
  const { start, launch, blocker, settle } = await requiredCheckFixture(t)
  await assert.rejects(
    launch(
      {
        agent: "general",
        description: "Required check",
        prompt: "REQUIRED CHECK C1\nRun it."
      },
      { id: "call_malformed" }
    ),
    /required check/i
  )
  await assert.rejects(
    launch(
      {
        agent: "general",
        description: "Required check",
        prompt: "REQUIRED CHECK C1 :: npm test\nRun it."
      },
      { id: "call_non_node" }
    ),
    /required check/i
  )
  await assert.rejects(
    start({ agent: "explore" }),
    /general/i
  )
  const late = await requiredCheckFixture(t)
  const lateLaunch = await late.launch(
    {
      agent: "general",
      description: "Optional check",
      prompt: 'Run it.\nREQUIRED CHECK C1 :: node --test --test-name-pattern "exact required test" test-fixture.mjs'
    },
    { id: "call_late" }
  )
  late.f.sessions.set("ses_late", {
    id: "ses_late",
    agent: "general",
    parentID: late.f.root.id,
    model: { ...executor, variant: "low" }
  })
  await late.f.after(lateLaunch, "ses_late")
  assert.equal(await late.blocker(), false, "only the first line marks a required check")

  const child = await start()
  await settle(child)
  await assert.rejects(
    start({ cmd: 'node --test --test-name-pattern "other required test" test-fixture.mjs' }),
    /different command/i
  )
  assert.equal(await blocker(), true, "the pending marked check is still active")
  assert.ok(child)
})
test("the successful-turn lifecycle delivers a required check blocker once", async (t) => {
  const { f, start, shell, settle } = await requiredCheckFixture(t)
  const child = await start()
  await settle(child)
  await shell(child, { ok: false })
  const synthetic = []
  let resumes = 0
  const context = {
    ...f.context,
    session: {
      ...f.context.session,
      synthetic: async (value) => synthetic.push(value)
    }
  }
  const turn = async (injected = false) => {
    await handleSuccessfulTurn({
      context,
      sessionID: f.root.id,
      source: { agent: "build" },
      questionGuard: { check: async () => false },
      emptyResponseGuard: { check: async () => false },
      acceptanceNotifier: async () => {},
      verificationBlocker: f.routing.verificationBlocker,
      settle: async () => injected,
      planResume: async () => { resumes += 1 }
    })
  }
  await turn()
  assert.equal(synthetic.length, 1, "the failed required check is delivered on a successful root turn")
  assert.match(synthetic[0].text, /C1/)
  assert.equal(resumes, 0, "the blocker replaces the plan resume")
  await turn()
  assert.equal(synthetic.length, 1, "an unchanged outcome is not delivered again")
  assert.equal(resumes, 1, "the plan resume runs once the check is no longer delivered")
  await turn(true)
  assert.equal(synthetic.length, 1, "an already injected continuation suppresses the blocker")
  assert.equal(resumes, 2, "the plan resume still runs when nothing is injected")
})

test("controller Build reviews a bounded source range after parallel read-only delegation", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-parallel-readers-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const planFile = path.join(plans, "task.md")
  fs.writeFileSync(planFile, "## Objective\n")
  const plan = {
    version: 1,
    id: "parallel",
    file: planFile,
    root: directory,
    sessionID: "ses_root",
    ownership: "managed",
    stage: "implementation"
  }
  const exactRoot = { providerID: "fixture", id: "executor", variant: "high" }
  const build = () => fixture({
    model: "fixture/executor",
    catalog: [executor],
    directory,
    rootModel: primary,
    records: { "plan:ses_root": plan }
  })
  const reader = async (f, id, description) => {
    const launch = await f.before({ ...readWork, description })
    f.sessions.set(id, {
      id,
      agent: "explore",
      parentID: f.root.id,
      model: { ...executor, variant: "low" }
    })
    await f.after(launch, id)
    return launch
  }
  const source = { path: "src/app.js", oldString: "a", newString: "b" }
  const review = { path: "src/app.js", offset: 1, limit: 10 }
  const refused = /delegat|turn|task|reader|read-only/i
  const readerWrites = [
    ["edit", source],
    ["write", { path: "src/leak.js", content: "leak" }],
    ["patch", { patchText: "*** Begin Patch\n*** Update File: src/app.js\n@@\n-a\n+b\n*** End Patch" }],
    ["shell", { command: "touch reader-leak" }],
    ["execute", { code: 'return await tools.tokensave.tokensave_str_replace({ "path": "src/app.js", "old_str": "a", "new_str": "b" })' }]
  ]

  const f = await build()
  await reader(f, "ses_search", "Native file search")
  await reader(f, "ses_review", "Primary review")
  const dispatched = []
  const dispatch = async (sessionID, name, input) => {
    const event = {
      id: `call_${name}`,
      tool: name,
      sessionID,
      agent: "explore",
      input,
      status: "completed",
      result: { output: {} }
    }
    await f.hooks.get("tool:execute.before")?.(event)
    dispatched.push(name)
    await f.hooks.get("tool:execute.after")?.(event)
  }
  await assert.rejects(
    dispatch("ses_search", "subagent", {
      agent: "general",
      description: "Nested source writer",
      prompt: "Write the source file."
    }),
    /read-only|reader/i
  )
  await assert.rejects(
    dispatch("ses_review", "tokensave_str_replace", {
      path: "src/app.js",
      old_str: "a",
      new_str: "b"
    }),
    /read-only|reader/i
  )
  assert.deepEqual(dispatched, [])
  await assert.rejects(f.write("read", review, { id: "call_launch_only" }), refused)
  await f.write("brief_transition", { stage: "implement", handoff: "Declared parallel work" })
  await assert.rejects(f.write("read", review, { id: "call_declared_only" }), refused)
  for (const [tool, input] of readerWrites)
    await assert.rejects(f.tool(tool, "ses_search", input), /read-only|reader|cannot/i)
  for (const [tool, input] of readerWrites)
    await assert.rejects(f.tool(tool, "ses_review", input), /read-only|reader|cannot/i)

  const idle = await build()
  await reader(idle, "ses_idle", "Idle reader without evidence")
  idle.report("ses_idle", "completed")
  await assert.rejects(idle.write("read", review, { id: "call_idle_only" }), refused)

  const unbound = await build()
  unbound.sessions.set("ses_ghost", {
    id: "ses_ghost",
    agent: "explore",
    parentID: unbound.root.id,
    model: { ...executor, variant: "low" }
  })
  await unbound.tool("read", "ses_ghost", { path: "src/app.js", offset: 1, limit: 10 })
  await assert.rejects(unbound.write("read", review, { id: "call_unbound_reader" }), refused)

  const early = await build()
  const pending = await early.before({ ...readWork, description: "Early reader" })
  early.sessions.set("ses_early", {
    id: "ses_early",
    agent: "explore",
    parentID: early.root.id,
    model: { ...executor, variant: "low" }
  })
  await early.tool("read", "ses_early", { path: "src/app.js", offset: 1, limit: 10 })
  await early.after(pending, "ses_early")
  await assert.rejects(early.write("read", review, { id: "call_before_ack_reader" }), refused)

  const foreign = await build()
  foreign.sessions.set("ses_other_root", { id: "ses_other_root", agent: "build", model: exactRoot })
  foreign.sessions.set("ses_foreign_reader", {
    id: "ses_foreign_reader",
    agent: "explore",
    parentID: "ses_other_root",
    model: { ...executor, variant: "low" }
  })
  const foreignLaunch = await foreign.before(readWork, { sessionID: "ses_other_root" })
  await foreign.after(foreignLaunch, "ses_foreign_reader")
  await foreign.tool("read", "ses_foreign_reader", { path: "src/app.js", offset: 1, limit: 10 })
  await assert.rejects(foreign.write("read", review, { id: "call_foreign_reader" }), refused)

  await f.tool("grep", "ses_search", { pattern: "app", path: "src" })
  await f.tool("read", "ses_search", { path: "src/app.js", offset: 1, limit: 10 })
  await f.write("read", review, { id: "call_parallel_review" })

  const writers = await build()
  const writerLaunch = await writers.before(work)
  writers.sessions.set("ses_general", {
    id: "ses_general",
    agent: "general",
    parentID: writers.root.id,
    model: { ...executor, variant: "low" }
  })
  await writers.after(writerLaunch, "ses_general")
  await writers.tool("edit", "ses_general", source)
  await writers.tool("shell", "ses_general", { command: "node --test src/app.test.js" })
})

test("default Build and delegated implementation cannot both write", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-write-exclusion-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const planFile = path.join(plans, "task.md")
  fs.writeFileSync(planFile, "## Objective\n")
  const plan = {
    version: 1,
    id: "exclusion",
    file: planFile,
    root: directory,
    sessionID: "ses_root",
    ownership: "managed",
    stage: "implementation"
  }
  const exactRoot = { providerID: "fixture", id: "executor", variant: "high" }
  const build = (holds) => fixture({
    model: "fixture/executor",
    catalog: [executor],
    directory,
    rootModel: exactRoot,
    records: { "plan:ses_root": plan },
    holds
  })
  const reader = async (f, id, description) => {
    const launch = await f.before({ ...readWork, description }, { id: `call_${id}` })
    f.sessions.set(id, {
      id,
      agent: "explore",
      parentID: f.root.id,
      model: { ...executor, variant: "low" }
    })
    await f.after(launch, id)
    await f.tool("read", id, { path: "src/app.js", offset: 1, limit: 10 })
  }
  const source = { path: "src/app.js", oldString: "a", newString: "b" }
  const denied = /work unit|source writer|delegated/i

  {
    const holds = new Map()
    const f = await build(holds)
    await reader(f, "ses_read", "Read before the root write")
    const gate = barrier(holds, "plan:ses_root")
    const dispatched = []
    const rootWrite = f.write("edit", source, { id: "call_root_first" })
    await gate.reached
    const writerLaunch = (async () => {
      const event = await f.before(work, { id: "call_writer_second" })
      dispatched.push("writer")
      return event
    })()
    let settled = false
    writerLaunch.then(() => (settled = true), () => (settled = true))
    await Promise.resolve()
    assert.equal(settled, false)
    gate.release()
    await rootWrite
    await assert.rejects(writerLaunch, denied)
    assert.deepEqual(dispatched, [])
  }

  {
    const holds = new Map()
    const f = await build(holds)
    await reader(f, "ses_read", "Read before the writer")
    f.sessions.set("ses_writer", {
      id: "ses_writer",
      agent: "general",
      parentID: f.root.id,
      model: { ...executor, variant: "low" }
    })
    const gate = barrier(holds, "brief:ses_root")
    const dispatched = []
    const writerLaunch = (async () => {
      const event = await f.before(work, { id: "call_writer_first" })
      dispatched.push("writer")
      return event
    })()
    await gate.reached
    const rootWrite = (async () => {
      await f.write("write", { path: "src/app.js", content: "x" }, { id: "call_root_second" })
      dispatched.push("root")
    })()
    let settled = false
    rootWrite.then(() => (settled = true), () => (settled = true))
    await Promise.resolve()
    assert.equal(settled, false)
    gate.release()
    const writerEvent = await writerLaunch
    assert.deepEqual(dispatched, ["writer"])
    await assert.rejects(rootWrite, denied)
    await assert.rejects(f.before(work, { id: "call_second_writer" }), /writer|work unit/i)

    f.sessions.set("ses_other_reader", {
      id: "ses_other_reader",
      agent: "explore",
      parentID: f.root.id,
      model: { ...executor, variant: "low" }
    })
    const otherLaunch = await f.before(
      { ...readWork, description: "Independent search while the writer is active" },
      { id: "call_other_reader" }
    )
    await f.after(otherLaunch, "ses_other_reader")
    await f.tool("read", "ses_other_reader", { path: "src/app.js", offset: 1, limit: 10 })
    await assert.rejects(f.write("edit", source, { id: "call_root_after_reader" }), denied)

    await f.after(writerEvent, "ses_writer")
    f.report("ses_writer", "completed")
    await assert.rejects(f.write("write", { path: "src/app.js", content: "y" }, { id: "call_root_after_report" }), denied)
    await assert.rejects(f.before(work, { id: "call_second_independent_writer" }), denied)
    await f.write("brief_transition", { stage: "implement", handoff: "Reported writer only" })
    await assert.rejects(f.write("edit", source, { id: "call_root_after_placeholder" }), denied)
    const continued = await f.before({ ...work, sessionID: "ses_writer" }, { id: "call_writer_continue" })
    assert.equal(continued.input.agent, "general")
  }

  {
    const f = await build()
    await reader(f, "ses_read", "Read before the ambiguous launch")
    const writerEvent = await f.before(work, { id: "call_ambiguous_writer" })
    await f.after(writerEvent, undefined, "error")
    await assert.rejects(f.write("edit", source, { id: "call_ambiguous_edit" }), denied)
    await assert.rejects(f.before(work, { id: "call_after_ambiguous_writer" }), denied)
  }

  {
    const records = { "plan:ses_root": plan }
    const f = await fixture({
      model: "fixture/executor",
      catalog: [executor],
      directory,
      rootModel: exactRoot,
      records
    })
    await reader(f, "ses_read", "Read before the deferred launch")
    records["brief:ses_root"] = { pending: true }
    await assert.rejects(f.before(work, { id: "call_deferred_writer" }), /brief/i)
    delete records["brief:ses_root"]
    await f.write("edit", source, { id: "call_after_deferred_writer" })
  }
})

test("controller writer leases survive model switches and preserve confirmed sequential delegation", async () => {
  const f = await fixture()
  const source = { path: "src/app.js", oldString: "a", newString: "b" }
  const launchWriter = async id => {
    child(f, id)
    const launch = await f.before(work, { id: `call_${id}` })
    await f.after(launch, id)
  }

  await launchWriter("ses_first")
  f.root.model = executor
  await assert.rejects(f.write("edit", source), /delegated source writer/)
  await f.report("ses_first", "completed", Date.now() + 1000)
  await assert.rejects(f.write("edit", source), /delegated source writer/)

  f.root.model = primary
  await launchWriter("ses_second")
  f.root.model = executor
  await f.prompt()
  await assert.rejects(f.write("edit", source), /delegated source writer/)
  await f.report("ses_second", "completed", Date.now() + 1000)
  const edit = await f.write("edit", source)

  f.root.model = primary
  await assert.rejects(f.before(work), /work unit/)
  await f.prompt()
  await assert.rejects(f.before(work), /still in flight/)
  await f.afterTool(edit)
  await launchWriter("ses_third")
})

test("default Build cannot recover write access while a delegated writer may still run", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-writer-recovery-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const planFile = path.join(plans, "task.md")
  fs.writeFileSync(planFile, "## Objective\n")
  const plan = {
    version: 1,
    id: "recovery",
    file: planFile,
    root: directory,
    sessionID: "ses_root",
    ownership: "managed",
    stage: "implementation"
  }
  const exactRoot = { providerID: "fixture", id: "executor", variant: "high" }
  const build = (records) => fixture({
    model: "fixture/executor",
    catalog: [executor],
    directory,
    rootModel: exactRoot,
    records
  })
  const data = () => ({ "plan:ses_root": { ...plan } })
  const reader = async (f, id, description) => {
    const launch = await f.before({ ...readWork, description }, { id: `call_${id}` })
    f.sessions.set(id, {
      id,
      agent: "explore",
      parentID: f.root.id,
      model: { ...executor, variant: "low" }
    })
    await f.after(launch, id)
    await f.tool("read", id, { path: "src/app.js", offset: 1, limit: 10 })
  }
  const child = (f, id, agent = "general") => f.sessions.set(id, {
    id,
    agent,
    parentID: f.root.id,
    model: { ...executor, variant: "low" }
  })
  const writer = async (f, id = "ses_writer") => {
    child(f, id)
    const event = await f.before(work, { id: `call_${id}` })
    await f.after(event, id)
    return event
  }
  const source = { path: "src/app.js", oldString: "a", newString: "b" }
  const denied = /work unit|source writer|delegated|may still run/i

  {
    const f = await build(data())
    await reader(f, "ses_read_1", "Read before the writer")
    await writer(f)
    await assert.rejects(f.write("edit", source, { id: "call_root_before_prompt" }), denied)
    await f.prompt()
    await reader(f, "ses_read_2", "Read after the new human prompt")
    await assert.rejects(f.write("edit", source, { id: "call_root_after_prompt" }), denied)
  }

  {
    const f = await build(data())
    await reader(f, "ses_read_1", "Read before the writer")
    await writer(f)
    f.routing.finishTurn(f.root.id, "session.execution.interrupted")
    await reader(f, "ses_read_2", "Read after the root interruption")
    await assert.rejects(f.write("edit", source, { id: "call_root_after_interrupt" }), denied)
  }

  {
    const f = await build(data())
    await reader(f, "ses_read_1", "Read before the writer")
    await writer(f)
    const reloaded = await registerDelegation(f.context, { OPENCODE_DEFAULT_MODEL: "fixture/executor" })
    assert.equal(typeof reloaded.observeReport, "function")
    await f.tool("read", "ses_read_1", { path: "src/app.js", offset: 1, limit: 10 })
    await assert.rejects(f.write("edit", source, { id: "call_root_after_stale_reader" }), denied)
    await reader(f, "ses_read_2", "Fresh read after re-registering the guard")
    await assert.rejects(f.write("edit", source, { id: "call_root_after_reload" }), denied)
  }

  {
    const f = await build(data())
    await reader(f, "ses_read_1", "Read before the in-flight writer")
    child(f, "ses_writer")
    const pending = await f.before(work, { id: "call_writer_pending" })
    await registerDelegation(f.context, { OPENCODE_DEFAULT_MODEL: "fixture/executor" })
    await reader(f, "ses_read_2", "Read after resume without a child ID")
    await assert.rejects(f.write("edit", source, { id: "call_root_inflight" }), denied)
    await f.after(pending, "ses_writer")
    await assert.rejects(f.write("edit", source, { id: "call_root_after_bind" }), denied)
    child(f, "ses_foreign_writer")
    f.report("ses_foreign_writer", "completed", Date.now())
    await assert.rejects(f.write("edit", source, { id: "call_root_after_foreign" }), denied)
    await f.after(pending, undefined, "error")
    await assert.rejects(f.write("edit", source, { id: "call_root_after_ambiguous" }), denied)
  }

  {
    const f = await build(data())
    await reader(f, "ses_read_1", "Read before the writer")
    await writer(f)
    const followup = await f.before({ ...work, sessionID: "ses_writer" }, { id: "call_writer_followup" })
    await f.after(followup, "ses_writer")
    f.report("ses_writer", "completed", 0)
    await assert.rejects(f.write("edit", source, { id: "call_root_stale_generation" }), denied)
    child(f, "ses_foreign_writer")
    f.report("ses_foreign_writer", "completed", Date.now())
    await assert.rejects(f.write("edit", source, { id: "call_root_foreign_report" }), denied)
    f.context.storage.set("plan:ses_root", { ...plan, id: "renamed" })
    await assert.rejects(f.write("edit", source, { id: "call_root_plan_change" }), denied)
    f.report("ses_writer", "completed", Date.now())
    await assert.rejects(f.write("edit", source, { id: "call_root_same_unit" }), denied)
    await assert.rejects(f.before(work, { id: "call_second_writer" }), denied)
  }

  {
    const f = await build(data())
    await reader(f, "ses_read_1", "Read before the writer")
    await writer(f)
    f.report("ses_writer", "completed", Date.now() + 1000)
    await f.prompt()
    await reader(f, "ses_read_2", "Fresh read in the new work unit")
    await f.write("edit", source, { id: "call_root_new_unit" })
  }

  {
    const records = data()
    const f = await build(records)
    await reader(f, "ses_read_1", "Read before the writer")
    await writer(f)
    let blocked = false
    let releaseSave
    const saveGate = new Promise((resolve) => (releaseSave = resolve))
    let saveReached
    const reached = new Promise((resolve) => (saveReached = resolve))
    const set = f.context.storage.set
    f.context.storage.set = async (key, value) => {
      if (key === "write:ses_root" && !blocked) {
        blocked = true
        saveReached()
        await saveGate
      }
      return set(key, value)
    }
    const oldRelease = f.report("ses_writer", "completed", Date.now() + 1000)
    await reached
    let settled = false
    const followup = f.before({ ...work, sessionID: "ses_writer" }, { id: "call_writer_g2" })
    followup.then(() => (settled = true), () => (settled = true))
    for (let tick = 0; tick < 5 && !settled; tick += 1)
      await new Promise((resolve) => setImmediate(resolve))
    assert.equal(settled, false, "a writer reservation must wait for an in-flight lease save")
    releaseSave()
    await oldRelease
    const followupEvent = await followup
    await f.after(followupEvent, "ses_writer")
    await f.prompt()
    await reader(f, "ses_read_2", "Fresh read after the old report")
    await assert.rejects(f.write("edit", source, { id: "call_root_while_g2" }), denied)
    await f.report("ses_writer", "completed", Date.now() + 2000)
    await reader(f, "ses_read_3", "Fresh read after the current terminal")
    await f.write("edit", source, { id: "call_root_after_g2" })
  }

  {
    const records = data()
    const f = await build(records)
    await reader(f, "ses_read_1", "Read before the writer")
    await writer(f)
    const followup = await f.before({ ...work, sessionID: "ses_writer" }, { id: "call_writer_reused_reload" })
    await f.after(followup, "ses_writer")
    const generation = records["write:ses_root"].writer.generation
    const reloaded = await registerDelegation(f.context, { OPENCODE_DEFAULT_MODEL: "fixture/executor" })
    await reloaded.observeReport(f.root.id, {
      text: '<background-result kind="subagent" sessionID="ses_writer" state="completed">\nFixture report\n</background-result>',
      metadata: { source: "subagent", childID: "ses_writer", state: "completed" }
    }, generation + 5000)
    await f.prompt()
    await reader(f, "ses_read_2", "Genuine fresh reader after the late prior terminal")
    await assert.rejects(f.write("edit", source, { id: "call_root_late_prior_terminal" }), denied)
  }

  {
    const records = data()
    const f = await build(records)
    await reader(f, "ses_read_1", "Read before the writer")
    const first = await writer(f)
    const followup = await f.before({ ...work, sessionID: "ses_writer" }, { id: "call_writer_equality" })
    await f.after(followup, "ses_writer")
    const generation = records["write:ses_root"].writer.generation
    await f.after({ ...first, id: "call_wrong_launch" }, "ses_foreign_writer")
    await f.report("ses_foreign_writer", "completed", generation + 5000)
    await assert.rejects(f.write("edit", source, { id: "call_root_foreign_launch" }), denied)
    await f.report("ses_writer", "completed", generation)
    await f.prompt()
    await reader(f, "ses_read_2", "Fresh read after the equal-created report")
    await assert.rejects(f.write("edit", source, { id: "call_root_equal_generation" }), denied)
    await f.report("ses_writer", "completed", generation + 5000)
    await reader(f, "ses_read_3", "Fresh read after the matching terminal")
    await f.write("edit", source, { id: "call_root_after_matching_generation" })
  }

  {
    const f = await build(data())
    await reader(f, "ses_read_1", "Read before the writer")
    await writer(f)
    f.job("ses_writer", "running")
    const followup = await f.before({ ...work, sessionID: "ses_writer" }, { id: "call_writer_newer_start" })
    await f.after(followup, "ses_writer")
    f.job("ses_writer", "running")
    await f.report("ses_writer", "completed", Date.now() + 1000)
    await f.prompt()
    await reader(f, "ses_read_2", "Fresh read while a newer start is outstanding")
    await assert.rejects(f.write("edit", source, { id: "call_root_newer_start" }), denied)
    await f.report("ses_writer", "completed", Date.now() + 2000)
    await reader(f, "ses_read_3", "Fresh read after the newer start finished")
    await f.write("edit", source, { id: "call_root_after_newer_start" })
  }

  {
    const f = await build(data())
    await reader(f, "ses_read_1", "Read before the deferred launch")
    f.context.storage.set("brief:ses_root", { pending: true })
    await assert.rejects(f.before(work, { id: "call_deferred_writer" }), /brief/i)
    await f.context.storage.remove("brief:ses_root")
    await f.write("edit", source, { id: "call_root_after_failed_start" })
  }
})

test("missing and blank executor settings reject instead of inheriting the controller", async () => {
  for (const model of [null, "", "   "]) {
    const f = await fixture({ model })
    await assert.rejects(f.before(), /OPENCODE_DEFAULT_MODEL/)
  }
})

test("Build route explicitly selects the executor without modifying the controller", async () => {
  const f = await fixture()
  const invocation = await f.before({ ...work, model: "fixture/executor#low" })

  assert.equal(invocation.input.model, "fixture/executor#low")
  assert.deepEqual(f.root.model, primary)
})

test("nondefault root cannot read outside the project", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-root-outside-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-root-outside-file-"))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  const target = path.join(outside, "sentinel.md")
  fs.writeFileSync(target, "outside\n")
  const f = await fixture({ model: "fixture/executor", catalog: [executor], directory, rootModel: primary })

  await assert.rejects(f.write("read", { path: target }), /inside the project/i)
})

test("invalid model, unavailable model and models without tools cannot launch", async () => {
  for (const [options, reason] of [
    [{ model: "executor" }, /provider\/model/],
    [{ model: "fixture/executor#invalid" }, /variant/i],
    [{ catalog: [] }, /not available/],
    [{ catalog: [{ ...executor, capabilities: { tools: false } }] }, /tool calling/]
  ]) {
    const f = await fixture(options)
    await assert.rejects(f.before(), reason)
  }
})

test("effort and override use only supported variants of the configured deployment", async () => {
  const f = await fixture()
  await assert.rejects(f.before({ ...work, model: "other/expensive" }), /deployment/)
  await assert.rejects(f.before({ ...work, model: "fixture/executor#medium" }), /variant/)
  const invocation = await f.before({ ...work, model: "fixture/executor#high" })
  assert.equal(invocation.input.model, "fixture/executor#high")
})

test("unsupported default effort is omitted", async () => {
  const f = await fixture({ catalog: [{ ...executor, variants: [] }] })
  assert.equal((await f.before()).input.model, "fixture/executor")
})

test("fresh multi-variant delegation requires an explicit supported variant", async () => {
  const catalog = [{ ...executor, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] }]
  const f = await fixture({ catalog })
  await assert.rejects(
    f.before({ ...work, model: undefined }),
    /explicit.*variant.*low.*high.*max/i
  )
  await assert.rejects(f.before({ ...work, model: "fixture/executor" }), /explicit.*variant/i)
  assert.equal(
    (await f.before({ ...work, model: "fixture/executor#high" })).input.model,
    "fixture/executor#high"
  )
  const pinned = await fixture({ model: "fixture/executor#high", catalog })
  assert.equal((await pinned.before()).input.model, "fixture/executor#high")
  const single = await fixture({ catalog: [{ ...executor, variants: [{ id: "high" }] }] })
  assert.equal((await single.before()).input.model, "fixture/executor")
})

test("explicit max uses the advertised deepest variant", async () => {
  const f = await fixture({
    catalog: [{ ...executor, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] }]
  })

  const invocation = await f.before({ ...work, model: "fixture/executor#max" })

  assert.equal(invocation.input.model, "fixture/executor#max")
})

test("unsupported max is refused without falling back", async () => {
  const f = await fixture()

  await assert.rejects(f.before({ ...work, model: "fixture/executor#max" }), /variant is not available/)

  const pinned = await fixture({ model: "fixture/executor#low" })
  await assert.rejects(pinned.before({ ...work, model: "fixture/executor#max" }), /configured executor variant/)
  assert.equal((await pinned.before()).input.model, "fixture/executor#low")
})

test("reader slots are not bounded and a replacement writer needs a confirmed terminal report", async () => {
  const f = await fixture()
  const writer = await f.before()
  await f.after(writer, "ses_writer")
  await assert.rejects(f.before(work, { id: "call_writer" }), /writer/)
  const reader = { ...work, agent: "explore" }
  for (const id of ["call_2", "call_3", "call_4"]) {
    const invocation = await f.before(reader, { id })
    await f.after(invocation, `ses_${id}`)
  }
  assert.equal(f.routing.hasBackground(f.root.id), true)
  f.routing.finishTurn("ses_writer")
  assert.equal(f.routing.hasBackground(f.root.id), true)
  await assert.rejects(f.before(work, { id: "call_writer" }), /writer/)
  await f.report("ses_writer", "cancelled", Date.now() + 1000)
  const next = await f.before(work, { id: "call_writer" })
  await f.after(next, undefined, "error")
  await assert.rejects(f.before(work, { id: "call_after_error" }), /may still run/i)
})

test("a terminal child record correlates with its reserved slot before the launch id arrives", async () => {
  const f = await fixture()
  const launch = await f.before()
  f.routing.finishTurn("ses_worker", "session.execution.interrupted")
  await f.after(launch, "ses_worker")
  assert.equal(f.routing.hasBackground(f.root.id), false)
  await f.report("ses_worker", "cancelled", Date.now() + 1000)
  await f.before(work, { id: "call_after_interrupt" })

  const g = await fixture()
  g.sessions.set("ses_child", { id: "ses_child", agent: "general", parentID: g.root.id, model: { providerID: "fixture", id: "executor", variant: "low" } })
  g.routing.finishTurn("ses_child", "session.execution.interrupted")
  const followup = await g.before({ ...work, sessionID: "ses_child" }, { id: "call_followup" })
  await g.after(followup, "ses_child")
  assert.equal(g.routing.hasBackground(g.root.id), true)
  g.report("ses_child", "completed")
  assert.equal(g.routing.hasBackground(g.root.id), false)
})

test("follow-up rejects changes outside the configured deployment, variant catalog or pin", async () => {
  const f = await fixture()
  f.sessions.set("ses_child", { id: "ses_child", agent: "general", parentID: f.root.id, model: primary })
  await assert.rejects(f.before({ ...work, sessionID: "ses_child" }), /fresh child/)
  f.sessions.get("ses_child").model = { ...executor, variant: "high" }
  const followup = { ...work, sessionID: "ses_child" }
  await assert.rejects(f.before({ ...followup, model: "other/executor#high" }), /configured executor deployment/)
  await assert.rejects(f.before({ ...followup, model: "fixture/controller#high" }), /configured executor deployment/)
  await assert.rejects(f.before({ ...followup, model: "fixture/executor#max" }), /variant is not available/)
  assert.equal((await f.before(followup)).input.model, "fixture/executor#high")

  const next = await fixture({ model: "fixture/executor#high" })
  child(next)
  await assert.rejects(next.before(followup), /same executor variant/)
  await assert.rejects(next.before({ ...followup, model: "fixture/executor#high" }), /same executor variant/)
  await assert.rejects(next.before({ ...followup, model: "fixture/executor#low" }), /configured executor variant/)
  await assert.rejects(next.before({ ...work, model: "fixture/executor#low" }), /configured executor variant/)
  assert.equal((await next.before()).input.model, "fixture/executor#high")

  const constrained = await fixture({ catalog: [{ ...executor, variants: [{ id: "low" }] }] })
  child(constrained, "ses_child", "general", "high")
  await assert.rejects(constrained.before(followup), /variant is not available/)
})

test("follow-up preserves the recorded variant for an omitted, bare or unchanged model", async () => {
  for (const model of [undefined, "fixture/executor", "fixture/executor#low"]) {
    const f = await fixture()
    const sessionID = child(f)
    const followup = await f.before({ ...work, sessionID, model })
    assert.equal(followup.input.model, "fixture/executor#low")
    assert.equal(followup.input.sessionID, sessionID)
  }

  const f = await fixture()
  const sessionID = child(f)
  delete f.sessions.get(sessionID).model.variant
  assert.equal((await f.before({ ...work, sessionID })).input.model, "fixture/executor")
})

test("follow-up can change to an advertised variant on the same unpinned child", async () => {
  const catalog = [{ ...executor, variants: [...executor.variants, { id: "max" }] }]
  for (const [previous, requested] of [["low", "high"], ["high", "low"], ["high", "max"], ["max", "high"]]) {
    const f = await fixture({ catalog })
    const sessionID = child(f, "ses_child", "general", previous)
    const model = `fixture/executor#${requested}`
    const followup = await f.before({ ...work, sessionID, model })
    assert.equal(followup.input.sessionID, sessionID)
    assert.equal(followup.input.model, model)
  }
})

test("a running direct child accepts one follow-up on the same slot", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")

  const followup = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_followup" })

  assert.equal(followup.input.model, "fixture/executor#low")
  await f.after(followup, "ses_child")
  assert.equal(f.routing.hasBackground(f.root.id), true)
  f.report("ses_child", "completed", Date.now() + 1000)
  assert.equal(f.routing.hasBackground(f.root.id), false)
})

test("rejected subagent identity inputs stay unchanged and never reach model selection", async () => {
  const f = await fixture()
  f.context.model.list = async () => assert.fail("looked up a model for a rejected identity")
  const owned = child(f, "ses_child", "explore")
  f.sessions.set("ses_other", { id: "ses_other", parentID: owned, agent: "private-role", model: executor })
  f.sessions.set("ses_sibling", { id: "ses_sibling", parentID: "ses_parent", agent: "private-role", model: executor })
  f.sessions.set("ses_broken", { id: "ses_broken", parentID: f.root.id, model: executor })
  f.sessions.set("ses_renamed", { id: "ses_renamed", parentID: f.root.id, agent: "Explore", model: executor })
  const prompt = { description: "Follow-up", prompt: "Continue fixture." }
  for (const [args, reason] of [
    [{}, /exact agent ID.*sessionID/],
    [{ agent: "Explore" }, /exact ID of a configured subagent/],
    [{ agent: "explore ", sessionID: owned }, /same agent role/],
    [{ agent: "Explore", sessionID: owned }, /same agent role/],
    [{ agent: "general", sessionID: owned }, /same agent role/],
    [{ agent: null, sessionID: owned }, /exact agent ID/],
    [{ agent: undefined, sessionID: owned }, /exact agent ID/],
    [{ sessionID: null }, /sessionID returned by subagent/],
    [{ sessionID: "ses_stale" }, /Child session not found/],
    [{ sessionID: "ses_broken" }, /role or model cannot be verified/],
    [{ sessionID: "ses_renamed" }, /role cannot be verified/],
    [{ sessionID: "ses_other" }, /^Error: Use a direct child of the current session\.$/],
    [{ sessionID: "ses_sibling" }, /^Error: Use a direct child of the current session\.$/]
  ]) {
    const input = { ...prompt, ...args }
    await assert.rejects(f.before(input), reason)
    assert.deepEqual(input, { ...prompt, ...args })
  }
  assert.equal(f.routing.hasBackground(f.root.id), false)

  const storageError = new Error("Fixture storage unavailable")
  const get = f.context.session.get
  f.context.session.get = request => {
    if (request.sessionID === owned) throw storageError
    return get(request)
  }
  await assert.rejects(f.before({ ...prompt, sessionID: owned }), error => error === storageError)
})

test("only the same running direct child is steered and a second writer stays refused", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")

  await assert.rejects(f.before(work, { id: "call_second_writer" }), /writer/)
  f.sessions.set("ses_elsewhere", { id: "ses_elsewhere", agent: "general", parentID: "ses_other", model: { ...executor, variant: "low" } })
  await assert.rejects(f.before({ ...work, sessionID: "ses_elsewhere" }, { id: "call_foreign" }), /direct child/)
  f.sessions.set("ses_reader", { id: "ses_reader", agent: "explore", parentID: f.root.id, model: { ...executor, variant: "low" } })
  await assert.rejects(f.before({ ...work, sessionID: "ses_reader" }, { id: "call_role" }), /same agent role/)
  await assert.rejects(f.before({ ...work, sessionID: "ses_child", model: "fixture/executor#max" }, { id: "call_variant" }), /variant is not available/)
  await assert.rejects(f.before({ ...work, sessionID: "ses_child", model: "other/model" }, { id: "call_deployment" }), /deployment/)
  assert.equal(f.routing.hasBackground(f.root.id), true)
})

test("a stale terminal report does not release the steered slot at the idle boundary", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")

  const followup = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_followup" })
  f.report("ses_child", "completed", Date.now() - 1000)
  assert.equal(f.routing.hasBackground(f.root.id), true)
  await f.after(followup, "ses_child")
  assert.equal(f.routing.hasBackground(f.root.id), true)
  await assert.rejects(f.before(work, { id: "call_blocked" }), /writer/)
  f.report("ses_child", "completed", Date.now() + 1000)
  assert.equal(f.routing.hasBackground(f.root.id), false)

  const g = await fixture()
  child(g, "ses_idle")
  const next = await g.before({ ...work, sessionID: "ses_idle" }, { id: "call_idle" })
  g.report("ses_idle", "completed", Date.now() - 1000)
  assert.equal(g.routing.hasBackground(g.root.id), true)
  await g.after(next, "ses_idle")
  assert.equal(g.routing.hasBackground(g.root.id), true)
  g.report("ses_idle", "completed", Date.now() + 1000)
  assert.equal(g.routing.hasBackground(g.root.id), false)
})

test("a refused follow-up keeps the active slot and a terminal event releases it", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")

  const followup = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_followup" })
  await f.after(followup, undefined, "error")
  assert.equal(f.routing.hasBackground(f.root.id), true)
  await assert.rejects(f.before(work, { id: "call_blocked" }), /writer/)
  f.routing.finishTurn("ses_child", "session.execution.interrupted")
  assert.equal(f.routing.hasBackground(f.root.id), false)

  const g = await fixture()
  child(g, "ses_idle")
  const refused = await g.before({ ...work, sessionID: "ses_idle" }, { id: "call_idle" })
  await g.after(refused, undefined, "error")
  assert.equal(g.routing.hasBackground(g.root.id), false)
})

test("a rejected follow-up applies the deferred terminal report and frees the slot", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")

  const followup = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_followup" })
  f.report("ses_child", "completed", Date.now() - 1000)
  assert.equal(f.routing.hasBackground(f.root.id), true)
  await f.after(followup, undefined, "error")
  assert.equal(f.routing.hasBackground(f.root.id), false)
  await assert.rejects(f.before(work, { id: "call_next_writer" }), /may still run/i)
  await f.before({ ...work, sessionID: "ses_child" }, { id: "call_same_writer" })
})

test("a report older than the previous accepted follow-up keeps the slot on rejection", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")

  const first = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_first" })
  await f.after(first, "ses_child")
  const second = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_second" })
  f.report("ses_child", "completed", Date.now() - 5000)
  await f.after(second, undefined, "error")
  assert.equal(f.routing.hasBackground(f.root.id), true)
  f.report("ses_child", "completed", Date.now() + 1000)
  assert.equal(f.routing.hasBackground(f.root.id), false)
})

test("a report published while the follow-up runs keeps the slot for the new generation", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")
  f.job("ses_child", "running")

  const followup = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_followup" })
  f.report("ses_child", "completed", Date.now())
  assert.equal(f.routing.hasBackground(f.root.id), true)
  await f.after(followup, "ses_child")
  assert.equal(f.routing.hasBackground(f.root.id), true)
  f.job("ses_child", "running")
  await assert.rejects(f.before(work, { id: "call_writer" }), /writer/)
  f.job("ses_child", "completed")
  f.report("ses_child", "completed", Date.now() + 1000)
  assert.equal(f.routing.hasBackground(f.root.id), false)
})

test("a stale generation report published after the follow-up keeps the running slot", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")
  f.job("ses_child", "running")

  const followup = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_followup" })
  await f.after(followup, "ses_child")
  f.job("ses_child", "running")
  f.report("ses_child", "completed", Date.now())
  assert.equal(f.routing.hasBackground(f.root.id), true)
  await assert.rejects(f.before(work, { id: "call_writer" }), /writer/)
  f.job("ses_child", "completed")
  f.report("ses_child", "completed", Date.now() + 1000)
  assert.equal(f.routing.hasBackground(f.root.id), false)
})

test("a joined follow-up releases on its single report", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")
  f.job("ses_child", "running")

  const followup = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_join" })
  await f.after(followup, "ses_child")
  f.job("ses_child", "completed")
  f.report("ses_child", "completed", Date.now())
  assert.equal(f.routing.hasBackground(f.root.id), false)
})

test("a terminal job update after the report does not re-arm the released slot", async () => {
  const f = await fixture()
  child(f)
  const launch = await f.before()
  await f.after(launch, "ses_child")
  f.job("ses_child", "running")
  f.report("ses_child", "completed", Date.now())
  assert.equal(f.routing.hasBackground(f.root.id), false)
  f.job("ses_child", "completed")

  const next = await f.before({ ...work, sessionID: "ses_child" }, { id: "call_next" })
  await f.after(next, "ses_child")
  f.job("ses_child", "running")
  f.report("ses_child", "completed", Date.now() + 1000)
  assert.equal(f.routing.hasBackground(f.root.id), false)
  await f.before(work, { id: "call_after" })
})

test("acceptance and a subagent launch cannot overlap", async () => {
  const f = await fixture()
  const launch = await f.before()
  await assert.rejects(f.routing.runWithoutBackground(f.root.id, () => assert.fail()), /outstanding/)
  await f.after(launch, "ses_worker")
  f.report("ses_worker", "running")
  await assert.rejects(f.routing.runWithoutBackground(f.root.id, () => assert.fail()), /outstanding/)
  await f.report("ses_worker", "completed", Date.now() + 1000)

  await f.routing.runWithoutBackground(f.root.id, async () => {
    await assert.rejects(f.before(), /transition/)
  })
  await f.before()
})

test("large native reports are bounded in the parent projection without changing original evidence", () => {
  const content = [{ type: "text", text: "<background-result>\n" + "ая".repeat(1024) + "\n</background-result>" }]
  const report = { role: "user", metadata: { source: "subagent", childID: "ses_reader" }, content }
  const other = { role: "user", content }
  const messages = boundSubagentReports([report, other], 160)

  assert.match(messages[0].content[0].text, /Full evidence: child session ses_reader/)
  assert.ok(Buffer.byteLength(messages[0].content[0].text) <= 160)
  assert.doesNotMatch(messages[0].content[0].text, /\uFFFD/)
  assert.equal(messages[1], other)
  assert.ok(report.content[0].text.length > 2048)
})

test("quota and authentication errors do not retry or select another executor", async () => {
  const f = await fixture()
  const retry = f.hooks.get("session:retry")
  for (const status of [401, 403, 404, 429]) {
    const event = { sessionID: "ses_child", error: { status }, decision: { retry: true, delay: 500 } }
    f.sessions.set("ses_child", { id: "ses_child", agent: "general", parentID: f.root.id })
    await retry?.(event)
    assert.deepEqual(event.decision, { retry: false })
  }
})

test("default Build delegates checks without a second source writer", async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join("/tmp/opencode", "harness-a27-")))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const planFile = path.join(plans, "task.md")
  fs.writeFileSync(
    planFile,
    [
      "## Objective",
      "",
      "Prove the isolated check route.",
      "",
      "## Acceptance criteria",
      "",
      '- C1 [closed] the fixture reports the new bytes | check: test node --test --test-name-pattern="^reports the new bytes$" check.test.mjs | inputs: src/target.js, check.test.mjs | test: node --test --test-name-pattern="^reports the new bytes$" check.test.mjs => 1 passed',
      ""
    ].join("\n")
  )
  const source = path.join(directory, "src", "target.js")
  const checkFile = path.join(directory, "check.test.mjs")
  const sentinel = path.join(directory, "keep.txt")
  fs.mkdirSync(path.dirname(source), { recursive: true })
  fs.writeFileSync(source, 'export const value = "old bytes"\n')
  fs.writeFileSync(sentinel, "original\n")
  fs.writeFileSync(
    checkFile,
    `import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { value } from "./src/target.js"

test("reports the new bytes", () => {
  const original = ${JSON.stringify(sentinel)}
  assert.equal(value, "new bytes")
  assert.throws(() => fs.writeFileSync(original, "tampered"))
  assert.throws(() => fs.writeFileSync(path.relative(process.cwd(), original), "tampered"))
  assert.throws(() => fs.writeFileSync("src/target.js", "tampered"))
  assert.throws(() => fs.writeFileSync("check.test.mjs", "tampered"))
  const link = path.join(os.tmpdir(), "link-" + process.pid)
  fs.symlinkSync(original, link)
  assert.throws(() => fs.writeFileSync(link, "tampered"))
  const temp = path.join(os.tmpdir(), "private-" + process.pid)
  fs.writeFileSync(temp, "private")
  assert.equal(fs.readFileSync(temp, "utf8"), "private")
})

test("reports the new bytes too", () => {
  assert.fail("the neighboring test must not run")
})
`
  )
  const plan = {
    version: 1,
    id: "plan27",
    file: planFile,
    root: directory,
    sessionID: "ses_root",
    ownership: "managed",
    stage: "implementation"
  }
  const exactRoot = { providerID: "fixture", id: "executor", variant: "high" }
  const records = { "plan:ses_root": plan }
  const build = (rootModel = exactRoot) =>
    fixture({ model: "fixture/executor", rootModel, directory, records })
  const readOnly = async (f) => {
    const launch = await f.before(readWork)
    f.sessions.set("ses_reader", {
      id: "ses_reader",
      agent: "explore",
      parentID: f.root.id,
      model: { ...executor, variant: "low" }
    })
    await f.after(launch, "ses_reader")
    await f.tool("read", "ses_reader", { path: "src/target.js", offset: 1, limit: 5 })
    await f.report("ses_reader", "completed", Date.now() + 1000)
  }
  const isolated = await import("../../opencode/isolated-check.mjs").catch(() => null)
  assert.equal(
    typeof isolated?.registerIsolatedCheck,
    "function",
    "an authorized isolated check route must be registered for a delegated read-only child"
  )
  const { registerIsolatedCheck } = isolated
  const { parseMachineCheck, testInputFingerprint, testReceiptKey } =
    await import("../../opencode/test-receipts.mjs")
  const call = async (f, input = { criterionID: "C1" }, sessionID = "ses_reader") => {
    const event = {
      id: "call_isolated",
      tool: "isolated_check",
      sessionID,
      agent: f.sessions.get(sessionID)?.agent,
      input,
      status: "completed",
      result: { output: {} }
    }
    await f.hooks.get("tool:execute.before")?.(event)
    const tool = f.tools.get("isolated_check")
    assert.ok(tool, "the isolated check tool must be registered")
    return tool.execute(input, { sessionID })
  }

  {
    const f = await build()
    await readOnly(f)
    await registerIsolatedCheck(f.context, f.routing)
    const edited = await f.write("edit", { path: "src/target.js" }, { id: "call_root_edit_done" })
    fs.writeFileSync(source, 'export const value = "new bytes"\n')
    await f.afterTool(edited)
    await registerIsolatedCheck(f.context, f.routing, { bwrap: "/nonexistent/bwrap" })
    await assert.rejects(call(f), /isolation/i)
    assert.equal(records[testReceiptKey(f.root.id, plan.id, "C1")], undefined)

    await registerIsolatedCheck(f.context, f.routing)
    const result = JSON.parse((await call(f)).content)
    assert.equal(result.exitCode, 0)
    assert.equal(result.ok, true)
    const receipt = records[testReceiptKey(f.root.id, plan.id, "C1")]
    const spec = parseMachineCheck(
      { kind: "test", anchor: 'node --test --test-name-pattern="^reports the new bytes$" check.test.mjs', inputs: ["src/target.js", "check.test.mjs"] },
      directory
    )
    assert.ok(receipt, "the isolated check must record a receipt")
    assert.equal(receipt.checkHash, spec.checkHash)
    assert.equal(receipt.isolated, true)
    assert.deepEqual(receipt.inputs, testInputFingerprint(directory, spec.inputs))
    assert.match(String(receipt.output), /pass 1/)
    assert.match(String(receipt.command), /--test-name-pattern=\^reports the new bytes\$ check\.test\.mjs/)
    const accepted = await (await import("../../opencode/plan-store.mjs")).readAcceptance(f.context, f.root.id)
    assert.ok(!accepted.issues.some((issue) => issue.includes("C1")), accepted.issues.join("\n"))
    assert.ok(!accepted.pending.some((row) => row.id === "C1"))
    assert.equal(fs.readFileSync(sentinel, "utf8"), "original\n")
    assert.equal(fs.readFileSync(source, "utf8"), 'export const value = "new bytes"\n')
    const firstHash = receipt.inputsHash

    fs.writeFileSync(source, 'export const value = "other bytes"\n')
    const failed = JSON.parse((await call(f)).content)
    assert.equal(failed.ok, false)
    assert.equal(failed.exitCode, 1)
    const changed = records[testReceiptKey(f.root.id, plan.id, "C1")]
    assert.equal(changed.ok, false)
    assert.equal(changed.stale, false)
    assert.equal(changed.isolated, true)
    assert.equal(changed.checkHash, spec.checkHash)
    assert.equal(changed.criterionID, "C1")
    assert.match(String(changed.output), /fail 1/)
    assert.deepEqual(changed.inputs, testInputFingerprint(directory, spec.inputs))
    assert.notEqual(changed.inputsHash, firstHash)
    assert.notDeepEqual(testInputFingerprint(directory, spec.inputs), receipt.inputs)
    const rejected = await (await import("../../opencode/plan-store.mjs")).readAcceptance(f.context, f.root.id)
    const refusal = rejected.issues.find(
      (issue) => issue.includes("C1") && /passing test run/.test(issue)
    )
    assert.ok(refusal, rejected.issues.join("\n"))
    assert.doesNotMatch(refusal, /predates the requirement change/)

    await assert.rejects(call(f, { criterionID: "C9" }), /criterion|acceptance/i)
    await assert.rejects(call(f, { criterionID: "C1", command: "rm -rf /" }), /criterionID/i)
    await assert.rejects(
      f.tools.get("isolated_check").execute({ criterionID: "C1" }, { sessionID: "ses_general" }),
      /read-only/i
    )
    f.sessions.set("ses_general", { id: "ses_general", agent: "general", parentID: f.root.id })
    await assert.rejects(
      f.tools.get("isolated_check").execute({ criterionID: "C1" }, { sessionID: "ses_general" }),
      /read-only/i
    )
    await assert.rejects(f.tool("edit", "ses_reader", { path: "src/target.js" }), /read-only/i)
    await assert.rejects(f.tool("write", "ses_reader", { path: "src/target.js", content: "x" }), /read-only/i)
    await assert.rejects(f.tool("patch", "ses_reader", {}), /read-only/i)
    await assert.rejects(f.tool("shell", "ses_reader", { command: "npm install" }), /read-only/i)
    await assert.rejects(f.tool("execute", "ses_reader", { code: "return 1" }), /read-only/i)
    await assert.rejects(f.write("isolated_check", { criterionID: "C1" }), /delegate|isolated/i)
    await assert.rejects(
      f.write("execute", { code: "await tools.shell({ command: \"rm -rf /\" })" }),
      /Code Mode/i
    )
    await assert.rejects(f.write("shell", { command: "ls" }), /delegate/i)
    await assert.rejects(f.before({ ...work }, { id: "call_writer_after_check" }), /already wrote|new work unit/i)
  }

  {
    const f = await build()
    await readOnly(f)
    await registerIsolatedCheck(f.context, f.routing)
    const pending = await f.write("edit", { path: "src/target.js" }, { id: "call_root_edit_pending" })
    await assert.rejects(call(f), /in flight|pending|still/i)
    await f.afterTool(pending, "failed")
    await assert.rejects(call(f), /completed|source edit/i)
    const edited = await f.write("edit", { path: "src/target.js" }, { id: "call_root_edit_retry" })
    fs.writeFileSync(source, 'export const value = "new bytes"\n')
    await f.afterTool(edited)
    assert.equal(JSON.parse((await call(f)).content).ok, true)
  }

  {
    const f = await build()
    await f.prompt()
    const priorTurn = records["work:ses_root"]?.turn
    await readOnly(f)
    await registerIsolatedCheck(f.context, f.routing)
    const receiptKey = testReceiptKey(f.root.id, plan.id, "C1")
    const existing = records[receiptKey]
    const dispatched = await f.write("edit", { path: "src/target.js" }, { id: "call_prior_turn_edit" })
    await f.prompt()
    assert.equal(records["work:ses_root"]?.turn, priorTurn + 1)
    await readOnly(f)
    await f.afterTool(dispatched)
    await assert.rejects(call(f), /completed root source edit in this work unit/i)
    assert.equal(records[receiptKey], existing)
  }

  {
    const f = await build(primary)
    await readOnly(f)
    await registerIsolatedCheck(f.context, f.routing)
    await assert.rejects(call(f), /exact default/i)
  }
})
