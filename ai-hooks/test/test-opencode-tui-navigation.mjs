import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import plugin from "../../opencode/tui.js"

const fixture = (current, sessions, status = {}, jobs = {}) => {
  let layer
  let selected = current
  const navigations = []
  const byID = new Map(sessions.map((session) => [session.id, session]))
  const context = {
    client: { rpc: () => ({ events: { on: () => () => {} } }) },
    keymap: { layer: (factory) => { layer = factory() } },
    data: {
      session: {
        list: () => sessions,
        get: (id) => byID.get(id),
        status: (id) => status[id] ?? "idle"
      },
      job: { list: (id) => jobs[id] ?? [] }
    },
    ui: {
      toast: { show: () => {} },
      router: {
        current: () => ({ type: "session", sessionID: selected }),
        navigate: (value) => {
          navigations.push(value)
          selected = value.sessionID
        }
      }
    }
  }
  return {
    context,
    command: (bind) => layer.commands.find((item) => item.bind === bind),
    navigations,
    select: (sessionID) => { selected = sessionID }
  }
}

test("alt bracket navigation cycles active siblings and preserves nested children", async () => {
  const parent = "ses_parent"
  const sessions = [
    { id: "ses_parent", time: { created: 1 } },
    { id: "ses_a", parentID: parent, time: { created: 10 } },
    { id: "ses_b", parentID: parent, time: { created: 20 } },
    { id: "ses_c", parentID: parent, time: { created: 30 } },
    { id: "ses_idle", parentID: parent, time: { created: 40 } },
    { id: "ses_other", time: { created: 5 } },
    { id: "ses_unrelated", parentID: "ses_other", time: { created: 50 } },
    { id: "ses_grand_1", parentID: "ses_a", time: { created: 60 } },
    { id: "ses_grand_2", parentID: "ses_a", time: { created: 70 } },
    { id: "ses_empty", time: { created: 6 } }
  ]
  const status = {
    ses_a: "running",
    ses_b: "running",
    ses_c: "running",
    ses_unrelated: "running",
    ses_grand_1: "running",
    ses_grand_2: "running"
  }
  const f = fixture(parent, sessions, status)
  await plugin.setup(f.context)

  await f.command("alt+[").run()
  assert.equal(f.navigations.at(-1)?.sessionID, "ses_a")
  f.select(parent)
  await f.command("alt+]").run()
  assert.equal(f.navigations.at(-1)?.sessionID, "ses_c")

  f.select("ses_a")
  await f.command("alt+[").run()
  assert.equal(f.navigations.at(-1)?.sessionID, "ses_grand_1")
  f.select("ses_a")
  await f.command("alt+]").run()
  assert.equal(f.navigations.at(-1)?.sessionID, "ses_grand_2")

  f.select("ses_a")
  const nested = f.navigations.length
  await f.command("alt+[").run()
  assert.equal(f.navigations.length, nested + 1)
  assert.equal(f.navigations.at(-1)?.sessionID, "ses_grand_1")

  const siblingFixture = fixture("ses_a", sessions, {
    ...status,
    ses_grand_1: "idle",
    ses_grand_2: "idle"
  })
  await plugin.setup(siblingFixture.context)
  await siblingFixture.command("alt+[").run()
  assert.equal(siblingFixture.navigations.at(-1)?.sessionID, "ses_b")
  siblingFixture.select("ses_b")
  await siblingFixture.command("alt+[").run()
  assert.equal(siblingFixture.navigations.at(-1)?.sessionID, "ses_c")
  siblingFixture.select("ses_c")
  await siblingFixture.command("alt+[").run()
  assert.equal(siblingFixture.navigations.at(-1)?.sessionID, "ses_a")
  siblingFixture.select("ses_a")
  await siblingFixture.command("alt+]").run()
  assert.equal(siblingFixture.navigations.at(-1)?.sessionID, "ses_c")
  siblingFixture.select("ses_idle")
  await siblingFixture.command("alt+[").run()
  assert.equal(siblingFixture.navigations.at(-1)?.sessionID, "ses_a")
  assert.ok(!siblingFixture.navigations.some((value) => value.sessionID === "ses_idle"))
  assert.ok(!siblingFixture.navigations.some((value) => value.sessionID === "ses_unrelated"))

  const empty = fixture("ses_empty", sessions, status)
  await plugin.setup(empty.context)
  await empty.command("alt+[").run()
  await empty.command("alt+]").run()
  assert.equal(empty.navigations.length, 0)
})
