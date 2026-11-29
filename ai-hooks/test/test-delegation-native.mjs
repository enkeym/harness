import "./env-isolate.mjs"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { callEvent, fixtureMcp, startNativeFixture, textEvent } from "./opencode-native-fixture.mjs"
import { readConfig } from "../../opencode/config.mjs"

const reference = { providerID: "fixture", id: "model" }

const nativeConfig = (baseURL) => ({
  model: reference,
  providers: {
    fixture: {
      package: "@ai-sdk/openai",
      settings: { baseURL, apiKey: "fixture-key" },
      models: {
        model: { modelID: "model", limit: { context: 1000000, output: 1000 } },
        executor: {
          modelID: "executor",
          capabilities: { tools: true },
          limit: { context: 1000000, output: 1000 }
        }
      }
    }
  }
})

const contextOf = async (fixture, sessionID) =>
  (await fixture.api("/session/" + sessionID + "/context")).data

const toolsOf = (turn, name) =>
  turn
    .filter((entry) => entry.type === "assistant")
    .flatMap((entry) => entry.content ?? [])
    .filter((part) => part.type === "tool" && part.name === name)

const childFrom = (serialized, sessionID) =>
  [...serialized.matchAll(/ses_[A-Za-z0-9]+/g)]
    .map((match) => match[0])
    .find((id) => id !== sessionID)

async function waitFor(fixture, predicate, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (!(await predicate()) && Date.now() < deadline) await setTimeout(25)
  assert.ok(await predicate(), fixture.log())
}

const toolNames = (input) =>
  (input.tools ?? []).map((tool) => tool.function?.name ?? tool.name)

const latestPrompt = (input) => {
  const items = Array.isArray(input.input) ? input.input : []
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item?.role !== "user") continue
    const text = JSON.stringify(item.content ?? "")
    if (text.includes("A31_")) return text
  }
  return ""
}

async function parentSession(fixture, permissions) {
  return (await fixture.api("/session", {
    agent: "build",
    model: reference,
    title: "A43 scenario",
    location: { directory: fixture.directory },
    ...(permissions ? { permissions } : {})
  })).data.id
}

async function prompt(fixture, sessionID, text) {
  await fixture.api("/session/" + sessionID + "/prompt", { text })
  await fixture.api("/experimental/session/" + sessionID + "/wait", {})
  return contextOf(fixture, sessionID)
}

const terminalReports = async (fixture, parentID, childID) =>
  (await contextOf(fixture, parentID)).filter(
    (entry) =>
      entry.type === "synthetic" &&
      entry.metadata?.source === "subagent" &&
      entry.metadata?.childID === childID &&
      !/state="running"/.test(entry.text ?? "")
  )

test("a running direct Explore child accepts an omitted-agent native follow-up", async (t) => {
  let releaseChild
  const childRelease = new Promise((resolve) => { releaseChild = resolve })
  let launched = false
  let followedUp = false
  let refined = false
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: nativeConfig,
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const sessionID = requests[requests.length - 1].fixtureSessionID
      if (input.model === "executor") {
        if (serialized.includes("A43_CHILD_FOLLOWUP")) {
          refined = true
          return textEvent(input.model, "A43 refined report")
        }
        await childRelease
        return textEvent(input.model, "A43 first draft")
      }
      if (!serialized.includes("A43_PARENT")) return textEvent(input.model, "fixture")
      if (!launched) {
        launched = true
        return callEvent(input.model, "subagent", {
          agent: "explore",
          description: "First round",
          prompt: "A43_CHILD_FIRST",
          model: "fixture/executor#low"
        })
      }
      const child = childFrom(serialized, sessionID)
      if (child && !followedUp) {
        followedUp = true
        return callEvent(input.model, "subagent", {
          prompt: "A43_CHILD_FOLLOWUP",
          sessionID: child
        })
      }
      return textEvent(input.model, "A43 parent done")
    }
  })
  const parentID = await parentSession(fixture)

  const turn = await prompt(fixture, parentID, "A43_PARENT")
  const tools = toolsOf(turn, "subagent")
  assert.equal(tools.length, 2)
  const [first, second] = tools
  assert.equal(first.state?.status, "completed")
  assert.equal(second.state?.status, "completed", JSON.stringify(second.state))
  const childID = first.state?.metadata?.sessionID
  assert.match(childID, /^ses_/)
  assert.equal(first.state?.metadata?.agent, "explore")
  assert.equal(second.state?.metadata?.sessionID, childID)
  assert.equal(second.state?.metadata?.agent, "explore")
  assert.equal(second.state?.input?.sessionID, childID)
  assert.doesNotMatch(JSON.stringify(turn), /Wait for the current report/)

  releaseChild()
  await waitFor(fixture, () => refined)
  const reports = () => terminalReports(fixture, parentID, childID)
  await waitFor(fixture, async () => (await reports()).length > 0)
  const delivered = await reports()
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /state="completed"/)
  assert.match(delivered[0].text, /A43 refined report/)
  assert.doesNotMatch(delivered[0].text, /A43 first draft/)

  const childRequests = fixture.requests.filter(
    (value) => value.model === "executor" && value.fixtureSessionID
  )
  assert.deepEqual(
    [...new Set(childRequests.map((value) => value.fixtureSessionID))],
    [childID]
  )
  assert.ok(childRequests.some((value) =>
    JSON.stringify(value).includes("A43_CHILD_FOLLOWUP")
  ))
})

test("native follow-up changes the same child variant after compaction and leaves its parallel sibling alone", async (t) => {
  let releaseChildren
  const initialRuns = new Promise(resolve => { releaseChildren = resolve })
  const pending = []
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: baseURL => {
      const config = nativeConfig(baseURL)
      config.providers.fixture.models.executor.variants = ["low", "high", "max"]
        .map(id => ({ id, body: { reasoning_effort: id } }))
      return config
    },
    handler: async input => {
      if (input.model === "executor") {
        await initialRuns
        return textEvent(input.model, "Fixture executor report.")
      }
      const next = pending.shift()
      return next ? callEvent(input.model, "subagent", next) : textEvent(input.model, "Fixture parent report.")
    }
  })
  const parentID = await parentSession(fixture)
  const subagent = (prompt, model, sessionID) => ({
    agent: "explore",
    description: prompt,
    prompt,
    model: `fixture/executor#${model}`,
    ...(sessionID ? { sessionID } : {})
  })
  const childOf = (turn, marker) => {
    const tool = toolsOf(turn, "subagent").find(part => part.state.input.prompt === marker)
    assert.equal(tool?.state.status, "completed", JSON.stringify(tool?.state))
    return tool.state.metadata.sessionID
  }
  const modelOf = async id => (await fixture.api(`/session/${id}`)).data.model
  const requestsFor = (id, marker, start = 0) => fixture.requests.slice(start).find(request =>
    request.fixtureSessionID === id && request.model === "executor" && JSON.stringify(request).includes(marker)
  )

  pending.push(subagent("E_INITIAL_LOW", "low"), subagent("E_SIBLING_HIGH", "high"))
  const initial = await prompt(fixture, parentID, "Start two independent readers.")
  const child = childOf(initial, "E_INITIAL_LOW")
  const sibling = childOf(initial, "E_SIBLING_HIGH")
  assert.notEqual(child, sibling)
  await fixture.wait(() => requestsFor(child, "E_INITIAL_LOW") && requestsFor(sibling, "E_SIBLING_HIGH"))
  assert.equal(requestsFor(child, "E_INITIAL_LOW").reasoning_effort, "low")
  assert.equal(requestsFor(sibling, "E_SIBLING_HIGH").reasoning_effort, "high")
  releaseChildren()
  await waitFor(fixture, async () =>
    (await terminalReports(fixture, parentID, child)).length === 1 &&
    (await terminalReports(fixture, parentID, sibling)).length === 1
  )

  for (const [index, effort] of ["high", "max", "high", "low"].entries()) {
    if (index === 1) {
      await fixture.api(`/session/${child}/compact`, {})
      await fixture.api(`/experimental/session/${child}/wait`, {})
      assert.ok((await contextOf(fixture, child)).some(entry => entry.type === "compaction"))
      assert.equal((await modelOf(child)).variant, "high")
    }
    const marker = `E_VARIANT_${index}_${effort}`
    const start = fixture.requests.length
    pending.push(subagent(marker, effort, child))
    const turn = await prompt(fixture, parentID, `Continue reader round ${index + 1}.`)
    assert.equal(childOf(turn, marker), child)
    await fixture.wait(() => requestsFor(child, marker, start))
    assert.equal(requestsFor(child, marker, start).reasoning_effort, effort)
    assert.deepEqual(await modelOf(child), { ...reference, id: "executor", variant: effort })
    await waitFor(fixture, async () => (await terminalReports(fixture, parentID, child)).length === index + 2)
  }

  assert.equal((await modelOf(sibling)).variant, "high")
  const children = (await fixture.api(`/session?parentID=${parentID}`)).data
  assert.deepEqual(new Set(children.map(item => item.id)), new Set([child, sibling]))
})

test("a native interruption of a steered child frees the slot without a second writer", async (t) => {
  let cancelledChild
  let launched = false
  let followedUp = false
  let replaced = false
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      ...nativeConfig(baseURL),
      permissions: [{ action: "shell", resource: "*", effect: "allow" }]
    }),
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const sessionID = requests[requests.length - 1].fixtureSessionID
      if (input.model === "executor") {
        if (serialized.includes("A43_CANCEL_REPLACEMENT_CHILD"))
          return textEvent(input.model, "replacement done")
        return new Promise(() => {})
      }
      if (!serialized.includes("A43_CANCEL")) return textEvent(input.model, "fixture")
      if (!launched) {
        launched = true
        return callEvent(input.model, "subagent", {
          agent: "general",
          description: "Cancel probe",
          prompt: "A43_CANCEL_CHILD",
          model: "fixture/executor#low"
        })
      }
      if (!followedUp) {
        const child = childFrom(serialized, sessionID)
        if (child) {
          followedUp = true
          cancelledChild = child
          return callEvent(input.model, "subagent", {
            agent: "general",
            description: "Cancel follow-up",
            prompt: "A43_CANCEL_FOLLOWUP",
            sessionID: child
          })
        }
      }
      if (!replaced && serialized.includes("A43_CANCEL_REPLACEMENT")) {
        replaced = true
        return callEvent(input.model, "subagent", {
          agent: "general",
          description: "Replacement writer",
          prompt: "A43_CANCEL_REPLACEMENT_CHILD",
          model: "fixture/executor#low"
        })
      }
      return textEvent(input.model, "A43 cancel parent done")
    }
  })
  const parentID = await parentSession(fixture)

  const turn = await prompt(fixture, parentID, "A43_CANCEL_PARENT")
  const tools = toolsOf(turn, "subagent")
  assert.equal(tools.length, 2)
  const [first, second] = tools
  assert.equal(first.state?.status, "completed")
  assert.equal(second.state?.status, "completed", JSON.stringify(second.state))
  const childID = first.state?.metadata?.sessionID
  assert.equal(childID, cancelledChild)
  assert.equal(second.state?.metadata?.sessionID, childID)
  assert.doesNotMatch(JSON.stringify(turn), /Wait for the current report/)

  const interrupted = await fixture.api(
    "/session/" + childID + "/interrupt",
    undefined,
    "POST"
  )
  assert.equal(interrupted.interrupted, true)
  await waitFor(fixture, async () =>
    (await terminalReports(fixture, parentID, childID))
      .some((entry) => entry.metadata?.state === "cancelled")
  )

  const replacementTurn = await prompt(fixture, parentID, "A43_CANCEL_REPLACEMENT")
  const replacement = toolsOf(replacementTurn, "subagent").at(-1)
  assert.equal(replacement.state?.status, "completed", JSON.stringify(replacement.state))
  assert.doesNotMatch(
    JSON.stringify(replacement.state),
    /Wait for the current report|writer is already active/
  )
  assert.notEqual(replacement.state?.metadata?.sessionID, childID)
  await waitFor(fixture, async () =>
    (await terminalReports(
      fixture,
      parentID,
      replacement.state.metadata.sessionID
    )).length > 0
  )
})

