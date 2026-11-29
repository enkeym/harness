import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { registerDelegation } from "../../opencode/delegation.mjs"
import {
  createPlan,
  planEditorAgent,
  planKey,
  readAcceptance,
  registerPlanEditor,
  replaceSection,
  updatePlan
} from "../../opencode/plan-store.mjs"
import { registerContextCache } from "../../opencode/evidence-cache.mjs"
import { hash } from "../bin/context-state.mjs"

const executor = {
  providerID: "fixture",
  id: "executor",
  capabilities: { tools: true },
  variants: [{ id: "low" }]
}
const primary = { providerID: "fixture", id: "controller", variant: "high" }
const check =
  'node --test --test-name-pattern "^a started criterion keeps its text and declared check$" ai-hooks/test/test-plan-editor.mjs'

const report = (root, childID, state = "completed") => ({
  text: `<background-result kind="subagent" sessionID="${childID}" state="${state}">\nFixture report\n</background-result>`,
  metadata: { source: "subagent", childID, state }
})

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "plan-editor-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const stored = new Map()
  const sessions = new Map()
  const hooks = new Map()
  const tools = new Map()
  const root = {
    id: "ses_root",
    agent: "build",
    model: primary,
    location: { directory }
  }
  sessions.set(root.id, root)
  const context = {
    location: { directory },
    storage: {
      get: async (key) => stored.get(key),
      set: async (key, value) => stored.set(key, structuredClone(value)),
      remove: async (key) => stored.delete(key)
    },
    tool: {
      hook: async (name, callback) => hooks.set(name, callback),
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
      hook: async (name, callback) => hooks.set(`session:${name}`, callback)
    },
    agent: { list: async () => ({
      data: ["explore", "general", "plan-editor"].map(id => ({ id, mode: "subagent" }))
    }) },
    model: { list: async () => ({ data: [executor] }) }
  }
  const routing = await registerDelegation(context, {
    OPENCODE_DEFAULT_MODEL: "fixture/executor"
  })
  await registerPlanEditor(context, routing)
  const plan = await createPlan(context, {
    sessionID: root.id,
    directory,
    objective: "Exercise the scoped managed-plan editor",
    stage: "planning"
  })
  fs.writeFileSync(
    plan.file,
    replaceSection(
      fs.readFileSync(plan.file, "utf8"),
      "## Acceptance criteria",
      `- A1 [not checked] Keep the declared contract | check: test ${check}`
    )
  )
  await updatePlan(context, {
    sessionID: root.id,
    stage: "implementation",
    remaining: "Implement the scoped editor"
  })
  const launch = async (agent, childID, id = `call_${agent}_${childID}`) => {
    const event = {
      id,
      tool: "subagent",
      sessionID: root.id,
      messageID: `message_${id}`,
      input: { agent, description: "Scoped probe", prompt: "Run the scoped probe" }
    }
    await hooks.get("execute.before")(event)
    if (childID) {
      sessions.set(childID, {
        id: childID,
        parentID: root.id,
        agent,
        model: executor
      })
      await hooks.get("execute.after")({
        ...event,
        status: "completed",
        result: { output: { sessionID: childID } }
      })
    }
    return event
  }
  const after = async (event, childID, status = "completed") => {
    await hooks.get("execute.after")({
      ...event,
      status,
      result: { output: { sessionID: childID } }
    })
  }
  const edit = (sessionID, input) =>
    tools.get("plan_edit").execute(input, { sessionID })
  return {
    directory,
    context,
    plan,
    routing,
    root,
    stored,
    sessions,
    tools,
    launch,
    before: (event) => hooks.get("execute.before")(event),
    after,
    edit
  }
}

