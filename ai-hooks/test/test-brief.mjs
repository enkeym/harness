import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { registerBrief } from "../../opencode/brief.mjs"
import { registerHandoff } from "../../opencode/handoff.mjs"
import { registerContextCache } from "../../opencode/evidence-cache.mjs"
import {
  checkpointHeading,
  completePlan,
  createPlan,
  planKey,
  planPath,
  readPlan,
  recordSteering,
  remainingHeading,
  replaceSection,
  steeringKey,
  updatePlan
} from "../../opencode/plan-store.mjs"
import {
  finishCompaction,
  compactionEnded,
  compactionStarted,
  cancelCompactions
} from "../../opencode/session-compaction.mjs"
import { readBriefPolicy } from "../bin/brief-policy.mjs"
import { handleSuccessfulTurn } from "../../opencode/harness.js"

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "brief-routing-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  t.after(() => finishCompaction("source"))
  const stored = new Map(),
    sessions = new Map(),
    hooks = {},
    toolHooks = {},
    tools = new Map(),
    compacted = [],
    prompts = []
  const original = { providerID: "fixture", id: "daily", variant: "high" }
  sessions.set("source", {
    location: { directory },
    model: original,
    agent: "build",
    permissions: [{ action: "edit", resource: "secret/**", effect: "deny" }]
  })
  let compact = async (value) => ({ id: value.id })
  const context = {
    location: { directory },
    storage: {
      get: async (key) => stored.get(key),
      set: async (key, value) => stored.set(key, structuredClone(value)),
      remove: async (key) => stored.delete(key)
    },
    rpc: { register: async () => ({ events: { emit: async () => {} } }) },
    command: { transform: async (edit) => edit({ add() {} }) },
    tool: {
      transform: async (edit) =>
        edit({ add: (value) => tools.set(value.name, value) }),
      hook: async (name, callback) => {
        const previous = toolHooks[name]
        toolHooks[name] = previous
          ? async (event) => {
              await previous(event)
              await callback(event)
            }
          : callback
      }
    },
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback
      },
      wait: async () => {},
      get: async ({ sessionID }) => sessions.get(sessionID),
      context: async () => [],
      generate: async () => {
        throw new Error(
          "Brief must reuse its explicit Handoff without an extra model request"
        )
      },
      prompt: async (value) => {
        prompts.push(value)
        await hooks.prompt?.({
          sessionID: value.sessionID,
          prompt: { text: value.text }
        })
      },
      compact: async (value) => {
        compacted.push(value)
        const admitted = await compact(value)
        compactionStarted({
          sessionID: value.sessionID,
          inputID: admitted?.id,
          reason: "manual"
        })
        await hooks.compaction?.({
          sessionID: value.sessionID,
          messages: [],
          system: []
        })
        compactionEnded({ sessionID: value.sessionID, reason: "manual" })
        finishCompaction(value.sessionID)
        return admitted
      },
      switchModel: async () => {
        assert.fail("Handoff must not switch models")
      }
    }
  }
  const policy = { enabled: true }
  return {
    directory,
    context,
    policy,
    original,
    sessions,
    stored,
    hooks,
    toolHooks,
    tools,
    compacted,
    prompts,
    setCompact: (value) => {
      compact = value
    },
    finish: () => finishCompaction("source"),
    call: (
      sessionID,
      stage,
      handoff = "Goal: fix module. No push. Plan path: .opencode/plans/task.md"
    ) =>
      tools.get("brief_transition").execute({ stage, handoff }, { sessionID })
  }
}

test("brief compacts the source session and keeps the plan bound to it", async (t) => {
  const f = fixture(t)
  const handoff = await registerHandoff(f.context)
  const brief = await registerBrief(f.context, handoff, f.policy)
  await f.call("source", "plan")
  const event = { sessionID: "source", tools: { write: {} }, system: [] }
  await f.hooks.context(event)
  assert.deepEqual(event.tools, {})

  await brief.settle("source", true)
  assert.equal(f.sessions.size, 1)
  assert.equal(f.compacted.length, 1)
  assert.equal(f.compacted[0].sessionID, "source")
  const planningContext = { sessionID: "source", system: [] }
  await f.hooks.context(planningContext)
  const planningSystem = planningContext.system
    .map((value) => value.text)
    .join("\n")
  assert.equal((planningSystem.match(/Planning phase\./g) ?? []).length, 1)
  assert.match(planningSystem, /Task plan: \.opencode\/plans\/[a-z0-9-]+\.md/)
  const plans = fs.readdirSync(path.join(f.directory, ".opencode/plans"))
  assert.equal(plans.length, 1)
  const planFile = path.join(f.directory, ".opencode/plans", plans[0])
  assert.match(
    fs.readFileSync(planFile, "utf8"),
    /Goal: fix module\. No push\./
  )
  f.finish()
  await f.call(
    "source",
    "implement",
    "Executable plan: update module contract; verify existing callers. No push."
  )
  await brief.settle("source", true)

  assert.equal(f.sessions.size, 1)
  assert.equal(f.compacted.length, 2)
  assert.match(
    fs.readFileSync(planFile, "utf8"),
    /Executable plan: update module contract/
  )
  assert.match(
    fs.readFileSync(planFile, "utf8"),
    /Goal: fix module\. No push\./
  )
  assert.equal((await readPlan(f.context, "source")).stage, "implementation")
  assert.equal(f.stored.get("brief:source").pending, undefined)
  await brief.settle("source", true)
  assert.equal(f.compacted.length, 2)
})

