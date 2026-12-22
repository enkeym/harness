import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { contextOutputDir } from "../bin/context-state.mjs"
import { researchSessionPermissions } from "../../opencode/subagent-routing.mjs"
import { boundToolResult } from "../../opencode/output-bounds.mjs"
import { contextPolicy } from "../bin/context-policy.mjs"
import { installedOpenCodeFixture } from "./opencode-support.mjs"

const itemText = (item) =>
  typeof item.content === "string"
    ? item.content
    : (item.content ?? [])
        .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
        .join("\n")
const promptItem = (input) =>
  input.input.findLast(
    (item) => item.role === "user" && !itemText(item).startsWith("Harness ")
  )
const researchHint = (items) =>
  items
    .filter((item) => item.role === "user")
    .map(itemText)
    .find((text) =>
      text.split("\n").some((line) => line.startsWith("Harness research:"))
    )

const directResearchPermissions = [
  ...researchSessionPermissions,
  { action: "execute", resource: "*", effect: "deny" }
]

test("installed OpenCode discovers native check IDs and completes a tracked brief", async t => {
  const moduleURL = name => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../../opencode", name)).href)
  const check = "node --check contract.mjs"
  const call = (name, args) => ({ name, args })
  let step = 0
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    gitProject: true,
    compaction: { auto: false },
    pluginSource: `
import fs from "node:fs/promises"
import { createPlan } from ${moduleURL("plan-store.mjs")}
import { registerContextCache } from ${moduleURL("evidence-cache.mjs")}
export default { id: "harness", async setup(context) {
  await registerContextCache(context)
  await context.session.hook("prompt", async ({ sessionID }) => {
    const plan = await createPlan(context, {
      sessionID, directory: context.location.directory, objective: "Verify native checks",
      stage: "implementation", trackAcceptance: true
    })
    await fs.appendFile(plan.file, "\\n## Acceptance\\n\\n- [ ] Contract parser passes.\\n")
  })
} }
`,
    answer(input) {
      switch (step++) {
        case 0: return call("context_cache", { action: "complete" })
        case 1: return call("shell", { command: check })
        case 2: return call("context_cache", { action: "observations" })
        case 3: {
          const output = input.input.findLast(item => item.type === "function_call_output")?.output
          const text = typeof output === "string" ? output : output?.find(item => item.text?.startsWith("["))?.text
          const toolID = JSON.parse(text ?? "[]").find(item => item.command === check)?.toolID
          return toolID ? call("context_cache", {
            action: "verify", criterion: "AC-01", toolID,
            files: ["contract.mjs"], claim: "The installed process checked the parser input."
          }) : "Native check ID was not exposed."
        }
        case 4: return call("context_cache", { action: "complete" })
        default: return "Tracked acceptance checked."
      }
    }
  })
  fs.writeFileSync(path.join(directory, "contract.mjs"), "export const contract = true\n")
  const id = await session("Native validator acceptance", [{ action: "execute", resource: "*", effect: "allow" }])

  await api(`/session/${id}/prompt`, { text: "Run the native check and complete the brief." })
  await api(`/experimental/session/${id}/wait`, {})

  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  const actions = data.flatMap(message => message.content ?? [])
    .filter(part => part.type === "tool" && part.name === "context_cache")
  assert.deepEqual(actions.map(part => part.state.input.action), ["complete", "observations", "verify", "complete"])
  assert.match(JSON.stringify(actions[0].state), /Unchecked acceptance criteria remain: AC-01/)
  assert.equal(actions[2].state.status, "completed", JSON.stringify(actions[2].state))
  assert.equal(actions[3].state.status, "completed", JSON.stringify(actions[3].state))
  assert.match(JSON.stringify(actions[2].state.content), /VERIFIED/)
  assert.match(JSON.stringify(actions[3].state.content), /Plan marked complete/)
  assert.equal(step, 6)
})

test("installed OpenCode simple turns carry no research overhead", async (t) => {
  const { directory, api, session, requests } = await installedOpenCodeFixture(
    t,
    {
      compaction: { auto: false },
      answer: () => "102"
    }
  )
  const id = await session("Simple question", undefined, { agent: "ask" })
  await api(`/session/${id}/prompt`, { text: "What is 51 plus 51?" })
  await api(`/experimental/session/${id}/wait`, {})
  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].primary, true)
  assert.doesNotMatch(
    JSON.stringify(requests[0].input),
    /Harness research:|Harness resume after compaction:/
  )
  const replies = data.filter((message) => message.type === "assistant")
  assert.equal(replies.length, 1)
  assert.deepEqual(
    replies[0].content
      .filter((part) => part.type === "text")
      .map((part) => part.text),
    ["102"]
  )
  assert.equal(
    data.some((message) => ["compaction", "synthetic"].includes(message.type)),
    false
  )
  assert.equal(
    fs.existsSync(path.join(directory, ".opencode", "context-cache")),
    false
  )
})