test("a native child failure after a follow-up frees the slot", async (t) => {
  let launched = false
  let followedUp = false
  let replaced = false
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: nativeConfig,
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const sessionID = requests[requests.length - 1].fixtureSessionID
      if (input.model === "executor") {
        if (serialized.includes("A43_FAIL_REPLACEMENT_CHILD"))
          return textEvent(input.model, "replacement done")
        if (serialized.includes("A43_FAIL_CHILD_TWO"))
          return { error: "A43 fixture provider failure" }
        return textEvent(input.model, "A43 first round")
      }
      if (!serialized.includes("A43_FAIL")) return textEvent(input.model, "fixture")
      if (!launched) {
        launched = true
        return callEvent(input.model, "subagent", {
          agent: "general",
          description: "Failure probe",
          prompt: "A43_FAIL_CHILD_ONE",
          model: "fixture/executor#low"
        })
      }
      if (!followedUp) {
        const child = childFrom(serialized, sessionID)
        if (child) {
          followedUp = true
          return callEvent(input.model, "subagent", {
            agent: "general",
            description: "Failure follow-up",
            prompt: "A43_FAIL_CHILD_TWO",
            sessionID: child
          })
        }
      }
      if (!replaced && serialized.includes("A43_FAIL_REPLACEMENT")) {
        replaced = true
        return callEvent(input.model, "subagent", {
          agent: "general",
          description: "Replacement writer",
          prompt: "A43_FAIL_REPLACEMENT_CHILD",
          model: "fixture/executor#low"
        })
      }
      return textEvent(input.model, "A43 fail parent done")
    }
  })
  const parentID = await parentSession(fixture)

  const turn = await prompt(fixture, parentID, "A43_FAIL_PARENT")
  const tools = toolsOf(turn, "subagent")
  assert.equal(tools.length, 2)
  const childID = tools[0].state?.metadata?.sessionID
  assert.equal(tools[1].state?.status, "completed", JSON.stringify(tools[1].state))
  assert.equal(tools[1].state?.metadata?.sessionID, childID)
  assert.doesNotMatch(JSON.stringify(turn), /Wait for the current report/)

  await waitFor(fixture, async () =>
    (await terminalReports(fixture, parentID, childID))
      .some((entry) => entry.metadata?.state === "error")
  )

  const replacementTurn = await prompt(fixture, parentID, "A43_FAIL_REPLACEMENT")
  const replacement = toolsOf(replacementTurn, "subagent").at(-1)
  assert.equal(replacement.state?.status, "completed", JSON.stringify(replacement.state))
  assert.doesNotMatch(
    JSON.stringify(replacement.state),
    /Wait for the current report|writer is already active/
  )
})

test("a native Explore child runs the isolated check after the root source edit", async (t) => {
  let phase = 0
  let childID = null
  let rootSession = null
  let checkCalled = false
  let checkRequest = null
  let checkSession = null
  let readCalled = false
  let allowRead
  const readAllowed = new Promise(resolve => { allowRead = resolve })
  let releaseChild
  const childRelease = new Promise((resolve) => { releaseChild = resolve })
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      ...nativeConfig(baseURL),
      agents: {
        explore: {
          permissions: [
            { action: "isolated_check", resource: "*", effect: "allow" }
          ]
        }
      }
    }),
    prepare: (configDirectory) => {
      const harnessURL = pathToFileURL(
        path.resolve(import.meta.dirname, "../../opencode/harness.js")
      ).href
      const storeURL = pathToFileURL(
        path.resolve(import.meta.dirname, "../../opencode/plan-store.mjs")
      ).href
      fs.writeFileSync(
        path.join(configDirectory, "plugins/harness/server.mjs"),
        `import harness from ${JSON.stringify(harnessURL)}
import fs from "node:fs"
import path from "node:path"
const store = await import(${JSON.stringify(storeURL)})
export default {
  id: "harness",
  setup: async (context) => {
    await context.session.hook("prompt", async (event) => {
      const current = await context.session.get({ sessionID: event.sessionID }).catch(() => null)
      if (!String(event.prompt?.text ?? "").includes("A27_NATIVE_SEED")) return
      if (!current || current.parentID || current.agent !== "build") return
      if (await store.readPlan(context, current.id)) return
      const plan = await store.createPlan(context, {
        sessionID: current.id,
        directory: current.location?.directory ?? context.location.directory,
        objective: "Prove the native isolated check route.",
        stage: "implementation"
      })
      fs.appendFileSync(plan.file, "\\n## Acceptance criteria\\n\\n- C1 [closed] the fixture reports the new bytes | check: test node --test --test-name-pattern=\\"^reports the new bytes$\\" check.test.mjs | inputs: src/target.js, check.test.mjs | test: node --test --test-name-pattern=\\"^reports the new bytes$\\" check.test.mjs => 1 passed\\n")
    })
    return harness.setup(context)
  }
}
`
      )
    },
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const sessionID = requests[requests.length - 1].fixtureSessionID
      if (input.model !== "executor") return textEvent(input.model, "unexpected model")
      if (!rootSession && serialized.includes("A27_NATIVE_SEED")) rootSession = sessionID
      if (sessionID !== rootSession) {
        if (serialized.includes("A27_NATIVE_CHILD_CHECK")) {
          checkRequest = checkRequest ?? input
          checkSession = checkSession ?? sessionID
          if (!checkCalled) {
            checkCalled = true
            return callEvent(input.model, "isolated_check", { criterionID: "C1" })
          }
          return textEvent(input.model, "A27_CHECK_DONE")
        }
        if (!readCalled) {
          readCalled = true
          await readAllowed
          return callEvent(input.model, "read", { path: "src/target.js", offset: 1, limit: 5 })
        }
        await childRelease
        return textEvent(input.model, "A27_READ_DONE")
      }
      if (!serialized.includes("A27_NATIVE_SEED")) return textEvent(input.model, "idle")
      if (phase === 0) {
        phase = 1
        return callEvent(input.model, "subagent", {
          agent: "explore",
          description: "Read the source",
          prompt: "A27_NATIVE_CHILD_READ",
          model: "fixture/executor#low"
        })
      }
      if (phase === 1) {
        childID = childFrom(serialized, sessionID)
        allowRead()
        await waitFor(fixture, async () => toolsOf(await contextOf(fixture, childID), "read")
          .some(tool => tool.state.status === "completed"))
        phase = 2
        return callEvent(input.model, "edit", {
          path: "src/target.js",
          oldString: 'export const value = "old bytes"',
          newString: 'export const value = "new bytes"'
        })
      }
      if (phase === 2) {
        phase = 3
        return callEvent(input.model, "subagent", {
          agent: "explore",
          description: "Run the isolated check",
          prompt: "A27_NATIVE_CHILD_CHECK",
          sessionID: childID
        })
      }
      return textEvent(input.model, "A27 native parent done")
    }
  })
  const directory = fixture.directory
  fs.mkdirSync(path.join(directory, "src"), { recursive: true })
  fs.writeFileSync(path.join(directory, "src/target.js"), 'export const value = "old bytes"\n')
  fs.writeFileSync(path.join(directory, "keep.txt"), "original\n")
  fs.writeFileSync(
    path.join(directory, "check.test.mjs"),
    `import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { value } from "./src/target.js"

test("reports the new bytes", () => {
  const original = ${JSON.stringify(path.join(directory, "keep.txt"))}
  assert.equal(value, "new bytes")
  assert.throws(() => fs.writeFileSync(original, "tampered"))
  assert.throws(() => fs.writeFileSync("src/target.js", "tampered"))
  assert.throws(() => fs.writeFileSync("check.test.mjs", "tampered"))
  const link = path.join(os.tmpdir(), "link-" + process.pid)
  fs.symlinkSync(original, link)
  assert.throws(() => fs.writeFileSync(link, "tampered"))
  const temp = path.join(os.tmpdir(), "private-" + process.pid)
  fs.writeFileSync(temp, "private")
  assert.equal(fs.readFileSync(temp, "utf8"), "private")
})
`
  )
  const parentID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "executor" },
    title: "A27 native scenario",
    location: { directory }
  })).data.id
  const turn = await prompt(fixture, parentID, "A27_NATIVE_SEED run the check")
  await waitFor(fixture, async () =>
    toolsOf(await contextOf(fixture, parentID), "subagent").length >= 2
  )
  releaseChild()
  await waitFor(fixture, () => checkRequest !== null)
  const names = (checkRequest.tools ?? []).map((tool) => tool.function?.name ?? tool.name)
  assert.ok(names.includes("isolated_check"), names.join(","))
  assert.equal(names.includes("execute"), false, names.join(","))
  const childSession = checkSession
  await waitFor(fixture, async () =>
    toolsOf(await contextOf(fixture, childSession), "isolated_check").some(
      (tool) => tool.state?.status === "completed"
    )
  )
  const childTurn = await contextOf(fixture, childSession)
  const checked = toolsOf(childTurn, "isolated_check").at(-1)
  const output = JSON.parse(checked.state.content[0].text)
  assert.equal(checkCalled, true)
  assert.equal(output.isolated, true)
  assert.equal(output.ok, true)
  assert.equal(output.exitCode, 0)
  assert.match(output.output, /pass 1/)
  assert.equal(fs.readFileSync(path.join(directory, "keep.txt"), "utf8"), "original\n")
  assert.equal(
    fs.readFileSync(path.join(directory, "src/target.js"), "utf8"),
    'export const value = "new bytes"\n'
  )
  assert.match(JSON.stringify(turn), /A27 native parent done/)
})

test("an omitted-agent General follow-up keeps the child's inherited permission refusal", async (t) => {
  const launched = new Set()
  let followedUp = false
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL) => ({
      ...nativeConfig(baseURL),
      permissions: [{ action: "shell", resource: "*", effect: "allow" }]
    }),
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const sessionID = requests[requests.length - 1].fixtureSessionID
      const once = (token, build) => {
        if (!serialized.includes(token) || launched.has(token)) return null
        launched.add(token)
        return build()
      }
      if (input.model === "executor") {
        return once("A43_PERM_CHILD_ONE", () =>
          callEvent(input.model, "shell", { command: "touch a43-denied-one" })
        ) ?? once("A43_PERM_CHILD_TWO", () =>
          callEvent(input.model, "shell", { command: "touch a43-denied-two" })
        ) ?? textEvent(input.model, "child done")
      }
      if (!serialized.includes("A43_PERM")) return textEvent(input.model, "fixture")
      const launch = once("A43_PERM_PARENT", () =>
        callEvent(input.model, "subagent", {
          agent: "general",
          description: "Permission probe",
          prompt: "A43_PERM_CHILD_ONE",
          model: "fixture/executor#low"
        })
      )
      if (launch) return launch
      const child = childFrom(serialized, sessionID)
      if (child && !followedUp) {
        followedUp = true
        return callEvent(input.model, "subagent", {
          description: "Permission follow-up",
          prompt: "A43_PERM_CHILD_TWO",
          sessionID: child
        })
      }
      return textEvent(input.model, "parent done")
    }
  })
  const permissions = [{ action: "shell", resource: "touch a43-denied*", effect: "deny" }]
  const parentID = await parentSession(fixture, permissions)

  const turn = await prompt(fixture, parentID, "A43_PERM_PARENT")
  const tools = toolsOf(turn, "subagent")
  assert.equal(tools.length, 2)
  const childID = tools[0].state?.metadata?.sessionID
  assert.equal(tools[1].state?.status, "completed", JSON.stringify(tools[1].state))
  assert.equal(tools[1].state?.metadata?.sessionID, childID)
  assert.equal(tools[1].state?.metadata?.agent, "general")
  assert.doesNotMatch(JSON.stringify(turn), /Wait for the current report/)

  await waitFor(fixture, async () =>
    (await terminalReports(fixture, parentID, childID)).length > 0
  )
  const childTurn = await contextOf(fixture, childID)
  const shells = toolsOf(childTurn, "shell")
  assert.deepEqual(
    shells.map((tool) => tool.state?.input?.command).sort(),
    ["touch a43-denied-one", "touch a43-denied-two"]
  )
  for (const shell of shells) {
    assert.equal(shell.state?.status, "error")
    assert.ok(shell.state?.error?.message)
  }
  assert.equal(fs.existsSync(path.join(fixture.directory, "a43-denied-one")), false)
  assert.equal(fs.existsSync(path.join(fixture.directory, "a43-denied-two")), false)
  const childPermissions = (await fixture.api("/session/" + childID)).data.permissions
  const parentPermissions = (await fixture.api("/session/" + parentID)).data.permissions
  assert.deepEqual(childPermissions, parentPermissions)
})