test("replacing a plan section ignores heading examples in fenced code", () => {
  const example = [
    "~~~~markdown",
    checkpointHeading,
    "",
    "example",
    "~~~~"
  ].join("\n")
  const other = ["```markdown", "## Example", "```"].join("\n")
  const objective = "## Objective\n\nKeep this objective.\n"
  const plan = `${example}\n\n${checkpointHeading}\n\nOld step\n\n${other}\n\n${objective}`
  const expected = `${example}\n\n${checkpointHeading}\n\nNew step\n\n${objective}`

  assert.equal(
    replaceSection(plan.replace(/\n/g, "\r\n"), checkpointHeading, "New step"),
    expected
  )
})

test("implementation transition preserves the existing plan checkpoint and remaining steps", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  await brief.settle("source", true)
  const planFile = path.join(
    f.directory,
    ".opencode/plans",
    fs.readdirSync(path.join(f.directory, ".opencode/plans"))[0]
  )
  const before = replaceSection(
    replaceSection(
      fs.readFileSync(planFile, "utf8"),
      "## Checkpoint",
      "- Текущий шаг: 7 — edit module"
    ),
    "## Оставшиеся шаги",
    "### 7. Edit module\n\nRed evidence: preserved by the plan file"
  )
  fs.writeFileSync(planFile, before)
  f.finish()

  await f.call(
    "source",
    "implement",
    "Executable plan: a different handoff summary"
  )
  await brief.settle("source", true)

  const after = fs.readFileSync(planFile, "utf8")
  assert.equal(after, before)
  assert.equal(f.prompts.at(-1).sessionID, "source")
  assert.match(f.prompts.at(-1).text, /Task plan: \.opencode\/plans\//)
  assert.doesNotMatch(
    f.prompts.at(-1).text,
    /Red evidence: preserved by the plan file/
  )
  assert.doesNotMatch(f.prompts.at(-1).text, /a different handoff summary/)
  assert.equal((await readPlan(f.context, "source")).stage, "implementation")
})

test("planning instructions keep handoff path only", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  await brief.settle("source", true)
  const { file } = f.stored.get(planKey("source"))
  fs.writeFileSync(
    file,
    replaceSection(
      fs.readFileSync(file, "utf8"),
      remainingHeading,
      "Run the failing test"
    )
  )

  const event = {
    sessionID: "source",
    tools: { brief_transition: {} },
    system: []
  }
  await f.hooks.context(event)

  const instructions = event.system.map((block) => block.text).join("\n")
  assert.ok(instructions.includes(path.relative(f.directory, file)))
  assert.match(instructions, /only when implementation is authorized/)
  assert.match(
    instructions,
    /pass only (?:a short readiness signal or )?the plan path (?:or a short readiness signal )?in the Handoff/i
  )
  assert.match(
    instructions,
    /do not repeat (?:them|the objective, decisions, checkpoint and remaining steps) in the Handoff/i
  )
  assert.doesNotMatch(instructions, /Run the failing test/)
})

test("fallback advances the generated checkpoint", async (t) => {
  for (const objective of [
    "Goal: fix module",
    "## Fix module\n\nInvestigate the regression"
  ]) {
    await t.test(objective.split("\n")[0], async (t) => {
      const f = fixture(t)
      const brief = await registerBrief(
        f.context,
        await registerHandoff(f.context),
        f.policy
      )
      await f.call("source", "plan", objective)
      await brief.settle("source", true)
      const { file } = f.stored.get(planKey("source"))
      const original = fs.readFileSync(file, "utf8")
      if (objective.startsWith("##"))
        fs.writeFileSync(file, replaceSection(original, remainingHeading, ""))
      f.finish()

      const firstStep = "Run the failing checkpoint test"
      await f.call("source", "implement", firstStep)
      await brief.settle("source", true)

      const lines = fs.readFileSync(file, "utf8").split("\n")
      assert.equal(
        lines[lines.indexOf(checkpointHeading) + 2],
        `- Текущий шаг: 1 — ${firstStep}`
      )
      assert.equal(lines[lines.indexOf(remainingHeading) + 2], firstStep)
    })
  }
})

test("fallback preserves an authored first checkpoint", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  await brief.settle("source", true)
  const { file } = f.stored.get(planKey("source"))
  const authored = replaceSection(
    fs.readFileSync(file, "utf8"),
    checkpointHeading,
    "- Текущий шаг: 1 — Inspect the fixture"
  )
  fs.writeFileSync(file, authored)
  f.finish()

  const remaining = "Run the failing checkpoint test"
  await f.call("source", "implement", remaining)
  await brief.settle("source", true)

  assert.equal(
    fs.readFileSync(file, "utf8"),
    replaceSection(authored, remainingHeading, remaining)
  )
})