test("plan editor and code writer persist their own scopes concurrently", async (t) => {
  const f = await fixture(t)
  await f.launch(planEditorAgent, "ses_editor")
  await f.launch("general", "ses_writer")
  assert.ok(f.routing.editorSlot("ses_editor"))
  const code = path.join(f.directory, "code.txt")
  const before = fs.readFileSync(f.plan.file, "utf8")

  const [edited] = await Promise.all([
    f.edit("ses_editor", {
      criteria: [
        {
          id: "A2",
          criterion: "A future criterion added while code is written",
          check: `test ${check}`
        }
      ]
    }),
    Promise.resolve().then(() => fs.writeFileSync(code, "written by the code writer"))
  ])

  assert.match(edited.content, /Revision [0-9a-f]{64}/)
  assert.notEqual(fs.readFileSync(f.plan.file, "utf8"), before)
  assert.match(fs.readFileSync(f.plan.file, "utf8"), /A2 \[not checked\]/)
  assert.equal(fs.readFileSync(code, "utf8"), "written by the code writer")
})

test("a second plan editor or code writer is refused before launch", async (t) => {
  const f = await fixture(t)
  await f.launch(planEditorAgent, "ses_editor")
  await assert.rejects(
    f.launch(planEditorAgent, "ses_editor_second"),
    /already active for this plan/
  )
  await f.launch("general", "ses_writer")
  await assert.rejects(
    f.launch("general", "ses_writer_second"),
    /writer is already active/
  )
})

test("two concurrent plan editors reserve a single slot", async (t) => {
  const f = await fixture(t)
  const events = ["first", "second"].map((name, index) => ({
    id: `call_concurrent_${index}`,
    tool: "subagent",
    sessionID: f.root.id,
    messageID: `message_concurrent_${index}`,
    input: {
      agent: planEditorAgent,
      description: "Concurrent plan editor " + name,
      prompt: "Reserve the scoped plan editor slot"
    }
  }))
  let waiting = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const get = f.context.storage.get
  f.context.storage.get = async (key) => {
    if (key === `brief:${f.root.id}`) {
      waiting += 1
      if (waiting === 2) release()
      await gate
    }
    return get(key)
  }

  const results = await Promise.allSettled(events.map((event) => f.before(event)))
  assert.deepEqual(
    results.map((result) => result.status).sort(),
    ["fulfilled", "rejected"]
  )
  const rejected = results.find((result) => result.status === "rejected")
  assert.match(rejected.reason.message, /already active for this plan/)
  const reserved = results.findIndex((result) => result.status === "fulfilled")
  await f.after(events[reserved], "ses_editor_concurrent")
  assert.ok(f.routing.editorSlot("ses_editor_concurrent"))
  const other = events.findIndex((_, index) => index !== reserved)
  await f.after(events[other], "ses_editor_other")
  assert.equal(f.routing.editorSlot("ses_editor_other"), undefined)
})

test("plan editor and completion agree on test outcomes", async (t) => {
  const positive = await fixture(t)
  await positive.launch(planEditorAgent, "ses_editor")
  await positive.edit("ses_editor", {
    expectedRevision: hash(fs.readFileSync(positive.plan.file, "utf8")),
    criteria: [
      {
        id: "A1",
        status: "closed",
        evidence: `test ${check} => PASS; previous run: Red exit 1`
      }
    ]
  })
  const accepted = await readAcceptance(positive.context, positive.root.id)
  assert.equal(accepted.issues.length, 0)
  assert.equal(accepted.pending.length, 0)
  await registerContextCache(positive.context)
  assert.match(
    (
      await positive.tools.get("context_cache").execute(
        { action: "complete" },
        { sessionID: positive.root.id }
      )
    ).content,
    /Task acceptance completed for/
  )

  const negative = await fixture(t)
  await negative.launch(planEditorAgent, "ses_editor")
  await assert.rejects(
    negative.edit("ses_editor", {
      expectedRevision: hash(fs.readFileSync(negative.plan.file, "utf8")),
      criteria: [
        { id: "A1", status: "closed", evidence: `test ${check} => FAIL` }
      ]
    }),
    /passing scenario/
  )
  fs.writeFileSync(
    negative.plan.file,
    replaceSection(
      fs.readFileSync(negative.plan.file, "utf8"),
      "## Acceptance criteria",
      `- A1 [closed] Keep the declared contract | check: test ${check} | test: ${check} => FAIL`
    )
  )
  await registerContextCache(negative.context)
  await assert.rejects(
    negative.tools.get("context_cache").execute(
      { action: "complete" },
      { sessionID: negative.root.id }
    ),
    /A1/
  )
})