test("installed OpenCode verified empty terminal is handled once", async (t) => {
  const nativeNotice =
    "Your previous response had no visible output. Continue and produce a visible response."
  const harnessNotice = "Harness empty response guard:"
  const attempts = []
  const lastUserText = (input) =>
    itemText(input.input.findLast((item) => item.role === "user") ?? {})
  const noticeCount = (input, text) =>
    JSON.stringify(input.input).split(text).length - 1
  const { directory, api, session, wait, requests } =
    await installedOpenCodeFixture(t, {
      compaction: { auto: false },
      answer(input) {
        const projection = JSON.stringify(input.input)
        const task = [...projection.matchAll(/EMPTY_TERMINAL_(\w+)/g)].at(
          -1
        )?.[1]
        if (task === "CONTROL") {
          return input.input.some(
            (item) => item.type === "function_call_output"
          )
            ? "Inspection complete."
            : {
                name: "read",
                args: { path: path.join(directory, "control.txt") }
              }
        }
        if (task === "FIRST" || task === "SECOND" || task === "PERSISTENT") {
          const previous = attempts.filter(
            (value) => value.task === task
          ).length
          const freshRetry = lastUserText(input) === nativeNotice
          attempts.push({
            task,
            freshRetry,
            harness: projection.includes(harnessNotice)
          })
          return previous &&
            task !== "PERSISTENT" &&
            freshRetry
            ? `Recovered ${task}.`
            : " "
        }
        return " "
      }
    })
  fs.writeFileSync(path.join(directory, "control.txt"), "Control input.\n")
  const id = await session("Empty terminal recovery", undefined, {
    agent: "ask"
  })
  const history = async () =>
    (await api(`/session/${id}/message?order=asc&limit=100`)).data
  for (const task of ["FIRST", "SECOND"]) {
    const start = requests.length
    const beforeHistory = (await history()).length
    await api(`/session/${id}/prompt`, { text: `EMPTY_TERMINAL_${task}` })
    await api(`/experimental/session/${id}/wait`, {})
    const taskRequests = requests.slice(start)
    assert.equal(taskRequests.length, 2, task)
    const [initialRequest, retryRequest] = taskRequests
    assert.equal(
      lastUserText(initialRequest.input),
      `EMPTY_TERMINAL_${task}`,
      task
    )
    assert.equal(lastUserText(retryRequest.input), nativeNotice, task)
    assert.equal(
      noticeCount(retryRequest.input, nativeNotice),
      noticeCount(initialRequest.input, nativeNotice) + 1,
      task
    )
    assert.ok(
      taskRequests.every(
        (request) => noticeCount(request.input, harnessNotice) === 0
      ),
      task
    )
    const messages = (await history()).slice(beforeHistory)
    const initial = messages.find(
      (message) =>
        message.type === "assistant" &&
        message.finish === "stop" &&
        !message.content.some(
          (part) => part.type === "text" && part.text.trim()
        )
    )
    assert.ok(initial, task)
    await wait(async () =>
      (await history()).some(
        (message) =>
          message.type === "assistant" &&
          message.content.some(
            (part) => part.type === "text" && part.text === `Recovered ${task}.`
          )
      )
    )
    await api(`/experimental/session/${id}/wait`, {})
    const completed = (await history()).slice(beforeHistory)
    assert.equal(
      completed.filter(
        (message) =>
          message.type === "assistant" &&
          message.content.some(
            (part) => part.type === "text" && part.text === `Recovered ${task}.`
          )
      ).length,
      1,
      task
    )
    const idle = completed.findLast((message) => message.type === "idle")
    assert.equal(idle?.outcome, "succeeded", task)
    assert.ok(!idle?.error, task)
    assert.equal(
      JSON.stringify(completed).includes(harnessNotice),
      false,
      task
    )
    assert.equal(
      attempts.filter((value) => value.task === task).length,
      2,
      task
    )
    assert.deepEqual(
      attempts
        .filter((value) => value.task === task)
        .map((value) => value.freshRetry),
      [false, true],
      task
    )
    assert.ok(
      attempts
        .filter((value) => value.task === task)
        .every((value) => !value.harness),
      task
    )
  }

  const control = await session("Normal tool call before answer", undefined, {
    agent: "ask"
  })
  const start = requests.length
  await api(`/session/${control}/prompt`, { text: "EMPTY_TERMINAL_CONTROL" })
  await api(`/experimental/session/${control}/wait`, {})
  assert.equal(requests.length - start, 2)
  assert.ok(
    requests
      .slice(start)
      .every((request) => noticeCount(request.input, harnessNotice) === 0)
  )
  assert.ok(
    requests
      .slice(start)
      .every((request) => noticeCount(request.input, nativeNotice) === 0)
  )

  const persistent = await session("Repeated empty stop", undefined, {
    agent: "ask"
  })
  const persistentHistory = async () =>
    (await api(`/session/${persistent}/message?order=asc&limit=100`)).data
  const persistentStart = requests.length
  await api(`/session/${persistent}/prompt`, {
    text: "EMPTY_TERMINAL_PERSISTENT"
  })
  await wait(
    () => attempts.filter(({ task }) => task === "PERSISTENT").length >= 3
  )
  await api(`/experimental/session/${persistent}/wait`, {})
  const persistentRequests = requests.slice(persistentStart)
  assert.equal(persistentRequests.length, 3)
  assert.deepEqual(
    persistentRequests.map((request) =>
      noticeCount(request.input, nativeNotice)
    ),
    [0, 1, 2]
  )
  assert.equal(
    lastUserText(persistentRequests[0].input),
    "EMPTY_TERMINAL_PERSISTENT"
  )
  for (const request of persistentRequests.slice(1))
    assert.equal(lastUserText(request.input), nativeNotice)
  assert.ok(
    persistentRequests.every(
      (request) => noticeCount(request.input, harnessNotice) === 0
    )
  )
  const persistentMessages = await persistentHistory()
  const persistentIdle = persistentMessages.findLast(
    (message) => message.type === "idle"
  )
  assert.equal(persistentIdle?.outcome, "failed")
  assert.equal(persistentIdle?.error?.type, "empty-response")
  assert.equal(
    persistentIdle?.error?.message,
    "Response remained empty after two continuations"
  )
  assert.equal(
    JSON.stringify(persistentMessages).includes(harnessNotice),
    false
  )
  const inbox = await api(`/session/${persistent}/inbox`)
  assert.deepEqual(inbox.data, [])
  assert.equal(attempts.filter(({ task }) => task === "PERSISTENT").length, 3)
})

test("installed OpenCode recovers each independent late subagent result once", async (t) => {
  const nativeNotice =
    "Your previous response had no visible output. Continue and produce a visible response."
  const harnessNotice = "Harness empty response guard:"
  const attempts = []
  const initial = "The initial work is complete."
  const { api, session, wait, requests } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      const projection = JSON.stringify(input.input)
      const result = [...projection.matchAll(/LATE_SUBAGENT_(\d+)/g)].at(
        -1
      )?.[1]
      if (!result) return initial
      const markerIndex = projection.lastIndexOf(`LATE_SUBAGENT_${result}`)
      const retryIndex = projection.lastIndexOf(nativeNotice)
      const retry = retryIndex > markerIndex
      attempts.push({
        result,
        retry,
        harness: projection.includes(harnessNotice)
      })
      return retry ? `Applied result ${result}.` : " "
    }
  })
  const id = await session("Late subagent results")
  const history = async () =>
    (await api(`/session/${id}/message?order=asc&limit=100`)).data
  const start = requests.length
  await api(`/session/${id}/prompt`, { text: "Finish the initial work." })
  await api(`/experimental/session/${id}/wait`, {})
  assert.equal(requests.length - start, 1)
  assert.ok(
    requests
      .slice(start)
      .every(
        (request) => !JSON.stringify(request.input).includes(harnessNotice)
      )
  )

  for (const result of [1, 2]) {
    const before = requests.length
    const beforeHistory = (await history()).length
    await api(`/session/${id}/synthetic`, {
      text: `LATE_SUBAGENT_${result}`,
      metadata: { source: "subagent" }
    })
    await wait(async () =>
      (await history()).some(
        ({ type, content }) =>
          type === "assistant" &&
          content.some((part) => part.text === `Applied result ${result}.`)
      )
    )
    await api(`/experimental/session/${id}/wait`, {})
    const resultRequests = requests.slice(before)
    assert.equal(resultRequests.length, 2, `result ${result}`)
    assert.ok(
      resultRequests.every(
        (request) => !JSON.stringify(request.input).includes(harnessNotice)
      ),
      `result ${result}`
    )
    const messages = (await history()).slice(beforeHistory)
    const idle = messages.findLast((message) => message.type === "idle")
    assert.equal(idle?.outcome, "succeeded", `result ${result}`)
    assert.ok(!idle?.error, `result ${result}`)
  }

  assert.deepEqual(
    attempts.map(({ result }) => result),
    ["1", "1", "2", "2"]
  )
  assert.deepEqual(
    attempts.map(({ retry }) => retry),
    [false, true, false, true]
  )
  assert.ok(attempts.every(({ harness }) => !harness))
  const replies = (await history()).flatMap(({ type, content }) =>
    type === "assistant"
      ? content
          .filter(({ type, text }) => type === "text" && text.trim())
          .map(({ text }) => text)
      : []
  )
  assert.deepEqual(replies, [initial, "Applied result 1.", "Applied result 2."])
  assert.equal(
    JSON.stringify(await history()).includes(harnessNotice),
    false
  )
})

