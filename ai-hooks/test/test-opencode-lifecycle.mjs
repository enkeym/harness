import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { collectObservations } from "../../opencode/observations.mjs"
import {
  recordLifecycle,
  awaitBounded,
  serialByKey,
  lifecycleJournalFile
} from "../../opencode/lifecycle-metrics.mjs"
import { observationTimeoutMs, observationWaitMs } from "../bin/context-policy.mjs"
import plugin, {
  createAcceptanceNotifier,
  createLongSessionNotifier,
  createPlanResumeNotifier,
  handleSuccessfulTurn,
  LONG_SESSION_NOTICE
} from "../../opencode/harness.js"
import { acceptanceStatus, planKey } from "../../opencode/plan-store.mjs"
import { registerQuestionGuard } from "../../opencode/question-guard.mjs"
import { registerEmptyResponseGuard } from "../../opencode/empty-response.mjs"

const tokens = (input = 10) => ({ input, output: 2, reasoning: 3, cache: { read: 5, write: 0 } })
const message = (id = "msg_1") => ({ id, type: "assistant", model: { providerID: "deepseek", id: "deepseek-v4-pro" }, agent: "build", time: { created: 2, completed: 5 }, cost: 0, tokens: tokens(), content: [{ type: "tool", id: "tool_1", name: "read", state: { status: "completed", input: { file: "private.txt" }, content: [{ type: "text", text: "secret output" }] }, time: { created: 3, completed: 4 } }] })

function sandbox(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

const readJournal = async (directory, stateDirectory) =>
  fs
    .readFileSync(lifecycleJournalFile(directory, stateDirectory), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))

test("lifecycle journal appends stage entries as private NDJSON", async (t) => {
  const directory = sandbox(t, "harness-lifecycle-")
  const stateDirectory = sandbox(t, "harness-state-")

  await recordLifecycle({ sessionID: "ses_a", stage: "turn-finished", type: "session.execution.succeeded" }, { directory, stateDirectory })
  await recordLifecycle({ sessionID: "ses_a", stage: "observe-end", durationMs: 12, files: 1, pages: 2, warnings: 0 }, { directory, stateDirectory })

  const entries = await readJournal(directory, stateDirectory)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].stage, "turn-finished")
  assert.equal(entries[1].pages, 2)
  assert.ok(entries.every((entry) => typeof entry.at === "string"))
  assert.equal(fs.statSync(lifecycleJournalFile(directory, stateDirectory)).mode & 0o777, 0o600)
})

test("lifecycle recording never rejects when the journal cannot be written", async (t) => {
  const directory = sandbox(t, "harness-lifecycle-")
  const blocker = path.join(directory, "blocker")
  fs.writeFileSync(blocker, "not a directory")

  await recordLifecycle({ sessionID: "ses_b", stage: "turn-finished" }, { directory, stateDirectory: blocker })
})

test("two parallel sessions append separate journal entries", async (t) => {
  const directory = sandbox(t, "harness-lifecycle-")
  const stateDirectory = sandbox(t, "harness-state-")

  await Promise.all([
    recordLifecycle({ sessionID: "ses_1", stage: "settle", durationMs: 3 }, { directory, stateDirectory }),
    recordLifecycle({ sessionID: "ses_2", stage: "settle", durationMs: 4 }, { directory, stateDirectory })
  ])

  const entries = await readJournal(directory, stateDirectory)
  assert.deepEqual(entries.map((entry) => entry.sessionID).sort(), ["ses_1", "ses_2"])
})

test("disabled lifecycle metrics skip the journal and keep execution correct", async (t) => {
  const directory = sandbox(t, "harness-lifecycle-")
  const stateDirectory = sandbox(t, "harness-state-")
  process.env.HARNESS_LIFECYCLE_METRICS = "off"
  try {
    await recordLifecycle({ sessionID: "ses_c", stage: "turn-finished" }, { directory, stateDirectory })

    assert.equal(fs.existsSync(lifecycleJournalFile(directory, stateDirectory)), false)
  } finally {
    delete process.env.HARNESS_LIFECYCLE_METRICS
  }
})

test("awaitBounded returns the settled value, rethrows rejection and bounds a hung task", async () => {
  assert.deepEqual(await awaitBounded(Promise.resolve(["warning"]), 5000), ["warning"])
  await assert.rejects(awaitBounded(Promise.reject(new Error("boom")), 5000), /boom/)

  const started = Date.now()
  const result = await awaitBounded(new Promise(() => {}), 30, () => [])
  assert.deepEqual(result, [])
  assert.ok(Date.now() - started < 2000)
})

test("serialByKey keeps a hung task from blocking another key and frees its own queue", async () => {
  const enqueue = serialByKey()
  const order = []
  const hung = enqueue("ses_a", () =>
    awaitBounded(new Promise(() => {}), 40, () => [])
  )
  const other = await enqueue("ses_b", async () => {
    order.push("b")
    return ["warning"]
  })
  assert.deepEqual(other, ["warning"])
  assert.deepEqual(order, ["b"], "another session is not queued behind the hung one")
  assert.deepEqual(await hung, [], "the hung task is bounded")
  assert.equal(
    await enqueue("ses_a", async () => "next"),
    "next",
    "the same key accepts new work after its timeout"
  )

  const serialized = []
  await Promise.all([
    enqueue("ses_c", async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      serialized.push(1)
    }),
    enqueue("ses_c", async () => serialized.push(2))
  ])
  assert.deepEqual(serialized, [1, 2], "one key runs strictly in order")

  const drained = []
  enqueue("ses_d", async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    drained.push("first")
  })
  enqueue("ses_d", async () => drained.push("second"))
  await enqueue.drain()
  assert.deepEqual(
    drained,
    ["first", "second"],
    "drain waits for queued work instead of dropping it"
  )
})

