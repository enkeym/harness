import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { registerHandoff } from "../../opencode/handoff.mjs"
import { registerContextCache } from "../../opencode/evidence-cache.mjs"
import { completePlan, createPlan, planIndexKey, planReference, recordSteering, steeringKey } from "../../opencode/plan-store.mjs"
import {
  beginCompaction,
  cancelCompactions,
  compactSession,
  compactionEnded,
  compactionFailed,
  compactionOrderOf,
  compactionStarted,
  compareCompactionOrder,
  finishCompaction,
  interruptCompaction,
  waitForCompaction
} from "../../opencode/session-compaction.mjs"

function fixture(t, { sessionID = "source", stored = new Map() } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-handoff-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  t.after(() => { cancelCompactions(sessionID); finishCompaction(sessionID) })
  const events = []
  const compacted = []
  const prompts = []
  const sessionHooks = new Map()
  let execute
  let compact
  const context = {
    location: { directory },
    command: { transform: async (edit) => edit({ add: (command) => { execute = command.execute } }) },
    rpc: { register: async () => ({ events: { emit: async (name, data) => events.push({ name, data }) } }) },
    storage: {
      get: async (key) => stored.get(key), set: async (key, value) => stored.set(key, value),
      remove: async (key) => stored.delete(key)
    },
    session: {
      wait: async () => {},
      hook: async (name, hook) => { sessionHooks.set(name, hook) },
      context: async ({ sessionID: requested } = {}) => !requested || requested === sessionID ? [{ id: "msg_source", type: "user", content: [{ type: "text", text: "Continue" }] }] : [],
      get: async () => ({ location: { directory }, agent: "build", model: { id: "model", providerID: "fixture" }, title: "Source" }),
      generate: async () => ({ text: "Continue the remaining plan." }),
      prompt: async (value) => { prompts.push(value) },
      switchModel: async () => { assert.fail("Handoff must not switch models") }
    }
  }
  compact = async () => {}
  context.session.compact = async (value) => {
    compacted.push(value)
    await compact(value)
    compactionStarted({ sessionID: value.sessionID, inputID: value.id, reason: "manual" })
    await sessionHooks.get("compaction")?.({ sessionID: value.sessionID, messages: [], system: [] })
    compactionEnded({ sessionID: value.sessionID, reason: "manual" })
    finishCompaction(value.sessionID)
  }
  return {
    context,
    directory,
    stored,
    events,
    compacted,
    prompts,
    sessionHooks,
    setCompact: (value) => { compact = value },
    run: (text = "", requested = sessionID) => execute({ sessionID: requested, prompt: { text } })
  }
}

test("Handoff compacts the same session and reuses the managed plan", async (t) => {
  const f = fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Managed plan: implement step 2; edit source.mjs next",
    stage: "implementation"
  })
  f.context.session.generate = async () => { assert.fail("A managed plan must bypass summary generation") }
  await registerHandoff(f.context)

  await f.run()

  assert.equal(f.compacted.length, 1)
  assert.equal(f.compacted[0].sessionID, "source")
  assert.equal(f.prompts.length, 1)
  assert.equal(f.prompts[0].delivery, "steer")
  assert.match(f.prompts[0].text, /Task plan: \.opencode\/plans\//)
  assert.doesNotMatch(f.prompts[0].text, /implement step 2/i)
  assert.match(fs.readFileSync(plan.file, "utf8"), /implement step 2/i)
  assert.equal(fs.existsSync(path.join(f.directory, ".opencode/HANDOFF.md")), false)
  assert.equal(f.events.at(-1).data.status, "ready")
  assert.equal(f.events.at(-1).data.message, "Контекст очищен; план и кеш сохранены.")
  assert.equal(f.events.at(-1).data.targetID, undefined)
})

test("Handoff refuses a plan under a symlinked plans directory", async (t) => {
  const f = fixture(t)
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-outside-plan-"))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  fs.mkdirSync(path.join(f.directory, ".opencode"))
  fs.writeFileSync(path.join(outside, "sample.md"), "# Test plan\n")
  fs.symlinkSync(outside, path.join(f.directory, ".opencode", "plans"), "dir")
  await registerHandoff(f.context)

  await assert.rejects(f.run(".opencode/plans/sample.md"), /symlink/)
  assert.equal(f.compacted.length, 0)
  assert.equal(fs.readFileSync(path.join(outside, "sample.md"), "utf8"), "# Test plan\n")
})

test("Handoff rejects a bound plan when its plans directory becomes a symlink", async (t) => {
  const f = fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Verify the result",
    stage: "implementation"
  })
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-outside-plan-"))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  const original = fs.readFileSync(plan.file, "utf8")
  const moved = path.join(outside, "plans")
  const plans = path.dirname(plan.file)
  fs.renameSync(plans, moved)
  fs.symlinkSync(moved, plans, "dir")
  await registerHandoff(f.context)

  await assert.rejects(f.run(), /symlink/)
  assert.equal(f.compacted.length, 0)
  assert.equal(fs.readFileSync(path.join(moved, path.basename(plan.file)), "utf8"), original)
})

test("an interrupted waiter leaves the native compaction reserved until its terminal event", async (t) => {
  const f = fixture(t)
  const admission = Promise.withResolvers()
  let requests = 0
  f.context.session.compact = () => ++requests === 1 ? admission.promise : { id: "next" }
  const first = beginCompaction("source")
  const requesting = compactSession(f.context, "source", first)

  compactionStarted({ sessionID: "source", inputID: "first", reason: "manual" })
  interruptCompaction("source")
  assert.equal((await waitForCompaction(first, 100)).status, "failed")
  const duplicate = beginCompaction("source")
  await compactSession(f.context, "source", duplicate)
  assert.equal(duplicate.status, "superseded")
  assert.equal(requests, 1)

  compactionEnded({ sessionID: "source", reason: "manual" })
  admission.resolve({ id: "first" })
  await requesting
  finishCompaction("source")
  const next = beginCompaction("source")
  await compactSession(f.context, "source", next)
  assert.equal(requests, 2)
})