test("installed OpenCode reads a webfetch preview artifact without MCP or an index", async (t) => {
  const text = "aя🌿".repeat(1500)
  let preview
  let readback
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer({ input }) {
      const output = input.findLast(
        ({ type }) => type === "function_call_output"
      )
      if (output) {
        readback = output.output
        return "Artifact read."
      }
      const file = /full_result=([^;]+);/.exec(preview)[1]
      return { name: "harness_read_artifact", args: { path: file, full: true } }
    }
  })
  for (const index of [".tokensave", ".ragsave"])
    assert.equal(fs.existsSync(path.join(directory, index)), false)
  const event = {
    tool: "webfetch",
    status: "completed",
    result: { content: [{ type: "text", text }] }
  }
  boundToolResult(event, {
    dir: contextOutputDir(path.join(directory, "state"))
  })
  preview = event.result.content.at(-1).text
  assert.match(preview, /harness_read_artifact/)
  const id = await session("Read a webfetch artifact", undefined, {
    agent: "explore"
  })

  await api(`/session/${id}/prompt`, { text: preview })
  await api(`/experimental/session/${id}/wait`, {})

  assert.ok(
    JSON.stringify(readback)?.includes(text),
    `artifact read was incomplete: ${JSON.stringify(readback)?.slice(-300)}`
  )
})

test("installed OpenCode closes research at the action checkpoint and preserves actions", async (t) => {
  const stop = contextPolicy.opencode.researchStopAfter
  const actionText = "Research is closed for this checkpoint. Execute the next required action using retained evidence. Do not finalize while required work remains."
  const readOnlyAnswer = "Answer the supported read-only question now using retained evidence"
  const assertReadOnlyGuidance = (guidance, role) => {
    assert.match(guidance, /Research is closed for this checkpoint/, role)
    assert.ok(guidance.toLowerCase().includes(readOnlyAnswer.toLowerCase()), role)
    assert.doesNotMatch(
      guidance,
      /Execute the next required action|Take the next authorized action|Do not finalize/,
      role
    )
  }
  const file = "finding.txt"
  const roles = ["ask", "build", "explore"]
  const steps = new Map(roles.map((role) => [role, 0]))
  const attempted = new Set()
  const final = "Research complete: budget enforced."
  const { directory, api, session, requests } =
    await installedOpenCodeFixture(t, {
      compaction: { auto: false },
      answer(input) {
        const marker = input.input.find(
          (item) =>
            item.role === "user" && /A4_RESEARCH:\w+/.test(JSON.stringify(item))
        )
        const role = JSON.stringify(marker)?.match(/A4_RESEARCH:(\w+)/)?.[1]
        if (!role) return final
        const offered = new Set(
          input.tools.map((tool) => (tool.function ?? tool).name)
        )
        const step = steps.get(role)
        if (!offered.has("read")) {
          if (role === "build" && offered.has("execute") && !attempted.has(role)) {
            attempted.add(role)
            return {
              name: "execute",
              args: {
                code: "return [await tools.tokensave.tokensave_read({ file: 'a.mjs' }), await tools.tokensave.tokensave_search({ query: 'b' })]"
              }
            }
          }
          return final
        }
        if (step >= stop) return final
        steps.set(role, step + 1)
        return {
          name: "read",
          args: { path: path.join(directory, file) }
        }
      }
    })
  fs.writeFileSync(path.join(directory, file), `${file}: proof\n`)

  const parentID = await session("Research parent")
  for (const role of roles) {
    const id =
      role === "explore"
        ? await session("Read-only research", directResearchPermissions, {
            agent: role,
            parentID
          })
        : await session(`Research in ${role}`, undefined, { agent: role })
    steps.set(role, 0)
    await api(`/session/${id}/prompt`, { text: `A4_RESEARCH:${role}` })
    await api(`/experimental/session/${id}/wait`, {})

    const { data } = await api(`/session/${id}/message?order=asc&limit=200`)
    const readParts = data
      .flatMap((message) => message.content ?? [])
      .filter((part) => part.type === "tool" && part.name === "read")
    assert.equal(readParts.length, stop, role)
    for (const [index, part] of readParts.entries()) {
      assert.equal(part.state.status, "completed", `${role}: read ${index + 1}`)
      assert.ok(
        JSON.stringify(part.state.content).includes(`${file}: proof`)
      )
    }
    if (role === "build") {
      const executeParts = data
        .flatMap((message) => message.content ?? [])
        .filter((part) => part.type === "tool" && part.name === "execute")
      assert.equal(executeParts.length, 1)
      assert.equal(executeParts[0].state.status, "error")
      assert.match(
        JSON.stringify(executeParts[0].state),
        /Research is closed for this checkpoint/
      )
    }
    const finalRequest = requests
      .filter((request) =>
        JSON.stringify(request.input).includes(`A4_RESEARCH:${role}`)
      )
      .at(-1)
    const finalGuidance = (finalRequest?.input?.input ?? [])
      .filter((item) => item.role === "user")
      .map(itemText)
      .filter((text) => text.startsWith("Harness research: "))
      .join("\n")
    assert.ok(finalGuidance, role)
    if (role === "build") {
      assert.ok(finalGuidance.includes(actionText), role)
      assert.equal(finalGuidance.includes(readOnlyAnswer), false, role)
    } else {
      assertReadOnlyGuidance(finalGuidance, role)
    }
    const offered = (finalRequest?.input?.tools ?? []).map(
      (tool) => (tool.function ?? tool).name
    )
    assert.equal(offered.includes("read"), false, role)
    assert.equal(offered.includes("grep"), false, role)
    assert.equal(offered.includes("execute"), role !== "explore", role)
    assert.ok(
      data.some(
        (message) =>
          message.type === "assistant" &&
          message.content?.some(
            (part) => part.type === "text" && part.text.trim()
          )
      ),
      role
    )
    assert.equal(
      data.some((message) => message.type === "compaction"),
      false,
      role
    )
  }
})