test("observation wait comes from the config layer with an env override", () => {
  assert.equal(observationWaitMs(), 20000)
  assert.equal(observationTimeoutMs(), 300000)

  process.env.HARNESS_OBSERVATION_WAIT_MS = "250"
  process.env.HARNESS_OBSERVATION_TIMEOUT_MS = "900"
  try {
    assert.equal(observationWaitMs(), 250)
    assert.equal(observationTimeoutMs(), 900)
  } finally {
    delete process.env.HARNESS_OBSERVATION_WAIT_MS
    delete process.env.HARNESS_OBSERVATION_TIMEOUT_MS
  }
})

test("collectObservations counts pages and saved files into stats", async (t) => {
  const directory = sandbox(t, "harness-lifecycle-")
  const stateDirectory = sandbox(t, "harness-state-")
  const api = {
    version: "2.3.0",
    messageCoverage: "active-context",
    get: async (id) => ({ id, location: { directory }, time: { created: 1, updated: 10 }, cost: 0, tokens: tokens(12), outcome: "succeeded" }),
    messages: async () => ({ data: [message()], cursor: {} }),
    children: async () => ({ data: [], cursor: {} }),
    prices: async () => { throw new Error("offline") },
    task: async () => null,
    handoff: async () => null
  }

  const stats = {}
  const files = await collectObservations(api, "ses_root", { stateDirectory, directory, stats })

  assert.equal(files.length, 1)
  assert.ok(fs.existsSync(files[0]))
  assert.equal(stats.pages, 2)
})

function acceptanceFixture(t, first = "First open criterion") {
  const directory = sandbox(t, "harness-acceptance-")
  fs.mkdirSync(path.join(directory, ".opencode", "plans"), { recursive: true })
  const file = path.join(directory, ".opencode", "plans", "audit-task.md")
  fs.writeFileSync(
    file,
    "## Checkpoint\n\n- Текущий шаг: 1\n\n## Acceptance criteria\n\n" +
      `- A1 [not checked] ${first}\n` +
      "- A2 [not checked] Second open criterion\n"
  )
  const stored = new Map([
    [
      planKey("ses_open"),
      {
        version: 1,
        id: "audit-task",
        file,
        root: directory,
        sessionID: "ses_open",
        ownership: "managed",
        stage: "implementation",
        updatedAt: Date.now()
      }
    ]
  ])
  const calls = []
  let turn = null
  let messages = null
  const context = {
    storage: {
      get: async key => stored.get(key),
      set: async (key, value) => stored.set(key, value),
      remove: async key => stored.delete(key)
    },
    session: {
      prompt: async value => calls.push({ method: "prompt", value }),
      generate: async value => calls.push({ method: "generate", value }),
      compact: async value => calls.push({ method: "compact", value }),
      synthetic: async value => calls.push({ method: "synthetic", value }),
      context: async () =>
        messages ??
        (turn
          ? [
              {
                id: "msg_user",
                type: "user",
                content: [{ type: "text", text: "Continue" }]
              },
              {
                type: "assistant",
                content: [{ type: "text", text: turn }]
              }
            ]
          : [])
    }
  }
  const notices = []
  const notify = createAcceptanceNotifier((title, message) =>
    notices.push({ title, message })
  )
  return {
    context,
    file,
    notices,
    notify,
    stored,
    calls,
    setTurn: value => {
      turn = value
    },
    setMessages: value => {
      messages = value
    }
  }
}

test("a successful turn reports open acceptance once without a receipt or a model call", async t => {
  const f = acceptanceFixture(t)

  assert.equal(await f.notify(f.context, "ses_open"), true)
  assert.equal(await f.notify(f.context, "ses_open"), false)

  assert.equal(f.notices.length, 1)
  assert.match(f.notices[0].title, /Приёмка не завершена/)
  assert.match(f.notices[0].message, /A1/)
  assert.match(f.notices[0].message, /unfinished/i)
  assert.equal(f.stored.get(planKey("ses_open")).completedAt, undefined)
  assert.equal(f.calls.length, 0)
  assert.match(fs.readFileSync(f.file, "utf8"), /A1 \[not checked\]/)
})

test("a successful turn reports acceptance that is closed but not finalized", async t => {
  const f = acceptanceFixture(t)
  fs.writeFileSync(
    f.file,
    "## Checkpoint\n\n- Текущий шаг: 1\n\n## Acceptance criteria\n\n" +
      '- A1 [closed] First criterion | check: test node --test ai-hooks/test/test-brief.mjs -t "first" | test: node --test ai-hooks/test/test-brief.mjs -t "first" => 1 passed\n' +
      '- A2 [closed] Second criterion | check: test node --test ai-hooks/test/test-brief.mjs -t "second" | test: node --test ai-hooks/test/test-brief.mjs -t "second" => 1 passed\n'
  )

  assert.equal(await f.notify(f.context, "ses_open"), true)
  assert.equal(await f.notify(f.context, "ses_open"), false)

  assert.equal(f.notices.length, 1)
  assert.match(f.notices[0].message, /not finalized/i)
  assert.match(f.notices[0].message, /context_cache/)
  assert.equal(f.stored.get(planKey("ses_open")).completedAt, undefined)
  assert.equal(f.calls.length, 0)
})