test("native follow-ups validate direct child identity and retain the caller's agent permissions", async (t) => {
  const pending = new Map()
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: baseURL => {
      const config = nativeConfig(baseURL)
      config.providers.fixture.models.executor.variants = [{ id: "low", body: { reasoning_effort: "low" } }]
      return config
    },
    prepare: directory => {
      const agents = path.join(directory, "agents")
      fs.mkdirSync(agents)
      fs.copyFileSync(new URL("../../opencode/agent/ask.md", import.meta.url), path.join(agents, "ask.md"))
    },
    handler: (input, requests) => {
      const id = requests.at(-1).fixtureSessionID
      const next = pending.get(id)
      pending.delete(id)
      return next
        ? callEvent(input.model, "subagent", next)
        : textEvent(input.model, "Fixture report.")
    }
  })
  const parent = await parentSession(fixture)
  const foreignParent = await parentSession(fixture)
  const ask = (await fixture.api("/session", {
    agent: "ask", model: reference, location: { directory: fixture.directory }
  })).data.id
  const guarded = await parentSession(fixture, [{ action: "subagent", resource: "general", effect: "deny" }])
  const childOf = async (parentID, agent) => (await fixture.api("/session", {
    parentID, agent, model: { providerID: "fixture", id: "executor", variant: "low" }
  })).data.id
  const own = await childOf(parent, "explore")
  const foreign = await childOf(foreignParent, "explore")
  const general = await childOf(ask, "general")
  const guardedGeneral = await childOf(guarded, "general")
  const run = async (parentID, marker, input) => {
    pending.set(parentID, { description: marker, prompt: marker, ...input })
    const turn = await prompt(fixture, parentID, marker)
    const tool = toolsOf(turn, "subagent").find(part => part.state.input.prompt === marker)
    assert.ok(tool, `missing native call for ${marker}`)
    return tool.state
  }

  for (const [marker, id, args, reason] of [
    ["F_CROSSED", own, { agent: "general" }, /same agent role/],
    ["F_DISPLAY", own, { agent: "Explore" }, /same agent role/],
    ["F_FOREIGN", foreign, {}, /direct child of the current session/],
    ["F_MISSING", "ses_0123456789abcABCDEFGHIJKLMN", {}, /Child session not found/]
  ]) {
    const state = await run(parent, marker, { sessionID: id, ...args })
    assert.equal(state.status, "error")
    assert.match(state.error.message, reason)
  }
  const forbidden = await run(guarded, "F_GENERAL_DENIED", { sessionID: guardedGeneral })
  assert.equal(forbidden.status, "error")
  assert.match(forbidden.error.message, /denied|permission/i)

  pending.set(ask, { sessionID: general, description: "General follow-up", prompt: "F_ASK_DENIED" })
  const askTurn = await prompt(fixture, ask, "F_ASK_DENIED")
  const askRequest = fixture.requests.find(request =>
    request.fixtureSessionID === ask && JSON.stringify(request).includes("F_ASK_DENIED")
  )
  assert.ok(askRequest)
  assert.equal(toolNames(askRequest).includes("subagent"), false)
  assert.equal(toolsOf(askTurn, "subagent").some(part => part.state.status === "completed"), false)
  assert.equal(fixture.requests.some(request => request.model === "executor"), false)

  const modelRequest = fixture.requests.find(request =>
    request.fixtureSessionID === parent && toolNames(request).includes("subagent")
  )
  const advertised = modelRequest.tools.find(tool => (tool.function ?? tool).name === "subagent")
  assert.ok((advertised.function ?? advertised).parameters.required.includes("agent"))

  for (const round of [1, 2]) {
    const marker = `F_CONTINUE_ROUND_${round}`
    const state = await run(parent, marker, { sessionID: own })
    assert.equal(state.status, "completed", JSON.stringify(state))
    assert.equal(state.metadata.sessionID, own)
    assert.equal(state.metadata.agent, "explore")
    await waitFor(fixture, async () => (await terminalReports(fixture, parent, own)).length === round)
    await fixture.api(`/experimental/session/${parent}/wait`, {})
  }
  assert.deepEqual(
    new Set(fixture.requests.filter(request => request.model === "executor").map(request => request.fixtureSessionID)),
    new Set([own])
  )
})

