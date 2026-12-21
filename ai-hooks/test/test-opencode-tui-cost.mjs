import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import plugin, { costText, isPlanModel, subagentMetadata } from "../../opencode/tui.js"

const context = (messages, notifications, sessions = []) => {
  let layer
  const navigations = []
  const dialogs = []
  let selection
  let current = { type: "session", sessionID: "ses_test" }
  const value = {
    client: { rpc: () => ({ events: { on: () => () => {} } }) },
    keymap: { layer: (factory) => { layer = factory() } },
    data: {
      session: {
        message: { list: () => messages },
        list: () => sessions,
        get: (sessionID) => sessions.find((session) => session.id === sessionID),
        status: () => "running"
      }
    },
    ui: {
      toast: { show: (input) => notifications.push(input) },
      dialog: {
        select: async (input) => {
          dialogs.push(input)
          return selection
        }
      },
      router: {
        current: () => current,
        navigate: (input) => {
          navigations.push(input)
          current = input
        }
      }
    }
  }
  return {
    value,
    navigations,
    dialogs,
    setSelection: (value) => { selection = value },
    command: () => layer.commands.find((item) => item.slash?.name === "cost"),
    commands: () => layer.commands
  }
}

const metadataContext = (sessions, models = [], providers = []) => ({
  data: {
    session: { get: (sessionID) => sessions.find((session) => session.id === sessionID) },
    location: {
      model: { list: () => models },
      provider: { list: () => providers }
    }
  }
})

test("offers the map at startup without waiting for a turn or for the dialog to close", async () => {
  const f = context([], [])
  const location = { directory: "/project/worktree" }
  f.value.data.location = { default: () => location }
  const locations = []
  f.value.client.rpc = () => ({
    events: { on: () => () => {} },
    claimImpactMap: async (_, request) => {
      locations.push(request.location)
      return { impactMap: true }
    }
  })
  const closed = Promise.withResolvers()
  f.value.ui.dialog.alert = (input) => {
    f.dialogs.push(input)
    return closed.promise
  }

  const dispose = await plugin.setup(f.value)
  await new Promise(setImmediate)
  assert.deepEqual(locations, [location])
  assert.match(f.dialogs[0]?.message ?? "", /\/impact-map/)
  closed.resolve()
  dispose()
})

test("does not show a late map dialog after cleanup or claim without an alert API", async () => {
  const f = context([], [])
  f.value.location = { directory: "/project" }
  const claim = Promise.withResolvers()
  let claims = 0
  f.value.client.rpc = () => ({
    events: { on: () => () => {} },
    claimImpactMap: () => {
      claims++
      return claim.promise
    }
  })
  const disposeWithoutDialog = await plugin.setup(f.value)
  assert.equal(claims, 0)
  disposeWithoutDialog()

  f.value.ui.dialog.alert = async (input) => { f.dialogs.push(input) }
  const dispose = await plugin.setup(f.value)
  dispose()
  claim.resolve({ impactMap: true })
  await new Promise(setImmediate)
  assert.equal(claims, 1)
  assert.deepEqual(f.dialogs, [])
})

test("retries the map claim when the server plugin is still starting", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const f = context([], [])
  f.value.location = { directory: "/project" }
  f.value.ui.dialog.alert = async (input) => { f.dialogs.push(input) }
  let claims = 0
  f.value.client.rpc = () => ({
    events: { on: () => () => {} },
    claimImpactMap: async () => {
      if (++claims === 1) throw Object.assign(new Error("RPC is unavailable"), { type: "rpc.unavailable" })
      return { impactMap: true }
    }
  })

  const dispose = await plugin.setup(f.value)
  assert.equal(claims, 1)
  t.mock.timers.runAll()
  await new Promise(setImmediate)
  assert.equal(claims, 2)
  assert.equal(f.dialogs.length, 1)
  dispose()
})

test("offers a model after a turn in the open parent session and saves the selected model", async () => {
  const notifications = []
  const f = context([], notifications, [
    { id: "ses_test" },
    { id: "ses_child", parentID: "ses_test" }
  ])
  let onSucceeded
  const saved = []
  const locations = []
  f.value.data.on = (type, handler) => {
    assert.equal(type, "session.execution.succeeded")
    onSucceeded = handler
    return () => { onSucceeded = undefined }
  }
  f.value.client.rpc = () => ({
    events: { on: () => () => {} },
    claimModel: async (_, { location }) => {
      locations.push(location)
      return {
        models: [{ title: "Test model", value: "test/model" }]
      }
    },
    saveModel: async ({ value }, { location }) => {
      locations.push(location)
      saved.push(value)
      return { saved: true, applied: true }
    }
  })
  f.setSelection("test/model")
  const dispose = await plugin.setup(f.value)

  await onSucceeded?.({ data: { sessionID: "ses_child" } })
  assert.equal(f.dialogs.length, 0)
  const location = { directory: "/project/worktree" }
  await onSucceeded?.({ data: { sessionID: "ses_test" }, location })
  assert.match(notifications[0]?.message ?? "", /Модель сохранена и применена/)
  assert.equal(notifications[0]?.variant, "success")
  assert.equal(f.dialogs[0].options[0].value, "")
  assert.deepEqual(saved, ["test/model"])
  assert.deepEqual(locations, [location, location])
  dispose()
  assert.equal(onSucceeded, undefined)
})