test("the successful-turn handler runs guards and one acceptance notice without model work", async t => {
  const f = acceptanceFixture(t)
  const order = []

  await handleSuccessfulTurn({
    context: f.context,
    sessionID: "ses_open",
    source: { agent: "build" },
    questionGuard: { check: async () => order.push("question") },
    emptyResponseGuard: { check: async () => order.push("empty") },
    acceptanceNotifier: f.notify,
    settle: async () => order.push("settle")
  })

  assert.deepEqual(order, ["question", "empty", "settle"])
  assert.equal(f.notices.length, 1)
  assert.equal(f.calls.length, 0)
  assert.equal(f.stored.get(planKey("ses_open")).completedAt, undefined)
})

test("a question, an agreed pause and an exact blocker start no model work", async t => {
  for (const [mode, criterion, turn, synthetic] of [
    [
      "question",
      "Which boundary should be checked?",
      "Проверки прошли.\n\nWhich boundary should be checked?",
      true
    ],
    [
      "agreed pause",
      "Pause after the current step",
      "Pause after the current step.\n\nNo work until the user agrees.",
      false
    ],
    [
      "exact blocker",
      "Blocked: the original section 1.4 is missing",
      "Blocked: the original section 1.4 is missing.\n\nNo work can continue.",
      false
    ]
  ])
    await t.test(mode, async t => {
      const f = acceptanceFixture(t, criterion)
      f.setTurn(turn)
      const questionGuard = await registerQuestionGuard(f.context)
      const emptyResponseGuard = await registerEmptyResponseGuard(f.context)

      await handleSuccessfulTurn({
        context: f.context,
        sessionID: "ses_open",
        source: { agent: "build" },
        questionGuard,
        emptyResponseGuard,
        acceptanceNotifier: f.notify,
        settle: async () => {}
      })

      assert.deepEqual(
        f.calls.filter(call =>
          ["prompt", "generate", "compact"].includes(call.method)
        ),
        [],
        `${mode} must not start model work`
      )
      assert.equal(
        f.calls.filter(call => call.method === "synthetic").length,
        synthetic ? 1 : 0
      )
      assert.equal(f.notices.length, 1)
      assert.match(f.notices[0].message, /A1/)
      assert.match(fs.readFileSync(f.file, "utf8"), new RegExp(criterion))
      assert.equal(f.stored.get(planKey("ses_open")).completedAt, undefined)
    })
})

const planTurn = (
  human,
  {
    text = "Completed the first step.",
    tools = ["read"],
    question = false,
    ready = false,
    plan = "audit-task",
    row = "A1"
  } = {}
) => [
  { id: human, type: "user", content: [{ type: "text", text: "Continue" }] },
  {
    type: "assistant",
    content: [
      ...tools.map(name => ({
        type: "tool",
        name,
        state: { status: "completed", input: {} }
      })),
      ...(ready
        ? [
            {
              type: "tool",
              name: "plan_ready",
              state: { status: "completed", input: { plan, row } }
            }
          ]
        : []),
      ...(question
        ? [{ type: "tool", name: "question", state: { status: "completed" } }]
        : []),
      ...(text ? [{ type: "text", text }] : [])
    ]
  }
]

const markReady = (
  f,
  { plan = "audit-task", row = "A1", kind = "unfinished", human = "msg_human" } = {}
) =>
  f.stored.set(`plan-ready:ses_open`, {
    planID: plan,
    row,
    kind,
    human,
    at: Date.now()
  })

const readyTurn = (human = "msg_human", options = {}) =>
  planTurn(human, { ...options, ready: true })

const planResumer = (f, hasBackground = () => false) =>
  createPlanResumeNotifier({
    synthetic: f.context.session.synthetic,
    hasBackground
  })

const runSuccessfulTurn = (
  f,
  planResume,
  {
    source = { agent: "build" },
    settle = async () => false,
    questionGuard = { check: async () => null },
    emptyResponseGuard = { check: async () => null }
  } = {}
) =>
  handleSuccessfulTurn({
    context: f.context,
    sessionID: "ses_open",
    source,
    questionGuard,
    emptyResponseGuard,
    acceptanceNotifier: f.notify,
    settle,
    planResume
  })

const syntheticCalls = f =>
  f.calls.filter(call => call.method === "synthetic").map(call => call.value)

test("a successful root resumes an open managed plan once at the real lifecycle entry", async t => {
  const result = runRealPlanResumeHook(t)

  assert.equal(result.status, 0, result.stderr)
  const { synthetics, calls, mark } = JSON.parse(result.stdout)
  assert.equal(synthetics.length, 1, result.stdout)
  assert.match(synthetics[0].text, /A1/)
  assert.match(synthetics[0].text, /first unresolved/)
  assert.notEqual(synthetics[0].resume, false)
  assert.deepEqual(calls.filter(call => ["prompt", "generate", "compact"].includes(call)), [])
  assert.match(fs.readFileSync(result.plan, "utf8"), /A1 \[not checked\]/)
  assert.equal(mark, null)
})