test("an interrupted queued compaction can be retried without a terminal event", async (t) => {
  const f = fixture(t)
  let requests = 0
  f.context.session.compact = async () => ({ id: `manual-${++requests}` })
  const first = beginCompaction("source")
  await compactSession(f.context, "source", first)

  interruptCompaction("source")
  assert.equal((await waitForCompaction(first, 100)).status, "failed")

  const next = beginCompaction("source")
  await compactSession(f.context, "source", next)
  assert.equal(requests, 2)
  assert.equal(next.status, "pending")
})

for (const outcome of ["timeout", "interrupted"]) {
  test(`Handoff retries after native idle with no terminal event following ${outcome}`, async (t) => {
    const f = fixture(t)
    const compact = f.context.session.compact
    let requests = 0
    f.context.session.compact = (options) =>
      ++requests === 1 ? { id: "abandoned" } : compact(options)
    const previous = beginCompaction("source")
    await compactSession(f.context, "source", previous)
    compactionStarted({ sessionID: "source", inputID: "abandoned", reason: "manual" })
    if (outcome === "interrupted") interruptCompaction("source")
    const result = await waitForCompaction(previous, 5)
    assert.equal(result.status, outcome === "interrupted" ? "failed" : "timeout")

    const waiting = Promise.withResolvers()
    const idle = Promise.withResolvers()
    f.context.session.wait = () => {
      waiting.resolve()
      return idle.promise
    }
    await registerHandoff(f.context)
    const retry = f.run()
    await waiting.promise
    assert.equal(requests, 1)
    idle.resolve()
    await retry
    assert.equal(requests, 2)
    assert.equal(f.events.at(-1).data.status, "ready")
  })
}

test("Handoff retries after idle when the previous native start preceded its admission receipt", async (t) => {
  const f = fixture(t)
  const compact = f.context.session.compact
  const admission = Promise.withResolvers()
  f.context.session.compact = () => admission.promise
  const previous = beginCompaction("source")
  const requesting = compactSession(f.context, "source", previous)
  compactionStarted({ sessionID: "source", reason: "manual" })
  assert.equal((await waitForCompaction(previous, 5)).status, "timeout")
  f.context.session.compact = compact
  await registerHandoff(f.context)

  await f.run()
  admission.resolve({ id: "abandoned" })
  await requesting

  assert.equal(previous.status, "expired")
  assert.equal(f.compacted.length, 1)
  assert.equal(f.events.at(-1).data.status, "ready")
})

test("a late end before the retry starts cannot mask its native failure", async (t) => {
  const f = fixture(t)
  let requests = 0
  f.context.session.compact = (options) => {
    if (++requests === 1) return { id: "abandoned" }
    compactionEnded({ sessionID: options.sessionID, reason: "manual", text: "Old summary" })
    compactionStarted({ sessionID: options.sessionID, inputID: "retry", reason: "manual" })
    compactionFailed({
      sessionID: options.sessionID,
      inputID: "retry",
      reason: "manual",
      error: { message: "provider rejected retry" }
    })
    return { id: "retry" }
  }
  const previous = beginCompaction("source")
  await compactSession(f.context, "source", previous)
  compactionStarted({ sessionID: "source", inputID: "abandoned", reason: "manual" })
  assert.equal((await waitForCompaction(previous, 5)).status, "timeout")
  await registerHandoff(f.context)

  await assert.rejects(f.run(), /provider rejected retry/)

  assert.equal(requests, 2)
  assert.deepEqual(f.prompts, [])
})

test("Handoff reuses the managed plan after the session moved to another directory", async (t) => {
  const f = fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Managed plan: keep one source of state after a move",
    stage: "implementation"
  })
  const moved = fs.mkdtempSync(path.join(os.tmpdir(), "harness-handoff-moved-"))
  t.after(() => fs.rmSync(moved, { recursive: true, force: true }))
  f.context.location.directory = moved
  f.context.session.get = async () => ({ location: { directory: moved }, agent: "build", model: { id: "model", providerID: "fixture" }, title: "Source" })
  f.context.session.generate = async () => { assert.fail("A managed plan must bypass summary generation") }
  await registerHandoff(f.context)

  await f.run()

  assert.equal(f.compacted.length, 1)
  assert.equal(f.prompts.length, 1)
  assert.equal(f.prompts[0].delivery, "steer")
  assert.ok(
    f.prompts[0].text.startsWith(`Task plan: ${plan.file}\n`),
    "a moved session gets the absolute plan path instead of a relative one"
  )
  assert.equal(fs.existsSync(path.join(moved, ".opencode", "plans")), false)
  assert.match(fs.readFileSync(plan.file, "utf8"), /keep one source of state/i)
})