test("brief preserves observed TokenSave evidence through planning and implementation without an agent save", async (t) => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.directory, "source.mjs"), "first\nsecond\n")
  const text = `file: source.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n     2\tsecond`
  f.context.session.context = async () => [
    {
      type: "assistant",
      content: [
        {
          type: "tool",
          name: "execute",
          state: {
            status: "completed",
            content: [{ type: "text", text: JSON.stringify([text], null, 2) }]
          }
        }
      ]
    }
  ]
  await registerContextCache(f.context)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )

  await f.call("source", "plan")
  await brief.settle("source", true)
  f.finish()
  await f.call("source", "implement", "Plan ready; next edit source.mjs:2")
  await brief.settle("source", true)

  const directory = path.join(f.directory, ".opencode/context-cache")
  const files = fs.readdirSync(directory)
  assert.equal(files.length, 1)
  const saved = JSON.parse(
    fs.readFileSync(path.join(directory, files[0]), "utf8")
  )
  assert.ok(saved.sources.some((source) => source.file === "source.mjs"))
  assert.match(saved.plan, /^\.opencode\/plans\//)
  const plans = fs.readdirSync(path.join(f.directory, ".opencode/plans"))
  assert.equal(plans.length, 1)
  assert.match(
    fs.readFileSync(
      path.join(f.directory, ".opencode/plans", plans[0]),
      "utf8"
    ),
    /next edit source.mjs:2/
  )
  const restored = await f.tools
    .get("context_cache")
    .execute(
      { action: "restore", sources: [{ file: "source.mjs", lines: "2" }] },
      { sessionID: "source" }
    )
  assert.match(restored.content, /2\tsecond/)
  assert.match(
    (
      await f.tools
        .get("context_cache")
        .execute({ action: "restore" }, { sessionID: "other" })
    ).content,
    /No saved/
  )
})

test("routine turns, disabled routing, errors and cancellation compact nothing", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await brief.settle("source", true)
  assert.equal(f.compacted.length, 0)
  await assert.rejects(f.call("source", "implement"), /No planning phase/)
  await f.call("source", "plan")
  const plan = await readPlan(f.context, "source")
  await brief.settle("source", false)
  assert.equal(f.compacted.length, 0)
  await f.call("source", "implement")
  assert.equal((await readPlan(f.context, "source")).id, plan.id)
  await f.hooks.prompt({
    sessionID: "source",
    prompt: { text: "Changed requirements" }
  })
  await brief.settle("source", true)
  assert.equal(f.compacted.length, 0)
  const disabled = fixture(t)
  await registerBrief(
    disabled.context,
    () => {
      throw new Error("disabled")
    },
    { enabled: false }
  )
  assert.equal(disabled.tools.size, 0)
})

test("compaction failures keep the queued phase and concurrent requests do not fork", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  const results = await Promise.allSettled([
    f.call("source", "plan"),
    f.call("source", "plan")
  ])
  assert.equal(
    results.filter((value) => value.status === "fulfilled").length,
    1
  )
  let attempts = 0
  f.setCompact(async () => {
    attempts++
    throw new Error("compaction lost")
  })
  await assert.rejects(brief.settle("source", true), /compaction lost/)
  assert.ok(f.stored.get("brief:source").pending)
  f.setCompact(async (value) => {
    attempts++
    return { id: value.id }
  })
  await brief.settle("source", true)
  assert.equal(attempts, 2)
  assert.equal(f.sessions.size, 1)
  assert.equal((await readPlan(f.context, "source")).stage, "planning")
  assert.equal(f.stored.get("brief:source").pending, undefined)
})

test("brief waits for a manual Handoff and compacts once", async (t) => {
  const f = fixture(t)
  const handoff = await registerHandoff(f.context)
  const brief = await registerBrief(f.context, handoff, f.policy)
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.context.session.wait = async () => {
    waiting.resolve()
    await release.promise
  }
  const manual = handoff({ sessionID: "source" })
  await waiting.promise
  await f.call("source", "plan")
  let settled = false
  const automatic = brief.settle("source", true).then(() => {
    settled = true
  })
  await new Promise((resolve) => setImmediate(resolve))
  const whileWaiting = structuredClone(f.stored.get("brief:source"))
  const settledWhileWaiting = settled

  release.resolve()
  await Promise.all([manual, automatic])

  assert.equal(settledWhileWaiting, false)
  assert.equal(whileWaiting.submitted, undefined)
  assert.ok(whileWaiting.pending)
  assert.equal(f.sessions.size, 1)
  assert.equal(f.compacted.length, 1)
  assert.equal((await readPlan(f.context, "source")).stage, "planning")
  f.finish()
  await f.call("source", "implement")
  await brief.settle("source", true)
  assert.equal(f.compacted.length, 2)
  const prompts = f.prompts.length
  await brief.settle("source", true)
  assert.equal(f.compacted.length, 2)
  assert.equal(f.prompts.length, prompts)
})