test("a terminal negative child report stays open until the root marks that row for one next step", async t => {
  const f = acceptanceFixture(t)
  fs.writeFileSync(
    f.file,
    "## Checkpoint\n\n- Текущий шаг: 1\n\n## Acceptance criteria\n\n" +
      '- A0 [closed] Earlier closed step | check: test node --test ai-hooks/test/test-brief.mjs -t "a0" | test: node --test ai-hooks/test/test-brief.mjs -t "a0" => 1 passed\n' +
      "- A1 [not checked] First open criterion\n" +
      "- A2 [not checked] Second open criterion\n"
  )
  const status = await acceptanceStatus(f.context, "ses_open")
  assert.equal(status.kind, "unfinished")
  assert.equal(status.criterion, "A1")

  f.setMessages(
    planTurn("msg_negative", {
      text: "Дочерний отчёт: проверка не прошла, изменений нет.",
      tools: ["read"]
    })
  )
  await runSuccessfulTurn(f, planResumer(f))
  assert.deepEqual(syntheticCalls(f), [])

  markReady(f, { row: "A1", human: "msg_human_2" })
  f.setMessages(
    planTurn("msg_human_2", { ready: true, row: "A1", text: "Отмечаю A1 для следующего шага." })
  )
  await runSuccessfulTurn(f, planResumer(f))
  const resumes = syntheticCalls(f)
  assert.equal(resumes.length, 1)
  assert.match(resumes[0].text, /A1/)
  assert.doesNotMatch(resumes[0].text, /A0|Earlier closed step/)
  assert.equal(f.stored.has("plan-ready:ses_open"), false)
})

test("an agreed pause after an executed tool holds the managed-plan resume", async t => {
  const result = runRealPlanResumeHook(t, {
    ready: false,
    text: "Pause after the current step.\n\nNo work until the user agrees."
  })

  assert.equal(result.status, 0, result.stderr)
  const { synthetics, calls, mark } = JSON.parse(result.stdout)
  assert.deepEqual(synthetics, [])
  assert.deepEqual(calls.filter(call => ["prompt", "generate", "compact"].includes(call)), [])
  assert.equal(mark, null)
  assert.match(fs.readFileSync(result.plan, "utf8"), /A1 \[not checked\]/)
})

test("a completed Code Mode plan_ready resumes the managed plan", async t => {
  const result = runRealPlanResumeHook(t, { nested: true })

  assert.equal(result.status, 0, result.stderr)
  const { synthetics, calls, raced, mark } = JSON.parse(result.stdout)
  assert.equal(synthetics.length, 1, result.stdout)
  assert.match(synthetics[0].text, /A1/)
  assert.equal(raced, false)
  assert.deepEqual(calls.filter(call => ["prompt", "generate", "compact"].includes(call)), [])
  assert.equal(mark, null)
})

test("a late human or native question after the final plan status blocks the resume", async t => {
  for (const race of ["human", "question"]) {
    const result = runRealPlanResumeHook(t, { race })
    assert.equal(result.status, 0, result.stderr)
    const { synthetics, calls, raced, mark } = JSON.parse(result.stdout)
    assert.equal(raced, true, race)
    assert.deepEqual(synthetics, [], race)
    assert.deepEqual(
      calls.filter(call => ["prompt", "generate", "compact"].includes(call)),
      [],
      race
    )
    assert.equal(mark, null, race)
  }
})

test("two concurrent terminal handlers deliver one managed-plan resume", async t => {
  const f = acceptanceFixture(t)
  f.setMessages(readyTurn())
  markReady(f)
  f.context.storage.remove = async () => {}
  const notifier = planResumer(f)

  await Promise.all([
    runSuccessfulTurn(f, notifier),
    runSuccessfulTurn(f, notifier)
  ])

  assert.equal(syntheticCalls(f).length, 1)
})

test("a stale, mismatched or failed readiness mark never resumes the managed plan", async t => {
  const stale = acceptanceFixture(t)
  stale.setMessages(readyTurn("msg_human_2"))
  markReady(stale)
  await runSuccessfulTurn(stale, planResumer(stale))
  assert.deepEqual(syntheticCalls(stale), [])
  assert.equal(stale.stored.has("plan-ready:ses_open"), false)

  const mismatched = acceptanceFixture(t)
  mismatched.setMessages(readyTurn("msg_human", { row: "A2" }))
  markReady(mismatched, { row: "A2" })
  await runSuccessfulTurn(mismatched, planResumer(mismatched))
  assert.deepEqual(syntheticCalls(mismatched), [])
  assert.equal(mismatched.stored.has("plan-ready:ses_open"), false)

  for (const eventType of [
    "session.execution.failed",
    "session.execution.interrupted"
  ]) {
    const failed = runRealPlanResumeHook(t, { eventType })
    assert.equal(failed.status, 0, failed.stderr)
    const { synthetics, mark } = JSON.parse(failed.stdout)
    assert.deepEqual(synthetics, [], eventType)
    assert.equal(mark, null, eventType)
  }
})

