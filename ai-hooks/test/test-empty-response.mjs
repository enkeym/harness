import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  NOTICE,
  emptyCompletion,
  registerEmptyResponseGuard
} from "../../opencode/empty-response.mjs"

const user = (id, text) => ({ id, type: "user", text })
const say = (id, text) => ({
  id,
  type: "assistant",
  finish: "stop",
  content: [{ type: "text", text }]
})
const reasoning = (id, text = "ganti日十全）**） -.1 buttons-- -") => ({
  id,
  type: "assistant",
  finish: "stop",
  content: [{ type: "reasoning", text }]
})
const tool = (id, name = "read") => ({
  id,
  type: "assistant",
  finish: "tool-calls",
  content: [{ type: "tool", id: `t-${name}`, name, state: { status: "completed" } }]
})
const idle = { type: "idle", outcome: "succeeded" }

function fixture(messages) {
  const notices = []
  let current = messages
  const context = {
    session: {
      context: async () => current,
      synthetic: async (message) => notices.push(message)
    }
  }
  return {
    context,
    notices,
    set(next) {
      current = next
    }
  }
}

test("a reply with text is answered", () => {
  assert.equal(emptyCompletion([user("u1", "x"), say("a1", "Готово.")]), null)
  assert.equal(emptyCompletion([user("u1", "x"), say("a1", "  \n ")]), "a1")
})

test("a tool call is not an empty reply", () => {
  assert.equal(emptyCompletion([user("u1", "x"), tool("a1")]), null)
})

test("a reasoning-only stop is an empty reply", () => {
  assert.equal(emptyCompletion([user("u1", "x"), reasoning("a1")]), "a1")
})

test("only a finished assistant reply counts", () => {
  assert.equal(emptyCompletion([user("u1", "x")]), null)
  assert.equal(
    emptyCompletion([user("u1", "x"), { ...reasoning("a1"), finish: "error" }]),
    null
  )
  assert.equal(
    emptyCompletion([user("u1", "x"), { ...reasoning("a1"), error: "boom" }]),
    null
  )
})

test("a truncated length finish is not retried even without text", () => {
  const partial = { ...say("a1", "Partial answer"), finish: "length" }
  const empty = { ...reasoning("a2"), finish: "length" }
  assert.equal(emptyCompletion([user("u1", "x"), partial]), null)
  assert.equal(emptyCompletion([user("u1", "x"), empty]), null)
})

test("an empty reply gets one continuation notice", async () => {
  const f = fixture([user("u1", "x"), reasoning("a1"), idle])
  const guard = await registerEmptyResponseGuard(f.context)
  assert.equal(await guard.check("ses_1", { id: "ses_1" }), "a1")
  assert.equal(f.notices.length, 1)
  assert.equal(f.notices[0].text, NOTICE)
  assert.ok(f.notices[0].metadata.source)
})

test("the same empty reply is not retried twice", async () => {
  const f = fixture([user("u1", "x"), reasoning("a1"), idle])
  const guard = await registerEmptyResponseGuard(f.context)
  await guard.check("ses_1", { id: "ses_1" })
  assert.equal(await guard.check("ses_1", { id: "ses_1" }), null)
  assert.equal(f.notices.length, 1)
})

for (const answersOnRetry of [true, false]) {
  test(`a late subagent result gets one continuation when the retry ${answersOnRetry ? "answers" : "is empty"}`, async () => {
    const session = { id: "ses_1" }
    const initial = [user("u1", "x"), say("a1", "Готово."), idle]
    const lateResult = { type: "synthetic", text: "Child reported", metadata: { source: "subagent" } }
    const stopped = [...initial, lateResult, reasoning("a2"), idle]
    const f = fixture(stopped)
    const failures = []
    const guard = await registerEmptyResponseGuard(f.context, (...notice) => failures.push(notice))

    assert.equal(await guard.check(session.id, session), "a2")
    assert.equal(await guard.check(session.id, session), null)
    assert.equal(f.notices.length, 1)
    assert.equal(f.notices[0].text, NOTICE)
    assert.notEqual(f.notices[0].resume, false)

    const retry = answersOnRetry ? say("a3", "Учёл результат проверки.") : reasoning("a3")
    f.set([...stopped, { type: "synthetic", ...f.notices[0] }, retry, idle])
    assert.equal(await guard.check(session.id, session), null)
    assert.equal(await guard.check(session.id, session), null)
    assert.equal(f.notices.length, answersOnRetry ? 1 : 2)
    assert.equal(failures.length, answersOnRetry ? 0 : 1)
    if (!answersOnRetry) assert.equal(f.notices[1].resume, false)
  })
}

test("a synthetic result without late subagent provenance does not resume", async () => {
  const session = { id: "ses_1" }
  const f = fixture([])
  const guard = await registerEmptyResponseGuard(f.context)
  const answer = [user("u1", "x"), say("a1", "Готово.")]
  const child = { type: "synthetic", text: "Child reported", metadata: { source: "subagent" } }
  f.set([...answer, child, reasoning("a2"), idle])
  assert.equal(await guard.check(session.id, session), null)
  assert.equal(f.notices[0]?.resume, false)

  f.set([...answer, idle, { ...child, metadata: { source: "other" } }, reasoning("a3"), idle])
  assert.equal(await guard.check(session.id, session), null)
  assert.equal(f.notices[1]?.resume, false)
})