test("manual Handoff during planning keeps the session model", async (t) => {
  const f = fixture(t)
  const handoff = await registerHandoff(f.context)
  const brief = await registerBrief(f.context, handoff, f.policy)
  await f.call("source", "plan")
  await brief.settle("source", true)
  f.finish()

  await handoff({ sessionID: "source" })
  f.finish()
  await f.call("source", "implement")
  await brief.settle("source", true)

  assert.equal(f.sessions.size, 1)
  assert.deepEqual(f.sessions.get("source").model, f.original)
  assert.equal(f.compacted.length, 3)
})

test("new steering while waiting cancels delivery without restoring the stale queue", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  f.context.session.wait = async () =>
    f.hooks.prompt({ sessionID: "source", prompt: { text: "New constraints" } })

  await brief.settle("source", true)

  assert.equal(f.compacted.length, 0)
  assert.equal(f.stored.get("brief:source").submitted, undefined)
  assert.equal(f.stored.get("brief:source").pending, undefined)
})

test("steering during the final session lookup prevents delivery of a cancelled brief", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  const get = f.context.session.get
  f.context.session.get = async (args) => {
    if (f.compacted.length)
      await f.hooks.prompt({
        sessionID: "source",
        prompt: { text: "Change the scope" }
      })
    return get(args)
  }

  assert.equal(await brief.settle("source", true), false)
  assert.equal(f.compacted.length, 1)
  assert.equal(f.prompts.length, 0)
  assert.equal(f.stored.get("brief:source").pending, undefined)
  assert.equal(f.stored.has("brief-delivered:source"), false)
})

test("a compaction failure is retried without losing the authorized implementation", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  f.setCompact(async () => {
    throw new Error("compaction unavailable")
  })
  await assert.rejects(brief.settle("source", true), /compaction unavailable/)
  f.setCompact(async (value) => ({ id: value.id }))
  await brief.settle("source", true)
  f.finish()
  await f.call("source", "implement", "Executable plan: edit the module")
  await brief.settle("source", true)

  assert.equal((await readPlan(f.context, "source")).stage, "implementation")
  assert.equal(f.stored.get("brief:source").pending, undefined)
  assert.match(
    fs.readFileSync(
      path.join(
        f.directory,
        ".opencode/plans",
        fs.readdirSync(path.join(f.directory, ".opencode/plans"))[0]
      ),
      "utf8"
    ),
    /Executable plan: edit the module/
  )
})

test("a continuation cannot restart planning or fork an authorized implementation", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  await brief.settle("source", true)
  f.finish()
  await assert.rejects(f.call("source", "plan"), /Already planning/)
  await f.call("source", "implement", "Plan ready; edit the module next")
  await brief.settle("source", true)

  assert.equal((await readPlan(f.context, "source")).stage, "implementation")
  await assert.rejects(f.call("source", "plan"), /Implementation is authorized/)
  await assert.rejects(
    f.call("source", "implement"),
    /Implementation is already authorized/
  )
  const plan = await readPlan(f.context, "source")
  const scopeChange = "Include recovery after cancellation."
  await f.hooks.prompt({ sessionID: "source", prompt: { text: scopeChange } })
  const event = { sessionID: "source", system: [] }
  await f.hooks.context(event)

  const guidance = event.system.map((part) => part.text).join("\n")
  assert.ok(guidance.includes(planPath(plan)))
  assert.match(
    guidance,
    /Do not call brief_transition while implementing this plan/
  )
  assert.equal(f.stored.get(steeringKey("source")).planID, plan.id)
  const steered = await updatePlan(f.context, {
    sessionID: "source",
    checkpoint: scopeChange
  })
  assert.equal(steered.id, plan.id)
  assert.equal(steered.stage, "implementation")
  assert.match(
    fs.readFileSync(steered.file, "utf8"),
    /Include recovery after cancellation/
  )
  const state = structuredClone(f.stored.get("brief:source"))
  await assert.rejects(f.call("source", "plan"), /Implementation is authorized/)
  assert.deepEqual(f.stored.get("brief:source"), state)
  assert.equal((await readPlan(f.context, "source")).stage, "implementation")
  assert.equal(f.sessions.size, 1)
  assert.equal(f.compacted.length, 2)
})

test("Build requires an explicit route before project edits", async (t) => {
  const f = fixture(t)
  await registerBrief(f.context, await registerHandoff(f.context), f.policy)
  const event = { sessionID: "source", system: [], tools: { execute: {} } }
  await f.hooks.context(event)

  assert.match(event.system.map((part) => part.text).join("\n"), /build_route/)
  assert.ok(event.tools.execute)
  const before = f.toolHooks["execute.before"]
  const target = { path: path.join(f.directory, "module.mjs") }
  await before({ sessionID: "source", tool: "read", input: target })
  for (const [tool, input] of [
    ["edit", target],
    ["write", target],
    [
      "patch",
      {
        patchText: "*** Begin Patch\n*** Update File: module.mjs\n*** End Patch"
      }
    ]
  ]) {
    await assert.rejects(
      before({ sessionID: "source", tool, input }),
      /Choose a Build route/
    )
  }

  const route = f.tools.get("build_route")
  assert.match(
    (await route.execute({ mode: "local" }, { sessionID: "source" })).content,
    /Local route/
  )
  await before({ sessionID: "source", tool: "edit", input: target })
  assert.equal(f.compacted.length, 0)
  assert.equal(f.sessions.size, 1)
  assert.equal(f.stored.get(planKey("source")), undefined)
})