test("a plan issue without an exact criterion keeps the notice without a resume", async t => {
  const f = acceptanceFixture(t)
  fs.writeFileSync(
    f.file,
    "## Checkpoint\n\n- Текущий шаг: 1\n\n## Acceptance criteria\n\n- broken row\n"
  )
  const status = await acceptanceStatus(f.context, "ses_open")
  assert.equal(status.kind, "unfinished")
  assert.equal(status.criterion, null)
  f.setMessages(readyTurn("msg_human", { row: status.first }))
  markReady(f, { row: status.first })
  await runSuccessfulTurn(f, planResumer(f))

  assert.equal(f.notices.length, 1)
  assert.deepEqual(syntheticCalls(f), [])
  assert.equal(f.stored.has("plan-ready:ses_open"), false)
})

test("an unfinalized managed plan resumes with context_cache complete once", async t => {
  const f = acceptanceFixture(t)
  fs.writeFileSync(
    f.file,
    "## Checkpoint\n\n- Текущий шаг: 1\n\n## Acceptance criteria\n\n" +
      '- A1 [closed] First criterion | check: test node --test ai-hooks/test/test-brief.mjs -t "first" | test: node --test ai-hooks/test/test-brief.mjs -t "first" => 1 passed\n' +
      '- A2 [closed] Second criterion | check: test node --test ai-hooks/test/test-brief.mjs -t "second" | test: node --test ai-hooks/test/test-brief.mjs -t "second" => 1 passed\n'
  )
  f.setMessages(readyTurn("msg_human", { row: "finalize" }))
  markReady(f, { row: "finalize", kind: "unfinalized" })
  const planResume = planResumer(f)

  await runSuccessfulTurn(f, planResume)
  await runSuccessfulTurn(f, planResume)

  const synthetics = syntheticCalls(f)
  assert.equal(synthetics.length, 1)
  assert.match(synthetics[0].text, /not finalized/)
  assert.match(synthetics[0].text, /context_cache/)
  assert.notEqual(synthetics[0].resume, false)
  assert.match(fs.readFileSync(f.file, "utf8"), /A1 \[closed\]/)
  assert.equal(f.stored.get(planKey("ses_open")).completedAt, undefined)
})

test("a child turn or active background never resumes the managed plan", async t => {
  const f = acceptanceFixture(t)
  f.setMessages(planTurn("msg_human"))
  await runSuccessfulTurn(f, planResumer(f), {
    source: { agent: "build", parentID: "ses_parent" }
  })
  const background = acceptanceFixture(t)
  background.setMessages(planTurn("msg_human"))
  await runSuccessfulTurn(background, planResumer(background, () => true))

  assert.deepEqual(syntheticCalls(f), [])
  assert.deepEqual(syntheticCalls(background), [])
  assert.equal(f.stored.get(planKey("ses_open")).completedAt, undefined)
  assert.match(fs.readFileSync(f.file, "utf8"), /A1 \[not checked\]/)
})

test("a background started during settle suppresses the resume for the same turn", async t => {
  const f = acceptanceFixture(t)
  f.setMessages(readyTurn("msg_human"))
  markReady(f)
  let checks = 0
  const planResume = planResumer(f, () => {
    checks++
    return checks > 1
  })

  await runSuccessfulTurn(f, planResume, { settle: async () => false })

  assert.deepEqual(syntheticCalls(f), [])
  assert.ok(checks >= 2)
  assert.equal(f.notices.length, 1)
  assert.match(fs.readFileSync(f.file, "utf8"), /A1 \[not checked\]/)
})

test("a guard or brief injection suppresses the managed-plan resume", async t => {
  const question = acceptanceFixture(t)
  question.setMessages(
    planTurn("msg_human", {
      text: "Проверки прошли.\n\nWhich boundary should be checked?",
      ready: true
    })
  )
  markReady(question)
  await runSuccessfulTurn(question, planResumer(question), {
    questionGuard: await registerQuestionGuard(question.context),
    emptyResponseGuard: await registerEmptyResponseGuard(question.context)
  })
  const questionSynthetics = syntheticCalls(question)
  assert.equal(questionSynthetics.length, 1)
  assert.match(questionSynthetics[0].text, /question to the user/)
  assert.doesNotMatch(questionSynthetics[0].text, /first unresolved/)

  const brief = acceptanceFixture(t)
  brief.setMessages(readyTurn("msg_human"))
  markReady(brief)
  await runSuccessfulTurn(brief, planResumer(brief), {
    settle: async () => true
  })
  assert.deepEqual(syntheticCalls(brief), [])
  assert.equal(brief.notices.length, 1)
})

test("a native question holds the managed-plan resume", async t => {
  const f = acceptanceFixture(t)
  f.setMessages(readyTurn("msg_human", { question: true }))
  markReady(f)
  const planResume = planResumer(f)

  await runSuccessfulTurn(f, planResume, {
    questionGuard: await registerQuestionGuard(f.context),
    emptyResponseGuard: await registerEmptyResponseGuard(f.context)
  })
  assert.deepEqual(syntheticCalls(f), [])

  f.setMessages(readyTurn("msg_human_2"))
  markReady(f, { human: "msg_human_2" })
  await runSuccessfulTurn(f, planResume)
  const synthetics = syntheticCalls(f)
  assert.equal(synthetics.length, 1)
  assert.match(synthetics[0].text, /A1/)
})