test("Handoff caches observed ranges and keeps them bound to the same session", async (t) => {
  const f = fixture(t)
  let run
  fs.writeFileSync(path.join(f.directory, "source.mjs"), "first\nsecond\n")
  const text = `file: source.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n     2\tsecond`
  f.context.tool = { transform: async edit => edit({ add: tool => { run = tool.execute } }) }
  f.context.session.context = async ({ sessionID }) => sessionID === "source"
    ? [{ type: "assistant", content: [{ type: "tool", name: "execute", state: { status: "completed", content: [{ type: "text", text }] } }] }]
    : []
  await registerContextCache(f.context)
  await registerHandoff(f.context)
  let snapshots = 0
  let cacheWrites = 0
  const capture = f.context.session.context
  f.context.session.context = async (args) => { snapshots++; return capture(args) }
  const set = f.context.storage.set
  f.context.storage.set = async (key, value) => {
    if (key.startsWith("context-cache:")) cacheWrites++
    return set(key, value)
  }

  await f.run()

  assert.equal(f.compacted.length, 1)
  assert.equal(snapshots, 1, "one compaction takes one session snapshot")
  assert.equal(cacheWrites, 1, "one compaction writes one cache binding")
  assert.equal(
    fs.readdirSync(path.join(f.directory, ".opencode/context-cache")).length,
    1,
    "one compaction writes one cache entry"
  )
  const restored = await run({ action: "restore", sources: [{ file: "source.mjs", lines: "2" }] }, { sessionID: "source" })
  assert.match(restored.content, /2\tsecond/)
  const foreign = await run({ action: "restore" }, { sessionID: "other" })
  assert.match(foreign.content, /No saved context cache/i)
})

test("Handoff compacts a session without creating or resuming a plan", async (t) => {
  const f = fixture(t)
  let generated = 0
  f.context.session.generate = async () => {
    generated++
    return { text: "Continue the remaining plan" }
  }
  await registerHandoff(f.context)

  await f.run()

  assert.equal(f.compacted.length, 1)
  assert.equal(generated, 0)
  assert.equal(f.prompts.length, 0)
  assert.equal(fs.existsSync(path.join(f.directory, ".opencode/plans")), false)
  assert.equal(fs.existsSync(path.join(f.directory, ".opencode/HANDOFF.md")), false)
})

test("two sequential manual compactions without a plan stay independent on one session", async (t) => {
  const f = fixture(t)
  const history = [{ type: "user", text: "First task" }]
  f.context.session.context = async () => history
  await registerHandoff(f.context)

  await f.run()
  history.splice(0, history.length, { type: "user", text: "Second task" })
  await f.run()

  assert.equal(f.compacted.length, 2)
  assert.equal(f.compacted[0].sessionID, "source")
  assert.equal(f.compacted[1].sessionID, "source")
  assert.equal(f.prompts.length, 0)
  assert.equal(f.stored.get("plan:source"), undefined)
  assert.equal(fs.existsSync(path.join(f.directory, ".opencode/plans")), false)
  assert.equal(f.events.at(-1).data.status, "ready")
})

test("two sequential manual handoffs keep the active plan and its checkpoint items", async (t) => {
  const f = fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Keep the active handoff plan",
    stage: "implementation"
  })
  fs.appendFileSync(
    plan.file,
    "\n## Checkpoint\n\n- [x] VERIFIED_HANDOFF\n- [ ] OPEN_HANDOFF\n\n## Оставшиеся шаги\n\n### 1. NEXT_HANDOFF\n"
  )
  await registerHandoff(f.context)

  await f.run()
  assert.equal(f.compacted.length, 1)
  assert.equal(f.prompts.length, 1)
  assert.equal(f.stored.get("plan:source").id, plan.id)
  assert.equal(f.stored.get("plan:source").completedAt, undefined)

  await f.run()
  assert.equal(f.compacted.length, 2)
  assert.equal(f.prompts.length, 2)
  assert.equal(f.stored.get("plan:source").id, plan.id)
  assert.equal(f.stored.get("plan:source").completedAt, undefined)
  const text = fs.readFileSync(plan.file, "utf8")
  assert.match(text, /\[x\] VERIFIED_HANDOFF/)
  assert.match(text, /\[ \] OPEN_HANDOFF/)
  assert.match(text, /NEXT_HANDOFF/)
})

