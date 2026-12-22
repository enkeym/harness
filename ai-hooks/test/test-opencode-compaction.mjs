import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import path from "node:path"
import { completePlan, createPlan, planKey, recordSteering, steeringKey, verificationKey, verificationReference } from "../../opencode/plan-store.mjs"
import { registerContextCache } from "../../opencode/evidence-cache.mjs"
import { registerBrief } from "../../opencode/brief.mjs"
import { registerHandoff } from "../../opencode/handoff.mjs"
import { clearTaskCheckpoint, compactionContinuation, taskCheckpoint } from "../../opencode/task-checkpoint.mjs"
import { cachePolicy } from "../../opencode/cache-policy.mjs"
import { sandbox } from "./opencode-support.mjs"

function checkpointFixture(t) {
  const directory = sandbox(t)
  const stored = new Map()
  const prompts = []
  const tools = new Map()
  const hooks = new Map()
  const file = path.join(directory, "fixture.mjs")
  fs.writeFileSync(file, "first\nsecond\nthird\n")
  const context = {
    location: { directory },
    storage: {
      get: async (key) => stored.get(key),
      set: async (key, value) => stored.set(key, structuredClone(value)),
      remove: async (key) => stored.delete(key)
    },
    rpc: { register: async () => ({ events: { emit: async () => {} } }) },
    command: { transform: async () => {} },
    session: {
      hook: async (name, callback) => {
        hooks.set(name, callback)
      },
      context: async () => [
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              name: "execute",
              state: {
                status: "completed",
                content: [
                  {
                    type: "text",
                    text: `file: fixture.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n1\tfirst\n2\tsecond\n3\tthird`
                  }
                ]
              }
            }
          ]
        }
      ],
      prompt: async (value) => {
        prompts.push(value)
      },
      wait: async () => {},
      get: async () => ({
        location: { directory },
        model: { providerID: "fixture", id: "model" }
      })
    },
    tool: {
      transform: async (edit) =>
        edit({ add: (value) => tools.set(value.name, value) }),
      hook: async () => {}
    }
  }
  const plan = async (
    rows,
    { stage = "implementation", complete = false } = {}
  ) => {
    const value = await createPlan(context, {
      sessionID: "source",
      directory,
      objective: "Checkpoint fixture",
      stage
    })
    fs.appendFileSync(value.file, `\n## Checks\n\n${rows.join("\n")}\n`)
    if (complete) {
      await import("../../opencode/plan-store.mjs").then(({ completePlan }) =>
        completePlan(context, "source")
      )
    }
    return value
  }
  const cache = async () => {
    const memory = await registerContextCache(context)
    return memory.prepare("source", await context.session.context())
  }
  return {
    context,
    directory,
    stored,
    prompts,
    tools,
    hooks,
    plan,
    cache,
    file
  }
}

test("brief transitions keep a small session uncompacted across both stages", async (t) => {
  const f = checkpointFixture(t)
  const handoff = await registerHandoff(f.context)
  const brief = await registerBrief(f.context, handoff, { enabled: true })
  let compactions = 0
  f.context.session.compact = async () => {
    compactions++
    throw new Error("brief must not compact")
  }
  const transition = (stage, handoffText) =>
    f.tools.get("brief_transition").execute(
      { stage, handoff: handoffText },
      { sessionID: "source" }
    )

  await transition("plan", "Small-context brief")
  assert.equal(await brief.settle("source", true), true)
  const plan = f.stored.get(planKey("source"))
  assert.equal(plan.stage, "planning")

  await transition("implement", path.relative(f.directory, plan.file))
  assert.equal(await brief.settle("source", true), true)

  assert.equal(f.stored.get(planKey("source")).stage, "implementation")
  assert.equal(compactions, 0)
  assert.equal(f.prompts.length, 2)
  assert.ok(f.prompts.every(
    (prompt) => prompt.sessionID === "source" && prompt.delivery === "steer"
  ))
})