test("a repeated no-progress turn is deduplicated while a new criterion or human turn can resume", async t => {
  const f = acceptanceFixture(t)
  f.setMessages(readyTurn("msg_human"))
  markReady(f)
  const planResume = planResumer(f)

  await runSuccessfulTurn(f, planResume)
  markReady(f)
  await runSuccessfulTurn(f, planResume)
  assert.equal(syntheticCalls(f).length, 1)

  fs.writeFileSync(
    f.file,
    "## Checkpoint\n\n- Текущий шаг: 1\n\n## Acceptance criteria\n\n" +
      "- A2 [not checked] Second open criterion\n"
  )
  f.setMessages(readyTurn("msg_human", { row: "A2" }))
  markReady(f, { row: "A2" })
  await runSuccessfulTurn(f, planResume)
  assert.equal(syntheticCalls(f).length, 2)
  assert.match(syntheticCalls(f)[1].text, /A2/)

  markReady(f, { row: "A2" })
  await runSuccessfulTurn(f, planResume)
  assert.equal(syntheticCalls(f).length, 2)

  f.setMessages(readyTurn("msg_human_2", { row: "A2" }))
  markReady(f, { row: "A2", human: "msg_human_2" })
  await runSuccessfulTurn(f, planResume)
  assert.equal(syntheticCalls(f).length, 3)
})

test("a missing plan keeps the notice without a synthetic resume", async t => {
  const missing = acceptanceFixture(t)
  missing.setMessages(planTurn("msg_human"))
  fs.unlinkSync(missing.file)
  await runSuccessfulTurn(missing, planResumer(missing))

  assert.deepEqual(syntheticCalls(missing), [])
  assert.equal(missing.notices.length, 1)
  assert.match(missing.notices[0].message, /missing/i)

  const absent = acceptanceFixture(t)
  absent.setMessages(planTurn("msg_human"))
  absent.stored.clear()
  await runSuccessfulTurn(absent, planResumer(absent))

  assert.deepEqual(syntheticCalls(absent), [])
  assert.equal(absent.notices.length, 0)
})

const runRealPlanResumeHook = (
  t,
  {
    ready = true,
    planID = "audit-task",
    row = "A1",
    human = "msg_human",
    text = "Completed the first step.",
    eventType = "session.execution.succeeded",
    nested = false,
    race = null,
    expectSynthetic = ready && eventType === "session.execution.succeeded" && !race
  } = {}
) => {
  const directory = sandbox(t, "harness-plan-resume-")
  const home = sandbox(t, "harness-plan-home-")
  const plans = path.join(directory, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const plan = path.join(plans, "audit-task.md")
  fs.writeFileSync(
    plan,
    "## Checkpoint\n\n- Текущий шаг: 1\n\n## Acceptance criteria\n\n" +
      "- A1 [not checked] First open criterion\n" +
      "- A2 [not checked] Second open criterion\n"
  )
  const config = JSON.stringify({
    ready,
    planID,
    row,
    human,
    text,
    eventType,
    nested,
    race,
    expectSynthetic
  })
  const runner = `
    import { setTimeout as sleep } from "node:timers/promises";
    import plugin from ${JSON.stringify(new URL("../../opencode/harness.js", import.meta.url).href)};
    import { planKey } from ${JSON.stringify(new URL("../../opencode/plan-store.mjs", import.meta.url).href)};
    const config = ${config};
    const directory = process.env.TEST_PROJECT;
    const planFile = process.env.TEST_PLAN;
    const stored = new Map([[planKey("ses_fixture"), {
      version: 1,
      id: "audit-task",
      file: planFile,
      root: directory,
      sessionID: "ses_fixture",
      ownership: "managed",
      stage: "implementation",
      updatedAt: Date.now()
    }]]);
    const synthetics = [];
    const calls = [];
    const messages = [
      { id: config.human, type: "user", content: [{ type: "text", text: "Continue" }] },
      { type: "assistant", content: [
        { type: "tool", name: "read", state: { status: "completed", input: {} } },
        ...(config.ready && config.nested ? [{
          type: "tool",
          name: "execute",
          state: {
            status: "completed",
            input: { code: "return await tools.plan_ready({ plan, row })" },
            metadata: {
              toolCalls: [{
                tool: "plan_ready",
                status: "completed",
                input: { plan: config.planID, row: config.row }
              }]
            }
          }
        }] : []),
        ...(config.ready && !config.nested ? [{
          type: "tool",
          name: "plan_ready",
          state: { status: "completed", input: { plan: config.planID, row: config.row } }
        }] : []),
        ...(config.text ? [{ type: "text", text: config.text }] : [])
      ] }
    ];
    let contextCalls = 0;
    let notifierStarted = false;
    let raced = false;
    const mutateLate = () => {
      if (config.race === "human")
        messages.push({
          id: "msg_late",
          type: "user",
          content: [{ type: "text", text: "Late user" }]
        });
      else if (config.race === "question")
        messages[1].content.unshift({
          type: "tool",
          name: "question",
          state: { status: "completed", input: {} }
        });
    };
    const tools = new Map();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let emitted = false;
    async function* events() {
      await gate;
      if (emitted) return;
      emitted = true;
      yield { id: "evt_1", type: config.eventType, data: { sessionID: "ses_fixture" } };
    }
    const context = {
      location: { directory },
      app: { version: "2.4.2" },
      command: { transform: async () => {} },
      tool: {
        transform: async callback => callback({
          get: name => tools.get(name),
          update: (name, update) => {
            const definition = tools.get(name);
            if (definition) update(definition);
          },
          add: definition => tools.set(definition.name, definition)
        }),
        hook: async () => {}
      },
      permission: { hook: async () => {} },
      rpc: { register: async () => ({ events: { emit: async () => {} } }) },
      storage: {
        scan: async () => ({ entries: [] }),
        get: async key => {
          if (key === "plan-ready:ses_fixture") {
            notifierStarted = true;
            contextCalls = 0;
          }
          if (!raced && config.race && notifierStarted && contextCalls >= 2) {
            raced = true;
            mutateLate();
          }
          return stored.get(key);
        },
        set: async (key, value) => stored.set(key, value),
        remove: async key => stored.delete(key)
      },
      model: {
        transform: async (callback) => callback({ list: () => [] }),
        list: async () => ({ data: [] })
      },
      event: {
        subscribe: async ({ types }) =>
          types.includes("session.inbox.enqueued") ? (async function* () {})() : events()
      },
      session: {
        hook: async () => {},
        get: async () => ({
          id: "ses_fixture",
          agent: "build",
          location: { directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
        }),
        context: async () => {
          contextCalls += 1;
          return messages;
        },
        list: async () => ({ data: [], cursor: {} }),
        messages: async () => ({ data: [], cursor: {} }),
        children: async () => ({ data: [], cursor: {} }),
        prompt: async () => calls.push("prompt"),
        generate: async () => calls.push("generate"),
        compact: async () => calls.push("compact"),
        synthetic: async (input) => synthetics.push(input)
      }
    };
    const stop = await plugin.setup(context);
    if (config.ready)
      await tools.get("plan_ready").execute(
        { plan: config.planID, row: config.row },
        { sessionID: "ses_fixture" }
      );
    contextCalls = 0;
    release();
    const deadline = Date.now() + 10000;
    while (
      config.expectSynthetic &&
      Date.now() < deadline &&
      synthetics.length === 0
    ) await sleep(50);
    await sleep(config.race ? 1500 : 300);
    console.log(JSON.stringify({
      synthetics,
      calls,
      plan: planFile,
      raced,
      mark: stored.get("plan-ready:ses_fixture") ?? null
    }));
    await stop();
  `
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", runner], {
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      HOME: home,
      XDG_STATE_HOME: path.join(home, "state"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      TEST_PROJECT: directory,
      TEST_PLAN: plan
    }
  })
  return { ...result, plan }
}