test("the plan editor derives the evidence anchor from the declared check for a result-only update", async (t) => {
  const f = await fixture(t)
  await f.launch(planEditorAgent, "ses_editor")
  await f.edit("ses_editor", {
    criteria: [{ id: "A1", status: "closed", result: "1 passed" }]
  })
  assert.match(fs.readFileSync(f.plan.file, "utf8"), /test: node .* => 1 passed/)
  const accepted = await readAcceptance(f.context, f.root.id)
  assert.equal(accepted.issues.length, 0)
  assert.equal(accepted.pending.length, 0)

  const negative = await fixture(t)
  await negative.launch(planEditorAgent, "ses_editor")
  await assert.rejects(
    negative.edit("ses_editor", {
      criteria: [{ id: "A1", status: "closed", result: "FAIL" }]
    }),
    /passing scenario/
  )
  await assert.rejects(
    negative.edit("ses_editor", { criteria: [{ id: "A1", status: "closed" }] }),
    /without evidence/
  )
  await assert.rejects(
    negative.edit("ses_editor", {
      criteria: [
        {
          id: "A1",
          status: "closed",
          result: "1 passed",
          evidence: `test ${check} => 1 passed`
        }
      ]
    }),
    /either result or evidence/
  )
})

test("the editor cannot target code another plan or indirect writes", async (t) => {
  const f = await fixture(t)
  await f.launch(planEditorAgent, "ses_editor")
  const code = path.join(f.directory, "code.txt")
  fs.writeFileSync(code, "untouched")
  const other = await createPlan(f.context, {
    sessionID: "ses_other",
    directory: f.directory,
    objective: "Another managed plan",
    stage: "planning"
  })
  fs.writeFileSync(
    other.file,
    replaceSection(
      fs.readFileSync(other.file, "utf8"),
      "## Acceptance criteria",
      `- A1 [not checked] Another contract | check: test ${check}`
    )
  )
  const otherBefore = fs.readFileSync(other.file, "utf8")
  const change = [
    {
      id: "A2",
      criterion: "Future criterion",
      check: `test ${check}`
    }
  ]

  await assert.rejects(
    f.edit("ses_editor", { file: other.file, criteria: change }),
    /accepts only/
  )
  await assert.rejects(
    f.edit("ses_editor", { plan: other.file, criteria: change }),
    /accepts only/
  )
  await assert.rejects(
    f.edit("ses_editor", {
      criteria: [{ ...change[0], path: other.file }]
    }),
    /accepts only/
  )
  assert.equal(fs.readFileSync(code, "utf8"), "untouched")
  assert.equal(fs.readFileSync(other.file, "utf8"), otherBefore)

  await f.launch("general", "ses_writer")
  await assert.rejects(
    f.edit("ses_writer", { criteria: change }),
    /active plan editor/
  )

  const agent = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../opencode/agent/plan-editor.md"),
    "utf8"
  )
  assert.match(agent, /action: "\*"\n\s+resource: "\*"\n\s+effect: deny/)
  assert.match(agent, /action: plan_edit\n\s+resource: "\*"\n\s+effect: allow/)
  for (const action of ["edit", "shell", "execute", "subagent"])
    assert.doesNotMatch(
      agent,
      new RegExp(`action: ${action}\\n\\s+resource: "\\*"\\n\\s+effect: allow`)
    )
})