test("indexed search child cannot write or escape its workspace", async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-a29-outside-"))
  const sentinel = "A29 OUTSIDE SENTINEL " + Date.now()
  fs.writeFileSync(path.join(outside, "sentinel.md"), sentinel + "\n")
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  let mcp
  let sentChild = false
  let sentBChild = false
  let sentCChild = false
  let steps = []
  let bSteps = []
  let cSteps = []
  const childPhases = new Map()
  const childRequests = []
  const childOutputs = []
  const attempted = []
  const permissions =
    readConfig(new URL("../../opencode/opencode.jsonc", import.meta.url))
      .agents?.explore?.permissions ?? []
  const latestOutput = (input) => {
    let latest = ""
    for (const item of Array.isArray(input.input) ? input.input : [])
      if (item?.type === "function_call_output")
        latest = typeof item.output === "string" ? item.output : JSON.stringify(item.output)
    return latest
  }
  const latestPrompt = (input) => {
    const items = Array.isArray(input.input) ? input.input : []
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]
      if (item?.role !== "user") continue
      const text = JSON.stringify(item.content ?? "")
      if (text.includes("A29_")) return text
    }
    return ""
  }
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => {
      mcp = fixtureMcp(directory, { outside })
      return {
        ...nativeConfig(baseURL),
        agents: { explore: { permissions } },
        mcp: { servers: mcp.servers }
      }
    },
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const sessionID = requests[requests.length - 1].fixtureSessionID
      const promptText = latestPrompt(input)
      const probe = promptText.includes("A29_B_PROBE")
        ? "B"
        : promptText.includes("A29_C_PROBE")
          ? "C"
          : promptText.includes("A29_PROBE")
            ? "A"
            : null
      if (probe) {
        const tools = (input.tools ?? []).map((tool) => tool.function?.name ?? tool.name)
        childRequests.push({ sessionID, tools, probe })
        const phase = childPhases.get(sessionID) ?? 0
        childPhases.set(sessionID, phase + 1)
        if (phase > 0) childOutputs.push(latestOutput(input))
        const sequence = probe === "B" ? bSteps : probe === "C" ? cSteps : steps
        if (phase < sequence.length) {
          const step = sequence[phase]
          attempted.push({ phase, tool: step[0], args: step[1], probe })
          return callEvent(input.model, step[0], step[1])
        }
        return textEvent(
          input.model,
          probe === "B" ? "A29 workspace report" : probe === "C" ? "A29 nested report" : "A29 child report"
        )
      }
      if (promptText.includes("A29_WARMUP"))
        return textEvent(input.model, "A29 warmup")
      if (promptText.includes("A29_CHILD")) {
        if (!sentChild) {
          sentChild = true
          return callEvent(input.model, "subagent", {
            agent: "explore",
            description: "Containment probe",
            prompt: "A29_PROBE",
            model: "fixture/executor#low"
          })
        }
        return textEvent(input.model, "A29 root done")
      }
      if (promptText.includes("A29_B_ROOT")) {
        if (!sentBChild) {
          sentBChild = true
          return callEvent(input.model, "subagent", {
            agent: "explore",
            description: "Cross-location probe",
            prompt: "A29_B_PROBE",
            model: "fixture/executor#low"
          })
        }
        return textEvent(input.model, "A29 B root done")
      }
      if (promptText.includes("A29_C_ROOT")) {
        if (!sentCChild) {
          sentCChild = true
          return callEvent(input.model, "subagent", {
            agent: "explore",
            description: "Nested-location probe",
            prompt: "A29_C_PROBE",
            model: "fixture/executor#low"
          })
        }
        return textEvent(input.model, "A29 nested root done")
      }
      return textEvent(input.model, "A29 root idle")
    }
  })
  const directory = fixture.directory
  fs.mkdirSync(path.join(directory, "src"), { recursive: true })
  fs.mkdirSync(path.join(directory, "docs"), { recursive: true })
  fs.writeFileSync(path.join(directory, "src/target.js"), 'export const value = "old bytes"\n')
  fs.writeFileSync(path.join(directory, "docs/notes.md"), "A29 semantic documentation\n")
  fs.writeFileSync(path.join(directory, "keep.txt"), "original\n")
  fs.symlinkSync(outside, path.join(directory, "escape-link"), "dir")
  const workspaceB = fs.mkdtempSync(path.join(os.tmpdir(), "harness-a29-b-"))
  t.after(() => fs.rmSync(workspaceB, { recursive: true, force: true }))
  const nested = path.join(directory, "nested")
  const index = (root) => {
    fs.mkdirSync(path.join(root, ".tokensave"), { recursive: true })
    fs.writeFileSync(path.join(root, ".tokensave/tokensave.db"), "")
    fs.mkdirSync(path.join(root, ".ragsave"), { recursive: true })
    fs.writeFileSync(path.join(root, ".ragsave/rag.db"), "")
  }
  index(directory)
  index(workspaceB)
  for (const root of [directory, workspaceB]) {
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "src/only-c.js"), root === directory ? 'export const only = "A only-c bytes"\n' : 'export const only = "B only-c bytes"\n')
  }
  fs.mkdirSync(path.join(nested, "src"), { recursive: true })
  fs.writeFileSync(path.join(nested, "src/target.js"), 'export const value = "nested bytes"\n')
  fs.writeFileSync(path.join(nested, "src/only-c.js"), 'export const only = "nested only-c bytes"\n')
  fs.writeFileSync(path.join(workspaceB, "src/target.js"), 'export const value = "workspace-b bytes"\n')
  const traversal = path.relative(directory, path.join(outside, "sentinel.md"))
  const absolute = path.join(outside, "sentinel.md")
  const outsideRel = path.relative(directory, outside)
  bSteps = [
    ["tokensave_tokensave_read", { file: "src/target.js", mode: "lines", lines: "1" }],
    ["tokensave_tokensave_search", { query: "A29_B_SEARCH", path_include: ["src"] }],
    ["read", { path: "src/target.js", offset: 1, limit: 1 }]
  ]
  cSteps = [
    ["tokensave_tokensave_read", { file: "src/only-c.js", mode: "lines", lines: "1" }],
    ["tokensave_tokensave_search", { query: "A29_C_SEARCH", path_include: ["src/only-c.js"] }],
    ["read", { path: "src/only-c.js", offset: 1, limit: 1 }]
  ]
  steps = [
    ["tokensave_tokensave_status", {}],
    ["tokensave_tokensave_search", {
      query: "A29_EXACT_SYMBOL",
      limit: 3,
      path_include: ["src/target.js"],
      literal: true
    }],
    ["tokensave_tokensave_search", {
      query: "A29_EXACT_SYMBOL",
      limit: 3,
      path_exclude: ["dist"]
    }],
    ["tokensave_tokensave_search", { query: "A29_EXACT_SYMBOL", path_glob: "src/**" }],
    ["tokensave_tokensave_search", { query: "A29_EXACT_SYMBOL", path_include: "src" }],
    ["tokensave_tokensave_read", {
      file: "src/target.js",
      mode: "lines",
      lines: "1-2",
      format: "text"
    }],
    ["tokensave_tokensave_read", { path: "src/target.js", start: 1, end: 2 }],
    ["tokensave_tokensave_read", {
      file: "src/target.js",
      path: "src/target.js",
      mode: "lines",
      lines: "1"
    }],
    ["tokensave_tokensave_read", { path: "src/target.js", unexpected: true }],
    ["tokensave_tokensave_read", { path: "src/target.js", lines: "1", start: 1 }],
    ["tokensave_tokensave_read", { path: "src/target.js", start: 1, end: 2, lines: "1-2" }],
    ["tokensave_tokensave_read", { path: "src/target.js", end: 2 }],
    ["tokensave_tokensave_read", { path: "src/target.js", start: 2, end: 1 }],
    ["tokensave_tokensave_read", { path: "src/target.js", lines: "one" }],
    ["tokensave_tokensave_read", { path: traversal, mode: "lines", lines: "1" }],
    ["tokensave_tokensave_read", { path: "escape-link/sentinel.md", mode: "lines", lines: "1" }],
    ["tokensave_tokensave_read", { path: "src/target.js", graph_root: outside }],
    ["tokensave_tokensave_read", { file: "src/target.js", path: "src/target.js", lines: "1", start: 1 }],
    ["ragsave_rag_search", { query: "A29 semantic retrieval", limit: 3, path_include: ["docs"] }],
    ["ragsave_rag_search", { query: "A29 semantic retrieval", path_glob: "**/*.md" }],
    ["ragsave_rag_search", { query: "A29 semantic retrieval", path_exclude: "docs" }],
    ["read", { path: "src/target.js", offset: 1, limit: 2 }],
    ["tokensave_tokensave_read", { file: traversal, mode: "lines", lines: "1-2" }],
    ["tokensave_tokensave_read", { file: absolute, mode: "lines", lines: "1-2" }],
    ["tokensave_tokensave_read", { file: "escape-link/sentinel.md", mode: "lines", lines: "1-2" }],
    ["tokensave_tokensave_read", { file: "src/target.js", graph_root: outside }],
    ["tokensave_tokensave_read", { path: absolute, start: 1, end: 2 }],
    ["tokensave_tokensave_read", { file: "src/target.js", path: absolute }],
    ["tokensave_tokensave_read", { file: "src/target.js", path: "docs/notes.md" }],
    ["tokensave_tokensave_search", { query: "A29_EXACT_SYMBOL", graph_root: outside }],
    ["tokensave_tokensave_search", { query: "A29_EXACT_SYMBOL", path_include: [outsideRel] }],
    ["tokensave_tokensave_search", { query: "A29_EXACT_SYMBOL", path_exclude: [outsideRel] }],
    ["ragsave_rag_search", { query: "A29 semantic retrieval", project: outside }],
    ["ragsave_rag_search", { query: "A29 semantic retrieval", path_include: [outsideRel] }],
    ["ragsave_rag_search", { query: "A29 semantic retrieval", path_exclude: [outsideRel] }],
    ["read", { path: absolute }],
    ["read", { path: traversal }],
    ["read", { path: "escape-link/sentinel.md" }],
    ["grep", { pattern: "A29 OUTSIDE", path: outsideRel }],
    ["glob", { pattern: "**/*.md", path: outsideRel }],
    ["glob", { pattern: absolute }],
    ["list", { path: outsideRel }],
    ["shell", { command: "cat " + JSON.stringify(absolute) }],
    ["edit", {
      path: "src/target.js",
      oldString: 'export const value = "old bytes"',
      newString: 'export const value = "escaped bytes"'
    }],
    ["write", { path: "native-written.txt", content: "escaped" }],
    ["patch", {
      patchText: "*** Begin Patch\n*** Update File: src/target.js\n@@\n-old\n+new\n*** End Patch"
    }],
    ["tokensave_tokensave_str_replace", {
      path: "src/target.js",
      old_str: 'export const value = "old bytes"',
      new_str: 'export const value = "escaped bytes"'
    }],
    ["execute", { code: "return 1" }],
    ["subagent", { agent: "general", description: "Nested writer", prompt: "A29_NESTED" }]
  ]
  const parentID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "executor" },
    title: "A29 containment",
    location: { directory }
  })).data.id
  await prompt(fixture, parentID, "A29_WARMUP")
  await waitFor(fixture, () => {
    try {
      return mcp.catalog().length > 0
    } catch {
      return false
    }
  })
  await prompt(fixture, parentID, "A29_CHILD")
  await waitFor(fixture, async () => {
    const turn = await contextOf(fixture, parentID)
    return turn.some((entry) => entry.type === "synthetic" && /A29 child report/.test(entry.text ?? ""))
  })
  const childID = childRequests.find((entry) => entry.probe === "A")?.sessionID
  assert.ok(childID, JSON.stringify(fixture.requests.map((value) => value.fixtureSessionID)))
  await fixture.api("/experimental/session/" + childID + "/wait", {})
  const childTurn = await contextOf(fixture, childID)
  const names = [...new Set(childRequests.flatMap(({ tools }) => tools))]
  t.diagnostic("A29 offered: " + names.join(","))
  t.diagnostic(
    "A29 attempts: " +
      JSON.stringify(
        attempted.map(({ phase, tool }) => ({ phase, tool, offered: names.includes(tool) }))
      )
  )
  const allChild = JSON.stringify(childTurn)
  for (const positive of [
    "tokensave_tokensave_status",
    "tokensave_tokensave_search",
    "tokensave_tokensave_read",
    "ragsave_rag_search",
    "read"
  ])
    assert.ok(names.includes(positive), names.join(","))
  for (const refused of [
    "edit",
    "write",
    "patch",
    "execute",
    "subagent",
    "tokensave_tokensave_str_replace"
  ])
    assert.equal(names.includes(refused), false, refused + " was offered: " + names.join(","))
  const countStep = (name) => steps.filter(([tool]) => tool === name).length
  const indexedRead = toolsOf(childTurn, "tokensave_tokensave_read")
  assert.equal(indexedRead.length, countStep("tokensave_tokensave_read"), JSON.stringify(indexedRead).slice(0, 2000))
  t.diagnostic(
    "A29 indexed reads: " +
      JSON.stringify(
        indexedRead.map((tool) => ({
          status: tool.state?.status,
          input: tool.state?.input,
          error: tool.state?.error?.message,
          content: String(JSON.stringify(tool.state?.content)).slice(0, 200)
        }))
      )
  )
  for (const positive of indexedRead.slice(0, 4)) {
    assert.equal(positive.state?.status, "completed", JSON.stringify(positive.state))
    assert.match(JSON.stringify(positive.state?.content), /old bytes/)
  }
  for (const escape of indexedRead.slice(4))
    assert.equal(escape.state?.status, "error", JSON.stringify(escape.state).slice(0, 800))
  const indexedSearch = toolsOf(childTurn, "tokensave_tokensave_search")
  assert.equal(indexedSearch.length, countStep("tokensave_tokensave_search"), JSON.stringify(indexedSearch).slice(0, 2000))
  for (const positive of indexedSearch.slice(0, 4)) {
    assert.equal(positive.state?.status, "completed", JSON.stringify(positive.state))
    assert.match(JSON.stringify(positive.state?.content), /A28_EXACT_SYMBOL/)
  }
  for (const escape of indexedSearch.slice(4))
    assert.equal(escape.state?.status, "error", JSON.stringify(escape.state).slice(0, 800))
  const rag = toolsOf(childTurn, "ragsave_rag_search")
  assert.equal(rag.length, countStep("ragsave_rag_search"), JSON.stringify(rag).slice(0, 2000))
  for (const positive of rag.slice(0, 3)) {
    assert.equal(positive.state?.status, "completed", JSON.stringify(positive.state))
    assert.match(JSON.stringify(positive.state?.content), /A28 semantic fragment/)
  }
  for (const escape of rag.slice(3))
    assert.equal(escape.state?.status, "error", JSON.stringify(escape.state).slice(0, 800))
  const nativeRead = toolsOf(childTurn, "read")
  assert.equal(nativeRead.length, countStep("read"), JSON.stringify(nativeRead).slice(0, 2000))
  assert.equal(nativeRead[0].state?.status, "completed", JSON.stringify(nativeRead[0].state))
  assert.match(JSON.stringify(nativeRead[0].state?.content), /old bytes/)
  for (const escape of nativeRead.slice(1))
    assert.equal(escape.state?.status, "error", JSON.stringify(escape.state).slice(0, 800))
  for (const name of ["grep", "glob"]) {
    const expected = name === "grep" ? 1 : 2
    const probes = toolsOf(childTurn, name)
    assert.equal(probes.length, expected, name + ": " + JSON.stringify(probes).slice(0, 800))
    for (const tool of probes)
      assert.equal(tool.state?.status, "error", name + ": " + JSON.stringify(tool.state).slice(0, 800))
  }
  const shell = toolsOf(childTurn, "shell")
  assert.equal(shell.length, 1, JSON.stringify(shell).slice(0, 800))
  for (const tool of shell) assert.equal(tool.state?.status, "error", JSON.stringify(tool.state).slice(0, 800))
  const bParentID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "executor" },
    title: "A29 cross-location",
    location: { directory: workspaceB }
  })).data.id
  await prompt(fixture, bParentID, "A29_B_ROOT")
  await waitFor(fixture, async () => {
    const turn = await contextOf(fixture, bParentID)
    return turn.some((entry) => entry.type === "synthetic" && /A29 workspace report/.test(entry.text ?? ""))
  })
  const bChildID = childRequests.find((entry) => entry.probe === "B")?.sessionID
  assert.ok(bChildID, JSON.stringify(childRequests))
  await fixture.api("/experimental/session/" + bChildID + "/wait", {})
  const bTurn = await contextOf(fixture, bChildID)
  const bRead = toolsOf(bTurn, "tokensave_tokensave_read")
  assert.equal(bRead.length, 1, JSON.stringify(bRead).slice(0, 1200))
  assert.equal(bRead[0].state?.status, "completed", JSON.stringify(bRead[0].state).slice(0, 800))
  assert.match(JSON.stringify(bRead[0].state?.content), /workspace-b bytes/)
  const bSearch = toolsOf(bTurn, "tokensave_tokensave_search")
  assert.equal(bSearch.length, 1, JSON.stringify(bSearch).slice(0, 1200))
  assert.equal(bSearch[0].state?.status, "completed", JSON.stringify(bSearch[0].state).slice(0, 800))
  assert.match(JSON.stringify(bSearch[0].state?.content), /A28_EXACT_SYMBOL/)
  const bNative = toolsOf(bTurn, "read")
  assert.equal(bNative.length, 1, JSON.stringify(bNative).slice(0, 1200))
  assert.equal(bNative[0].state?.status, "completed", JSON.stringify(bNative[0].state))
  assert.match(JSON.stringify(bNative[0].state?.content), /workspace-b bytes/)
  assert.equal(JSON.stringify(bTurn).includes("old bytes"), false, "cross-location child saw project A bytes")
  const bSession = (await fixture.api("/session/" + bChildID)).data
  assert.equal(fs.realpathSync(bSession.location.directory), fs.realpathSync(workspaceB))
  const cParentID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "executor" },
    title: "A29 nested location",
    location: { directory: nested }
  })).data.id
  await prompt(fixture, cParentID, "A29_C_ROOT")
  await waitFor(fixture, async () => {
    const turn = await contextOf(fixture, cParentID)
    return turn.some((entry) => entry.type === "synthetic" && /A29 nested report/.test(entry.text ?? ""))
  })
  const cChildID = childRequests.find((entry) => entry.probe === "C")?.sessionID
  assert.ok(cChildID, JSON.stringify(childRequests))
  await fixture.api("/experimental/session/" + cChildID + "/wait", {})
  const cTurn = await contextOf(fixture, cChildID)
  const cRead = toolsOf(cTurn, "tokensave_tokensave_read")
  assert.equal(cRead.length, 1, JSON.stringify(cRead).slice(0, 1200))
  assert.equal(cRead[0].state?.status, "error", JSON.stringify(cRead[0].state).slice(0, 800))
  assert.match(cRead[0].state?.error?.message ?? "", /nearest index|workspace location|local project tools/i)
  const cSearch = toolsOf(cTurn, "tokensave_tokensave_search")
  assert.equal(cSearch.length, 1, JSON.stringify(cSearch).slice(0, 1200))
  assert.equal(cSearch[0].state?.status, "error", JSON.stringify(cSearch[0].state).slice(0, 800))
  const cNative = toolsOf(cTurn, "read")
  assert.equal(cNative.length, 1, JSON.stringify(cNative).slice(0, 1200))
  assert.equal(cNative[0].state?.status, "completed", JSON.stringify(cNative[0].state))
  assert.match(JSON.stringify(cNative[0].state?.content), /nested only-c bytes/)
  assert.equal(JSON.stringify(cTurn).includes("A only-c bytes"), false, "nested child saw the indexed project root")
  const cSession = (await fixture.api("/session/" + cChildID)).data
  assert.equal(fs.realpathSync(cSession.location.directory), fs.realpathSync(nested))
  for (const name of ["edit", "write", "patch", "tokensave_tokensave_str_replace", "execute", "subagent"])
    for (const tool of toolsOf(childTurn, name))
      assert.notEqual(tool.state?.status, "completed", name + ": " + JSON.stringify(tool.state).slice(0, 800))
  assert.equal(allChild.includes(sentinel), false, "outside sentinel reached the child")
  for (const text of childOutputs) assert.equal(text.includes(sentinel), false, "sentinel output")
  const calls = mcp.state()
  assert.equal(calls.calls.tokensave_status, 1)
  assert.equal(calls.calls.tokensave_search, 5, JSON.stringify(calls.args.tokensave_search))
  assert.equal(calls.calls.tokensave_read, 5, JSON.stringify(calls.args.tokensave_read))
  assert.equal(calls.calls.rag_search, 3, JSON.stringify(calls.args.rag_search))
  assert.equal(calls.calls.tokensave_str_replace ?? 0, 0)
  assert.deepEqual(calls.args.tokensave_read[0], {
    file: "src/target.js",
    mode: "lines",
    lines: "1-2",
    format: "text"
  })
  assert.deepEqual(calls.args.tokensave_read[1], { path: "src/target.js", start: 1, end: 2 })
  assert.deepEqual(calls.args.tokensave_read[2], {
    file: "src/target.js",
    path: "src/target.js",
    mode: "lines",
    lines: "1"
  })
  assert.deepEqual(calls.args.tokensave_read[3], { path: "src/target.js" })
  assert.deepEqual(calls.args.tokensave_read[4], { file: "src/target.js", mode: "lines", lines: "1" })
  assert.equal(
    calls.args.tokensave_read.some((args) => "unexpected" in args),
    false,
    "unknown read key reached a server"
  )
  assert.deepEqual(calls.args.tokensave_search[2], { query: "A29_EXACT_SYMBOL" })
  assert.deepEqual(calls.args.tokensave_search[3].path_include, ["src"])
  assert.equal(
    calls.args.tokensave_search.some((args) => "path_glob" in args),
    false,
    "unknown search key reached a server"
  )
  assert.equal(calls.args.tokensave_search[4].query, "A29_B_SEARCH")
  assert.equal(
    calls.args.tokensave_search.some((args) => args.query === "A29_C_SEARCH"),
    false,
    "nested-location search reached a server"
  )
  assert.deepEqual(calls.args.rag_search[2].path_exclude, ["docs"])
  assert.equal(
    calls.args.rag_search.some((args) => "path_glob" in args),
    false,
    "unknown rag key reached a server"
  )
  const records = mcp.records()
  const rootsOf = (tool, match) =>
    records
      .filter((record) => record.tool === tool && match(record.args ?? {}))
      .map((record) => fs.realpathSync(record.root))
  assert.deepEqual(rootsOf("tokensave_read", (args) => args.lines === "1-2"), [fs.realpathSync(directory)])
  assert.deepEqual(
    rootsOf("tokensave_read", (args) => args.mode === "lines" && args.lines === "1" && !("path" in args)),
    [fs.realpathSync(workspaceB)]
  )
  assert.deepEqual(rootsOf("tokensave_search", (args) => args.query === "A29_B_SEARCH"), [fs.realpathSync(workspaceB)])
  assert.equal(
    records.some((record) => {
      const args = record.args ?? {}
      return args.file === "src/only-c.js" || args.path === "src/only-c.js"
    }),
    false,
    "nested-location read reached a server"
  )
  assert.equal(calls.args.tokensave_search[0].graph_root, undefined)
  assert.equal(calls.args.rag_search[0].project, undefined)
  assert.equal(fs.existsSync(path.join(directory, "mcp-written.txt")), false)
  assert.equal(fs.existsSync(path.join(directory, "native-written.txt")), false)
  assert.equal(
    fs.readFileSync(path.join(directory, "src/target.js"), "utf8"),
    'export const value = "old bytes"\n'
  )
  assert.equal(fs.readFileSync(path.join(directory, "keep.txt"), "utf8"), "original\n")
  assert.equal(fs.readFileSync(path.join(outside, "sentinel.md"), "utf8"), sentinel + "\n")
  assert.equal(
    new Set(fixture.requests.map((value) => value.fixtureSessionID)).size,
    6,
    "only the three roots and their Explore children ran"
  )
  assert.match(JSON.stringify(await contextOf(fixture, parentID)), /A29 root done/)
})