test("the long-session hint is delivered to the model without a toast", async t => {
  const f = acceptanceFixture(t)
  const longSessionNotifier = createLongSessionNotifier(input =>
    f.context.session.synthetic(input)
  )

  assert.equal(await longSessionNotifier("ses_open"), true)
  assert.equal(await longSessionNotifier("ses_open"), false)

  assert.deepEqual(f.calls, [
    {
      method: "synthetic",
      value: {
        sessionID: "ses_open",
        text: LONG_SESSION_NOTICE,
        resume: false
      }
    }
  ])
  assert.equal(f.notices.length, 0)
  assert.equal(f.calls.some(call => call.method === "prompt"), false)
  assert.equal(f.calls.some(call => call.method === "generate"), false)
})

const runRealLongSessionHook = (t, { fail = false } = {}) => {
  const directory = sandbox(t, "harness-real-hook-")
  const home = sandbox(t, "harness-real-home-")
  const runner = `
    import { setTimeout as sleep } from "node:timers/promises";
    import plugin from ${JSON.stringify(new URL("../../opencode/harness.js", import.meta.url).href)};
    const directory = process.env.TEST_PROJECT;
    const now = Date.now();
    const messages = Array.from({ length: 80 }, (_, i) => ({
      id: "msg_" + i,
      type: "assistant",
      model: { providerID: "fixture", id: "model" },
      agent: "build",
      time: { created: now + i, completed: now + i + 1 },
      cost: 0,
      tokens: { input: 10, output: 1, reasoning: 1, cache: { read: 0, write: 0 } },
      content: [{ type: "text", text: "OK" }]
    }));
    const synthetics = [];
    const emits = [];
    let failFirst = process.env.TEST_FAIL === "1";
    let attempts = 0;
    let sent = 0;
    async function* events() {
      yield { id: "evt_1", type: "session.execution.succeeded", data: { sessionID: "ses_fixture" } };
      yield { id: "evt_2", type: "session.execution.succeeded", data: { sessionID: "ses_fixture" } };
    }
    const context = {
      location: { directory },
      app: { version: "2.4.2" },
      command: { transform: async () => {} },
      tool: { transform: async () => {}, hook: async () => {} },
      permission: { hook: async () => {} },
      rpc: {
        register: async () => ({
          events: { emit: (name, payload) => emits.push([name, payload]) }
        })
      },
      storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
      model: {
        transform: async (callback) => callback({ list: () => [] }),
        list: async () => ({ data: [] })
      },
      event: {
        subscribe: async ({ types }) =>
          types.includes("session.inbox.enqueued") ? (async function* () {})() : events()
      },
      session: {
        hook: async () => {},
        get: async () => ({
          id: "ses_fixture",
          location: { directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
        }),
        context: async () => messages,
        list: async () => ({ data: [] }),
        synthetic: async (input) => {
          attempts++;
          synthetics.push(input);
          if (failFirst) {
            failFirst = false;
            throw new Error("synthetic failed");
          }
          sent++;
        }
      }
    };
    const stop = await plugin.setup(context);
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && attempts < 1) await sleep(100);
    await sleep(1500);
    console.log(JSON.stringify({ synthetics, emits, attempts, sent }));
    await stop();
  `
  return spawnSync(process.execPath, ["--input-type=module", "-e", runner], {
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      HOME: home,
      XDG_STATE_HOME: path.join(home, "state"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      TEST_PROJECT: directory,
      TEST_FAIL: fail ? "1" : "0"
    }
  })
}