test("Build route stays scoped to the task and directory", async (t) => {
  const f = fixture(t)
  await registerBrief(f.context, await registerHandoff(f.context), f.policy)
  const route = f.tools.get("build_route")
  assert.ok(route, "Build route tool must be registered")
  const declare = (mode, sessionID = "source") =>
    route.execute({ mode }, { sessionID })
  const before = f.toolHooks["execute.before"]
  const checkEdit = (sessionID, directory = f.directory) =>
    before({
      sessionID,
      tool: "edit",
      input: { path: path.join(directory, "module.mjs") }
    })
  const source = f.sessions.get("source")
  f.sessions.set("ask", { ...source, agent: "ask" })
  f.sessions.set("child", { ...source, parentID: "source" })

  for (const sessionID of ["ask", "child"]) {
    const event = {
      sessionID,
      system: [],
      tools: { build_route: {}, read: {} }
    }
    await f.hooks.context(event)
    assert.deepEqual(event.tools, { read: {} })
    await assert.rejects(declare("local", sessionID), /top-level Build/)
    await checkEdit(sessionID)
  }

  await declare("local")
  await f.hooks.prompt({
    sessionID: "source",
    prompt: { text: "A new request" }
  })
  await assert.rejects(checkEdit("source"), /Choose a Build route/)
  await declare("investigation")
  const downgraded = await declare("local")
  assert.match(downgraded.content, /Local route/)

  const otherDirectory = path.join(f.directory, "other")
  fs.mkdirSync(otherDirectory)
  f.sessions.set("source", {
    ...source,
    location: { directory: otherDirectory }
  })
  await assert.rejects(
    checkEdit("source", otherDirectory),
    /Choose a Build route/
  )
  f.sessions.set("source", source)
  await f.hooks.prompt({
    sessionID: "source",
    prompt: { text: "A separate request" }
  })
  await assert.rejects(checkEdit("source"), /Choose a Build route/)
})

test("Build route downgrades to local without an active plan", async (t) => {
  const f = fixture(t)
  await registerBrief(f.context, await registerHandoff(f.context), f.policy)
  const route = f.tools.get("build_route")
  const declare = (mode) => route.execute({ mode }, { sessionID: "source" })

  const investigation = await declare("investigation")
  assert.match(investigation.content, /brief_transition\(stage="plan"\)/)
  assert.doesNotMatch(investigation.content, /allows only documentation edits/)
  assert.match((await declare("local")).content, /Local route/)

  await declare("investigation")
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Finish the completed task",
    stage: "implementation"
  })
  await completePlan(f.context, "source")
  assert.ok(f.stored.get(planKey("source")).completedAt)
  assert.match((await declare("local")).content, /Local route/)
})

test("Build route keeps an active plan on the investigation route", async (t) => {
  const f = fixture(t)
  await registerBrief(f.context, await registerHandoff(f.context), f.policy)
  const route = f.tools.get("build_route")
  const declare = (mode) => route.execute({ mode }, { sessionID: "source" })
  const edit = (file) =>
    f.toolHooks["execute.before"]({
      sessionID: "source",
      tool: "edit",
      input: { path: path.join(f.directory, file) }
    })

  for (const stage of ["planning", "implementation"]) {
    await createPlan(f.context, {
      sessionID: "source",
      directory: f.directory,
      objective: `An active ${stage} task`,
      stage
    })
    await declare("investigation")
    await assert.rejects(declare("local"), /local route/)
    if (stage === "planning")
      await assert.rejects(edit("module.mjs"), /planning phase/i)
    else
      await assert.doesNotReject(edit("module.mjs"))
  }
})