test("A1 auto compaction keeps one plan and cache reference", async (t) => {
  const f = checkpointFixture(t)
  await f.plan(["- [x] OLD-STAGE-SHOULD-NOT-REPEAT", "- [ ] NEW-RESULT-OPEN"])
  const reference = await f.cache()
  const noisy = `${reference}\nOld summary: OLD-STAGE-SHOULD-NOT-REPEAT\nlog: 120 earlier lines`
  const checkpoint = await taskCheckpoint(f.context, "source", noisy)
  const repeated = await taskCheckpoint(f.context, "source", noisy)

  assert.ok(checkpoint)
  assert.match(checkpoint.summary, /Task plan: \.opencode\/plans\//)
  assert.match(
    checkpoint.summary,
    /Cached context: \.opencode\/context-cache\//
  )
  assert.match(checkpoint.summary, /Cached ranges: fixture\.mjs:1-3/)
  assert.match(checkpoint.summary, /Use context_cache_restore or context_cache\(action=restore\)/)
  assert.equal((checkpoint.summary.match(/Task plan:/g) ?? []).length, 1)
  assert.equal((checkpoint.summary.match(/Cached context:/g) ?? []).length, 1)
  assert.match(checkpoint.summary, /continue the first unfinished step/)
  assert.doesNotMatch(checkpoint.summary, /OLD-STAGE-SHOULD-NOT-REPEAT/)
  assert.doesNotMatch(checkpoint.summary, /Old summary|earlier lines/)
  assert.doesNotMatch(checkpoint.summary, /Fixture step completed|## Objective/)
  assert.ok(checkpoint.summary.length <= cachePolicy.taskCheckpointChars)
  assert.equal(repeated.summary, checkpoint.summary)
})

test("auto compaction keeps the current user request and drops completed steering", async (t) => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- Push the verified change."])
  const old = "Extract the predicate."
  const current = "Push the verified change."
  await recordSteering(f.context, "source", old, plan.id)
  const history = [{ type: "user", text: old, time: { created: 1 } }]
  f.context.session.context = async () => history

  assert.equal((await taskCheckpoint(f.context, "source")).instruction, old)

  history.push({ type: "idle", outcome: "succeeded", time: { created: 2 } })
  assert.equal((await taskCheckpoint(f.context, "source")).instruction, "")

  history.push({ type: "user", text: current, time: { created: 3 } })
  assert.equal((await taskCheckpoint(f.context, "source")).instruction, current)
  assert.equal((await taskCheckpoint(f.context, "source")).instruction, current)
})

test("auto compaction uses the live session directory and preserves long steering", async (t) => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- Verify the result."])
  const moved = sandbox(t)
  f.context.session.get = async () => ({ location: { directory: moved } })
  const text = "New requirement. "
    .repeat(cachePolicy.taskCheckpointChars)
    .trimEnd()
  f.context.session.context = async () => [{ type: "user", text }]

  const checkpoint = await taskCheckpoint(f.context, "source")
  assert.ok(checkpoint.summary.startsWith(`Task plan: ${plan.file}\n`))
  assert.equal(checkpoint.instruction, text)
})

test("compaction summary drops completed plan context and stays bounded", async (t) => {
  const closed = checkpointFixture(t)
  await closed.plan(["- Finished work."])
  await completePlan(closed.context, "source")
  closed.context.session.context = async () => [
    { type: "user", text: "Old request." },
    { type: "compaction", status: "completed", summary: "## Completed\nOLD-FINISHED-WORK\n## Active\nOLD-NEXT" },
    { type: "user", text: "Next request." }
  ]
  const closedSummary = await compactionContinuation(
    closed.context,
    "source",
    [
      "Cached context: .opencode/context-cache/aa.json",
      "Task plan: .opencode/plans/old.md",
      "Cached ranges: fixture.mjs:1-3",
      "Verification evidence: stale receipt"
    ].join("\n")
  )
  assert.match(closedSummary, /Previous plan is complete\. Continue only the current user request\./)
  assert.match(closedSummary, /New user instruction: Next request\./)
  assert.doesNotMatch(
    closedSummary,
    /Task plan:|Cached context:|Cached ranges:|Verification evidence:|OLD-FINISHED-WORK|OLD-NEXT|## Completed|Next Move/
  )
  assert.ok(closedSummary.length <= cachePolicy.taskCheckpointChars)
  assert.equal(await compactionContinuation(closed.context, "source", ""), closedSummary)

  const open = checkpointFixture(t)
  const reference = await open.cache()
  const history = [{ type: "user", text: "Open request." }]
  open.context.session.context = async () => history
  assert.equal(
    await compactionContinuation(
      open.context,
      "source",
      `${reference}\nOld summary: OLD-COMPLETED-STATE`,
      history
    ),
    null
  )

  const longInstruction = "x".repeat(cachePolicy.taskCheckpointChars * 2)
  const bounded = await compactionContinuation(
    closed.context,
    "source",
    "",
    [{ type: "user", text: longInstruction }]
  )
  assert.ok(bounded.length <= cachePolicy.taskCheckpointChars)
  assert.match(bounded, /New user instruction: x+/)
})