test("stale binding and stale revision are rejected without a write", async (t) => {
  const f = await fixture(t)
  await f.launch(planEditorAgent, "ses_editor")
  const change = [
    {
      id: "A2",
      criterion: "Future criterion",
      check: `test ${check}`
    }
  ]

  const edited = await f.edit("ses_editor", { criteria: change })
  const revision = edited.content.match(/Revision ([0-9a-f]{64})/)[1]
  assert.equal(revision, hash(fs.readFileSync(f.plan.file, "utf8")))
  await f.edit("ses_editor", {
    expectedRevision: revision,
    criteria: [
      {
        id: "A3",
        criterion: "A second future criterion",
        check: `test ${check}`
      }
    ]
  })

  fs.appendFileSync(f.plan.file, "\nExternal change.\n")
  const external = fs.readFileSync(f.plan.file, "utf8")
  await assert.rejects(
    f.edit("ses_editor", {
      criteria: [
        {
          id: "A4",
          criterion: "A rejected future criterion",
          check: `test ${check}`
        }
      ]
    }),
    /expected revision/
  )
  assert.equal(fs.readFileSync(f.plan.file, "utf8"), external)

  const next = await createPlan(f.context, {
    sessionID: f.root.id,
    directory: f.directory,
    objective: "Replacement managed plan",
    stage: "planning"
  })
  const nextBefore = fs.readFileSync(next.file, "utf8")
  await assert.rejects(
    f.edit("ses_editor", {
      expectedRevision: hash(external),
      criteria: [
        {
          id: "A5",
          criterion: "A rejected binding criterion",
          check: `test ${check}`
        }
      ]
    }),
    /binding is stale/
  )
  assert.equal(fs.readFileSync(next.file, "utf8"), nextBefore)
})

test("a started criterion keeps its text and declared check", async (t) => {
  const f = await fixture(t)
  await f.launch(planEditorAgent, "ses_editor")
  const before = fs.readFileSync(f.plan.file, "utf8")

  await assert.rejects(
    f.edit("ses_editor", {
      criteria: [{ id: "A1", criterion: "Rewritten criterion" }]
    }),
    /criterion text is immutable/
  )
  await assert.rejects(
    f.edit("ses_editor", {
      criteria: [{ id: "A1", check: `test ${check} extra` }]
    }),
    /declared check is immutable/
  )
  assert.equal(fs.readFileSync(f.plan.file, "utf8"), before)

  const closed = await f.edit("ses_editor", {
    criteria: [
      {
        id: "A1",
        status: "closed",
        evidence: `test ${check} => 1 passed`
      }
    ]
  })
  assert.match(closed.content, /Revision [0-9a-f]{64}/)
  assert.match(
    fs.readFileSync(f.plan.file, "utf8"),
    /A1 \[closed\] Keep the declared contract \| check: test .* \| test: .*=> 1 passed/
  )
})

test("the editor slot is released after report cancellation and error", async (t) => {
  const f = await fixture(t)
  await f.launch(planEditorAgent, "ses_editor")
  f.routing.observeReport(f.root.id, report(f.root.id, "ses_editor"))
  assert.equal(f.routing.editorSlot("ses_editor"), undefined)
  await f.launch(planEditorAgent, "ses_editor_after_report", "call_report")

  f.routing.finishTurn("ses_editor_after_report", "session.execution.interrupted")
  assert.equal(f.routing.editorSlot("ses_editor_after_report"), undefined)
  await f.launch(planEditorAgent, "ses_editor_after_cancel", "call_cancel")
  f.routing.finishTurn("ses_editor_after_cancel", "session.execution.interrupted")
  assert.equal(f.routing.editorSlot("ses_editor_after_cancel"), undefined)

  const event = await f.launch(
    planEditorAgent,
    "ses_editor_after_error",
    "call_error"
  )
  await f.after(event, "ses_editor_after_error", "failed")
  assert.equal(f.routing.editorSlot("ses_editor_after_error"), undefined)
  await f.launch(planEditorAgent, "ses_editor_final", "call_final")
  assert.ok(f.routing.editorSlot("ses_editor_final"))
})