test("installed OpenCode explore uses the shared research context", async (t) => {
  const { api, session, requests } = await installedOpenCodeFixture(t, {
    compaction: { auto: false }
  })
  const parentID = await session("Research parent")
  const childID = await session("Research", researchSessionPermissions, {
    agent: "explore",
    parentID
  })
  await api(`/session/${childID}/prompt`, { text: "SHARED_RESEARCH_CONTEXT" })
  await api(`/experimental/session/${childID}/wait`, {})

  const childRequest = requests.find(({ input }) =>
    JSON.stringify(input.input).includes("SHARED_RESEARCH_CONTEXT")
  )
  assert.ok(childRequest?.primary)
  assert.doesNotMatch(
    JSON.stringify(childRequest.input),
    /Research progress \[number\]/
  )
})

test("installed OpenCode research action prompt points to an observed result and a verified cause advances the assigned action", async (t) => {
  const readsBeforePrompt = contextPolicy.opencode.researchActionAfter
  const source = "evidence.mjs"
  const researchFiles = Array.from(
    { length: readsBeforePrompt - 1 },
    (_, index) => `context-${index}.mjs`
  ).concat(source)
  const afterRedFiles = researchFiles.map((_, index) => "after-red-" + index + ".mjs")
  const command =
    'node --test --test-name-pattern "reproduces stale label" research.test.mjs'
  const steps = new Map()
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      const request = promptItem(input)
      const role = JSON.stringify(request)?.match(/RESEARCH_ACTION:(\w+)/)?.[1]
      if (!role) return "Simple answer."
      const requests = steps.get(role) ?? []
      steps.set(role, requests)
      const step = requests.length
      const guidance = researchHint(input.input)
      requests.push(guidance)
      if (step < readsBeforePrompt)
        return {
          name: "read",
          args: { path: path.join(directory, researchFiles[step]) }
        }
      if (step === readsBeforePrompt && guidance) {
        return role === "build"
          ? { name: "shell", args: { command } }
          : {
              name: "read",
              args: { path: path.join(directory, "research.test.mjs") }
            }
      }
      const lastResult = input.input.findLast(
        (item) => item.type === "function_call_output"
      )
      const afterReproduction = step - readsBeforePrompt - 1
      if (
        role === "build" &&
        afterReproduction >= 0 &&
        afterReproduction < readsBeforePrompt &&
        (afterReproduction > 0 ||
          JSON.stringify(lastResult)?.includes("ERR_ASSERTION"))
      ) {
        return {
          name: "read",
          args: { path: path.join(directory, afterRedFiles[afterReproduction]) }
        }
      }
      if (role === "build" && step === 2 * readsBeforePrompt + 1 && guidance) {
        return {
          name: "edit",
          args: {
            path: path.join(directory, source),
            oldString: "export const key = () => 'shared'",
            newString: "export const key = (label) => label"
          }
        }
      }
      return "The shared key omits the label variant."
    }
  })
  for (const [index, file] of researchFiles.entries()) {
    const text =
      file === source
        ? "export const key = () => 'shared'\n"
        : `export const context = ${index}\n`
    fs.writeFileSync(path.join(directory, file), text)
    fs.writeFileSync(path.join(directory, afterRedFiles[index]), "export const afterRed = " + index + "\n")
  }
  fs.writeFileSync(
    path.join(directory, "research.test.mjs"),
    `import assert from "node:assert/strict"
import { test } from "node:test"
import { key } from "./${source}"
test("reproduces stale label", () => assert.notEqual(key("a"), key("b")))
`
  )

  const parentID = await session("Research parent")
  for (const role of ["ask", "explore", "build"]) {
    const id =
      role === "explore"
        ? await session("Read-only research", directResearchPermissions, {
            agent: role,
            parentID
          })
        : await session(`Research in ${role}`, undefined, { agent: role })
    await api(`/session/${id}/prompt`, { text: `RESEARCH_ACTION:${role}` })
    await api(`/experimental/session/${id}/wait`, {})
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const calls = data
      .flatMap((message) => message.content ?? [])
      .filter((part) => part.type === "tool")
    const guidance = steps.get(role)
    assert.ok(
      guidance.slice(0, readsBeforePrompt).every((text) => text === undefined),
      role
    )
    assert.match(guidance[readsBeforePrompt] ?? "", /Harness research:/, role)
    assert.ok(
      guidance[readsBeforePrompt].includes(calls[readsBeforePrompt - 1].id),
      role
    )
    if (role === "build") {
      const afterRed = 2 * readsBeforePrompt + 1
      assert.ok(
        guidance
          .slice(readsBeforePrompt + 1, afterRed)
          .every((text) => text === undefined)
      )
      assert.match(guidance[afterRed] ?? "", /Harness research:/)
      const researchPrompt = guidance[afterRed]
        .split("\n")
        .find((text) => text.startsWith("Harness research:"))
      assert.doesNotMatch(researchPrompt, /run the focused reproduction/)
      const testCall = calls[readsBeforePrompt]
      const edit = calls[afterRed]
      assert.equal(testCall?.state.status, "completed")
      assert.equal(testCall.name, "shell")
      assert.equal(testCall.state.input.command, command)
      assert.match(JSON.stringify(testCall.state.content), /ERR_ASSERTION/)
      assert.equal(edit?.name, "edit")
      assert.equal(edit.state.status, "completed", JSON.stringify(edit.state))
      assert.match(
        fs.readFileSync(path.join(directory, source), "utf8"),
        /key = \(label\) => label/
      )
      assert.equal(
        fs.existsSync(path.join(directory, ".opencode/plans")),
        false
      )
    } else {
      assert.match(guidance[readsBeforePrompt], /answer/)
      assert.match(guidance[readsBeforePrompt + 1], /research rounds? remaining/, role)
      assert.ok(
        calls.every((part) => part.name === "read"),
        role
      )
      assert.equal(calls.length, readsBeforePrompt + 1, role)
      assert.match(
        JSON.stringify(calls.at(-1).state.content),
        /reproduces stale label/,
        role
      )
    }
    assert.match(
      JSON.stringify(data.at(-2)?.content ?? data),
      /The shared key omits the label variant/,
      role
    )
  }
})