test("the plan reference carries the path without the plan body", () => {
  const plan = {
    root: "/project",
    file: "/project/.opencode/plans/user-plan.md",
    id: "user-plan"
  }
  const reference = planReference(plan, "/project")
  assert.match(reference, /Task plan: \.opencode\/plans\/user-plan\.md/)
  assert.doesNotMatch(reference, /##/)
  assert.match(
    planReference(plan, "/other"),
    /Task plan: \/project\/\.opencode\/plans\/user-plan\.md/,
    "another working directory needs the absolute path"
  )
  assert.match(
    planReference(plan, "/project/"),
    /Task plan: \.opencode\/plans\/user-plan\.md/,
    "a trailing slash is the same project root"
  )
  assert.match(
    planReference(plan, undefined),
    /Task plan: \/project\/\.opencode\/plans\/user-plan\.md/,
    "an unknown working directory cannot rely on a relative path"
  )
})

test("the generated checkpoint marks a truncated objective line", async (t) => {
  const f = fixture(t)
  const long = await createPlan(f.context, {
    sessionID: "long",
    directory: f.directory,
    objective: "A".repeat(400),
    stage: "implementation"
  })
  const short = await createPlan(f.context, {
    sessionID: "short",
    directory: f.directory,
    objective: "Short objective",
    stage: "implementation"
  })

  const longCheckpoint = fs.readFileSync(long.file, "utf8").split("\n")[2]
  const shortCheckpoint = fs.readFileSync(short.file, "utf8").split("\n")[2]

  assert.equal(longCheckpoint, `- Текущий шаг: 1 — ${"A".repeat(200)}…`)
  assert.equal(shortCheckpoint, "- Текущий шаг: 1 — Short objective")
})

test("Handoff adopts an explicit user plan path and keeps it unmanaged", async (t) => {
  const f = fixture(t)
  fs.mkdirSync(path.join(f.directory, ".opencode/plans"), { recursive: true })
  const file = path.join(f.directory, ".opencode/plans/user plan.md")
  fs.writeFileSync(file, "## Checkpoint\n\n- Next step\n\n## Оставшиеся шаги\n\n### 1. Keep working\n")
  f.context.session.generate = async () => { assert.fail("An explicit plan must bypass summary generation") }
  await registerHandoff(f.context)

  await f.run(".opencode/plans/user plan.md")

  assert.equal(f.compacted.length, 1)
  assert.match(f.prompts[0].text, /Task plan: \.opencode\/plans\/user plan\.md/)
  assert.doesNotMatch(f.prompts[0].text, /Keep working/)
  assert.equal((await f.context.storage.get("plan:source")).ownership, "user")
  assert.equal(fs.readFileSync(file, "utf8").includes("Keep working"), true)
})

test("Handoff opens an explicit next plan after the managed plan completed", async (t) => {
  const f = fixture(t)
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Completed plan",
    stage: "implementation"
  })
  await completePlan(f.context, "source")
  fs.mkdirSync(path.join(f.directory, ".opencode/plans"), { recursive: true })
  const file = path.join(f.directory, ".opencode/plans/next-plan.md")
  fs.writeFileSync(
    file,
    "## Checkpoint\n\n- Next step\n\n## Оставшиеся шаги\n\n### 1. Next task\n"
  )
  f.context.session.generate = async () => {
    assert.fail("An explicit plan must bypass summary generation")
  }
  await registerHandoff(f.context)

  await f.run(".opencode/plans/next-plan.md")

  assert.equal((await f.context.storage.get("plan:source")).file, file)
  assert.equal((await f.context.storage.get("plan:source")).completedAt, undefined)
  assert.match(f.prompts[0].text, /Task plan: \.opencode\/plans\/next-plan\.md/)
})

test("Handoff rejects an explicit plan outside the plans directory", async (t) => {
  const f = fixture(t)
  fs.mkdirSync(path.join(f.directory, ".opencode/plans"), { recursive: true })
  fs.writeFileSync(path.join(f.directory, ".opencode/other.md"), "## Objective\n\nOutside\n")
  await registerHandoff(f.context)

  await assert.rejects(f.run(".opencode/other.md"), /inside \.opencode\/plans/)
  assert.equal(f.compacted.length, 0)
})

test("Handoff reuses one compaction request while it is pending", async (t) => {
  const f = fixture(t)
  let release
  let started
  const pending = new Promise((resolve) => { started = resolve })
  const createPlanForSession = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Managed plan",
    stage: "implementation"
  })
  f.context.session.generate = async () => { assert.fail("A managed plan must bypass summary generation") }
  f.setCompact(async (value) => {
    started()
    await new Promise((resolve) => { release = resolve })
    return { id: value.id }
  })
  await registerHandoff(f.context)

  const first = f.run()
  await pending
  assert.equal(await f.run(), false)
  release()
  await first

  assert.equal(f.compacted.length, 1)
  assert.ok(createPlanForSession.file)
})

test("Handoff retries after a failed compaction", async (t) => {
  const f = fixture(t)
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Managed plan",
    stage: "implementation"
  })
  f.setCompact(async () => { throw new Error("Compaction unavailable") })
  await registerHandoff(f.context)

  await assert.rejects(f.run(), /Compaction unavailable/)
  assert.equal(f.events.at(-1).data.status, "error")

  let attempts = 0
  f.setCompact(async (value) => { attempts++; return { id: value.id } })
  assert.equal(await f.run(), true)
  assert.equal(attempts, 1)
})

test("Handoff preserves the session model and variant", async (t) => {
  const f = fixture(t)
  const source = await f.context.session.get()
  f.context.session.get = async () => ({ ...source, model: { providerID: "deepseek", id: "deepseek-v4-pro", variant: "max" } })
  f.context.session.generate = async () => ({ text: "Remaining plan" })
  await registerHandoff(f.context)

  await f.run()

  assert.equal(f.compacted[0].sessionID, "source")
  assert.deepEqual((await f.context.session.get()).model, { providerID: "deepseek", id: "deepseek-v4-pro", variant: "max" })
})

test("Handoff reports when same-session compaction is unavailable", async (t) => {
  const f = fixture(t)
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Managed plan",
    stage: "implementation"
  })
  delete f.context.session.compact
  await registerHandoff(f.context)

  await assert.rejects(f.run(), /does not expose same-session compaction/)
  assert.equal(f.events.at(-1).data.status, "error")
})

test("Handoff UI shows progress without navigating to another session", async () => {
  const { default: plugin } = await import("../../opencode/tui.js")
  let listener
  const current = { type: "session", sessionID: "source" }
  const notifications = []
  const routes = []
  const cleanup = await plugin.setup({
    client: { rpc: () => ({ events: { on: (name, callback) => { listener = callback; return () => { listener = undefined } } } }) },
    ui: {
      toast: { show: (value) => notifications.push(value) },
      router: { current: () => current, navigate: (value) => routes.push(value) }
    }
  })
  listener({ data: { sessionID: "source", status: "preparing", message: "Preparing Handoff" } })
  assert.equal(notifications[0].message, "Preparing Handoff")
  listener({ data: { sessionID: "source", status: "ready", message: "Ready" } })
  assert.deepEqual(routes, [])
  listener({ data: { sessionID: "source", status: "ready", targetID: "target", message: "Ready" } })
  assert.deepEqual(routes, [{ type: "session", sessionID: "target" }])
  cleanup()
  assert.equal(listener, undefined)
})