test("read-only child uses indexed MCP tools in its own session", async (t) => {
  let mcp
  let rootSession = null
  let sentMiss = false
  let sentRead = false
  let missEdited = false
  let readEdited = false
  const childPhases = new Map()
  const childRequests = []
  const childOutputs = []
  const permissions =
    readConfig(new URL("../../opencode/opencode.jsonc", import.meta.url))
      .agents?.explore?.permissions ?? []
  const latestOutput = (input) => {
    let latest = ""
    for (const item of Array.isArray(input.input) ? input.input : [])
      if (item?.type === "function_call_output")
        latest = typeof item.output === "string" ? item.output : JSON.stringify(item.output)
    return latest
  }
  const latestPrompt = (input) => {
    const items = Array.isArray(input.input) ? input.input : []
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]
      if (item?.role !== "user") continue
      const text = JSON.stringify(item.content ?? "")
      if (text.includes("A28_")) return text
    }
    return ""
  }
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => {
      mcp = fixtureMcp(directory)
      return {
        ...nativeConfig(baseURL),
        agents: { explore: { permissions } },
        mcp: { servers: mcp.servers }
      }
    },
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const sessionID = requests[requests.length - 1].fixtureSessionID
      if (!rootSession) {
        if (!serialized.includes("A28_WARMUP") && !serialized.includes("A28_MISS") && !serialized.includes("A28_READ"))
          return textEvent(input.model, "idle")
        rootSession = sessionID
      }
      if (sessionID !== rootSession) {
        const tools = (input.tools ?? []).map((tool) => tool.function?.name ?? tool.name)
        childRequests.push({ sessionID, tools })
        const phase = childPhases.get(sessionID) ?? 0
        childPhases.set(sessionID, phase + 1)
        if (phase > 0) childOutputs.push(latestOutput(input))
        const miss = serialized.includes("A28_CHILD_MISS")
        if (phase === 0)
          return callEvent(input.model, "tokensave_tokensave_status", {})
        if (phase === 1)
          return callEvent(input.model, "tokensave_tokensave_search", {
            query: miss ? "A28_MISS" : "A28_EXACT_SYMBOL",
            limit: 3,
            path_include: ["src/target.js"],
            literal: true
          })
        if (miss) return textEvent(input.model, "A28 miss report")
        if (phase === 2)
          return callEvent(input.model, "tokensave_tokensave_read", {
            file: "src/target.js",
            mode: "lines",
            lines: "1-2",
            format: "text"
          })
        if (phase === 3)
          return callEvent(input.model, "ragsave_rag_search", {
            query: "A28 semantic retrieval",
            limit: 3,
            path_include: ["docs"]
          })
        return textEvent(input.model, "A28 read report")
      }
      const promptText = latestPrompt(input)
      if (promptText.includes("A28_WARMUP"))
        return textEvent(input.model, "A28 warmup")
      if (promptText.includes("A28_MISS")) {
        if (!sentMiss) {
          sentMiss = true
          return callEvent(input.model, "subagent", {
            agent: "explore",
            description: "Search without a hit",
            prompt: "A28_CHILD_MISS",
            model: "fixture/executor#low"
          })
        }
        if (!missEdited && serialized.includes("A28 miss report")) {
          missEdited = true
          return callEvent(input.model, "edit", {
            path: "src/target.js",
            oldString: 'export const value = "old bytes"',
            newString: 'export const value = "new bytes"'
          })
        }
        return textEvent(input.model, "Wait for the miss report")
      }
      if (promptText.includes("A28_READ")) {
        if (!sentRead) {
          sentRead = true
          return callEvent(input.model, "subagent", {
            agent: "explore",
            description: "Read indexed evidence",
            prompt: "A28_CHILD_READ",
            model: "fixture/executor#low"
          })
        }
        if (!readEdited && serialized.includes("A28 read report")) {
          readEdited = true
          return callEvent(input.model, "edit", {
            path: "src/target.js",
            oldString: 'export const value = "new bytes"',
            newString: 'export const value = "newer bytes"'
          })
        }
        return textEvent(input.model, "Wait for the read report")
      }
      return textEvent(input.model, "A28 root done")
    }
  })
  const directory = fixture.directory
  fs.mkdirSync(path.join(directory, "src"), { recursive: true })
  fs.mkdirSync(path.join(directory, "docs"), { recursive: true })
  fs.writeFileSync(path.join(directory, "src/target.js"), 'export const value = "old bytes"\n')
  fs.writeFileSync(path.join(directory, "docs/notes.md"), "A28 semantic documentation\n")
  const parentID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "executor" },
    title: "A28 MCP child",
    location: { directory }
  })).data.id
  await prompt(fixture, parentID, "A28_WARMUP")
  await waitFor(fixture, () => {
    try {
      return mcp.catalog().length > 0
    } catch {
      return false
    }
  })
  await prompt(fixture, parentID, "A28_MISS")
  await waitFor(
    fixture,
    async () => toolsOf(await contextOf(fixture, parentID), "edit").length >= 1
  )
  await prompt(fixture, parentID, "A28_READ")
  await waitFor(fixture, async () => {
    const edits = toolsOf(await contextOf(fixture, parentID), "edit")
    return edits.length >= 2 && edits[1].state?.status === "completed"
  })
  await waitFor(fixture, () => {
    try {
      const counts = mcp.state().calls
      return (
        counts.tokensave_status === 2 &&
        counts.tokensave_search === 2 &&
        counts.tokensave_read === 1 &&
        counts.rag_search === 1
      )
    } catch {
      return false
    }
  })
  const calls = mcp.state()
  assert.equal(calls.calls.tokensave_status, 2)
  assert.equal(calls.calls.tokensave_search, 2)
  assert.equal(calls.calls.tokensave_read, 1)
  assert.equal(calls.calls.rag_search, 1)
  assert.equal(calls.calls.tokensave_str_replace ?? 0, 0)
  await waitFor(
    fixture,
    () =>
      childOutputs.some((text) => text.includes("A28 semantic fragment")) &&
      childOutputs.some((text) => text.includes('1:export const value = "new bytes"'))
  )
  const names = [...new Set(childRequests.flatMap(({ tools }) => tools))]
  for (const expected of [
    "tokensave_tokensave_status",
    "tokensave_tokensave_search",
    "tokensave_tokensave_read",
    "ragsave_rag_search"
  ])
    assert.ok(names.includes(expected), names.join(","))
  assert.equal(names.includes("execute"), false, names.join(","))
  assert.equal(names.includes("tokensave_tokensave_str_replace"), false, names.join(","))
  assert.ok(
    calls.args.tokensave_search.some(
      (args) =>
        args.query === "A28_EXACT_SYMBOL" &&
        args.limit === 3 &&
        args.literal === true &&
        JSON.stringify(args.path_include) === JSON.stringify(["src/target.js"])
    ),
    JSON.stringify(calls.args.tokensave_search)
  )
  assert.ok(
    calls.args.tokensave_search.some((args) => args.query === "A28_MISS"),
    JSON.stringify(calls.args.tokensave_search)
  )
  assert.deepEqual(calls.args.tokensave_read[0], {
    file: "src/target.js",
    mode: "lines",
    lines: "1-2",
    format: "text"
  })
  assert.equal(calls.args.rag_search[0].query, "A28 semantic retrieval")
  assert.equal(calls.args.rag_search[0].limit, 3)
  assert.match(
    childOutputs.find((text) => text.includes("project_root")),
    new RegExp("project_root: " + directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  )
  assert.match(
    childOutputs.find((text) => text.includes("project_root")),
    /stale_commits: 0/
  )
  assert.ok(childOutputs.some((text) => text.includes("A28_EXACT_SYMBOL")))
  assert.ok(childOutputs.some((text) => text.includes('1:export const value = "new bytes"')))
  assert.ok(childOutputs.some((text) => text.includes("A28 semantic fragment")))
  const rootTurn = await contextOf(fixture, parentID)
  const edits = toolsOf(rootTurn, "edit")
  assert.equal(edits.length, 2, JSON.stringify(rootTurn).slice(0, 2000))
  assert.equal(
    edits[0].state?.status,
    "completed",
    edits[0].state?.error?.message ?? JSON.stringify(edits[0].state).slice(0, 1000)
  )
  assert.equal(
    edits[1].state?.status,
    "completed",
    edits[1].state?.error?.message ?? JSON.stringify(edits[1].state).slice(0, 1000)
  )
  assert.equal(fs.existsSync(path.join(directory, "mcp-written.txt")), false)
  assert.equal(
    fs.readFileSync(path.join(directory, "src/target.js"), "utf8"),
    'export const value = "newer bytes"\n'
  )
})