test("the real execution hook delivers one long-session notice without a toast", async t => {
  const result = runRealLongSessionHook(t)

  assert.equal(result.status, 0, result.stderr)
  const { synthetics, emits, attempts } = JSON.parse(result.stdout)
  assert.deepEqual(synthetics, [
    { sessionID: "ses_fixture", text: LONG_SESSION_NOTICE, resume: false }
  ])
  assert.equal(attempts, 1)
  assert.deepEqual(emits, [])
  assert.doesNotMatch(result.stderr, /long-session notice failed/)
})

test("a failed long-session delivery is logged once without a retry", async t => {
  const result = runRealLongSessionHook(t, { fail: true })

  assert.equal(result.status, 0, result.stderr)
  const { synthetics, emits, attempts, sent } = JSON.parse(result.stdout)
  assert.equal(attempts, 1)
  assert.equal(sent, 0)
  assert.equal(synthetics.length, 1)
  assert.match(result.stderr, /Harness long-session notice failed: synthetic failed/)
  assert.deepEqual(emits, [])
})


const until = async (check) => {
  for (let index = 0; index < 2000; index++) {
    if (await check()) return true
    await new Promise((resolve) => setImmediate(resolve))
  }
  return false
}

test("a pending usage observation does not block events from another session", async (t) => {
  const directory = sandbox(t, "harness-order-project-")
  const stateDirectory = sandbox(t, "harness-order-state-")
  const previousState = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = stateDirectory
  t.after(() => {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousState
  })

  const queue = []
  let wake = null
  let consumed = 0
  const push = (event) => {
    queue.push(event)
    if (wake) {
      const resolve = wake
      wake = null
      resolve()
    }
  }
  const stream = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        while (!queue.length) await new Promise((resolve) => (wake = resolve))
        consumed += 1
        return { done: false, value: queue.shift() }
      }
    })
  }
  const closedStream = { [Symbol.asyncIterator]: async function* () {} }

  let observing = null
  const observingA = new Promise((resolve) => (observing = resolve))
  let release = null
  let released = false
  const releaseGate = () => {
    released = true
    release()
  }

  const info = (sessionID) => ({
    id: sessionID,
    agent: "build",
    location: { directory },
    cost: 0,
    tokens: tokens()
  })

  const context = {
    location: { directory },
    app: { version: "2.4.2" },
    command: { transform: async () => {} },
    tool: { transform: async () => {}, hook: async () => {} },
    rpc: { register: async () => ({ events: { emit: () => {} } }) },
    storage: { scan: async () => ({ entries: [] }), get: async () => undefined },
    model: { transform: async (callback) => callback({ list: () => [] }) },
    event: {
      subscribe: async ({ types }) =>
        types.includes("session.inbox.enqueued") ? closedStream : stream
    },
    session: {
      hook: async () => {},
      get: async ({ sessionID }) => info(sessionID),
      context: async ({ sessionID }) => {
        if (sessionID !== "ses_a" || released) return []
        observing()
        await new Promise((resolve) => (release = resolve))
        return []
      },
      list: async () => ({ data: [], cursor: {} }),
      messages: async () => ({ data: [], cursor: {} }),
      children: async () => ({ data: [], cursor: {} }),
      prompt: async () => {},
      generate: async () => {},
      synthetic: async () => {}
    }
  }

  const journal = async () => {
    try {
      return await readJournal(directory, stateDirectory)
    } catch {
      return []
    }
  }
  const recorded = async (sessionID, stage) =>
    (await journal()).some((entry) => entry.sessionID === sessionID && entry.stage === stage)

  const stop = await plugin.setup(context)
  t.after(async () => {
    releaseGate()
    await stop()
  })

  push({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  await observingA
  assert.equal(await until(() => recorded("ses_a", "observe-start")), true)

  push({ type: "session.execution.succeeded", data: { sessionID: "ses_b" } })
  const beforeRelease = await until(() => recorded("ses_b", "turn-finished"))
  push({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  assert.equal(await until(() => consumed === 3), true)
  const sameSessionQueued =
    (await journal()).filter(
      (entry) => entry.sessionID === "ses_a" && entry.stage === "turn-finished"
    ).length === 1
  const blocked = await journal()

  releaseGate()
  const secondTurn = await until(
    async () =>
      (await journal()).filter(
        (entry) => entry.sessionID === "ses_a" && entry.stage === "turn-finished"
      ).length === 2
  )
  assert.equal(await until(() => recorded("ses_a", "observe-end")), true)
  assert.equal(
    beforeRelease,
    true,
    "ses_b stayed blocked until ses_a observation was released: " +
      JSON.stringify(blocked)
  )
  assert.equal(
    sameSessionQueued,
    true,
    "the second ses_a turn overtook the pending one: " + JSON.stringify(blocked)
  )
  assert.equal(secondTurn, true)
})