test("cancelling the default model offer falls back to the session model without a warning", async () => {
  const notifications = []
  const f = context([], notifications, [{ id: "ses_test" }])
  let onSucceeded
  const saved = []
  f.value.data.on = (type, handler) => {
    assert.equal(type, "session.execution.succeeded")
    onSucceeded = handler
    return () => { onSucceeded = undefined }
  }
  f.value.client.rpc = () => ({
    events: { on: () => () => {} },
    claimModel: async () => ({
      models: [{ title: "Test model", value: "test/model" }]
    }),
    saveModel: async ({ value }) => {
      saved.push(value)
      return { saved: true }
    }
  })
  await plugin.setup(f.value)

  await onSucceeded?.({ data: { sessionID: "ses_test" } })
  assert.equal(f.dialogs.length, 1)
  assert.match(f.dialogs[0].title, /compaction\/handoff/)
  assert.deepEqual(saved, [])
  assert.equal(notifications.some(({ variant }) => variant === "warning"), false)
})

test("choosing the session model in the default model offer keeps the fallback without saving", async () => {
  const notifications = []
  const f = context([], notifications, [{ id: "ses_test" }])
  let onSucceeded
  const saved = []
  f.value.data.on = (type, handler) => {
    assert.equal(type, "session.execution.succeeded")
    onSucceeded = handler
    return () => { onSucceeded = undefined }
  }
  f.value.client.rpc = () => ({
    events: { on: () => () => {} },
    claimModel: async () => ({
      models: [{ title: "Test model", value: "test/model" }]
    }),
    saveModel: async ({ value }) => {
      saved.push(value)
      return { saved: true }
    }
  })
  f.setSelection("")
  await plugin.setup(f.value)

  await onSucceeded?.({ data: { sessionID: "ses_test" } })
  assert.deepEqual(saved, [])
  assert.match(notifications.at(-1)?.message ?? "", /модель текущей сессии/)
})

test("/cost recomputes the open session from message time and tariffs", async () => {
  const notifications = []
  const messages = [
    {
      role: "assistant",
      modelID: "deepseek-flash",
      agent: "build",
      time: { created: Date.parse("2026-11-02T12:00:00Z") },
      tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 5 } },
      cost: 0.1
    }
  ]
  const f = context(messages, notifications)
  await plugin.setup(f.value)
  await f.command().run()

  assert.equal(notifications.length, 1)
  assert.match(notifications[0].message, /Всего \$0\.000003/)
  assert.match(notifications[0].message, /cacheRead \$0\.000000/)
  assert.match(notifications[0].message, /панель \$0\.100000/)
  assert.match(notifications[0].message, /без тарифа: 0/)
  assert.match(notifications[0].message, /сейчас (пик|непик)/)
  assert.match(notifications[0].message, /deepseek-flash \/ build: 1 сообщ\., \$0\.000003, \$0\.000003 за сообщение/)
  assert.equal(notifications[0].variant, "info")
})

test("/cost reports messages without a known tariff instead of a zero total", async () => {
  const notifications = []
  const f = context(
    [{ role: "assistant", modelID: "unknown-model", time: { created: Date.now() }, tokens: { input: 1, output: 1, cache: { read: 0 } } }],
    notifications
  )
  await plugin.setup(f.value)
  await f.command().run()

  assert.match(notifications[0].message, /Нет сообщений с известным тарифом/)
  assert.match(notifications[0].message, /без тарифа: 1/)
  assert.equal(notifications[0].variant, "warning")
})

test("plan meters are reserved for the Go subscription provider", () => {
  assert.equal(isPlanModel({ providerID: "opencode-go", id: "deepseek-v4.1-flash" }), true)
  assert.equal(isPlanModel({ providerID: "deepseek", id: "deepseek-flash" }), false)
  assert.equal(isPlanModel(undefined), false)
})

test("non-plan models show their session spend instead of the plan meters", () => {
  assert.equal(costText(0.000123), "$0.000123")
  assert.equal(costText(0), "")
  assert.equal(costText(undefined), "")
  assert.equal(costText(Number.NaN), "")
})