test("finishCompaction releases a completed request", async (t) => {
  const f = fixture(t)
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Managed plan",
    stage: "implementation"
  })
  await registerHandoff(f.context)
  await f.run()
  finishCompaction("source")
  await f.run()

  assert.equal(f.compacted.length, 2)
})

test("A3 a handoff never revives a closed task", async (t) => {
  const closed = fixture(t)
  const existing = await createPlan(closed.context, {
    sessionID: "source",
    directory: closed.directory,
    objective: "Already finished",
    stage: "implementation"
  })
  await completePlan(closed.context, "source")
  await registerHandoff(closed.context)
  await closed.run()
  await closed.run(path.relative(closed.directory, existing.file))
  fs.unlinkSync(existing.file)
  await closed.run()

  assert.equal(closed.compacted.length, 3)
  assert.equal(closed.stored.get("plan:source").id, existing.id)
  assert.ok(closed.stored.get("plan:source").completedAt)
  assert.equal(closed.prompts.length, 0)
})

test("handoff to a closed plan leaves a newer plan bound", async (t) => {
  const f = fixture(t)
  const newPlan = (objective) => createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective,
    stage: "implementation"
  })
  const closed = await newPlan("Finished task")
  const completed = await completePlan(f.context, "source")
  const indexKey = planIndexKey(closed.file)
  const legacyKey = planIndexKey(closed.id)
  const { completedAt, ...legacyIndex } = f.stored.get(indexKey)
  assert.equal(completedAt, completed.completedAt)
  f.stored.delete(indexKey)
  f.stored.set(legacyKey, legacyIndex)
  const active = await newPlan("Active task")
  const restoredIndex = f.stored.get(indexKey)
  assert.equal(restoredIndex.completedAt, completed.completedAt)
  await registerHandoff(f.context)
  const relative = path.relative(f.directory, closed.file)

  await f.run(relative)

  assert.equal(f.compacted.length, 1)
  assert.equal(f.stored.get("plan:source").id, active.id)
  assert.equal(f.prompts.length, 0)

  f.stored.delete(indexKey)
  f.stored.set(legacyKey, restoredIndex)
  await assert.rejects(f.run(relative, "another-session"), /Plan is bound to another session/)
  await f.run(relative)

  assert.equal(f.compacted.length, 2)
  assert.equal(f.stored.get("plan:source").id, active.id)
  assert.equal(f.prompts.length, 0)
})

test("handoff keeps same-named plans in different projects independent", async (t) => {
  const first = fixture(t)
  const second = fixture(t, { stored: first.stored, sessionID: "second" })
  const relative = ".opencode/plans/release.md"
  const projects = [[first, "source"], [second, "second"]]
  for (const [project] of projects) {
    const file = path.join(project.directory, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "## Objective\n\nReview the release.\n")
    await registerHandoff(project.context)
  }

  for (const [project, sessionID] of projects) {
    await project.run(relative)
    assert.equal(project.prompts.length, 1)
    const completed = await completePlan(project.context, sessionID)
    assert.equal(completed.file, path.join(project.directory, relative))
    assert.ok(completed.completedAt)
    if (project === first) {
      first.stored.set(planIndexKey(completed.id), first.stored.get(planIndexKey(completed.file)))
    }
  }

  for (const [project] of projects) {
    await assert.rejects(project.run(relative, "another-session"), /Plan is bound to another session/)
    await project.run(relative)
    assert.equal(project.prompts.length, 1)
  }
})

test("A4 admission does not continue work and confirmed success delivers one continuation", async (t) => {
  const f = fixture(t)
  const model = { providerID: "deepseek", id: "deepseek-v4-pro", variant: "max" }
  f.context.session.get = async () => ({ location: { directory: f.directory }, agent: "build", model, title: "Source" })
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Continue the managed plan",
    stage: "implementation"
  })
  await registerHandoff(f.context)
  const admitted = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.context.session.compact = async (value) => {
    f.compacted.push(value)
    compactionStarted({ sessionID: value.sessionID, inputID: value.id, reason: "manual" })
    admitted.resolve()
    await release.promise
    compactionEnded({ sessionID: value.sessionID, reason: "manual" })
    finishCompaction(value.sessionID)
  }

  const run = f.run()
  await admitted.promise
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.prompts.length, 0)
  assert.equal(f.compacted.length, 1)

  release.resolve()
  await run
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0].text, /^Task plan: /)
  assert.equal(f.prompts[0].sessionID, "source")
  assert.deepEqual((await f.context.session.get()).model, model)

  compactionEnded({ sessionID: "source", reason: "manual" })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.prompts.length, 1)
})

test("manual handoff does not replay completed steering when compaction drops the idle record", async (t) => {
  const f = fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Continue the managed plan",
    stage: "implementation"
  })
  const instruction = "Extract the predicate."
  await recordSteering(f.context, "source", instruction, plan.id)
  const prompt = { type: "user", text: instruction }
  const history = [prompt, { type: "idle", outcome: "succeeded" }]
  f.context.session.context = async () => history
  f.setCompact(async () => { history.pop() })
  await registerHandoff(f.context)

  await f.run()

  assert.equal(f.prompts.length, 1)
  assert.doesNotMatch(f.prompts[0].text, /Extract the predicate/)

  history.push({ type: "idle", outcome: "succeeded" })
  const latest = "Push the verified change."
  f.setCompact(async () => { await recordSteering(f.context, "source", latest, plan.id) })

  await f.run()

  assert.equal(f.prompts.length, 2)
  assert.match(f.prompts[1].text, /New user instruction: Push the verified change\./)
  assert.doesNotMatch(f.prompts[1].text, /Extract the predicate/)
})