for (const state of ["pending", "submitted"]) {
  test(`a ${state} brief transition suppresses recovery of a late result`, async () => {
    const session = { id: "ses_1" }
    const child = { type: "synthetic", text: "Child reported", metadata: { source: "subagent" } }
    const f = fixture([user("u1", "x"), say("a1", "Готово."), idle, child, reasoning("a2"), idle])
    f.context.storage = { get: async (key) => key === "brief:ses_1" ? { [state]: true } : undefined }
    const guard = await registerEmptyResponseGuard(f.context)

    assert.equal(await guard.check(session.id, session), null)
    assert.equal(f.notices.length, 0)
  })
}

test("after a second empty stop the guard reports failure once and allows a new user task", async () => {
  const initial = [user("u1", "x"), reasoning("a1"), idle]
  const f = fixture(initial)
  const failures = []
  const session = { id: "ses_1" }
  const guard = await registerEmptyResponseGuard(f.context, (...notice) => failures.push(notice))
  assert.equal(await guard.check(session.id, session), "a1")

  const retried = [
    ...initial,
    { type: "synthetic", ...f.notices[0] },
    { type: "synthetic", text: "Child reported" },
    reasoning("a2"),
    idle
  ]
  f.set(retried)
  assert.equal(await guard.check(session.id, session), null)
  assert.equal(await guard.check(session.id, session), null)
  assert.equal(f.notices.length, 2)
  assert.equal(f.notices[1].resume, false)
  assert.equal(f.notices[1].text, failures[0]?.[1])
  assert.equal(failures.length, 1)

  f.set([...retried, user("u2", "new task"), reasoning("a3"), idle])
  assert.equal(await guard.check(session.id, session), "a3")
  assert.equal(f.notices.length, 3)
  assert.equal(f.notices[2].text, NOTICE)
})

test("empty child is reported once without automatic retry", async () => {
  const f = fixture([user("u1", "x"), reasoning("a1"), idle])
  const failures = []
  const guard = await registerEmptyResponseGuard(f.context, (...notice) => failures.push(notice))
  const child = { id: "ses_1", parentID: "ses_0" }
  assert.equal(await guard.check("ses_1", child), null)
  assert.equal(await guard.check("ses_1", child), null)
  assert.equal(f.notices.length, 0)
  assert.equal(failures.length, 1)
})

test("unconfirmed, superseded or interrupted terminals do not resume", async () => {
  const initial = [user("u1", "x"), reasoning("a1")]
  const f = fixture(initial)
  const guard = await registerEmptyResponseGuard(f.context)
  const session = { id: "ses_1" }
  for (const messages of [
    initial,
    [...initial, { type: "idle", outcome: "interrupted" }],
    [...initial, idle, user("u2", "new input")]
  ]) {
    f.set(messages)
    assert.equal(await guard.check(session.id, session), null)
  }
  assert.equal(f.notices.length, 0)
})

for (const [name, plan] of [
  ["completed", { version: 1, ownership: "managed", root: "/tmp", file: "/tmp/.opencode/plans/task-1.md", completedAt: Date.now() }],
  ["cancelled", { version: 1, ownership: "managed", root: "/tmp", file: "/tmp/.opencode/plans/task-1.md", completedAt: Date.now(), cancelledAt: Date.now() }]
]) {
  test(`an empty stop after a ${name} task does not auto-continue`, async () => {
    const f = fixture([user("u1", "x"), reasoning("a1"), idle])
    f.context.storage = { get: async () => plan }
    const failures = []
    const guard = await registerEmptyResponseGuard(f.context, (...notice) => failures.push(notice))
    const session = { id: "ses_1" }
    assert.equal(await guard.check(session.id, session), null)
    assert.equal(f.notices.length, 1)
    assert.equal(f.notices[0].resume, false)
    assert.equal(failures.length, 1)
  })
}

test("an empty stop after a confirmed external blocker does not auto-continue", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-empty-blocker-")))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const plans = path.join(root, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  const file = path.join(plans, "task-1.md")
  fs.writeFileSync(file, "# Plan\n")
  const plan = {
    version: 1,
    ownership: "managed",
    root,
    file,
    acceptance: { criteria: [{ id: "AC-01", text: "x" }], blockers: { "AC-01": "external service unavailable" } }
  }
  const f = fixture([user("u1", "x"), reasoning("a1"), idle])
  f.context.storage = { get: async () => plan }
  const failures = []
  const guard = await registerEmptyResponseGuard(f.context, (...notice) => failures.push(notice))
  const session = { id: "ses_1" }
  assert.equal(await guard.check(session.id, session), null)
  assert.equal(f.notices.length, 1)
  assert.equal(f.notices[0].resume, false)
  assert.equal(failures.length, 1)
})

test("a confirmed empty stop after native compaction reports without resuming", async () => {
  const f = fixture([user("u1", "x"), { type: "compaction", status: "completed" }, reasoning("a1"), idle])
  const guard = await registerEmptyResponseGuard(f.context)
  const session = { id: "ses_1" }

  assert.equal(await guard.check(session.id, session), null)
  assert.equal(await guard.check(session.id, session), null)
  assert.equal(f.notices.length, 1)
  assert.equal(f.notices[0].resume, false)
  assert.match(f.notices[0].text, /завершил ход без ответа/)
})