test("Investigation route allows documentation-only edits before a plan", async (t) => {
  const f = fixture(t)
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "brief-outside-"))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  await registerBrief(f.context, await registerHandoff(f.context), f.policy)
  await f.tools
    .get("build_route")
    .execute({ mode: "investigation" }, { sessionID: "source" })
  const before = (tool, input) =>
    f.toolHooks["execute.before"]({ sessionID: "source", tool, input })
  const edit = (file) => before("edit", { path: path.join(f.directory, file) })
  const write = (file) => before("write", { path: path.join(f.directory, file) })
  const patch = (...headers) =>
    before("patch", {
      patchText: `*** Begin Patch\n${headers.join("\n")}\n*** End Patch\n`
    })
  const update = (file) => `*** Update File: ${file}\n@@\n-old\n+new`
  const refusal = (error) => {
    assert.match(error.message, /brief_transition\(stage="plan"\)/)
    assert.doesNotMatch(error.message, /For production changes/)
    return true
  }

  for (const file of [
    "README.md",
    "docs/guide.mdx",
    "docs/notes.rst",
    "CHANGELOG.txt"
  ])
    await assert.doesNotReject(edit(file))
  await assert.doesNotReject(write("docs/new.md"))
  await assert.doesNotReject(patch(update("README.md")))

  for (const file of [
    ".opencode/plans/task.md",
    ".OpenCode/plan.md",
    "AGENTS.md",
    "Agents.MD",
    "skills/demo/SKILL.md",
    "rules/core.md",
    "requirements.txt",
    "constraints-dev.txt"
  ])
    await assert.rejects(edit(file), refusal)

  await assert.rejects(edit("module.mjs"), refusal)
  await assert.rejects(patch(update("README.md"), update("module.mjs")), refusal)

  fs.writeFileSync(path.join(f.directory, "module.mjs"), "export {}\n")
  fs.symlinkSync("module.mjs", path.join(f.directory, "linked.md"))
  await assert.rejects(edit("linked.md"), refusal)
  fs.symlinkSync("../src/new.mjs", path.join(f.directory, "dangling.md"))
  await assert.rejects(edit("dangling.md"), refusal)
  fs.symlinkSync(path.join(outside, "evil.mjs"), path.join(f.directory, "escape.md"))
  await assert.rejects(edit("escape.md"), refusal)
  fs.symlinkSync(outside, path.join(f.directory, "linked-dir"))
  await assert.rejects(edit("linked-dir/guide.md"), refusal)

  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "A completed task",
    stage: "implementation"
  })
  await completePlan(f.context, "source")
  await assert.doesNotReject(edit("docs/after.md"))
  await assert.rejects(edit("module.mjs"), refusal)
})

test("investigation implements a plan based on inline findings without subagent reports", async (t) => {
  const f = fixture(t)
  await registerContextCache(f.context)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.hooks.prompt({
    sessionID: "source",
    prompt: { text: "Fix both entry points" }
  })
  await f.tools
    .get("build_route")
    .execute({ mode: "investigation" }, { sessionID: "source" })
  await f.call("source", "plan", "Both entry points call the same formatter.")
  await brief.settle("source", true)
  f.finish()
  const edit = (file) =>
    f.toolHooks["execute.before"]({
      sessionID: "source",
      tool: "edit",
      input: { path: path.join(f.directory, file) }
    })

  await assert.rejects(edit("module.mjs"), /planning phase/i)
  await f.call("source", "implement")
  await assert.rejects(edit("module.mjs"), /planning phase/i)
  await brief.settle("source", true)

  assert.equal((await readPlan(f.context, "source")).stage, "implementation")
  const event = { sessionID: "source", system: [] }
  await f.hooks.context(event)
  const instructions = event.system.map(({ text }) => text).join("\n")
  assert.match(instructions, /Run a full suite only if the user or project rules explicitly require it/)
  assert.match(instructions, /only after all reviews and resulting fixes are complete/)
  await assert.doesNotReject(edit("module.test.mjs"))
  await assert.doesNotReject(edit("module.mjs"))
})

test("a compacted reviewer completes Build acceptance from the plan without machine validation", async (t) => {
  const f = fixture(t)
  await registerContextCache(f.context)
  const handoff = await registerHandoff(f.context)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Verify the fix with the project's test workflow",
    stage: "implementation"
  })
  fs.appendFileSync(
    plan.file,
    "\n## Acceptance criteria\n\n- The reviewer confirmed the fix using the project runner.\n"
  )

  await handoff({ sessionID: "source", prompt: { text: planPath(plan) } })
  assert.equal(f.compacted.length, 1)
  await f.tools
    .get("context_cache")
    .execute({ action: "complete" }, { sessionID: "source" })

  const completed = await readPlan(f.context, "source")
  assert.equal(completed.ownership, plan.ownership)
  assert.equal(completed.stage, "implementation")
  assert.ok(completed.completedAt)
  assert.match(fs.readFileSync(plan.file, "utf8"), /reviewer confirmed the fix/)
})

test("a repeated check result does not transfer, compact or call the model again", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  await brief.settle("source", true)
  f.finish()
  await f.call("source", "implement", "Executable plan: verify the module")
  await brief.settle("source", true)

  const settled = {
    compacted: f.compacted.length,
    prompts: f.prompts.length,
    sessions: f.sessions.size
  }
  f.context.session.context = async () => [
    {
      id: "msg_user",
      type: "user",
      content: [{ type: "text", text: "Run the check" }]
    },
    {
      type: "assistant",
      content: [
        {
          type: "tool",
          name: "execute",
          state: {
            status: "completed",
            content: [{ type: "text", text: "1 passed, exit 0" }]
          }
        }
      ]
    }
  ]
  const run = () =>
    handleSuccessfulTurn({
      sessionID: "source",
      source: { agent: "build" },
      questionGuard: { check: async () => null },
      emptyResponseGuard: { check: async () => null },
      settle: () => brief.settle("source", true)
    })

  await run()
  await run()

  assert.equal(f.compacted.length, settled.compacted)
  assert.equal(f.prompts.length, settled.prompts)
  assert.equal(f.sessions.size, settled.sessions)
  assert.equal(f.stored.get("brief:source").pending, undefined)
})