test("manual handoff retries steering after failed delivery and compaction drops the user message", async (t) => {
  const f = fixture(t)
  const plan = await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Continue the managed plan",
    stage: "implementation"
  })
  const instruction = "Use the corrected acceptance check."
  await recordSteering(f.context, "source", instruction, plan.id)
  const history = [{ type: "user", text: instruction }]
  f.context.session.context = async () => history
  f.setCompact(async () => { history.length = 0 })
  await registerHandoff(f.context)
  const deliver = f.context.session.prompt
  f.context.session.prompt = async () => { throw new Error("Delivery failed") }

  await assert.rejects(f.run(), /Delivery failed/)
  assert.equal(f.stored.get(steeringKey("source")).pending, true)

  f.context.session.prompt = deliver
  await f.run()
  assert.equal(f.prompts.length, 1)
  assert.ok(f.prompts[0].text.includes(`New user instruction: ${instruction}`))
  assert.equal(f.stored.get(steeringKey("source")).pending, false)
})

test("A5 native events without inputID cannot claim or complete a manual operation", async (t) => {
  const f = fixture(t)
  const operation = beginCompaction("source")
  f.context.session.compact = async () => {
    compactionStarted({ sessionID: "source", reason: "auto" })
    compactionEnded({ sessionID: "source", reason: "auto" })
    return { id: "manual-1" }
  }

  await compactSession(f.context, "source", operation)
  assert.equal(operation.started, false)
  assert.equal(operation.status, "pending")

  compactionStarted({ sessionID: "source", inputID: "manual-1", reason: "manual" })
  assert.equal(operation.started, true)
  compactionEnded({ sessionID: "source", reason: "auto" })
  assert.equal(operation.status, "pending")
  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(operation.status, "completed")
})

test("A5 an inputID that arrives before admission is reconciled with that admission", async (t) => {
  const f = fixture(t)
  const operation = beginCompaction("source")
  f.context.session.compact = async () => {
    compactionStarted({ sessionID: "source", inputID: "manual-2", reason: "manual" })
    return { id: "manual-2" }
  }

  await compactSession(f.context, "source", operation)
  assert.equal(operation.started, true)
  assert.equal(operation.inputID, "manual-2")

  compactionFailed({ sessionID: "source", inputID: "foreign", reason: "manual" })
  assert.equal(operation.status, "pending")
  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(operation.status, "completed")
})

test("A5 a timeout starts a new admission instead of reusing the old one", async (t) => {
  const f = fixture(t)
  let admissions = 0
  f.context.session.compact = async () => ({ id: `manual-${++admissions}` })
  const first = beginCompaction("source")
  await compactSession(f.context, "source", first)
  const timeout = await waitForCompaction(first, 5)
  assert.equal(timeout.status, "timeout")

  const second = beginCompaction("source")
  await compactSession(f.context, "source", second)
  assert.equal(admissions, 2)
  assert.equal(second.inputID, "manual-2")
  compactionStarted({ sessionID: "source", inputID: "manual-2", reason: "manual" })
  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(second.status, "completed")
})

test("A5 an ended event before admission is reconciled with that admission", async (t) => {
  const f = fixture(t)
  const operation = beginCompaction("source")
  f.context.session.compact = async () => {
    compactionEnded({ sessionID: "source", reason: "manual" })
    return { id: "manual-early" }
  }

  await compactSession(f.context, "source", operation)
  const result = await waitForCompaction(operation, 100)
  assert.equal(result.status, "completed")
  assert.equal(operation.inputID, "manual-early")
})

test("B6 a native start timeout retains the owner until its native end and supersedes a second target", async (t) => {
  const f = fixture(t)
  let admissions = 0
  f.context.session.compact = async () => ({ id: `manual-${++admissions}` })
  const first = beginCompaction("source")
  await compactSession(f.context, "source", first)
  compactionStarted({ sessionID: "source", inputID: "manual-1", reason: "manual" })
  const timeout = await waitForCompaction(first, 5)
  assert.equal(timeout.status, "timeout")

  const second = beginCompaction("source")
  assert.equal(second.status, "superseded")
  await compactSession(f.context, "source", second)
  assert.equal(admissions, 1)
  assert.equal((await waitForCompaction(second, 100)).status, "superseded")

  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(second.status, "superseded")
  assert.equal(first.status, "expired")

  const retry = beginCompaction("source")
  assert.equal(retry.status, "pending")
  await compactSession(f.context, "source", retry)
  assert.equal(admissions, 2)
  compactionStarted({ sessionID: "source", inputID: "manual-2", reason: "manual" })
  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(retry.status, "completed")
})

test("a terminal event with neither reason nor input ID cannot finish a tracked compaction", async (t) => {
  const f = fixture(t)
  f.context.session.compact = async () => ({ id: "manual-1" })
  const operation = beginCompaction("source")
  await compactSession(f.context, "source", operation)
  compactionStarted({ sessionID: "source", inputID: "manual-1", reason: "manual" })

  compactionEnded({ sessionID: "source" })
  assert.equal(operation.status, "pending")
  compactionFailed({ sessionID: "source", error: { message: "no identity" } })
  assert.equal(operation.status, "pending")

  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(operation.status, "completed")
})

