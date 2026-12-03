import assert from "node:assert/strict"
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

test("child sessions are left alone", async () => {
  const f = fixture([user("u1", "x"), reasoning("a1"), idle])
  const guard = await registerEmptyResponseGuard(f.context)
  assert.equal(await guard.check("ses_1", { id: "ses_1", parentID: "ses_0" }), null)
  assert.equal(f.notices.length, 0)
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