test("separate plugin instances deliver one compaction", async (t) => {
  const f = fixture(t)
  const first = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  const second = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")

  const results = await Promise.allSettled([
    first.settle("source", true),
    second.settle("source", true)
  ])

  assert.deepEqual(
    results.map((value) => value.status),
    ["fulfilled", "fulfilled"]
  )
  assert.equal(f.sessions.size, 1)
  assert.equal(f.compacted.length, 1)
})

test("planning keeps production edits behind the implementation transition", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  await brief.settle("source", true)
  const plan = f.stored.get(planKey("source"))
  const production = path.join(f.directory, "limit.mjs")
  fs.writeFileSync(production, "export const accepts = value => value <= 10\n")
  const before = (target, tool = "edit") =>
    f.toolHooks["execute.before"]({
      sessionID: "source",
      tool,
      input: { path: target }
    })

  assert.equal(typeof f.toolHooks["execute.before"], "function")
  await assert.rejects(before(production), /planning phase/i)
  await assert.doesNotReject(before(plan.file))
  await f.call("source", "implement")
  await assert.rejects(before(production), /planning phase/i)
  await brief.settle("source", true)
  assert.equal((await readPlan(f.context, "source")).stage, "implementation")
  await assert.doesNotReject(before(plan.file))
  await assert.rejects(before(production), /Choose a Build route/)
  await f.tools
    .get("build_route")
    .execute({ mode: "investigation" }, { sessionID: "source" })
  await assert.doesNotReject(before(production))
})

test("planning blocks native patch writes outside the managed plan", async (t) => {
  const f = fixture(t)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  await brief.settle("source", true)
  const plan = f.stored.get(planKey("source"))
  const planTarget = path.relative(f.directory, plan.file)
  const patch = (...headers) =>
    f.toolHooks["execute.before"]({
      sessionID: "source",
      tool: "patch",
      input: {
        patchText: `*** Begin Patch\n${headers.join("\n")}\n*** End Patch\n`
      }
    })
  const update = (target) => `*** Update File: ${target}\n@@\n-old\n+new`
  const write = (target) =>
    f.toolHooks["execute.before"]({
      sessionID: "source",
      tool: "write",
      input: { path: path.join(f.directory, target) }
    })

  await assert.doesNotReject(patch(update(planTarget)))
  await assert.rejects(patch(update("limit.mjs")), /planning phase/i)
  await assert.rejects(
    patch(update(planTarget), update("limit.mjs")),
    /planning phase/i
  )
  await assert.rejects(
    patch(`*** Add File: limit.mjs\n+new`),
    /planning phase/i
  )
  await assert.rejects(patch(`*** Delete File: limit.mjs`), /planning phase/i)
  await assert.rejects(
    patch(`*** Update File: limit.mjs\n*** Move to: moved.mjs`),
    /planning phase/i
  )
  await assert.rejects(write("limit.mjs"), /planning phase/i)

  await f.call("source", "implement")
  await brief.settle("source", true)
  await assert.doesNotReject(patch(update(planTarget)))
  await assert.rejects(patch(update("limit.mjs")), /Choose a Build route/)
})

test("a missing managed plan keeps the open task binding", async (t) => {
  const f = fixture(t)
  await registerContextCache(f.context)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  await brief.settle("source", true)
  f.finish()
  await f.call("source", "implement")
  await brief.settle("source", true)
  const plan = await readPlan(f.context, "source")
  fs.unlinkSync(plan.file)

  const event = { sessionID: "source", system: [] }
  await f.hooks.context(event)

  const guidance = event.system.map((part) => part.text).join("\n")
  assert.match(
    guidance,
    /Do not call brief_transition while implementing this plan/
  )
  assert.ok(guidance.includes(plan.file))
  await assert.rejects(
    f.tools
      .get("context_cache")
      .execute({ action: "complete" }, { sessionID: "source" }),
    /plan file is missing.*\.opencode\/plans/i
  )
  assert.equal(f.stored.get(planKey("source")).file, plan.file)
})

test("a completed brief authorizes a new independent task in the same session", async (t) => {
  const f = fixture(t)
  await registerContextCache(f.context)
  const brief = await registerBrief(
    f.context,
    await registerHandoff(f.context),
    f.policy
  )
  await f.call("source", "plan")
  await brief.settle("source", true)
  f.finish()
  await f.call("source", "implement")
  await brief.settle("source", true)
  const complete = () =>
    f.tools
      .get("context_cache")
      .execute({ action: "complete" }, { sessionID: "source" })
  assert.match((await complete()).content, /Plan marked complete:/)
  fs.unlinkSync(f.stored.get(planKey("source")).file)
  assert.match((await complete()).content, /Plan marked complete:/)

  f.finish()
  await f.call("source", "plan", "New independent task")
  await brief.settle("source", true)

  assert.equal((await readPlan(f.context, "source")).stage, "planning")
  const event = { sessionID: "source", tools: {}, system: [] }
  await f.hooks.context(event)
  const instructions = event.system.map((value) => value.text).join("\n")
  assert.match(instructions, /Planning phase/)
  assert.doesNotMatch(instructions, /Before editing/)
})