test("plan completion clears completed steering and hides completed verification reference", async (t) => {
  const mixed = checkpointFixture(t)
  const mixedPlan = await mixed.plan(["- Completed."])
  mixed.stored.set(verificationKey("source"), {
    version: 1,
    root: await fs.promises.realpath(mixed.directory),
    receipts: {
      plan: { planID: mixedPlan.id, origin: "plan", outcome: "passed" },
      ordinary: { planID: null, origin: "ordinary", outcome: "passed" }
    }
  })
  await recordSteering(mixed.context, "source", "completed instruction", mixedPlan.id)
  await completePlan(mixed.context, "source")
  assert.deepEqual(
    Object.keys(mixed.stored.get(verificationKey("source")).receipts).sort(),
    ["ordinary", "plan"]
  )
  assert.equal(mixed.stored.has(steeringKey("source")), false)
  assert.match(await verificationReference(mixed.context, "source"), /Verification evidence:/)

  const onlyPlan = checkpointFixture(t)
  const plan = await onlyPlan.plan(["- Completed."])
  onlyPlan.stored.set(verificationKey("source"), {
    version: 1,
    root: await fs.promises.realpath(onlyPlan.directory),
    receipts: { plan: { planID: plan.id, origin: "plan", outcome: "passed" } }
  })
  await completePlan(onlyPlan.context, "source")
  assert.ok(onlyPlan.stored.get(verificationKey("source")).receipts.plan)
  assert.equal(await verificationReference(onlyPlan.context, "source"), "")
})