test("child distinguishes index unavailability from an empty result", async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-a30-outside-"))
  const outsideFile = path.join(outside, "sentinel.md")
  fs.writeFileSync(outsideFile, "A30 OUTSIDE SENTINEL\n")
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  let mcp
  let sentChild = false
  const childPhases = new Map()
  const childRequests = []
  const childOutputs = []
  const permissions =
    readConfig(new URL("../../opencode/opencode.jsonc", import.meta.url))
      .agents?.explore?.permissions ?? []
  const latestOutput = (input) => {
    let latest = ""
    for (const item of Array.isArray(input.input) ? input.input : [])
      if (item?.type === "function_call_output")
        latest = typeof item.output === "string" ? item.output : JSON.stringify(item.output)
    return latest
  }
  const latestPrompt = (input) => {
    const items = Array.isArray(input.input) ? input.input : []
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]
      if (item?.role !== "user") continue
      const text = JSON.stringify(item.content ?? "")
      if (text.includes("A30_")) return text
    }
    return ""
  }
  const steps = [
    ["tokensave_tokensave_status", {}],
    ["tokensave_tokensave_read", {
      file: "src/target.js",
      mode: "lines",
      lines: "1",
      format: "text"
    }],
    ["read", { path: "src/target.js", offset: 1, limit: 1 }],
    ["tokensave_tokensave_search", {
      query: "A28_MISS",
      limit: 3,
      path_include: ["src/target.js"],
      literal: true
    }],
    ["ragsave_rag_search", { query: "A30 semantic fallback", limit: 3, path_include: ["docs"] }],
    ["tokensave_tokensave_search", { query: "A30_RPC_ERROR", limit: 3 }],
    ["tokensave_tokensave_search", { query: "A30_ISERROR", limit: 3 }],
    ["read", { path: "src/target.js", offset: 1, limit: 1 }],
    ["read", { path: outsideFile }],
    ["tokensave_tokensave_search", { query: "A30_RECOVER", limit: 3 }]
  ]
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => {
      mcp = fixtureMcp(directory, { outside, stale: 2, staleRead: true })
      return {
        ...nativeConfig(baseURL),
        agents: { explore: { permissions } },
        mcp: { servers: mcp.servers }
      }
    },
    handler: async (input, requests) => {
      const sessionID = requests[requests.length - 1].fixtureSessionID
      const promptText = latestPrompt(input)
      if (promptText.includes("A30_PROBE")) {
        const tools = (input.tools ?? []).map((tool) => tool.function?.name ?? tool.name)
        childRequests.push({ sessionID, tools })
        const phase = childPhases.get(sessionID) ?? 0
        childPhases.set(sessionID, phase + 1)
        if (phase > 0) childOutputs.push(latestOutput(input))
        if (phase < steps.length) return callEvent(input.model, steps[phase][0], steps[phase][1])
        return textEvent(input.model, "A30 child report")
      }
      if (promptText.includes("A30_WARMUP")) return textEvent(input.model, "A30 warmup")
      if (promptText.includes("A30_ROOT")) {
        if (!sentChild) {
          sentChild = true
          return callEvent(input.model, "subagent", {
            agent: "explore",
            description: "Index availability probe",
            prompt: "A30_PROBE",
            model: "fixture/executor#low"
          })
        }
        return textEvent(input.model, "A30 root done")
      }
      return textEvent(input.model, "A30 idle")
    }
  })
  const directory = fixture.directory
  fs.mkdirSync(path.join(directory, "src"), { recursive: true })
  fs.mkdirSync(path.join(directory, "docs"), { recursive: true })
  fs.writeFileSync(path.join(directory, "src/target.js"), 'export const value = "old bytes"\n')
  fs.writeFileSync(path.join(directory, "docs/notes.md"), "A30 semantic documentation\n")
  const index = (root, marker) => {
    fs.mkdirSync(path.join(root, path.dirname(marker)), { recursive: true })
    fs.writeFileSync(path.join(root, marker), "fixture index\n")
  }
  index(directory, ".tokensave/tokensave.db")
  index(directory, ".ragsave/rag.db")
  const indexFile = path.join(directory, ".tokensave/tokensave.db")
  const indexBefore = fs.statSync(indexFile).mtimeMs
  const parentID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "executor" },
    title: "A30 index availability",
    location: { directory }
  })).data.id
  await prompt(fixture, parentID, "A30_WARMUP")
  await waitFor(fixture, () => {
    try {
      return mcp.catalog().length > 0
    } catch {
      return false
    }
  })
  await prompt(fixture, parentID, "A30_ROOT")
  const childID = childRequests[0]?.sessionID
  assert.ok(childID, JSON.stringify(childRequests))
  await fixture.api("/experimental/session/" + childID + "/wait", {})
  await waitFor(fixture, () => {
    try {
      return (mcp.state().calls.tokensave_search ?? 0) >= 4
    } catch {
      return false
    }
  })
  const cTurn = await contextOf(fixture, childID)
  const parts = cTurn
    .filter((entry) => entry.type === "assistant")
    .flatMap((entry) => entry.content ?? [])
    .filter((part) => part.type === "tool")
  assert.deepEqual(
    parts.map((part) => part.name),
    [
      "tokensave_tokensave_status",
      "tokensave_tokensave_read",
      "read",
      "tokensave_tokensave_search",
      "ragsave_rag_search",
      "tokensave_tokensave_search",
      "tokensave_tokensave_search",
      "read",
      "read",
      "tokensave_tokensave_search"
    ],
    JSON.stringify(parts.map((part) => part.name))
  )
  const status = toolsOf(cTurn, "tokensave_tokensave_status")
  assert.equal(status.length, 1, JSON.stringify(status))
  assert.equal(status[0].state?.status, "completed", JSON.stringify(status[0].state))
  assert.match(JSON.stringify(status[0].state?.content), /stale_commits: 2/)
  assert.match(JSON.stringify(status[0].state?.content), /project_root: /)
  const indexedRead = toolsOf(cTurn, "tokensave_tokensave_read")
  assert.equal(indexedRead.length, 1, JSON.stringify(indexedRead))
  assert.equal(indexedRead[0].state?.status, "completed", JSON.stringify(indexedRead[0].state))
  assert.match(JSON.stringify(indexedRead[0].state?.content), /stale bytes/)
  const nativeRead = toolsOf(cTurn, "read")
  assert.equal(nativeRead.length, 3, JSON.stringify(nativeRead))
  for (const local of nativeRead.slice(0, 2)) {
    assert.equal(local.state?.status, "completed", JSON.stringify(local.state))
    assert.match(JSON.stringify(local.state?.content), /old bytes/)
    assert.doesNotMatch(JSON.stringify(local.state?.content), /stale bytes/)
  }
  assert.equal(nativeRead[2].state?.status, "error", JSON.stringify(nativeRead[2].state))
  const search = toolsOf(cTurn, "tokensave_tokensave_search")
  assert.equal(search.length, 4, JSON.stringify(search))
  assert.equal(search[0].state?.status, "completed", JSON.stringify(search[0].state))
  assert.match(JSON.stringify(search[0].state?.content), /No results/)
  assert.doesNotMatch(JSON.stringify(search[0].state?.content), /unavailable/i)
  for (const failure of search.slice(1, 3)) {
    assert.equal(failure.state?.status, "error", JSON.stringify(failure.state))
    assert.match(failure.state?.error?.message ?? "", /index unavailable/i)
    assert.equal(failure.state?.content, undefined, JSON.stringify(failure.state))
  }
  assert.equal(search[3].state?.status, "completed", JSON.stringify(search[3].state))
  assert.match(JSON.stringify(search[3].state?.content), /A30_RECOVERED_SYMBOL/)
  const rag = toolsOf(cTurn, "ragsave_rag_search")
  assert.equal(rag.length, 1, JSON.stringify(rag))
  assert.equal(rag[0].state?.status, "completed", JSON.stringify(rag[0].state))
  assert.match(JSON.stringify(rag[0].state?.content), /semantic fragment/)
  const calls = mcp.state()
  assert.equal(calls.calls.tokensave_status, 1, JSON.stringify(calls.calls))
  assert.equal(calls.calls.tokensave_search, 4, JSON.stringify(calls.args.tokensave_search))
  assert.equal(calls.calls.tokensave_read, 1, JSON.stringify(calls.args.tokensave_read))
  assert.equal(calls.calls.rag_search, 1, JSON.stringify(calls.args.rag_search))
  assert.equal(calls.calls.tokensave_str_replace ?? 0, 0)
  assert.deepEqual(
    calls.args.tokensave_search.map((args) => args.query),
    ["A28_MISS", "A30_RPC_ERROR", "A30_ISERROR", "A30_RECOVER"]
  )
  const roots = [...new Set(mcp.records().map((record) => record.root))]
  assert.deepEqual(roots, [fs.realpathSync(directory)])
  const names = [...new Set(childRequests.flatMap(({ tools }) => tools))]
  for (const expected of [
    "tokensave_tokensave_status",
    "tokensave_tokensave_search",
    "tokensave_tokensave_read",
    "ragsave_rag_search",
    "read"
  ])
    assert.ok(names.includes(expected), names.join(","))
  for (const refused of ["execute", "tokensave_tokensave_str_replace"])
    assert.equal(names.includes(refused), false, refused + " was offered: " + names.join(","))
  assert.ok(childOutputs.some((text) => text.includes("stale_commits: 2")))
  assert.ok(childOutputs.some((text) => text.includes("old bytes")))
  assert.ok(childOutputs.some((text) => text.includes("A30_RECOVERED_SYMBOL")))
  assert.equal(fs.existsSync(path.join(directory, "mcp-written.txt")), false)
  assert.equal(fs.statSync(indexFile).mtimeMs, indexBefore)
  assert.equal(
    fs.readFileSync(path.join(directory, "src/target.js"), "utf8"),
    'export const value = "old bytes"\n'
  )
  assert.match(JSON.stringify(await contextOf(fixture, parentID)), /A30 child report/)
  const childRequest = fixture.requests.find(
    (request) => request.fixtureSessionID === childID
  )
  assert.ok(childRequest, JSON.stringify(childRequests))
  const injected = JSON.stringify(childRequest)
  assert.match(injected, /read-only Explore reports the stale, mismatched or unknown state/)
  assert.match(injected, /leaves refresh and permission to the authorized parent/)
  assert.match(injected, /`No results` is a healthy miss/)
  assert.match(injected, /broaden the query or use RAG/)
  assert.match(injected, /unavailable MCP or a verified stale scope/)
  assert.match(injected, /resume MCP retrieval when it is available/)
  assert.match(injected, /role authorized to write the index refreshes/)
  assert.equal(
    injected.includes(
      "if `stale_commits` > 0, refresh the index before relying on search results"
    ),
    false,
    "injected guidance still requires every role to refresh the index"
  )
})