test("brief policy validates configured model identifiers and effort", (t) => {
  const f = fixture(t)
  const file = path.join(f.directory, "policy.json")
  fs.writeFileSync(
    file,
    JSON.stringify({
      opencode: {
        enabled: true,
        planner: { providerID: "provider", id: "model" }
      }
    })
  )
  assert.equal(readBriefPolicy("opencode", file).planner.id, "model")
  assert.equal(readBriefPolicy("opencode").enabled, true)
  assert.equal(readBriefPolicy("opencode").planner, undefined)
})

test("A5 a brief and manual Handoff share one transition and ignore foreign or late events", async (t) => {
  const f = fixture(t)
  const handoff = await registerHandoff(f.context)
  const brief = await registerBrief(f.context, handoff, f.policy)
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.context.session.wait = async () => {
    waiting.resolve()
    await release.promise
  }
  let foreign = "not called"
  f.context.session.compact = async (value) => {
    f.compacted.push(value)
    const admitted = { id: "compaction-1" }
    setImmediate(async () => {
      foreign = compactionStarted({
        sessionID: value.sessionID,
        inputID: "foreign-compaction",
        reason: "manual"
      })
      compactionStarted({
        sessionID: value.sessionID,
        inputID: admitted.id,
        reason: "manual"
      })
      await f.hooks.compaction?.({
        sessionID: value.sessionID,
        messages: [],
        system: []
      })
      compactionEnded({ sessionID: value.sessionID, reason: "manual" })
      finishCompaction(value.sessionID)
    })
    return admitted
  }

  const manual = handoff({ sessionID: "source" })
  await waiting.promise
  await f.call("source", "plan")
  const automatic = brief.settle("source", true)
  release.resolve()
  await Promise.all([manual, automatic])

  assert.equal(foreign, null)
  assert.equal(f.compacted.length, 1)
  assert.equal(f.prompts.length, 1)
  assert.equal((await readPlan(f.context, "source")).stage, "planning")
  assert.equal(f.stored.get("brief:source").pending, undefined)

  const state = structuredClone(f.stored.get("brief:source"))
  const prompts = f.prompts.length
  compactionEnded({ sessionID: "source", reason: "manual" })
  compactionEnded({ sessionID: "other", reason: "manual" })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(f.stored.get("brief:source"), state)
  assert.equal(f.prompts.length, prompts)
})

test("A8 interruption cancels the pending continuation and later instructions still work", async (t) => {
  const f = fixture(t)
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Cancelled continuation",
    stage: "implementation"
  })
  const handoff = await registerHandoff(f.context, undefined, { waitMs: 5000 })
  const started = Promise.withResolvers()
  f.context.session.compact = async (value) => {
    f.compacted.push(value)
    setImmediate(() => {
      compactionStarted({
        sessionID: value.sessionID,
        inputID: "compaction-1",
        reason: "manual"
      })
      started.resolve()
    })
    return { id: "compaction-1" }
  }

  const interrupted = handoff({ sessionID: "source", prompt: { text: "" } })
  await started.promise
  cancelCompactions(
    "source",
    "Session was interrupted before compaction finished"
  )
  await assert.rejects(interrupted, /Session was interrupted/)
  assert.equal(f.prompts.length, 0)
  assert.ok(f.stored.get("plan:source"))
  assert.equal(f.stored.get("plan:source").completedAt, undefined)

  f.context.session.compact = async (value) => {
    f.compacted.push(value)
    const admitted = { id: "compaction-2" }
    setImmediate(async () => {
      compactionStarted({
        sessionID: value.sessionID,
        inputID: admitted.id,
        reason: "manual"
      })
      await f.hooks.compaction?.({
        sessionID: value.sessionID,
        messages: [],
        system: []
      })
      compactionEnded({ sessionID: value.sessionID, reason: "manual" })
      finishCompaction(value.sessionID)
    })
    return admitted
  }
  await handoff({ sessionID: "source", prompt: { text: "" } })
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0].text, /^Task plan: /)
  assert.doesNotMatch(f.prompts[0].text, /interrupted/)
})

test("A9 a plan changed during compaction is not resumed and no neighbour receives a message", async (t) => {
  const f = fixture(t)
  f.sessions.set("other", {
    location: { directory: f.directory },
    model: f.original,
    agent: "build"
  })
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Generation one",
    stage: "implementation"
  })
  const handoff = await registerHandoff(f.context, undefined, { waitMs: 5000 })
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.context.session.compact = async (value) => {
    f.compacted.push(value)
    setImmediate(async () => {
      compactionStarted({
        sessionID: value.sessionID,
        inputID: "compaction-1",
        reason: "manual"
      })
      started.resolve()
      await release.promise
      compactionEnded({ sessionID: value.sessionID, reason: "manual" })
      finishCompaction(value.sessionID)
    })
    return { id: "compaction-1" }
  }

  const run = handoff({ sessionID: "source", prompt: { text: "" } })
  await started.promise
  await updatePlan(f.context, {
    sessionID: "source",
    remaining: "## Оставшиеся шаги\n\n### 1. New generation\n"
  })
  release.resolve()

  assert.equal(await run, false)
  assert.equal(f.prompts.length, 0)
  assert.equal(
    f.prompts.filter((prompt) => prompt.sessionID === "other").length,
    0
  )
})