test("installed OpenCode research reuses verified results without compaction", async (t) => {
  const { directory, api, session, requests } = await installedOpenCodeFixture(
    t,
    {
      compaction: { auto: false },
      answer(input) {
        if (!JSON.stringify(input.input).includes("CONTINUE_RESEARCH_RANGE"))
          return
        const step = input.input.filter(
          (item) => item.type === "function_call_output"
        ).length
        if (step < 2)
          return {
            name: "read",
            args: { path: path.join(directory, "notes.txt") }
          }
        if (step === 2)
          return {
            name: "read",
            args: {
              path: path.join(directory, "source.txt"),
              offset: 48,
              limit: 9
            }
          }
        if (step === 3)
          return {
            name: "read",
            args: { path: path.join(directory, "source.txt") }
          }
        if (step === 4) {
          const hint = researchHint(input.input)
          const offset =
            Number(hint?.match(/continue at line (\d+)/i)?.[1]) || 1
          return {
            name: "read",
            args: { path: path.join(directory, "source.txt"), offset, limit: 1 }
          }
        }
        return "Source inspection complete."
      }
    }
  )
  fs.writeFileSync(
    path.join(directory, "notes.txt"),
    "Investigation notes.\n".repeat(40)
  )
  fs.writeFileSync(
    path.join(directory, "source.txt"),
    Array.from(
      { length: 200 },
      (_, index) => `Entry ${index + 1} ${"x".repeat(100)}\n`
    ).join("")
  )

  const id = await session("Continue a truncated read", undefined, {
    agent: "ask"
  })
  await api(`/session/${id}/prompt`, { text: "CONTINUE_RESEARCH_RANGE" })
  await api(`/experimental/session/${id}/wait`, {})
  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  const reads = data
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "read")
  assert.equal(reads.length, 5)
  const preview = reads[3].state.content.map((part) => part.text).join("")
  assert.match(preview, /full_result=.*harness_read_artifact/)
  const visible = [...preview.matchAll(/^(\d+): Entry \d+ x{100}$/gm)]
  assert.ok(visible.length > 1)
  const last = Number(visible.at(-1)[1])
  assert.ok(last >= 48 && last < 56)
  const projection = requests.filter((request) => request.primary)[4].input
    .input
  const outputs = projection.filter(
    (item) => item.type === "function_call_output"
  )
  assert.match(JSON.stringify(outputs[0]), /Investigation notes/)
  assert.match(
    JSON.stringify(outputs[1]),
    /identical read result retained in tool call/
  )
  const hint = researchHint(projection)
  assert.match(hint ?? "", new RegExp(`lines 1–${last}\\b`))
  assert.match(hint, /full_result/)
  assert.match(
    hint,
    new RegExp(`tool call ${outputs[2].call_id} also shows lines 48–56`)
  )
  assert.equal(reads[4].state.input.offset, 57)
  assert.equal(
    data.some((message) => message.type === "compaction"),
    false
  )
})

test("installed OpenCode research reuses verified results without compaction through MCP", async (t) => {
  const source = "evidence.mjs"
  const rows = [
    "export const prefix = true",
    "",
    `const input = "${"sample".repeat(90)}"`,
    "export const result = input",
    "export const next = result"
  ]
  const evidence = (start, end, digest) =>
    `file: ${source}\nmode: lines\ndigest: ${digest.repeat(64)}\n\n` +
    rows
      .slice(start - 1, end)
      .map((text, index) => `${start + index}\t${text}\n`)
      .join("")
  const bounded =
    evidence(1, 3, "b") +
    "4\texport const res\n[full_result=/fixture/result.json; bytes=8000; read with harness_read_result(path, offset, bytes)]"
  const readsByRange = {
    "3-4": evidence(3, 4, "a"),
    "1-5": bounded,
    "4-5": evidence(4, 5, "c")
  }
  const observed = new Map()
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    mcp: {
      tokensave: {
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dirname, "fixtures/fake-mcp.mjs")
        ],
        environment: {
          FAKE_MCP_STARTS: "/dev/null",
          FAKE_MCP_SOURCE_READS: JSON.stringify(readsByRange)
        }
      }
    },
    answer(input) {
      const request = promptItem(input)
      const [, role, scenario] =
        JSON.stringify(request)?.match(/MCP_RESEARCH:(\w+):(\w+)/) ?? []
      if (!role) return
      const outputs = input.input.filter(
        (item) => item.type === "function_call_output"
      )
      const step = outputs.length
      if (step < 2)
        return {
          name: "read",
          args: { path: path.join(directory, "notes.txt") }
        }
      const hint = researchHint(input.input)
        ?.split("\n")
        .findLast((line) => line.startsWith("Harness research:"))
      if (step === 4)
        observed.set(`${role}:${scenario}`, { hint, outputs: outputs.slice(2) })
      if (step < 4 || (step === 4 && scenario === "overlap")) {
        const next =
          Number(
            hint?.match(/continue the same graph\/range at line (\d+)/)?.[1]
          ) || 1
        const lines =
          step === 4
            ? `${next}-5`
            : step === 3 && scenario === "overlap"
              ? "1-5"
              : "3-4"
        const args = { file: source, mode: "lines", lines }
        return role === "explore"
          ? { name: "tokensave_tokensave_read", args }
          : {
              name: "execute",
              args: {
                code: `return await tools.tokensave.tokensave_read(${JSON.stringify(args)})`
              }
            }
      }
      return "Source inspection complete."
    }
  })
  fs.writeFileSync(path.join(directory, "notes.txt"), "Investigation notes.\n")
  fs.writeFileSync(path.join(directory, source), rows.join("\n") + "\n")

  const parentID = await session("Research parent")
  for (const role of ["explore", "build"]) {
    for (const scenario of ["duplicate", "overlap"]) {
      const key = `${role}:${scenario}`
      const id =
        role === "explore"
          ? await session(key, directResearchPermissions, {
              agent: role,
              parentID
            })
          : await session(key, undefined, { agent: role })
      await api(`/session/${id}/prompt`, { text: `MCP_RESEARCH:${key}` })
      await api(`/experimental/session/${id}/wait`, {})
      const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
      const calls = data
        .flatMap((message) => message.content ?? [])
        .filter(
          (part) =>
            part.type === "tool" &&
            part.name ===
              (role === "explore" ? "tokensave_tokensave_read" : "execute")
        )
      const { hint, outputs } = observed.get(key) ?? {}
      assert.equal(calls[0]?.state.status, "completed", key)
      assert.equal(
        data.some((message) => message.type === "compaction"),
        false,
        key
      )
      assert.match(
        JSON.stringify(outputs?.[0]),
        /export const result = input/,
        key
      )
      if (scenario === "duplicate") {
        assert.match(
          hint ?? "",
          /Indexed evidence is scoped to the graph used by that call/,
          key
        )
        assert.ok(hint.includes(`(tool call ${outputs[0].call_id})`), hint)
        assert.ok(
          JSON.stringify(outputs[1]).includes(
            `retained in tool call ${outputs[0].call_id}`
          ),
          key
        )
      } else {
        assert.match(
          hint ?? "",
          /continue the same graph\/range at line 4.*full_result/,
          key
        )
        assert.equal(calls.length, 3, key)
        assert.match(
          JSON.stringify(calls[2].state.content),
          /export const next = result/,
          key
        )
      }
    }
  }
})