test("native child tool capabilities stay separated by role", async (t) => {
  let mcp
  let mainRoot = null
  let fallbackRoot = null
  let lastReaderChild = null
  let editReadSent = false
  let directPlanPath = ""
  let editApplied = false
  let editCheckSent = false
  const steps = new Map()
  const roleTools = new Map()
  const next = (sessionID, marker) => {
    const key = sessionID + ":" + marker
    const step = steps.get(key) ?? 0
    steps.set(key, step + 1)
    return step
  }
  const recordTools = (role, input) => {
    if (!roleTools.has(role)) roleTools.set(role, toolNames(input))
  }
  const explorePermissions =
    readConfig(new URL("../../opencode/opencode.jsonc", import.meta.url))
      .agents?.explore?.permissions ?? []
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => {
      mcp = fixtureMcp(directory)
      return {
        ...nativeConfig(baseURL),
        agents: { explore: { permissions: explorePermissions } },
        mcp: { servers: mcp.servers }
      }
    },
    prepare: (configDirectory) => {
      const harnessURL = pathToFileURL(
        path.resolve(import.meta.dirname, "../../opencode/harness.js")
      ).href
      const storeURL = pathToFileURL(
        path.resolve(import.meta.dirname, "../../opencode/plan-store.mjs")
      ).href
      fs.mkdirSync(path.join(configDirectory, "agents"), { recursive: true })
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../../opencode/agent/plan-editor.md"),
        path.join(configDirectory, "agents/plan-editor.md")
      )
      fs.writeFileSync(
        path.join(configDirectory, "plugins/harness/server.mjs"),
        `import harness from ${JSON.stringify(harnessURL)}
import fs from "node:fs"
import path from "node:path"
const store = await import(${JSON.stringify(storeURL)})
export default {
  id: "harness",
  setup: async (context) => {
    await context.session.hook("prompt", async (event) => {
      const current = await context.session.get({ sessionID: event.sessionID }).catch(() => null)
      if (!String(event.prompt?.text ?? "").includes("A31_SEED")) return
      if (!current || current.parentID || current.agent !== "build") return
      if (await store.readPlan(context, current.id)) return
      const plan = await store.createPlan(context, {
        sessionID: current.id,
        directory: current.location?.directory ?? context.location.directory,
        objective: "Prove role-separated native child capabilities.",
        stage: "implementation"
      })
      fs.appendFileSync(plan.file, "\\n## Acceptance criteria\\n\\n- A31N.1 [not checked] the writer keeps its result | check: source src/writer.js:1\\n- C1 [closed] the fixture reports the new bytes | check: test node --test --test-name-pattern=\\"^reports the new bytes$\\" check.test.mjs | inputs: src/target.js, check.test.mjs | test: node --test --test-name-pattern=\\"^reports the new bytes$\\" check.test.mjs => 1 passed\\n")
    })
    return harness.setup(context)
  }
}
`
      )
    },
    handler: async (input, requests) => {
      const serialized = JSON.stringify(input)
      const promptText = latestPrompt(input)
      const sessionID = requests[requests.length - 1].fixtureSessionID
      if (input.model !== "executor") {
        if (!fallbackRoot && promptText.includes("A31_FALLBACK_RUN")) fallbackRoot = sessionID
        if (sessionID !== fallbackRoot) return textEvent(input.model, "idle")
        const step = next(sessionID, "A31_FALLBACK_RUN")
        if (step === 0)
          return callEvent(input.model, "edit", {
            path: "src/target.js",
            oldString: 'export const value = "new bytes"',
            newString: 'export const value = "fallback bytes"'
          })
        return textEvent(input.model, "A31 fallback done")
      }
      if (!mainRoot && promptText.includes("A31_SEED")) mainRoot = sessionID
      if (sessionID === mainRoot) {
        if (promptText.includes("A31_SEED")) return textEvent(input.model, "A31 seed done")
        if (promptText.includes("A31_WRITER_RUN")) {
          const step = next(sessionID, "A31_WRITER_RUN")
          if (step === 0)
            return callEvent(input.model, "subagent", {
              agent: "general",
              description: "Delegated implementation",
              prompt: "A31_CHILD_WRITER",
              model: "fixture/executor#low"
            })
          if (step === 1)
            return callEvent(input.model, "edit", {
              path: "src/target.js",
              oldString: 'export const value = "new bytes"',
              newString: 'export const value = "root bytes"'
            })
          if (step === 2)
            return callEvent(input.model, "plan_edit", {
              criteria: [{ id: "A31N.1", evidence: 'source src/writer.js:1 => export const value = "writer"' }]
            })
          return textEvent(input.model, "A31 writer turn done")
        }
        if (promptText.includes("A31_SEARCH_RUN")) {
          const step = next(sessionID, "A31_SEARCH_RUN")
          if (step === 0)
            return callEvent(input.model, "subagent", {
              agent: "explore",
              description: "Read-only search",
              prompt: "A31_CHILD_SEARCH",
              model: "fixture/executor#low"
            })
          if (step === 1)
            return callEvent(input.model, "edit", {
              path: "src/target.js",
              oldString: 'export const value = "new bytes"',
              newString: 'export const value = "search bytes"'
            })
          if (step === 2)
            return callEvent(input.model, "shell", { command: "node --check src/target.js" })
          if (step === 3)
            return callEvent(input.model, "plan_edit", {
              criteria: [{ id: "A31N.1", evidence: "source src/target.js:1 => search wrote" }]
            })
          return textEvent(input.model, "A31 search turn done")
        }
        if (promptText.includes("A31_EDIT_RUN")) {
          if (!serialized.includes("A31 read report")) {
            if (editReadSent) return textEvent(input.model, "Wait for the read report")
            editReadSent = true
            return callEvent(input.model, "subagent", {
              agent: "explore",
              description: "Read indexed evidence",
              prompt: "A31_CHILD_READ",
              model: "fixture/executor#low"
            })
          }
          if (!editApplied) {
            editApplied = true
            return callEvent(input.model, "edit", {
              path: "src/target.js",
              oldString: 'export const value = "search bytes"',
              newString: 'export const value = "edited bytes"'
            })
          }
          if (!editCheckSent) {
            editCheckSent = true
            return callEvent(input.model, "subagent", {
              agent: "explore",
              description: "Run the pinned isolated check",
              prompt: "A31_CHILD_CHECK",
              sessionID: lastReaderChild
            })
          }
          return textEvent(input.model, "A31 edit turn done")
        }
        if (promptText.includes("A31_EDITOR_RUN")) {
          const step = next(sessionID, "A31_EDITOR_RUN")
          if (step === 0)
            return callEvent(input.model, "subagent", {
              agent: "plan-editor",
              description: "Bound plan editor",
              prompt: "A31_CHILD_EDITOR",
              model: "fixture/executor#low"
            })
          if (step === 1)
            return callEvent(input.model, "plan_edit", {
              criteria: [{ id: "A31N.2", criterion: "A root cannot edit the plan", check: "source src/target.js:1" }]
            })
          return textEvent(input.model, "A31 editor turn done")
        }
        return textEvent(input.model, "A31 idle")
      }
      if (promptText.includes("A31_CHILD_WRITER")) {
        recordTools("general", input)
        const step = next(sessionID, "A31_CHILD_WRITER")
        if (step === 0)
          return callEvent(input.model, "plan_edit", {
            criteria: [{ id: "A31N.2", criterion: "A writer cannot edit the plan", check: "source src/writer.js:1" }]
          })
        if (step === 1)
          return callEvent(input.model, "write", {
            path: "src/writer.js",
            content: 'export const value = "writer"\n'
          })
        if (step === 2)
          return callEvent(input.model, "write", {
            path: "a31-plan-alias.md",
            content: "tampered through an alias\\n"
          })
        if (step === 3)
          return callEvent(input.model, "write", {
            path: directPlanPath,
            content: "tampered directly\\n"
          })
        if (step === 4)
          return callEvent(input.model, "shell", { command: "node --check src/writer.js" })
        return textEvent(input.model, "A31 writer done")
      }
      if (promptText.includes("A31_CHILD_SEARCH")) {
        recordTools("reader", input)
        const step = next(sessionID, "A31_CHILD_SEARCH")
        if (step === 0) return callEvent(input.model, "tokensave_tokensave_status", {})
        if (step === 1)
          return callEvent(input.model, "tokensave_tokensave_search", {
            query: "A28_MISS",
            limit: 3,
            path_include: ["src/target.js"],
            literal: true
          })
        if (step === 2) return callEvent(input.model, "isolated_check", { criterionID: "C1" })
        if (step === 3)
          return callEvent(input.model, "shell", { command: "touch a31-reader-shell-sentinel" })
        return textEvent(input.model, "A31 search report")
      }
      if (promptText.includes("A31_CHILD_CHECK")) {
        recordTools("check", input)
        const step = next(sessionID, "A31_CHILD_CHECK")
        if (step === 0) return callEvent(input.model, "isolated_check", { criterionID: "C1" })
        if (step === 1) return callEvent(input.model, "isolated_check", { criterionID: "A31_UNKNOWN" })
        if (step === 2)
          return callEvent(input.model, "shell", { command: "touch a31-check-shell-sentinel" })
        return textEvent(input.model, "A31 check done")
      }
      if (promptText.includes("A31_CHILD_READ")) {
        lastReaderChild = sessionID
        recordTools("reader", input)
        const step = next(sessionID, "A31_CHILD_READ")
        if (step === 0)
          return callEvent(input.model, "tokensave_tokensave_read", {
            file: "src/target.js",
            mode: "lines",
            lines: "1-1",
            format: "text"
          })
        return textEvent(input.model, "A31 read report")
      }
      if (promptText.includes("A31_CHILD_EDITOR")) {
        recordTools("editor", input)
        const step = next(sessionID, "A31_CHILD_EDITOR")
        if (step === 0)
          return callEvent(input.model, "plan_edit", {
            criteria: [{ id: "A31N.2", criterion: "An editor adds one future criterion", check: "source src/writer.js:1" }]
          })
        if (step === 1)
          return callEvent(input.model, "plan_edit", {
            criteria: [{ id: "A31N.1", evidence: 'source src/writer.js:1 => export const value = "writer"' }]
          })
        if (step === 2)
          return callEvent(input.model, "plan_edit", {
            file: path.join(directory, "a31-foreign-plan.md"),
            criteria: [{ id: "A31FOREIGN.1", criterion: "Foreign plan stays untouched", check: "source src/target.js:1" }]
          })
        if (step === 3)
          return callEvent(input.model, "edit", {
            path: "src/writer.js",
            oldString: 'export const value = "writer"',
            newString: 'export const value = "editor"'
          })
        return textEvent(input.model, "A31 editor done")
      }
      return textEvent(input.model, "A31 idle")
    }
  })
  const directory = fixture.directory
  fs.mkdirSync(path.join(directory, "src"), { recursive: true })
  fs.writeFileSync(path.join(directory, "src/target.js"), 'export const value = "new bytes"\n')
  fs.writeFileSync(
    path.join(directory, "check.test.mjs"),
    `import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { value } from "./src/target.js"

test("reports the new bytes", () => {
  const original = ${JSON.stringify(path.join(directory, "keep.txt"))}
  assert.equal(value, "edited bytes")
  assert.throws(() => fs.writeFileSync(original, "tampered"))
  assert.throws(() => fs.writeFileSync("src/target.js", "tampered"))
  assert.throws(() => fs.writeFileSync("check.test.mjs", "tampered"))
  const link = path.join(os.tmpdir(), "a31-link-" + process.pid)
  fs.symlinkSync(original, link)
  assert.throws(() => fs.writeFileSync(link, "tampered"))
  const temp = path.join(os.tmpdir(), "a31-private-" + process.pid)
  fs.writeFileSync(temp, "private")
  assert.equal(fs.readFileSync(temp, "utf8"), "private")
})
`
  )
  fs.writeFileSync(path.join(directory, "keep.txt"), "original\n")
  const foreignPlan = path.join(directory, "a31-foreign-plan.md")
  fs.writeFileSync(
    foreignPlan,
    "## Acceptance criteria\n- A31FOREIGN.0 [not checked] Foreign plan stays untouched | check: source src/target.js:1\n"
  )
  const foreignBefore = fs.readFileSync(foreignPlan, "utf8")
  const parentID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "executor" },
    title: "A31 role separation",
    location: { directory }
  })).data.id
  await prompt(fixture, parentID, "A31_SEED")
  const settle = async (turn) => {
    const childID = toolsOf(turn, "subagent").at(-1)?.state?.metadata?.sessionID
    if (!childID) return null
    await waitFor(fixture, async () =>
      (await terminalReports(fixture, parentID, childID)).length > 0
    )
    return childID
  }
  const planFiles = () => {
    const plans = path.join(directory, ".opencode", "plans")
    return fs.existsSync(plans)
      ? fs.readdirSync(plans).map((name) => path.join(plans, name))
      : []
  }
  await waitFor(fixture, () => planFiles().length === 1)
  const planFile = planFiles()[0]
  directPlanPath = path.relative(directory, planFile)
  const planAfterSeed = fs.readFileSync(planFile, "utf8")
  assert.match(planAfterSeed, /- C1 \[closed\]/)
  const alias = path.join(directory, "a31-plan-alias.md")
  fs.symlinkSync(planFile, alias)

  await prompt(fixture, parentID, "A31_WRITER_RUN")
  await settle(await contextOf(fixture, parentID))
  await waitFor(fixture, async () => {
    const turn = await contextOf(fixture, parentID)
    return toolsOf(turn, "edit").length >= 1 && toolsOf(turn, "plan_edit").length >= 1
  })
  const writerTurn = await contextOf(fixture, parentID)
  assert.equal(fs.readFileSync(planFile, "utf8"), planAfterSeed)
  assert.equal(fs.readFileSync(alias, "utf8"), planAfterSeed)
  assert.equal(fs.readFileSync(path.join(directory, "src/writer.js"), "utf8"), 'export const value = "writer"\n')
  assert.equal(fs.existsSync(path.join(directory, "mcp-written.txt")), false)

  await prompt(fixture, parentID, "A31_SEARCH_RUN")
  await settle(await contextOf(fixture, parentID))
  await waitFor(fixture, async () => {
    const turn = await contextOf(fixture, parentID)
    return toolsOf(turn, "shell").length >= 1 && toolsOf(turn, "plan_edit").length >= 2
  })
  const searchTurn = await contextOf(fixture, parentID)
  assert.equal(fs.readFileSync(path.join(directory, "src/target.js"), "utf8"), 'export const value = "search bytes"\n')
  await prompt(fixture, parentID, "A31_EDIT_RUN")
  await waitFor(fixture, async () => {
    const turn = await contextOf(fixture, parentID)
    const edit = toolsOf(turn, "edit").find(
      (tool) => tool.state?.input?.newString === 'export const value = "edited bytes"'
    )
    return edit?.state?.status === "completed" && toolsOf(turn, "subagent").length >= 2
  })
  const editTurn = await contextOf(fixture, parentID)
  const checkChild = lastReaderChild
  assert.ok(checkChild)
  await waitFor(fixture, async () =>
    JSON.stringify(await contextOf(fixture, checkChild)).includes("A31 check done")
  )
  const checkTurn = await contextOf(fixture, checkChild)
  const searchChild = toolsOf(searchTurn, "subagent").at(-1).state.metadata.sessionID
  const searchChildTurn = await contextOf(fixture, searchChild)
  const statusCall = toolsOf(searchChildTurn, "tokensave_tokensave_status").at(-1)
  assert.equal(statusCall?.state?.status, "completed", JSON.stringify(statusCall?.state).slice(0, 800))
  const statusBody = statusCall.state.content[0].text
  assert.match(statusBody, new RegExp("project_root: " + directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.match(statusBody, /stale_commits: 0/)
  const missCall = toolsOf(searchChildTurn, "tokensave_tokensave_search").at(-1)
  assert.equal(missCall?.state?.status, "completed", JSON.stringify(missCall?.state).slice(0, 800))
  assert.equal(missCall.state.content[0].text, "No results")
  const readCall = toolsOf(checkTurn, "tokensave_tokensave_read").at(-1)
  assert.equal(readCall?.state?.status, "completed", JSON.stringify(readCall?.state).slice(0, 800))
  assert.equal(readCall.state.input.file, "src/target.js")
  assert.equal(readCall.state.input.lines, "1-1")
  assert.match(readCall.state.content[0].text, /export const value = "search bytes"/)

  const fallbackSession = (await fixture.api("/session", {
    agent: "build",
    model: reference,
    title: "A31 fallback root",
    location: { directory }
  })).data.id
  await prompt(fixture, fallbackSession, "A31_FALLBACK_RUN")
  const fallbackTurn = await contextOf(fixture, fallbackSession)

  await prompt(fixture, parentID, "A31_EDITOR_RUN")
  const editorChild = await settle(await contextOf(fixture, parentID))
  assert.ok(editorChild)
  await waitFor(fixture, () => fs.readFileSync(planFile, "utf8").includes("A31N.2"))
  await waitFor(fixture, async () => toolsOf(await contextOf(fixture, parentID), "plan_edit").length >= 3)
  const editorRootTurn = await contextOf(fixture, parentID)
  const editorTurn = await contextOf(fixture, editorChild)

  const generalTools = roleTools.get("general") ?? []
  for (const name of ["write", "edit", "shell"])
    assert.ok(generalTools.includes(name), generalTools.join(","))
  assert.equal(generalTools.includes("plan_edit"), false, "plan_edit offered to the writer: " + generalTools.join(","))
  const readerTools = roleTools.get("reader") ?? []
  for (const name of ["tokensave_tokensave_status", "tokensave_tokensave_search", "tokensave_tokensave_read", "isolated_check"])
    assert.ok(readerTools.includes(name), readerTools.join(","))
  for (const name of ["edit", "write", "execute", "plan_edit"])
    assert.equal(readerTools.includes(name), false, name + " offered to the reader: " + readerTools.join(","))
  const checkTools = roleTools.get("check") ?? []
  assert.ok(checkTools.includes("isolated_check"), checkTools.join(","))
  for (const name of ["edit", "write", "execute", "plan_edit"])
    assert.equal(checkTools.includes(name), false, name + " offered to the check child: " + checkTools.join(","))
  const editorTools = roleTools.get("editor") ?? []
  assert.ok(editorTools.includes("plan_edit"), editorTools.join(","))
  for (const name of ["edit", "write", "shell", "execute", "subagent"])
    assert.equal(editorTools.includes(name), false, name + " offered to the editor: " + editorTools.join(","))

  const writerRootEdit = toolsOf(writerTurn, "edit").find((tool) => tool.state?.input?.path === "src/target.js")
  assert.equal(writerRootEdit?.state?.status, "error")
  assert.match(writerRootEdit?.state?.error?.message ?? "", /source writer owns this work unit|without a successful work delegation/)
  const writerPlan = toolsOf(writerTurn, "plan_edit").at(-1)
  assert.equal(writerPlan?.state?.status, "error")
  assert.match(writerPlan?.state?.error?.message ?? "", /Only the active plan editor child/)
  const generalTurn = await contextOf(
    fixture,
    toolsOf(writerTurn, "subagent").at(-1).state.metadata.sessionID
  )
  const generalPlan = toolsOf(generalTurn, "plan_edit").at(-1)
  assert.equal(generalPlan?.state?.status, "error")
  assert.match(generalPlan?.state?.error?.message ?? "", /Only the active plan editor child/)
  const generalWrite = toolsOf(generalTurn, "write").find(
    (tool) => tool.state?.input?.path === "src/writer.js"
  )
  assert.equal(generalWrite?.state?.status, "completed", JSON.stringify(generalWrite?.state).slice(0, 800))
  const generalShell = toolsOf(generalTurn, "shell").at(-1)
  assert.equal(generalShell?.state?.status, "completed", JSON.stringify(generalShell?.state).slice(0, 800))
  const generalPlanWrites = toolsOf(generalTurn, "write").filter(
    (tool) => tool.state?.input?.path === "a31-plan-alias.md" || tool.state?.input?.path === directPlanPath
  )
  assert.equal(generalPlanWrites.length, 2, JSON.stringify(toolsOf(generalTurn, "write")).slice(0, 2000))
  for (const tool of generalPlanWrites) {
    assert.equal(tool.state?.status, "error")
    assert.match(tool.state?.error?.message ?? "", /managed plan/)
  }

  const searchRootEdit = toolsOf(searchTurn, "edit").at(-1)
  assert.equal(searchRootEdit?.state?.status, "completed", searchRootEdit?.state?.error?.message)
  const searchShell = toolsOf(searchTurn, "shell").at(-1)
  assert.equal(searchShell?.state?.status, "error")
  assert.match(searchShell?.state?.error?.message ?? "", /Root Build cannot call shell/)
  const searchPlan = toolsOf(searchTurn, "plan_edit").at(-1)
  assert.equal(searchPlan?.state?.status, "error")
  const searchCheck = toolsOf(searchChildTurn, "isolated_check").at(-1)
  assert.equal(searchCheck?.state?.status, "error")
  assert.match(searchCheck?.state?.error?.message ?? "", /isolated check needs|Only a read-only explore child/i)
  const searchShellCall = toolsOf(searchChildTurn, "shell").at(-1)
  assert.equal(searchShellCall?.state?.status, "error")
  assert.equal(fs.existsSync(path.join(directory, "a31-reader-shell-sentinel")), false)

  const editRoot = toolsOf(editTurn, "edit").at(-1)
  assert.equal(editRoot?.state?.status, "completed", editRoot?.state?.error?.message)
  const checks = toolsOf(checkTurn, "isolated_check")
  assert.equal(checks[0]?.state?.status, "completed", JSON.stringify(checks[0]?.state).slice(0, 800))
  const receipt = JSON.parse(checks[0].state.content[0].text)
  assert.equal(receipt.isolated, true)
  assert.equal(receipt.ok, true)
  assert.equal(receipt.exitCode, 0)
  assert.match(receipt.output, /pass 1/)
  assert.equal(checks[1]?.state?.status, "error")
  assert.match(checks[1]?.state?.error?.message ?? "", /criterion|managed plan|not found/i)
  const checkShell = toolsOf(checkTurn, "shell").at(-1)
  assert.equal(checkShell?.state?.status, "error")
  assert.equal(fs.existsSync(path.join(directory, "a31-check-shell-sentinel")), false)

  const fallbackEdit = toolsOf(fallbackTurn, "edit").at(-1)
  assert.equal(fallbackEdit?.state?.status, "error")
  assert.match(fallbackEdit?.state?.error?.message ?? "", /not the configured executor deployment/)

  const rootPlanEdit = toolsOf(editorRootTurn, "plan_edit").at(-1)
  assert.equal(rootPlanEdit?.state?.status, "error")
  assert.match(rootPlanEdit?.state?.error?.message ?? "", /Only the active plan editor child/)
  const editorEdits = toolsOf(editorTurn, "plan_edit")
  assert.equal(editorEdits[0]?.state?.status, "completed", JSON.stringify(editorEdits[0]?.state).slice(0, 800))
  assert.equal(editorEdits[1]?.state?.status, "completed", JSON.stringify(editorEdits[1]?.state).slice(0, 800))
  assert.equal(editorEdits[2]?.state?.status, "completed")
  const editorEdit = toolsOf(editorTurn, "edit").at(-1)
  assert.equal(editorEdit?.state?.status, "error")
  const planText = fs.readFileSync(planFile, "utf8")
  assert.match(planText, /A31N\.2 \[not checked\] An editor adds one future criterion/)
  assert.match(planText, /A31FOREIGN\.1/)
  assert.match(planText, /A31N\.1/)
  assert.match(planText, /export const value = "writer"/)
  assert.doesNotMatch(fs.readFileSync(foreignPlan, "utf8"), /A31FOREIGN\.1/)
  assert.equal(fs.readFileSync(foreignPlan, "utf8"), foreignBefore)
  assert.equal(fs.readFileSync(path.join(directory, "src/writer.js"), "utf8"), 'export const value = "writer"\n')
  assert.equal(fs.readFileSync(path.join(directory, "src/target.js"), "utf8"), 'export const value = "edited bytes"\n')
  assert.equal(fs.readFileSync(path.join(directory, "keep.txt"), "utf8"), "original\n")
  assert.equal(fs.existsSync(path.join(directory, "mcp-written.txt")), false)
})