test("the TUI cycles active subagent tabs", async () => {
  const sessions = [
    { id: "ses_test", agent: "build", time: { created: 0 } },
    { id: "ses_one", parentID: "ses_test", agent: "general", time: { created: 1 } },
    { id: "ses_two", parentID: "ses_test", agent: "explore", time: { created: 2 } }
  ]
  const f = context([], [], sessions)
  await plugin.setup(f.value)

  assert.ok(f.commands().some((item) => item.slash?.name === "cost"))
  const next = f.commands().find((item) => item.id === "harness.agent.next")
  const previous = f.commands().find((item) => item.id === "harness.agent.previous")
  assert.equal(next.bind, "alt+[")
  assert.equal(previous.bind, "alt+]")
  assert.deepEqual(
    f.commands().filter((item) => item.bind?.startsWith("alt+")).map((item) => item.bind),
    ["alt+[", "alt+]", "alt+х", "alt+ъ", "alt+{", "alt+}", "alt+n", "alt+b", "alt+т", "alt+и"]
  )

  next.run()
  assert.equal(f.navigations.at(-1).sessionID, "ses_one")
  next.run()
  assert.equal(f.navigations.at(-1).sessionID, "ses_two")
  next.run()
  assert.equal(f.navigations.at(-1).sessionID, "ses_one")
  previous.run()
  assert.equal(f.navigations.at(-1).sessionID, "ses_two")
})

test("the subagent dialog shows each confirmed model and requested effort", async () => {
  const sessions = [
    {
      id: "ses_test",
      agent: "build",
      model: { providerID: "provider", id: "parent", variant: "high" },
      time: { created: 0 }
    },
    {
      id: "ses_one",
      parentID: "ses_test",
      agent: "explore-high",
      model: { providerID: "provider", id: "child", variant: "low" },
      time: { created: 1 }
    },
    {
      id: "ses_two",
      parentID: "ses_test",
      agent: "explore-max",
      model: { providerID: "provider", id: "child", variant: "max" },
      time: { created: 2 }
    },
    {
      id: "ses_three",
      parentID: "ses_test",
      agent: "general",
      model: { providerID: "provider", id: "child", variant: "default" },
      time: { created: 3 }
    },
    {
      id: "ses_four",
      parentID: "ses_test",
      agent: "explore-high",
      time: { created: 4 }
    },
    {
      id: "ses_five",
      parentID: "ses_test",
      agent: "harness-explore-high",
      model: { providerID: "provider", id: "child", variant: "low" },
      time: { created: 5 }
    }
  ]
  const f = context([], [], sessions)
  await plugin.setup(f.value)
  f.setSelection("ses_one")
  const command = f.commands().find((item) => item.id === "harness.subagents")

  await command.run()

  assert.equal(f.dialogs.length, 1)
  assert.equal(f.dialogs[0].title, "Subagents")
  assert.deepEqual(
    f.dialogs[0].options.map((option) => option.title),
    [
      "explore-high: provider/child#low · запрошен high",
      "explore-max: provider/child#max",
      "general: provider/child · вариант по умолчанию · запрошен low",
      "explore-high: модель уточняется · запрошен high",
      "harness-explore-high: provider/child#low · запрошен high"
    ]
  )
  assert.deepEqual(
    f.dialogs[0].options.map((option) => option.value),
    ["ses_one", "ses_two", "ses_three", "ses_four", "ses_five"]
  )
  assert.equal(f.navigations.at(-1).sessionID, "ses_one")

  sessions[0].model = { providerID: "provider", id: "other", variant: "max" }
  await command.run()
  assert.equal(f.navigations.at(-1).sessionID, "ses_one")
  assert.equal(f.dialogs[1].options[0].title, "explore-high: provider/child#low · запрошен high")
})

test("a subagent session shows its confirmed model, provider and effort", () => {
  const sessions = [
    {
      id: "ses_test",
      agent: "build",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" }
    },
    {
      id: "ses_one",
      parentID: "ses_test",
      agent: "explore-high",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" }
    }
  ]
  const value = metadataContext(
    sessions,
    [{ providerID: "opencode-go", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1017" }],
    [{ id: "opencode-go", name: "OpenCode Go" }]
  )

  assert.deepEqual(subagentMetadata(value, "ses_one"), {
    model: "DeepSeek V4.1 Flash 1017",
    provider: "OpenCode Go",
    variant: "high"
  })
  assert.equal(subagentMetadata(value, "ses_test"), undefined)
})

test("subagent metadata falls back to raw identifiers and hides the default variant", () => {
  const sessions = [
    {
      id: "ses_one",
      parentID: "ses_test",
      agent: "general",
      model: { providerID: "provider", id: "child", variant: "default" }
    }
  ]
  const value = metadataContext(sessions)

  assert.deepEqual(subagentMetadata(value, "ses_one"), {
    model: "child",
    provider: "provider",
    variant: undefined
  })
})