test("installed OpenCode delivers the short review reminder on the next model request", async (t) => {
  const source = "answer.mjs"
  const observed = []
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      const start = input.input.findLastIndex((item) => item.role === "user")
      const lastResult = input.input
        .slice(start + 1)
        .findLast((item) => item.type === "function_call_output")
      observed.push(lastResult)
      if (lastResult) return "Edited the answer."
      const [, answer] = JSON.stringify(input.input[start]).match(
        /Change the answer to ([23])\./
      )
      return {
        name: "edit",
        args: {
          path: path.join(directory, source),
          oldString: `export const answer = ${Number(answer) - 1}`,
          newString: `export const answer = ${answer}`
        }
      }
    }
  })
  const file = path.join(directory, source)
  fs.writeFileSync(file, "export const answer = 1\n")

  const id = await session("Edit source")
  for (const answer of [2, 3]) {
    const before = observed.length
    await api(`/session/${id}/prompt`, {
      text: `Change the answer to ${answer}.`
    })
    await api(`/experimental/session/${id}/wait`, {})

    assert.equal(
      fs.readFileSync(file, "utf8"),
      `export const answer = ${answer}\n`
    )
    assert.equal(observed.length - before, 2)
    assert.equal(observed[before], undefined)
    assert.match(JSON.stringify(observed[before + 1]), /review-pass\.md/)
  }
})

test("Explore Code Mode allows read-only MCP and rejects an unlisted MCP", async (t) => {
  const marker = "EXPLORE_EXECUTE_READ_PROOF"
  const source = `file: source.mjs\nmode: lines\n\n1\t${marker}\n`
  const { directory, api, session, wait } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    mcp: {
      tokensave: {
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dirname, "fixtures/fake-mcp.mjs")
        ],
        environment: {
          FAKE_MCP_STARTS: "/dev/null",
          FAKE_MCP_SOURCE_READS: JSON.stringify({ "1-1": source })
        }
      },
      deniedfixture: {
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dirname, "fixtures/fake-mcp.mjs")
        ],
        environment: { FAKE_MCP_STARTS: "/dev/null" }
      }
    },
    answer(input) {
      if (input.input.some((item) => item.type === "function_call_output"))
        return "Probe finished."
      const user = JSON.stringify(
        input.input.findLast((item) => item.role === "user")
      )
      if (user.includes("DISABLED_PROBE")) {
        assert.ok(
          !input.tools.some(
            (tool) => (tool.function ?? tool).name === "execute"
          )
        )
        assert.ok(
          input.tools.some(
            (tool) =>
              (tool.function ?? tool).name === "tokensave_tokensave_read"
          )
        )
        return "Probe finished."
      }
      const code = user.includes("DENIED_PROBE")
        ? "return await tools.deniedfixture.read({})"
        : 'return await tools.tokensave.tokensave_read({file:"source.mjs",mode:"lines",lines:"1-1"})'
      assert.ok(
        input.tools.some((tool) => (tool.function ?? tool).name === "execute")
      )
      return { name: "execute", args: { code } }
    }
  })
  await wait(async () => {
    const { data } = await api("/mcp")
    return ["tokensave", "deniedfixture"].every((name) =>
      data.some(
        (server) => server.name === name && server.status.status === "connected"
      )
    )
  })
  fs.writeFileSync(path.join(directory, "source.mjs"), marker + "\n")
  const parentID = await session("Explore Code Mode parent")
  for (const agent of [
    "explore",
    "explore-high",
    "explore-max",
    "harness-explore-high",
    "harness-explore-max"
  ]) {
    for (const probe of ["READ_PROBE", "DENIED_PROBE"]) {
      const id = await session(probe, researchSessionPermissions, {
        agent,
        parentID
      })
      await api(`/session/${id}/prompt`, { text: probe })
      await api(`/experimental/session/${id}/wait`, {})
      const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
      const calls = data
        .flatMap((message) => message.content ?? [])
        .filter((part) => part.type === "tool" && part.name === "execute")
      assert.equal(calls.length, 1, agent + ":" + probe)
      const output = JSON.stringify(calls[0].state.content)
      if (probe === "READ_PROBE") {
        assert.equal(calls[0].state.status, "completed")
        assert.match(output, /EXPLORE_EXECUTE_READ_PROOF/)
      } else {
        assert.match(output, /Unknown tool|denied|not allowed|not a function/i)
      }
    }
    const blocked = await session(
      "Explicit Execute denial",
      directResearchPermissions,
      { agent, parentID }
    )
    await api(`/session/${blocked}/prompt`, { text: "DISABLED_PROBE" })
    await api(`/experimental/session/${blocked}/wait`, {})
    const { data } = await api(
      `/session/${blocked}/message?order=asc&limit=100`
    )
    assert.ok(JSON.stringify(data).includes("Probe finished."), agent)
  }
})

test("installed OpenCode resolves a TokenSave read missing its Code Mode namespace", async (t) => {
  const source =
    "file: source.mjs\nmode: lines\n\n     1\texport const answer = 42\n"
  const { api, session, wait } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    mcp: {
      tokensave: {
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dirname, "fixtures/fake-mcp.mjs")
        ],
        environment: {
          FAKE_MCP_STARTS: "/dev/null",
          FAKE_MCP_SOURCE_READS: JSON.stringify({ "1-1": source })
        }
      }
    },
    answer(input) {
      if (input.input.some((item) => item.type === "function_call_output"))
        return "Source inspection complete."
      return {
        name: "execute",
        args: {
          code: 'return await tools.tokensave_read({file:"source.mjs",mode:"lines",lines:"1-1"});\n'
        }
      }
    }
  })

  await wait(async () => {
    const { data } = await api("/mcp")
    return data.some(
      ({ name, status }) =>
        name === "tokensave" && status.status === "connected"
    )
  })

  const readSource = async (permissions) => {
    const id = await session("Read indexed source", permissions)
    await api(`/session/${id}/prompt`, {
      text: "Read the first line of source.mjs."
    })
    await api(`/experimental/session/${id}/wait`, {})
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const calls = data
      .flatMap((message) => message.content ?? [])
      .filter((part) => part.type === "tool" && part.name === "execute")
    assert.equal(calls.length, 1)
    return JSON.stringify(calls[0].state.content)
  }

  assert.match(await readSource(), /export const answer = 42/)
  const denied = await readSource([
    { action: "tokensave_tokensave_read", resource: "*", effect: "deny" }
  ])
  assert.match(denied, /Unknown tool 'tokensave\.tokensave_read'|denied/i)
  assert.doesNotMatch(denied, /export const answer = 42/)
})