test("B6 a timed out operation without a native start releases the owner for retry", async (t) => {
  const f = fixture(t)
  let admissions = 0
  f.context.session.compact = async () => ({ id: `manual-${++admissions}` })
  const first = beginCompaction("source")
  await compactSession(f.context, "source", first)
  assert.equal((await waitForCompaction(first, 5)).status, "timeout")

  const second = beginCompaction("source")
  assert.equal(second.status, "pending")
  await compactSession(f.context, "source", second)
  assert.equal(admissions, 2)
  compactionStarted({ sessionID: "source", inputID: "manual-2", reason: "manual" })
  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(second.status, "completed")
})

test("B6 a tagged end before admission is buffered by its exact ID", async (t) => {
  const f = fixture(t)
  const operation = beginCompaction("source")
  f.context.session.compact = async () => {
    compactionStarted({ sessionID: "source", inputID: "manual-x", reason: "manual" })
    compactionEnded({ sessionID: "source", inputID: "manual-x", reason: "manual" })
    return { id: "manual-x" }
  }

  await compactSession(f.context, "source", operation)
  assert.equal(operation.status, "completed")
  assert.equal(operation.inputID, "manual-x")
})

test("B6 a tagged failure before admission is buffered by its exact ID", async (t) => {
  const f = fixture(t)
  const operation = beginCompaction("source")
  f.context.session.compact = async () => {
    compactionStarted({ sessionID: "source", inputID: "manual-x", reason: "manual" })
    compactionFailed({
      sessionID: "source",
      inputID: "manual-x",
      reason: "manual",
      error: { message: "provider refused the summary" }
    })
    return { id: "manual-x" }
  }

  await compactSession(f.context, "source", operation)
  const result = await waitForCompaction(operation, 100)
  assert.equal(result.status, "failed")
  assert.equal(result.error.message, "provider refused the summary")
})

test("B7 a second target is superseded and one shared end completes the owner", async (t) => {
  const f = fixture(t)
  let admissions = 0
  f.context.session.compact = async () => ({ id: `shared-${++admissions}` })
  const first = beginCompaction("source")
  await compactSession(f.context, "source", first)
  await compactSession(f.context, "source", first)
  assert.equal(admissions, 1)
  const second = beginCompaction("source")
  assert.equal(second.status, "superseded")
  await compactSession(f.context, "source", second)
  assert.equal(admissions, 1)
  assert.equal((await waitForCompaction(second, 100)).status, "superseded")

  compactionStarted({ sessionID: "source", inputID: "shared-1", reason: "manual" })
  assert.equal(first.inputID, "shared-1")
  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(first.status, "completed")
  assert.equal((await waitForCompaction(first, 100)).status, "completed")
  assert.equal(admissions, 1)
})

test("B7 targets created before the first admission leave one owner and one superseded", async (t) => {
  const f = fixture(t)
  let admissions = 0
  f.context.session.compact = async () => ({ id: `shared-${++admissions}` })
  const first = beginCompaction("source")
  const second = beginCompaction("source")
  await compactSession(f.context, "source", first)
  assert.equal(second.status, "superseded")
  await compactSession(f.context, "source", second)
  assert.equal(admissions, 1)

  compactionStarted({ sessionID: "source", inputID: "shared-1", reason: "manual" })
  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(first.status, "completed")
  assert.equal((await waitForCompaction(first, 100)).status, "completed")
  assert.equal((await waitForCompaction(second, 100)).status, "superseded")
  assert.equal(admissions, 1)
})

test("B7 started and ended without inputID before admission settle the owner once", async (t) => {
  const f = fixture(t)
  const operation = beginCompaction("source")
  f.context.session.compact = async () => {
    compactionStarted({ sessionID: "source", reason: "manual" })
    compactionEnded({ sessionID: "source", reason: "manual" })
    return { id: "manual-early" }
  }

  await compactSession(f.context, "source", operation)
  assert.equal(operation.status, "completed")
  assert.equal(operation.inputID, "manual-early")
  assert.equal((await waitForCompaction(operation, 100)).status, "completed")
})

test("B7 a tagged foreign start preserves the current owner for its untagged end", async (t) => {
  const f = fixture(t)
  f.context.session.compact = async () => ({ id: "shared-1" })
  const operation = beginCompaction("source")
  await compactSession(f.context, "source", operation)
  compactionStarted({ sessionID: "source", inputID: "shared-1", reason: "manual" })

  compactionStarted({ sessionID: "source", inputID: "foreign", reason: "manual" })
  compactionEnded({ sessionID: "source", reason: "manual" })
  assert.equal(operation.status, "completed")
  assert.equal((await waitForCompaction(operation, 100)).status, "completed")
})

test("compaction order accepts raw and normalized events and prefers seq for one aggregate", () => {
  const early = {
    created: 100,
    durable: { aggregateID: "session:source", seq: 1 }
  }
  const late = {
    created: 100,
    durable: { aggregateID: "session:source", seq: 2 }
  }
  assert.equal(compareCompactionOrder(early, compactionOrderOf(late)), -1)
  assert.equal(compareCompactionOrder(late, compactionOrderOf(early)), 1)
  assert.equal(compareCompactionOrder(early, compactionOrderOf(early)), 0)
  assert.equal(
    compareCompactionOrder(
      { ...early, created: 200 },
      compactionOrderOf({ ...late, created: 100 })
    ),
    -1
  )
  assert.equal(compareCompactionOrder({ created: 100 }, compactionOrderOf({ created: 200 })), -1)
  assert.equal(compareCompactionOrder({ created: 200 }, compactionOrderOf({ created: 100 })), 1)
  assert.equal(compareCompactionOrder({ created: 100 }, compactionOrderOf({ created: 100 })), 0)
})