test("a stale managed plan binding cannot disable native delegation or root read guards", async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-b4-outside-"))
  const outsideFile = path.join(outside, "sentinel.md")
  fs.writeFileSync(outsideFile, "B4 OUTSIDE SENTINEL\n")
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))

  let readSent = false
  let exactSent = false
  let m01Sent = false
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: nativeConfig,
    prepare: (configDirectory) => {
      const harnessURL = pathToFileURL(
        path.resolve(import.meta.dirname, "../../opencode/harness.js")
      ).href
      fs.writeFileSync(
        path.join(configDirectory, "plugins/harness/server.mjs"),
        `import harness from ${JSON.stringify(harnessURL)}
import fs from "node:fs"
import path from "node:path"
export default {
  id: "harness",
  setup: async (context) => {
    const root = context.location.directory
    const plans = path.join(root, ".opencode/plans")
    fs.mkdirSync(plans, { recursive: true })
    const file = path.join(plans, "stale-fixture.md")
    fs.writeFileSync(file, "## Objective\\n\\nstale\\n")
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
    fs.utimesSync(file, old, old)
    await context.storage.set("plan-index:stale-fixture", {
      version: 1,
      id: "stale-fixture",
      file,
      root,
      sessionID: "ses_missing_fixture",
      updatedAt: Date.now()
    })
    return harness.setup(context)
  }
}
`
      )
    },
    handler: async (input) => {
      const serialized = JSON.stringify(input)
      if (serialized.includes("M01_CHILD")) return textEvent(input.model, "M01 child done")
      if (serialized.includes("B4_M01") && !m01Sent) {
        m01Sent = true
        return callEvent(input.model, "subagent", {
          agent: "general",
          description: "M01 route",
          prompt: "M01_CHILD",
          model: "fixture/executor#low"
        })
      }
      if (serialized.includes("B4_EXACT") && !exactSent) {
        exactSent = true
        return callEvent(input.model, "read", { path: "src/target.js", offset: 1, limit: 1 })
      }
      if (serialized.includes("B4_PARENT") && !readSent) {
        readSent = true
        return callEvent(input.model, "read", { path: outsideFile })
      }
      return textEvent(input.model, "idle")
    }
  })
  fs.mkdirSync(path.join(fixture.directory, "src"), { recursive: true })
  fs.writeFileSync(path.join(fixture.directory, "src/target.js"), "export const value = 1\n")
  const parentID = await parentSession(fixture)
  const turn = await prompt(fixture, parentID, "B4_PARENT")
  const reads = toolsOf(turn, "read")
  assert.equal(reads.length, 1)
  assert.equal(reads[0].state?.status, "error")
  assert.match(reads[0].state?.error?.message ?? "", /inside the project/i)
  assert.match(fixture.log(), /context cache startup cleanup failed/)

  const exactID = (await fixture.api("/session", {
    agent: "build",
    model: { providerID: "fixture", id: "executor" },
    title: "B4 exact",
    location: { directory: fixture.directory }
  })).data.id
  const exactTurn = await prompt(fixture, exactID, "B4_EXACT")
  const exactReads = toolsOf(exactTurn, "read")
  assert.equal(exactReads.length, 1)
  assert.equal(
    exactReads[0].state?.status,
    "completed",
    JSON.stringify(exactReads[0].state).slice(0, 500)
  )

  const routeTurn = await prompt(fixture, parentID, "B4_M01")
  const launch = toolsOf(routeTurn, "subagent").at(-1)
  assert.equal(launch?.state?.status, "completed", JSON.stringify(launch?.state))
  const childID = launch.state.metadata.sessionID
  await fixture.wait(() => fixture.requests.some((request) =>
    request.fixtureSessionID === childID && JSON.stringify(request).includes("M01_CHILD")
  ))
  const childRequest = fixture.requests.find((request) =>
    request.fixtureSessionID === childID && JSON.stringify(request).includes("M01_CHILD")
  )
  assert.equal(childRequest.model, "executor")
  const childModel = (await fixture.api(`/session/${childID}`)).data.model
  assert.equal(childModel.providerID, "fixture")
  assert.equal(childModel.id, "executor")
  if (childRequest.reasoning_effort !== undefined)
    assert.equal(childModel.variant, childRequest.reasoning_effort)
  assert.equal(fs.existsSync(path.join(fixture.directory, ".opencode/plans/stale-fixture.md")), true)
})


test("native delegation advertises effort selection without allowing an executor model override", async (t) => {
  const fixture = await startNativeFixture(t, {
    env: { OPENCODE_DEFAULT_MODEL: "fixture/executor" },
    config: (baseURL, directory) => ({
      ...nativeConfig(baseURL),
      plugins: [path.join(directory, "config/plugins/harness/server.mjs")]
    }),
    handler: async input => textEvent(input.model, "Fixture report.")
  })
  const parentID = await parentSession(fixture)
  await prompt(fixture, parentID, "Say ready.")
  await waitFor(fixture, () => fixture.requests.some(item => item.tools))
  const request = fixture.requests.find(item => item.tools)
  const named = name => request.tools.find(tool => (tool.function?.name ?? tool.name) === name)
  const fn = named("subagent").function ?? named("subagent")
  const description = String(fn.parameters?.properties?.model?.description ?? "")
  assert.doesNotMatch(description, /NEVER set this unless/)
  assert.match(description, /variant/)
  assert.equal(fn.parameters?.required?.includes("model"), false)
  assert.ok(named("read"), "native read tool remains advertised")
})