const requestToolNames = (input) =>
  (input.tools ?? []).map((tool) => (tool.function ?? tool).name)
const planGuidance = (input) =>
  (input.input ?? [])
    .filter((item) => item.role === "user")
    .map(itemText)
    .filter((text) => text.startsWith("Harness plan: "))
const researchGuidance = (input) =>
  (input.input ?? [])
    .filter((item) => item.role === "user")
    .map(itemText)
    .filter((text) => text.startsWith("Harness research: "))
const withoutDynamicPlanGuidance = (input) =>
  input.input.filter(
    (item) =>
      !(item.role === "user" && itemText(item).startsWith("Harness plan: "))
  )

test("installed OpenCode keeps serialized brief request prefixes stable and moves plan guidance to the message tail", async (t) => {
  const call = (name, args) => ({
    name: "execute",
    args: { code: `return await tools.${name}(${JSON.stringify(args)})` }
  })
  let step = 0
  const { api, session, wait, requests } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      switch (step++) {
        case 0:
          return call("brief_transition", {
            stage: "plan",
            handoff: "Map cache-sensitive serialized brief stages"
          })
        case 1:
          return call("brief_transition", {
            stage: "implement",
            handoff: "Execute the serialized brief stage verification"
          })
        case 2:
          return call("context_cache", { action: "complete" })
        default:
          return "Brief workflow complete."
      }
    }
  })
  const id = await session("Serialized brief stages")
  await api(`/session/${id}/prompt`, {
    text: "SERIALIZED_BRIEF_STAGES"
  })
  await wait(async () => {
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    return data.some(
      (message) =>
        message.type === "assistant" &&
        message.content?.some(
          (part) => part.type === "text" && part.text === "Brief workflow complete."
        )
    )
  })
  await api(`/experimental/session/${id}/wait`, {})
  const { data: history } = await api(
    `/session/${id}/message?order=asc&limit=100`
  )
  assert.equal(JSON.stringify(history).includes("Harness plan: "), false)

  assert.equal(step, 4)
  assert.equal(requests.length, 6)
  const [initial, pendingPlan, planning, pendingImplement, implementation, closed] =
    requests.map((request) => request.input)
  assert.equal(requests[0].primary, true)
  for (const pending of [pendingPlan, pendingImplement]) {
    assert.equal(requestToolNames(pending).length, 0)
    assert.deepEqual(pending.system, initial.system)
  }
  for (const request of [initial, planning, implementation, closed]) {
    assert.deepEqual(request.system, initial.system)
    assert.deepEqual(request.tools, initial.tools)
  }
  assert.ok(requestToolNames(initial).includes("read"))
  assert.ok(requestToolNames(initial).includes("execute"))
  assert.ok(requestToolNames(initial).includes("brief_transition") === false)

  const initialMessages = initial.input
  for (const request of [pendingPlan, planning, pendingImplement, implementation, closed])
    assert.deepEqual(request.input.slice(0, initialMessages.length), initialMessages)
  for (let index = 1; index < requests.length; index++) {
    const previous = withoutDynamicPlanGuidance(requests[index - 1].input)
    const current = withoutDynamicPlanGuidance(requests[index].input)
    assert.deepEqual(
      current.slice(0, previous.length),
      previous,
      `stable prefix before request ${index}`
    )
  }

  assert.deepEqual(planGuidance(initial), [])
  assert.equal(planGuidance(pendingPlan).length, 1)
  assert.equal(planGuidance(pendingPlan)[0].split("\n").at(-1), "Harness plan: A brief transfer is queued or delivered. End this turn immediately. Do not perform more work in this session.")
  assert.equal(pendingPlan.input.at(-1).role, "user")
  assert.match(pendingPlan.input.at(-1).content[0].text, /^Harness plan: /)

  assert.equal(planGuidance(planning).length, 1)
  assert.match(planGuidance(planning)[0], /Planning phase\./)
  assert.match(planGuidance(planning)[0], /Call stage=implement only when implementation is authorized\./)
  assert.doesNotMatch(planGuidance(planning)[0], /Implementation is authorized\./)
  assert.equal(planning.input.at(-1).role, "user")
  assert.equal(planning.input.at(-1).content[0].text, planGuidance(planning)[0])

  assert.equal(planGuidance(pendingImplement).length, 1)
  assert.match(planGuidance(pendingImplement)[0], /queued or delivered/)

  assert.equal(planGuidance(implementation).length, 1)
  assert.match(planGuidance(implementation)[0], /Implementation is authorized\./)
  assert.match(planGuidance(implementation)[0], /Do not call brief_transition while implementing this plan\./)
  assert.doesNotMatch(planGuidance(implementation)[0], /Planning phase\./)
  assert.equal(implementation.input.at(-1).role, "user")
  assert.equal(implementation.input.at(-1).content[0].text, planGuidance(implementation)[0])

  assert.deepEqual(planGuidance(closed), [])
  assert.match(JSON.stringify(closed.input), /Plan marked complete/)
  const allPlanGuidance = requests.flatMap(({ input }) => planGuidance(input))
  assert.equal(
    allPlanGuidance.filter((text) => text.includes("Implementation is authorized.")).length,
    1
  )
})