test("brief restores only the active plan from its own completed compaction", async (t) => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- ONLY_THE_BOUND_CHECKPOINT"])
  const { summary } = await taskCheckpoint(f.context, "source")
  const completed = { type: "compaction", status: "completed", summary }
  const history = []
  let authorizationChecks = 0
  f.context.permission = { assert: async () => { authorizationChecks++ } }
  f.context.session.context = async () => history
  await registerBrief(f.context, {}, { enabled: true })
  const project = async (sessionID = "source") => {
    const event = {
      sessionID, agent: "build", system: [],
      messages: [
        { role: "user", content: [{ type: "text", text: summary }] },
        { role: "user", content: [{ type: "text", text: "Resume the active plan." }] }
      ]
    }
    await f.hooks.get("context")(event)
    return JSON.stringify(event)
  }

  assert.doesNotMatch(await project(), /ONLY_THE_BOUND_CHECKPOINT/)
  history.push(completed)
  assert.match(await project(), /ONLY_THE_BOUND_CHECKPOINT/)
  assert.equal(authorizationChecks, 1)

  history.push({ type: "compaction", status: "failed" })
  assert.doesNotMatch(await project(), /ONLY_THE_BOUND_CHECKPOINT/)
  history.pop()
  await createPlan(f.context, {
    sessionID: "other", directory: f.directory, objective: "Another session", stage: "implementation"
  })
  assert.doesNotMatch(await project("other"), /ONLY_THE_BOUND_CHECKPOINT/)
  f.context.session.get = async () => ({ location: { directory: "/moved" } })
  assert.doesNotMatch(await project(), /ONLY_THE_BOUND_CHECKPOINT/)
  f.context.session.get = async () => ({ location: { directory: f.directory, workspaceID: "workspace" } })
  assert.doesNotMatch(await project(), /ONLY_THE_BOUND_CHECKPOINT/)
  f.context.session.get = async () => ({ location: { directory: f.directory }, subpath: "other" })
  assert.doesNotMatch(await project(), /ONLY_THE_BOUND_CHECKPOINT/)
  f.context.session.get = async () => ({ location: { directory: f.directory } })

  let reused = {
    sessionID: "source", agent: "build", system: [],
    messages: [
      { role: "user", content: [{ type: "text", text: summary }] },
      { role: "user", content: [{ type: "text", text: "Resume the active plan." }] }
    ]
  }
  await f.hooks.get("context")(reused)
  assert.match(JSON.stringify(reused.messages), /ONLY_THE_BOUND_CHECKPOINT/)
  reused = structuredClone(reused)
  await completePlan(f.context, "source", { cancelled: true })
  await f.hooks.get("context")(reused)
  assert.deepEqual(reused.messages[0].content, [{ type: "text", text: summary }])
  assert.deepEqual(reused.messages[1].content, [{ type: "text", text: "Resume the active plan." }])
  assert.doesNotMatch(await project(), /ONLY_THE_BOUND_CHECKPOINT/)
  const next = await f.plan(["- A_NEW_CHECKPOINT"], { stage: "planning" })
  assert.notEqual(next.id, plan.id)
  assert.doesNotMatch(await project(), /ONLY_THE_BOUND_CHECKPOINT|A_NEW_CHECKPOINT|Implementation is authorized/)
  fs.unlinkSync(next.file)
  assert.match(await project(), /Managed plan file is missing/)
  assert.equal(authorizationChecks, 2)
})


test("oversized plan without Continuation projects bounded checkpoint and remaining steps", async t => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- [ ] KEEP_OUT_OF_EXCERPT"])
  fs.appendFileSync(
    plan.file,
    `\n## Оставшиеся шаги\n\n- NEXT_STEP_FROM_PLAN\n\n## Background\n\n${"OVERSIZED_DETAIL\n".repeat(300)}`
  )
  const { summary } = await taskCheckpoint(f.context, "source")
  f.context.session.context = async () => [{ type: "compaction", status: "completed", summary }]
  f.context.permission = { assert: async () => {} }
  await registerBrief(f.context, {}, { enabled: true })
  const event = {
    sessionID: "source", agent: "build", system: [],
    messages: [
      { role: "user", content: [{ type: "text", text: summary }] },
      { role: "user", content: [{ type: "text", text: "Continue with the larger plan." }] }
    ]
  }
  await f.hooks.get("context")(event)
  const text = JSON.stringify(event.messages)
  assert.match(text, /Current bound plan \(verified/)
  assert.match(text, /NEXT_STEP_FROM_PLAN/)
  assert.doesNotMatch(text, /OVERSIZED_DETAIL|Read the relevant section of the plan/)
})

test("clearing projections removes managed stale plan blocks without an adjacent marker", () => {
  const messages = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "Current bound plan (verified for this request; follow newer user instructions):\n\nSTALE_PLAN\n\nEnd current bound plan."
        },
        { type: "text", text: "Current user request" },
        { type: "text", text: "Keep this text" }
      ]
    }
  ]
  clearTaskCheckpoint(messages)
  assert.deepEqual(messages[0].content.map(part => part.text), [
    "Current user request",
    "Keep this text"
  ])
})

const projectionCount = messages =>
  (JSON.stringify(messages).match(/Current bound plan/g) ?? []).length
const roleSequence = messages => messages.map(message => message.role)
const isGuidance = message =>
  message.role === "user" &&
  message.content?.length === 1 &&
  message.content[0].type === "text" &&
  message.content[0].text.startsWith("Harness plan: ")