for (const terminal of ["ended", "failed"]) {
  for (const [variant, startSeq] of [
    ["stale", 10],
    ["duplicate", 20]
  ]) {
    test(`an untagged ${variant} started does not clear tracking of the current compaction (${terminal})`, async (t) => {
      const f = fixture(t)
      const sessionID = "audit"
      const e = (seq) => ({
        sessionID,
        reason: "manual",
        created: 100,
        durable: { aggregateID: sessionID, seq }
      })
      const operation = beginCompaction(sessionID)
      await compactSession(
        { session: { compact: () => ({ id: "new" }) } },
        sessionID,
        operation
      )
      compactionStarted({ ...e(20), inputID: "new" })
      compactionStarted(e(startSeq))
      if (terminal === "ended") compactionEnded(e(21))
      else compactionFailed(e(21))
      assert.equal(operation.status, terminal === "ended" ? "completed" : "failed")
    })
  }

  test(`a stale ${terminal} before the retry start does not settle the retry and the actual end completes once`, async (t) => {
    const f = fixture(t)
    f.context.session.compact = async () => ({ id: "manual-2" })
    const operation = beginCompaction("source")
    await compactSession(f.context, "source", operation)
    compactionStarted({
      sessionID: "source",
      inputID: "manual-2",
      reason: "manual",
      created: 200,
      durable: { aggregateID: "session:source", seq: 20 }
    })
    const stale = {
      sessionID: "source",
      reason: "manual",
      created: 100,
      durable: { aggregateID: "session:source", seq: 10 }
    }
    if (terminal === "ended") compactionEnded(stale)
    else compactionFailed(stale)
    assert.equal(operation.status, "pending")

    const actual = {
      sessionID: "source",
      reason: "manual",
      created: 300,
      durable: { aggregateID: "session:source", seq: 30 }
    }
    compactionEnded(actual)
    assert.equal(operation.status, "completed")
    const result = await waitForCompaction(operation, 100)
    assert.equal(result.status, "completed")
    assert.equal(operation.status, "completed")
  })
}

test("A6 a failed compaction keeps the checkpoint and evidence without continuing", async (t) => {
  const f = fixture(t)
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Keep the task after a failed compaction",
    stage: "implementation"
  })
  fs.writeFileSync(path.join(f.directory, "source.mjs"), "first\nsecond\n")
  f.context.session.context = async () => [{
    type: "assistant",
    content: [{
      type: "tool",
      name: "execute",
      state: {
        status: "completed",
        content: [{
          type: "text",
          text: `file: source.mjs\nmode: lines\ndigest: ${"a".repeat(64)}\n\n1\tfirst\n2\tsecond`
        }]
      }
    }]
  }]
  f.context.tool = { transform: async edit => edit({ add: () => {} }) }
  const memory = await registerContextCache(f.context)
  const reference = await memory.prepare("source", await f.context.session.context())
  const cachedPath = reference.split("\n").find(line => line.startsWith("Cached context: ")).slice("Cached context: ".length)
  assert.ok(fs.existsSync(path.join(f.directory, cachedPath)))
  await registerHandoff(f.context)
  f.context.session.compact = async (value) => {
    f.compacted.push(value)
    setImmediate(() => {
      compactionStarted({ sessionID: value.sessionID, inputID: "compaction-1", reason: "manual" })
      compactionFailed({
        sessionID: value.sessionID,
        inputID: "compaction-1",
        reason: "manual",
        error: { message: "provider refused the summary" }
      })
    })
    return { id: "compaction-1" }
  }

  await assert.rejects(f.run(), /provider refused the summary/)
  assert.equal(f.prompts.length, 0)
  const plan = f.stored.get("plan:source")
  assert.ok(plan)
  assert.ok(fs.existsSync(plan.file))
  assert.ok(f.stored.get("context-cache:source"))
  assert.ok(fs.existsSync(path.join(f.directory, cachedPath)))
  assert.equal(f.events.at(-1).data.status, "error")
})

test("A7 a compaction deadline stops delivery and a late event cannot revive it", async (t) => {
  const f = fixture(t)
  await createPlan(f.context, {
    sessionID: "source",
    directory: f.directory,
    objective: "Wait for a confirmed compaction",
    stage: "implementation"
  })
  const run = await registerHandoff(f.context, undefined, { waitMs: 20 })
  f.context.session.compact = async (value) => {
    f.compacted.push(value)
    setImmediate(() => {
      compactionStarted({ sessionID: value.sessionID, inputID: "compaction-1", reason: "manual" })
    })
    return { id: "compaction-1" }
  }

  await assert.rejects(
    run({ sessionID: "source", prompt: { text: "" } }),
    /did not finish before its deadline/
  )
  assert.equal(f.prompts.length, 0)
  assert.match(f.events.at(-1).data.message, /did not finish before its deadline/)

  compactionEnded({ sessionID: "source", reason: "manual" })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.prompts.length, 0)
  assert.equal(f.events.at(-1).data.status, "error")
})


test("manual handoff reuses the plan reference already retained in native summary", async t => {
  const f = fixture(t)
  const plan = await createPlan(f.context, { sessionID: "source", directory: f.directory, objective: "continue", stage: "implementation" })
  const history = []
  f.context.session.context = async () => history
  f.setCompact(async () => history.push({ type: "compaction", status: "completed", summary: planReference(plan, f.directory) }))
  await registerHandoff(f.context)
  await f.run()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0].text, /^Harness continuation:/)
  assert.doesNotMatch(f.prompts[0].text, /Task plan:/)
})