test("installed OpenCode explore-high action checkpoint removes research tools from serialized requests and preserves control tools", async (t) => {
  const stop = contextPolicy.opencode.researchStopAfter
  const limit = contextPolicy.opencode.researchRecoveryLimit
  const markers = [
    "EXPLORE_HIGH_ACTION_RECOVERY_PROOF_ONE",
    "EXPLORE_HIGH_ACTION_RECOVERY_PROOF_TWO"
  ]
  const ranges = ["1-1", "2-2"]
  const sourceReads = Object.fromEntries(
    ranges.map((range, index) => [
      range,
      `file: source.mjs\nmode: lines\n\n${index + 1}\t${markers[index]}\n`
    ])
  )
  const files = Array.from(
    { length: stop },
    (_, index) => `explore-serialized-${index}.mjs`
  )
  const journalDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "explore-recovery-calls-")
  )
  const callsJournal = path.join(journalDir, "calls.log")
  t.after(() => fs.rmSync(journalDir, { recursive: true, force: true }))
  const { directory, api, session, wait, requests } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    mcp: {
      tokensave: {
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dirname, "fixtures/fake-mcp.mjs")
        ],
        environment: {
          FAKE_MCP_STARTS: "/dev/null",
          FAKE_MCP_SOURCE_READS: JSON.stringify(sourceReads),
          FAKE_MCP_CALLS: callsJournal
        }
      }
    },
    answer(input) {
      const outputs = (input.input ?? []).filter(
        (item) => item.type === "function_call_output"
      ).length
      if (outputs < stop)
        return {
          name: "read",
          args: { path: path.join(directory, files[outputs]) }
        }
      if (outputs === stop)
        return {
          name: "execute",
          args: {
            code: 'return await tools.tokensave_read({ file: "source.mjs", mode: "lines", lines: "1-1" })'
          }
        }
      if (outputs === stop + 1)
        return {
          name: "execute",
          args: {
            code: 'return await tools.tokensave.tokensave_read({ file: "source.mjs", mode: "lines", lines: "2-2" })'
          }
        }
      if (outputs === stop + limit)
        return {
          name: "execute",
          args: {
            code: 'return await tools.tokensave.tokensave_read({ file: "source.mjs", mode: "lines", lines: "3-3" })'
          }
        }
      return "Explore checkpoint verified."
    }
  })
  await wait(async () => {
    const { data } = await api("/mcp")
    return data.some(
      (server) =>
        server.name === "tokensave" && server.status.status === "connected"
    )
  })
  for (const [index, file] of files.entries())
    fs.writeFileSync(path.join(directory, file), `export const value = ${index}\n`)
  fs.writeFileSync(path.join(directory, "source.mjs"), `${markers.join("\n")}\n`)

  const parentID = await session("Explore serialized parent")
  const id = await session("Explore serialized child", researchSessionPermissions, {
    agent: "explore-high",
    parentID
  })
  await api(`/session/${id}/prompt`, {
    text: "EXPLORE_HIGH_SERIALIZED_CHECKPOINT"
  })
  await api(`/experimental/session/${id}/wait`, {})

  assert.equal(requests.length, stop + limit + 2)
  const initial = requests[0].input
  for (const tool of ["read", "grep", "glob", "webfetch", "websearch", "execute"])
    assert.equal(requestToolNames(initial).includes(tool), true, tool)
  const actionRequests = requests.slice(stop)
  assert.equal(actionRequests.length, limit + 2)
  const actionInputs = actionRequests.map((request) => request.input)
  const [firstRecovery, secondRecovery, closed, final] = actionInputs
  const readOnlyAnswer =
    "Answer the supported read-only question now using retained evidence"
  for (const request of actionInputs) {
    assert.deepEqual(request.system, initial.system)
    for (const removed of ["read", "grep", "glob", "shell", "webfetch", "websearch"])
      assert.equal(requestToolNames(request).includes(removed), false)
    assert.equal(requestToolNames(request).includes("skill"), true)
    assert.equal(researchGuidance(request).length, 1)
    const guidance = researchGuidance(request)[0]
    assert.match(guidance, /Research is closed for this checkpoint/)
    assert.ok(
      guidance.toLowerCase().includes(readOnlyAnswer.toLowerCase())
    )
    assert.doesNotMatch(
      guidance,
      /Execute the next required action|Take the next authorized action|Do not finalize/
    )
    const last = request.input.at(-1)
    assert.equal(last.role, "user")
    assert.equal(last.content[0].text, guidance)
  }
  assert.equal(
    requestToolNames(firstRecovery).includes("execute"),
    true,
    "first recovery request offers execute"
  )
  assert.equal(
    requestToolNames(secondRecovery).includes("execute"),
    true,
    "second recovery request offers execute after one successful recovery"
  )
  for (const request of [firstRecovery, secondRecovery])
    assert.match(
      researchGuidance(request)[0],
      /one decision-critical fact is missing.*remaining targeted recovery/
    )
  for (const request of [closed, final]) {
    assert.equal(requestToolNames(request).includes("execute"), false)
    assert.ok(requestToolNames(request).includes("skill"))
    assert.doesNotMatch(
      researchGuidance(request)[0],
      /if one decision-critical fact is missing|remaining targeted recovery/
    )
  }
  const stablePrefix = initial.input
  for (const request of actionInputs)
    assert.deepEqual(request.input.slice(0, stablePrefix.length), stablePrefix)

  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  assert.ok(JSON.stringify(data).includes("Explore checkpoint verified."))
  const executeParts = data
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "execute")
  assert.equal(executeParts.length, limit + 1)
  const recoveryReads = executeParts.slice(0, limit)
  for (const [index, recoveryRead] of recoveryReads.entries()) {
    assert.equal(
      recoveryRead.state.status,
      "completed",
      JSON.stringify(recoveryRead.state)
    )
    assert.match(
      JSON.stringify(recoveryRead.state.content),
      new RegExp(markers[index])
    )
    const nestedCalls = recoveryRead.state.metadata?.toolCalls ?? []
    assert.equal(
      nestedCalls.length,
      1,
      `exactly one nested call for successful execute ${index + 1}: ${JSON.stringify(recoveryRead.state)}`
    )
    assert.equal(
      nestedCalls[0]?.tool,
      "tokensave.tokensave_read"
    )
    assert.equal(
      nestedCalls[0]?.input?.lines,
      ranges[index]
    )
  }
  assert.notEqual(markers[0], markers[1])
  const rejectedAfterExhaustion = executeParts[limit]
  const rejectedText = JSON.stringify(rejectedAfterExhaustion.state)
  assert.match(rejectedText, /Research is closed for this checkpoint/)
  assert.match(
    rejectedText,
    /All targeted recoveries are used without confirmed progress/
  )
  assert.ok(
    [rejectedText, researchGuidance(closed)[0]].some((text) =>
      text.toLowerCase().includes(readOnlyAnswer.toLowerCase())
    )
  )
  const rejectedError =
    rejectedAfterExhaustion.state.status === "error" ||
    rejectedAfterExhaustion.state.metadata?.error === true
  assert.equal(rejectedError, true, rejectedText)
  assert.equal(
    (rejectedAfterExhaustion.state.metadata?.toolCalls ?? []).length,
    0,
    `rejected execute must stop before MCP: ${rejectedText}`
  )
  const journalLines = fs.existsSync(callsJournal)
    ? fs
        .readFileSync(callsJournal, "utf8")
        .split("\n")
        .filter(Boolean)
    : []
  assert.equal(
    journalLines.length,
    limit,
    `fake-mcp calls for successful recoveries only: ${JSON.stringify(journalLines)}`
  )
  assert.ok(
    journalLines.every((line) => line.endsWith(":tokensave_read")),
    JSON.stringify(journalLines)
  )
  const readParts = data
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "read")
  assert.equal(readParts.length, stop)
  for (const request of requests.slice(0, stop).map(({ input }) => input))
    assert.deepEqual(request.system, initial.system)
})