test("compaction checkpoint projects before the new instruction in an existing user and appends current guidance", async t => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- INITIAL_PLAN_TEXT"])
  const { summary } = await taskCheckpoint(f.context, "source")
  f.context.session.context = async () => [{ type: "compaction", status: "completed", summary }]
  f.context.permission = { assert: async () => {} }
  await registerBrief(f.context, {}, { enabled: true })
  const instruction = { type: "text", text: "New instruction: keep this request." }
  const history = [
    { role: "user", content: [{ type: "text", text: summary }] },
    { role: "assistant", content: [{ type: "tool-call", id: "one", name: "execute", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", id: "one", name: "execute", result: { type: "text", value: "first" } }] },
    { role: "user", content: [instruction] }
  ]
  const projectEvent = f.hooks.get("context")
  const first = { sessionID: "source", agent: "build", system: [], messages: structuredClone(history) }
  await projectEvent(first)

  assert.equal(first.messages.length, history.length + 1)
  assert.deepEqual(roleSequence(first.messages), [...roleSequence(history), "user"])
  assert.deepEqual(first.messages.slice(0, history.length - 1), history.slice(0, history.length - 1))
  assert.equal(projectionCount(first.messages), 1)
  assert.equal(first.messages[history.length - 1].content.length, 2)
  assert.match(first.messages[history.length - 1].content[0].text, /^Current bound plan/)
  assert.deepEqual(first.messages[history.length - 1].content[1], instruction)
  assert.ok(isGuidance(first.messages.at(-1)))
  assert.match(first.messages.at(-1).content[0].text, /^Harness plan: Implementation is authorized\./)
  const repeated = structuredClone(first)
  await projectEvent(repeated)
  assert.deepEqual(repeated.messages, first.messages)

  fs.writeFileSync(plan.file, fs.readFileSync(plan.file, "utf8").replaceAll("INITIAL_PLAN_TEXT", "REVISED_PLAN_TEXT"))
  const revised = { sessionID: "source", agent: "build", system: [], messages: structuredClone(history) }
  await projectEvent(revised)
  const revisedText = JSON.stringify(revised.messages)
  assert.match(revisedText, /REVISED_PLAN_TEXT/)
  assert.doesNotMatch(revisedText, /INITIAL_PLAN_TEXT/)
  assert.equal(projectionCount(revised.messages), 1)
  assert.deepEqual(roleSequence(revised.messages), [...roleSequence(history), "user"])
  assert.deepEqual(revised.messages.slice(0, history.length - 1), history.slice(0, history.length - 1))
  assert.deepEqual(revised.messages[history.length - 1].content[1], instruction)
  assert.ok(isGuidance(revised.messages.at(-1)))
  const before = JSON.stringify(first.messages)
  const after = JSON.stringify(revised.messages)
  let common = 0
  while (common < before.length && before[common] === after[common]) common++
  assert.ok(common > JSON.stringify(history.slice(0, -1)).length - 2)
})

test("compaction checkpoint avoids reprojecting into an earlier user before a long tool tail", async t => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- TAIL_PLAN_A"])
  const { summary } = await taskCheckpoint(f.context, "source")
  let historyReads = 0
  f.context.session.context = async () => {
    historyReads++
    return [{ type: "compaction", status: "completed", summary }]
  }
  let permissionChecks = 0
  f.context.permission = { assert: async () => { permissionChecks++ } }
  await registerBrief(f.context, {}, { enabled: true })
  const instruction = { type: "text", text: "Keep the latest instruction." }
  const tail = Array.from({ length: 8 }, (_, index) => [
    { role: "assistant", content: [{ type: "tool-call", id: `call-${index}`, name: "execute", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", id: `call-${index}`, name: "execute", result: { type: "text", value: `tail ${index}` } }] }
  ]).flat()
  const history = [
    { role: "user", content: [{ type: "text", text: summary }] },
    { role: "user", content: [instruction] },
    ...tail
  ]
  const projectEvent = f.hooks.get("context")
  const first = { sessionID: "source", agent: "build", system: [], messages: structuredClone(history) }
  await projectEvent(first)

  assert.deepEqual(first.messages.slice(0, history.length), history)
  assert.equal(first.messages.length, history.length + 1)
  assert.ok(isGuidance(first.messages.at(-1)))
  assert.equal(projectionCount(first.messages), 0)
  assert.deepEqual(roleSequence(first.messages), [...roleSequence(history), "user"])
  assert.equal(historyReads, 0)
  assert.equal(permissionChecks, 0)

  fs.writeFileSync(plan.file, fs.readFileSync(plan.file, "utf8").replaceAll("TAIL_PLAN_A", "TAIL_PLAN_B"))
  const revised = { sessionID: "source", agent: "build", system: [], messages: structuredClone(history) }
  await projectEvent(revised)
  assert.deepEqual(revised.messages.slice(0, history.length), history)
  assert.equal(revised.messages.length, history.length + 1)
  assert.ok(isGuidance(revised.messages.at(-1)))
  assert.equal(projectionCount(revised.messages), 0)
  assert.deepEqual(revised.system, first.system)
  assert.equal(historyReads, 0)
  assert.equal(permissionChecks, 0)

  const nextHistory = [
    ...structuredClone(history),
    { role: "user", content: [{ type: "text", text: "New instruction after the tail." }] }
  ]
  const next = { sessionID: "source", agent: "build", system: [], messages: structuredClone(nextHistory) }
  await projectEvent(next)
  assert.equal(next.messages.length, nextHistory.length + 1)
  assert.deepEqual(roleSequence(next.messages), [...roleSequence(nextHistory), "user"])
  assert.deepEqual(next.messages.slice(0, nextHistory.length - 1), history)
  assert.equal(projectionCount(next.messages), 1)
  assert.match(JSON.stringify(next.messages[nextHistory.length - 1]), /TAIL_PLAN_B/)
  assert.deepEqual(next.system, revised.system)
  assert.deepEqual(next.messages[nextHistory.length - 1].content.slice(1), nextHistory.at(-1).content)
  assert.ok(isGuidance(next.messages.at(-1)))

  const repeated = { sessionID: "source", agent: "build", system: [], messages: structuredClone(next.messages) }
  await projectEvent(repeated)
  assert.deepEqual(repeated.messages, next.messages)
  assert.deepEqual(repeated.system, next.system)

  const cleared = structuredClone(next.messages)
  clearTaskCheckpoint(cleared)
  assert.deepEqual(cleared.slice(0, nextHistory.length), nextHistory)
  assert.ok(isGuidance(cleared.at(-1)))
  assert.equal(projectionCount(cleared), 0)
})

test("compaction checkpoint keeps system stable across the limit and changes outside the excerpt", async t => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- [ ] SMALL_STEP"])
  const { summary } = await taskCheckpoint(f.context, "source")
  f.context.session.context = async () => [{ type: "compaction", status: "completed", summary }]
  f.context.permission = { assert: async () => {} }
  await registerBrief(f.context, {}, { enabled: true })
  const history = [
    { role: "user", content: [{ type: "text", text: summary }] },
    { role: "user", content: [{ type: "text", text: "Continue within budget." }] }
  ]
  const projectEvent = f.hooks.get("context")
  const beforeLimit = { sessionID: "source", agent: "build", system: [], messages: structuredClone(history) }
  await projectEvent(beforeLimit)
  assert.equal(projectionCount(beforeLimit.messages), 1)
  assert.doesNotMatch(JSON.stringify(beforeLimit.messages), /NEXT_FROM_EXCERPT/)

  fs.appendFileSync(
    plan.file,
    `\n## Оставшиеся шаги\n\n- NEXT_FROM_EXCERPT\n\n## Background\n\n${"OUTSIDE_DETAIL\n".repeat(300)}`
  )
  const afterLimit = { sessionID: "source", agent: "build", system: [], messages: structuredClone(history) }
  await projectEvent(afterLimit)
  assert.equal(afterLimit.messages.length, history.length + 1)
  assert.deepEqual(roleSequence(afterLimit.messages), [...roleSequence(history), "user"])
  assert.deepEqual(afterLimit.messages.slice(0, history.length - 1), history.slice(0, history.length - 1))
  assert.ok(isGuidance(afterLimit.messages.at(-1)))
  assert.deepEqual(afterLimit.system, beforeLimit.system)
  assert.equal(projectionCount(afterLimit.messages), 1)
  assert.match(JSON.stringify(afterLimit.messages), /NEXT_FROM_EXCERPT/)
  assert.doesNotMatch(JSON.stringify(afterLimit.messages), /OUTSIDE_DETAIL/)

  const text = fs.readFileSync(plan.file, "utf8").replaceAll("OUTSIDE_DETAIL", "OUTSIDE_REVISED")
  fs.writeFileSync(plan.file, text)
  const outsideEdit = { sessionID: "source", agent: "build", system: [], messages: structuredClone(history) }
  await projectEvent(outsideEdit)
  assert.deepEqual(outsideEdit.messages, afterLimit.messages)
  assert.deepEqual(outsideEdit.system, afterLimit.system)
})

test("compaction checkpoint stays out of context in planning and projects only in implementation", async t => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- PHASE_STEP"])
  const { summary } = await taskCheckpoint(f.context, "source")
  f.context.session.context = async () => [{ type: "compaction", status: "completed", summary }]
  f.context.permission = { assert: async () => {} }
  await registerBrief(f.context, {}, { enabled: true })
  const history = [
    { role: "user", content: [{ type: "text", text: summary }] },
    { role: "user", content: [{ type: "text", text: "Proceed according to the bound stage." }] }
  ]
  const projectEvent = f.hooks.get("context")
  const implementation = { sessionID: "source", agent: "build", system: [], messages: structuredClone(history) }
  await projectEvent(implementation)
  assert.equal(projectionCount(implementation.messages), 1)
  assert.deepEqual(roleSequence(implementation.messages), [...roleSequence(history), "user"])
  assert.deepEqual(implementation.system, [])
  assert.match(implementation.messages.at(-1).content[0].text, /^Harness plan: Implementation is authorized/)

  f.stored.set(planKey("source"), { ...f.stored.get(planKey("source")), stage: "planning" })
  const planning = { sessionID: "source", agent: "build", system: [], messages: structuredClone(history) }
  await projectEvent(planning)
  assert.equal(projectionCount(planning.messages), 0)
  assert.deepEqual(planning.messages.slice(0, history.length), history)
  assert.equal(planning.messages.length, history.length + 1)
  assert.ok(isGuidance(planning.messages.at(-1)))
  assert.deepEqual(roleSequence(planning.messages), [...roleSequence(history), "user"])
  assert.deepEqual(planning.system, [])
  assert.match(planning.messages.at(-1).content[0].text, /^Harness plan: Planning phase\./)
})

test("compaction checkpoint leaves summary-only history unchanged without a safe user target", async t => {
  const f = checkpointFixture(t)
  await f.plan(["- UNSAFE_TARGET_STEP"])
  const { summary } = await taskCheckpoint(f.context, "source")
  let historyReads = 0
  f.context.session.context = async () => {
    historyReads++
    return [{ type: "compaction", status: "completed", summary }]
  }
  let permissionChecks = 0
  f.context.permission = { assert: async () => { permissionChecks++ } }
  await registerBrief(f.context, {}, { enabled: true })
  const messages = [{ role: "user", content: [{ type: "text", text: summary }] }]
  const event = { sessionID: "source", agent: "build", system: [], messages: structuredClone(messages) }
  await f.hooks.get("context")(event)

  assert.deepEqual(event.messages.slice(0, messages.length), messages)
  assert.equal(projectionCount(event.messages), 0)
  assert.equal(event.messages.length, 2)
  assert.ok(isGuidance(event.messages.at(-1)))
  assert.equal(historyReads, 0)
  assert.equal(permissionChecks, 0)
  assert.deepEqual(event.system, [])
  assert.match(event.messages.at(-1).content[0].text, /current bound plan when it is shown in this request/)
})

test("reprojecting a checkpoint replaces its own old block and rechecks authorization", async t => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- ONLY_OLD_PLAN"])
  const { summary } = await taskCheckpoint(f.context, "source")
  f.context.session.context = async () => [{ type: "compaction", status: "completed", summary }]
  f.context.permission = { assert: async () => {} }
  await registerBrief(f.context, {}, { enabled: true })
  const project = f.hooks.get("context")
  let event = { sessionID: "source", agent: "build", system: [], messages: [
    { role: "user", content: [{ type: "text", text: summary }] },
    { role: "user", content: [{ type: "text", text: "Continue the old plan." }] }
  ] }
  await project(event)
  assert.match(JSON.stringify(event.messages), /ONLY_OLD_PLAN/)
  event = { sessionID: "source", agent: "build", system: [], messages: structuredClone(event.messages) }
  fs.writeFileSync(plan.file, fs.readFileSync(plan.file, "utf8").replaceAll("ONLY_OLD_PLAN", "ONLY_NEW_PLAN"))
  await project(event)
  const text = JSON.stringify(event.messages)
  assert.match(text, /ONLY_NEW_PLAN/)
  assert.doesNotMatch(text, /ONLY_OLD_PLAN/)
  assert.equal((text.match(/Current bound plan/g) ?? []).length, 1)
  const allowedSystem = structuredClone(event.system)
  f.context.permission.assert = async () => { throw new Error("Denied") }
  event = { sessionID: "source", agent: "build", system: [], messages: structuredClone(event.messages) }
  await project(event)
  assert.deepEqual(event.messages.slice(0, 2), [
    { role: "user", content: [{ type: "text", text: summary }] },
    { role: "user", content: [{ type: "text", text: "Continue the old plan." }] }
  ])
  assert.equal(event.messages.length, 3)
  assert.ok(isGuidance(event.messages.at(-1)))
  assert.deepEqual(event.system, allowedSystem)
  assert.doesNotMatch(JSON.stringify(event.messages), /ONLY_NEW_PLAN|Current bound plan/)
})

test("two sequential compactions keep the open plan, items, verified state, next step and changed instruction", async (t) => {
  const f = checkpointFixture(t)
  const plan = await f.plan(["- [x] VERIFIED_ITEM", "- [ ] OPEN_ITEM"])
  fs.appendFileSync(
    plan.file,
    "\n## Оставшиеся шаги\n\n### 1. NEXT_STEP_FROM_PLAN\n"
  )
  const history = [{ type: "user", text: "OLD_REQUEST", time: { created: 1 } }]
  f.context.session.context = async () => history
  f.context.permission = { assert: async () => {} }
  await registerBrief(f.context, {}, { enabled: true })

  const first = await taskCheckpoint(f.context, "source")
  assert.equal(first.instruction, "OLD_REQUEST")
  assert.match(first.summary, /Task plan: \.opencode\/plans\//)
  history.push({ type: "compaction", status: "completed", summary: first.summary })
  history.push({ type: "user", text: "CHANGED_REQUEST", time: { created: 2 } })

  const second = await taskCheckpoint(f.context, "source")
  assert.equal(second.instruction, "CHANGED_REQUEST")
  assert.equal(second.plan.id, plan.id)
  assert.equal(second.plan.completedAt, undefined)
  history.push({ type: "compaction", status: "completed", summary: second.summary })

  const event = {
    sessionID: "source",
    agent: "build",
    system: [],
    messages: [
      { role: "user", content: [{ type: "text", text: second.summary }] },
      { role: "user", content: [{ type: "text", text: "Continue from the second compaction." }] }
    ]
  }
  await f.hooks.get("context")(event)
  const text = JSON.stringify(event.messages)
  assert.equal((text.match(/Current bound plan/g) ?? []).length, 1)
  assert.match(text, /Current bound plan \(verified for this request/)
  assert.match(text, /\[x\] VERIFIED_ITEM/)
  assert.match(text, /\[ \] OPEN_ITEM/)
  assert.match(text, /NEXT_STEP_FROM_PLAN/)
  assert.doesNotMatch(text, /OLD_REQUEST/)
})
