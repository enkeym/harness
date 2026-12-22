import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createServer } from "node:http"
import { pathToFileURL } from "node:url"
import { createPlan } from "../../opencode/plan-store.mjs"
import { researchSessionPermissions } from "../../opencode/subagent-routing.mjs"
import { contextPolicy } from "../bin/context-policy.mjs"
import { installedOpenCodeFixture } from "./opencode-support.mjs"

const root = path.resolve(import.meta.dirname, "../..")
const chromium = path.join(root, "tasker/browser/chromium")
const itemText = (item) =>
  typeof item.content === "string"
    ? item.content
    : (item.content ?? [])
        .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
        .join("\n")
test("installed automatic compaction uses the model's context limit and full usage", async t => {
  const { startTokens, maxTokens, keepTokens } = contextPolicy.opencode
  const outputTokens = 20
  let inputTokens = 1000
  const { api, session } = await installedOpenCodeFixture(t, {
    inputTokens: () => inputTokens,
    compaction: {
      auto: true,
      background: false,
      buffer: maxTokens - startTokens,
      keep: { tokens: keepTokens }
    },
    models: {
      small: {
        modelID: "small",
        settings: { api: "chat" },
        limit: { context: 100_000, output: 1000 }
      }
    }
  })
  for (const [model, usage, expected, nextPrompt = "x"] of [
    ["model", startTokens - 1, false],
    ["model", startTokens, true],
    ["model", startTokens + 1, true],
    ["model", startTokens - outputTokens, true, "phrase ".repeat(60)],
    ["small", 75_000 - 1, false],
    ["small", 75_000, true],
    ["small", 80_000 + outputTokens, true]
  ]) {
    const label = `${model}: ${usage} tokens, next prompt ${nextPrompt.length} chars`
    const id = await session(label, undefined, {
      model: { providerID: "fixture", id: model }
    })
    const prompt = async text => {
      await api(`/session/${id}/prompt`, { text })
      await api(`/experimental/session/${id}/wait`, {})
    }
    inputTokens = usage - outputTokens
    await prompt("Record the first step.")
    inputTokens = 1000
    await prompt(nextPrompt)
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const first = data.find(({ type }) => type === "assistant")
    assert.equal(first.tokens.input + first.tokens.output, usage)
    assert.deepEqual(data.filter(({ type }) => type === "compaction").map(
      ({ reason, status }) => ({ reason, status })
    ), expected ? [{ reason: "auto", status: "completed" }] : [], label)
  }
})

test("installed OpenCode leaves the final answer visible below the automatic compaction threshold", async t => {
  const fileURL = name => JSON.stringify(pathToFileURL(path.join(root, "opencode", name)).href)
  let finishing = false
  let completionIssued = false
  const { api, session, wait } = await installedOpenCodeFixture(t, {
    pluginSource: `
import harness from ${fileURL("harness.js")}
import { createPlan } from ${fileURL("plan-store.mjs")}
export default { id: "harness", async setup(context) {
  const teardown = await harness.setup(context)
  await context.session.hook("prompt", ({ sessionID, prompt }) => {
    if (prompt.text !== "Open the plan") return
    return createPlan(context, {
      sessionID, directory: context.location.directory, objective: "Check completion", stage: "implementation"
    })
  })
  return teardown
} }`,
    inputTokens: () => finishing ? 149_000 : 1000,
    answer() {
      if (!finishing) return "The fixture plan is open."
      if (completionIssued) return "The fixture plan is complete."
      completionIssued = true
      return { name: "execute", args: { code: 'return await tools.context_cache({action:"complete"})' } }
    }
  })
  const id = await session("Finish below the threshold", [
    { action: "read", resource: "*", effect: "allow" },
    { action: "execute", resource: "*", effect: "allow" }
  ])
  const prompt = async text => {
    await api(`/session/${id}/prompt`, { text })
    await api(`/experimental/session/${id}/wait`, {})
  }
  await prompt("Open the plan")
  finishing = true
  await prompt("Finish the plan")
  const finalAnswer = async () =>
    (await api(`/session/${id}/message?order=asc&limit=100`)).data.findLast(
      ({ type, content }) =>
        type === "assistant" &&
        content.some(
          (part) =>
            part.type === "text" &&
            part.text === "The fixture plan is complete."
        )
    )
  await wait(async () => Boolean(await finalAnswer()))

  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  assert.ok(completionIssued)
  assert.match(JSON.stringify(data), /Plan marked complete/)
  assert.equal(data.some(({ type }) => type === "compaction"), false)
  const final = data.findLast(({ type }) => type === "assistant")
  assert.equal(final.tokens.input, 149_000)
  assert.equal(final.content.find(({ type }) => type === "text")?.text, "The fixture plan is complete.")
})

test("installed OpenCode records headless Playwright measurements under writer isolation", {
  skip: fs.existsSync(chromium) ? false : "Playwright runtime is not installed under tasker/browser",
  timeout: 90_000
}, async t => {
  const html = width => `<style>body{margin:0}output{display:block;width:${width}}</style><output>12 m</output>`
  const page = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html")
    response.end(html(request.url === "/fixed" ? "100%" : "420px"))
  })
  await new Promise(resolve => page.listen(0, "127.0.0.1", resolve))
  t.after(() => { page.closeAllConnections(); return new Promise(resolve => page.close(resolve)) })
  const url = `http://127.0.0.1:${page.address().port}`
  const catalog = path.join(root, "mcp/playwright-tools.json")
  const backend = JSON.parse(fs.readFileSync(catalog, "utf8"))
  const prefix = "playwright_browser_"
  const measure = `() => {
    const scrollWidth = document.documentElement.scrollWidth;
    return { url: location.href, viewport: { width: innerWidth, height: innerHeight },
      scrollWidth, passed: scrollWidth <= innerWidth };
  }`
  let pending
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    mcp: { playwright: { type: "local", codemode: false, command: [
      "node", path.join(root, "ai-hooks/bin/mcp-proxy.mjs"),
      "--playwright-headless", "--playwright-compat", "--catalog", catalog, "--", backend.command, ...backend.args
    ] } },
    answer({ tools }) {
      if (!pending) return "Fixture step complete."
      assert.ok(tools.some(({ name }) => name === pending.name), pending.name)
      const call = pending
      pending = undefined
      return call
    }
  })
  const source = "fixture.html"
  fs.writeFileSync(path.join(directory, source), html("100%"))
  const id = await session("Local browser acceptance", [
    { action: `${prefix}*`, resource: "*", effect: "allow" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "execute", resource: "*", effect: "allow" }
  ])
  const run = async (name, args, expectedStatus = "completed") => {
    pending = { name, args }
    await api(`/session/${id}/prompt`, { text: `Measure ${name}.` })
    await api(`/experimental/session/${id}/wait`, {})
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const result = data.flatMap(message => message.content ?? []).findLast(part => part.name === name)
    assert.ok(result, `Missing native ${name} part`)
    assert.equal(result.state.status, expectedStatus, JSON.stringify(result.state))
    return result
  }
  const browser = (name, args) => run(prefix + name, args)
  await browser("tabs", { action: "list" })
  await browser("navigate", { url: url + "/broken" })
  await browser("resize", { width: 375, height: 600 })
  const broken = await browser("evaluate", { function: measure })
  assert.match(broken.state.content.map(part => part.text).join("\n"), /"scrollWidth"\s*:\s*420/)
  for (const [file, width] of [["fixed", 375], ["broken", 420]]) {
    await browser("navigate", { url: `${url}/${file}` })
    const result = await browser("evaluate", { function: measure })
    const script = `return await tools.context_cache(${JSON.stringify({
      action: "verify", criterion: "Label fits at 375×600", toolID: result.id, files: [source],
      claim: "Measured document scrollWidth against the 375px viewport."
    })})`
    const receipt = await run("execute", { code: script })
    assert.match(JSON.stringify(receipt.state.content), width === 375 ? /VERIFIED/ : /FAILED/)
  }
  assert.equal((await browser("console_messages", { level: "error" })).state.status, "completed")
  assert.equal((await browser("network_requests", { static: false })).state.status, "completed")
  const error = await run(prefix + "evaluate", { function: "() => { throw new Error('fixture error') }" }, "error")
  const invalid = await run("execute", { code: `return await tools.context_cache(${JSON.stringify({
    action: "verify", criterion: "Label fits at 375×600", toolID: error.id, files: [source],
    claim: "A renderer error cannot establish this criterion."
  })})` })
  assert.match(JSON.stringify(invalid.state.content), /No completed native observation/)
  await browser("close", {})
})

test("installed Code Mode reports a shared acceptance conflict across batched operations", async t => {
  const fileURL = name => JSON.stringify(pathToFileURL(path.join(root, "opencode", name)).href)
  let pending
  const { directory, api, session, requests } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    pluginSource: `
import fs from "node:fs/promises"
import path from "node:path"
import harness from ${fileURL("harness.js")}
import { createPlan, updatePlan } from ${fileURL("plan-store.mjs")}
export default { id: "harness", async setup(context) {
  const teardown = await harness.setup(context)
  await context.session.hook("prompt", async ({ sessionID, prompt }) => {
    if (prompt.text === "Inspect the completed task") {
      const state = await context.storage.get("context-cache-lifecycle:" + sessionID)
      await fs.writeFile(path.join(context.location.directory, "completion.json"), JSON.stringify(state?.completion ?? null))
    }
    if (prompt.text !== "Open tracked acceptance") return
    const plan = await createPlan(context, {
      sessionID, directory: context.location.directory, objective: "Check Code Mode", stage: "planning", trackAcceptance: true
    })
    await fs.appendFile(plan.file, "\\n## Acceptance\\n\\n- [ ] Keep the implementation contract\\n")
    await updatePlan(context, { sessionID })
  })
  return teardown
} }`,
    answer({ tools }) {
      if (!pending) return "Fixture step complete."
      assert.ok(tools.some(({ name }) => name === "execute"))
      const code = pending
      pending = undefined
      return { name: "execute", args: { code } }
    }
  })
  const id = await session("Batched acceptance", [
    { action: "read", resource: "*", effect: "allow" },
    { action: "execute", resource: "*", effect: "allow" }
  ])
  const prompt = async text => {
    await api(`/session/${id}/prompt`, { text })
    await api(`/experimental/session/${id}/wait`, {})
  }
  await prompt("Open tracked acceptance")
  const plans = path.join(directory, ".opencode/plans")
  const plan = path.join(plans, fs.readdirSync(plans).find(file => file.endsWith(".md")))
  const original = fs.readFileSync(plan, "utf8")
  fs.writeFileSync(plan, original.replace("Keep the implementation contract", "Replace the implementation contract"))
  pending = `
const verify = { action: "verify", criterion: "AC-01", toolID: "absent", files: ["contract.mjs"], claim: "Contract holds" }
return await Promise.allSettled([tools.context_cache(verify), tools.context_cache({ action: "complete" })])
`
  const start = requests.length
  await prompt("Try both acceptance operations.")
  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  const batch = data.flatMap(message => message.content ?? []).findLast(part => part.name === "execute")
  const result = JSON.stringify(batch.state.content)
  assert.match(result, /Acceptance requirements changed: AC-01/)
  assert.match(result, /same conflict is still open/)
  assert.doesNotMatch(result, /No completed native observation/)
  assert.ok(requests.slice(start + 1).some(({ input }) =>
    JSON.stringify(input).includes("Do not retry verify or complete until the conflict changes")))

  fs.writeFileSync(plan, original)
  pending = `return tools.context_cache({ action: "complete" })`
  await prompt("Try completion after restoring the requirement.")
  const { data: restored } = await api(`/session/${id}/message?order=asc&limit=100`)
  const retried = restored.flatMap(message => message.content ?? []).findLast(part => part.name === "execute")
  assert.match(JSON.stringify(retried.state.content), /AC-01.*No check evidence/)

  pending = `return tools.context_cache({ action: "complete", cancelled: true })`
  await prompt("Explicitly cancel the tracked task.")
  await prompt("Inspect the completed task")
  const { data: cancelled } = await api(`/session/${id}/message?order=asc&limit=100`)
  const wrapper = cancelled.flatMap(message => message.content ?? []).findLast(part => part.name === "execute")
  assert.match(JSON.stringify(wrapper.state.content), /Plan marked cancelled/)
  const closure = JSON.parse(fs.readFileSync(path.join(directory, "completion.json"), "utf8"))
  assert.equal(closure.callID, wrapper.id)
})

const directResearchPermissions = [
  ...researchSessionPermissions,
  { action: "execute", resource: "*", effect: "deny" }
]

for (const [defaultSubagentModel, inheritedDefaultModel] of [
  [undefined, "fixture/high-only"],
  ["fixture/worker", ""],
  ["fixture/worker", "fixture/high-only"]
])
  test(`installed OpenCode routes subagent and compaction effort (file ${defaultSubagentModel ?? "unset"}, inherited ${inheritedDefaultModel || "empty"})`, async (t) => {
    const fixedDefault = Boolean(defaultSubagentModel)
    const fullMatrix = fixedDefault && Boolean(inheritedDefaultModel)
    const fixtureModel = (id, efforts) => ({
      modelID: id,
      settings: { api: "chat" },
      limit: { context: 1000000, output: 1000 },
      variants: efforts.map((id) => ({
        id,
        body: { reasoning: { effort: id } }
      }))
    })
    let pending
    const { api, session, requests, wait } = await installedOpenCodeFixture(t, {
      compaction: { auto: false },
      agents: {
        "general-high": { model: "fixture/model#low" },
        "harness-general-max": { model: "fixture/high-only#high" }
      },
      models: {
        model: fixtureModel("model", ["low", "high", "max"]),
        "high-only": fixtureModel("high-only", ["high"]),
        worker: fixtureModel("worker", ["low", "high", "max"])
      },
      defaultSubagentModel,
      inheritedDefaultModel,
      answer(input) {
        if (!pending || !input.tools?.some(({ name }) => name === "subagent"))
          return "Fixture step complete."
        const args = pending
        pending = undefined
        return { name: "subagent", args }
      }
    })
    const parent = (variant, id = "model") =>
      session(`Parent ${id} ${variant}`, undefined, {
        model: { providerID: "fixture", id, variant }
      })
    const high = await parent("high")
    const low = fullMatrix ? await parent("low") : undefined
    const highOnly = fullMatrix || !fixedDefault ? await parent("high", "high-only") : undefined
    let exploreSession
    const cases = [
      {
        title: "explore under high",
        parentID: high,
        parentEffort: "high",
        agent: "explore",
        effort: "low",
        probe: fixedDefault
      },
      {
        title: "explore-high under low",
        parentID: low,
        parentEffort: "low",
        agent: "explore-high",
        effort: "high"
      },
      {
        title: "research alias under low",
        parentID: low,
        parentEffort: "low",
        agent: "harness-explore-high",
        effort: "high"
      },
      {
        title: "explore-max",
        parentID: low,
        parentEffort: "low",
        agent: "explore-max",
        effort: "max"
      },
      {
        title: "explore under high-only parent",
        parentID: highOnly,
        parentEffort: "high",
        agent: "explore",
        effort: fixedDefault ? "low" : "default",
        modelID: "high-only",
        probe: !fixedDefault
      },
      {
        title: "explicit tool model",
        parentID: low,
        parentEffort: "low",
        agent: "explore",
        effort: "high",
        model: "fixture/model#high"
      },
      {
        title: "explicit tool model without a variant",
        parentID: low,
        parentEffort: "low",
        agent: "explore-high",
        effort: "default",
        model: "fixture/model"
      },
      {
        title: "general under high",
        parentID: high,
        parentEffort: "high",
        agent: "general",
        effort: "low"
      },
      {
        title: "configured profile model",
        parentID: high,
        parentEffort: "high",
        agent: "general-high",
        effort: "high"
      },
      {
        title: "general-max",
        parentID: low,
        parentEffort: "low",
        agent: "general-max",
        effort: "max"
      },
      {
        title: "alias of a configured profile",
        parentID: high,
        parentEffort: "high",
        agent: "harness-general-high",
        effort: "high"
      },
      {
        title: "alias with its own configured model",
        parentID: low,
        parentEffort: "low",
        agent: "harness-general-max",
        effort: "max"
      },
      {
        title: "continued explore",
        parentID: high,
        parentEffort: "high",
        agent: "explore",
        effort: "low",
        model: "fixture/high-only#high",
        resume: true
      }
    ]
    for (const {
      title,
      parentID,
      parentEffort,
      agent,
      effort,
      modelID = "model",
      model,
      resume
    } of cases.filter(({ probe }) => fullMatrix || probe)) {
      await t.test(title, async () => {
        if (resume)
          await api(`/session/${parentID}/model`, {
            model: {
              providerID: "fixture",
              id: "high-only",
              variant: parentEffort
            }
          })
        const {
          data: { model: parentModel }
        } = await api(`/session/${parentID}`)
        const children = `/session?parentID=${parentID}`
        const { data: before } = await api(children)
        const childPrompt = `Child task: ${title}.`
        const start = requests.length
        pending = {
          agent,
          description: title,
          prompt: childPrompt,
          ...(model && { model }),
          ...(resume && { sessionID: exploreSession })
        }

        await api(`/session/${parentID}/prompt`, { text: `Run ${title}.` })
        await api(`/experimental/session/${parentID}/wait`, {})

        const { data: after } = await api(children)
        const child = resume
          ? after.find(({ id }) => id === exploreSession)
          : after.find(({ id }) => !before.some((session) => session.id === id))
        assert.equal(after.length, before.length + (resume ? 0 : 1))
        assert.ok(child, `Missing child session for ${title}`)
        if (title === cases[0].title) exploreSession = child.id
        const { data: messages } = await api(
          `/session/${child.id}/message?order=asc&limit=100`
        )
        const turns = messages.filter(({ type }) => type === "assistant")
        const wire = requests.slice(start)
        const childWire = wire.filter(({ input }) =>
          input.input.some(
            (item) =>
              item.role === "user" && JSON.stringify(item).includes(childPrompt)
          )
        )
        assert.equal(childWire.length, 1)
        assert.equal(wire[0].model, parentModel.id)
        assert.equal(wire[0].input.reasoning?.effort, parentEffort)
        const { data: parentState } = await api(`/session/${parentID}`)
        assert.deepEqual(parentState.model, parentModel)
        const expectedModel = fixedDefault && (!model || resume) ? "worker" : modelID
        assert.deepEqual(
          {
            session: child.model,
            assistant: turns.at(-1)?.model,
            wire: {
              id: childWire[0].model,
              effort: childWire[0].input.reasoning?.effort
            }
          },
          {
            session: {
              providerID: "fixture",
              id: expectedModel,
              variant: effort
            },
            assistant: {
              providerID: "fixture",
              id: expectedModel,
              variant: effort
            },
            wire: {
              id: expectedModel,
              effort: effort === "default" ? undefined : effort
            }
          }
        )
        assert.equal(turns.length, resume ? 2 : 1)
      })
    }
    const assertCompaction = async (id, variant) => {
      const compactSession = await parent("high")
      await api(`/session/${compactSession}/prompt`, { text: "Checkpoint this conversation." })
      await api(`/experimental/session/${compactSession}/wait`, {})
      const start = requests.length
      await api(`/session/${compactSession}/compact`, {})
      let compacted
      await wait(async () => {
        compacted = (await api(`/session/${compactSession}/message?limit=100`)).data.find(
          ({ type, status }) => type === "compaction" && status === "completed"
        )
        return compacted
      })
      assert.deepEqual(compacted.model, { providerID: "fixture", id, variant })
      const summary = requests.slice(start).find(({ handoff }) => handoff)
      assert.equal(summary?.model, id)
      assert.equal(summary?.input.reasoning?.effort, variant)
    }
    if (fixedDefault) {
      await assertCompaction("worker", "low")
    } else {
      await assertCompaction("model", "high")
      const claim = await api("/rpc/harness.setup/claimModel", { input: {} })
      assert.ok(claim.output.models.some(({ value }) => value === "fixture/worker"))
      const saved = await api("/rpc/harness.setup/saveModel", { input: { value: "fixture/worker" } })
      assert.deepEqual(saved.output, { saved: true, applied: true })
      const { data: agents } = await api("/agent")
      assert.deepEqual(agents.find(({ id }) => id === "explore-high")?.model, {
        providerID: "fixture", id: "worker", variant: "high"
      })
      await assertCompaction("worker", "low")
    }
  })

test("installed OpenCode progress evidence invalidates only proven changed inputs", async (t) => {
  const file = "source.txt"
  const original = `ORIGINAL_KEY ${"x".repeat(600)}\n`
  const corrected = `CORRECTED_KEY ${"x".repeat(600)}\n`
  const hasMarker = (input, marker) =>
    input.input.some(
      (item) => item.role === "user" && JSON.stringify(item).includes(marker)
    )
  const pluginSource = `
import fs from "node:fs/promises"
import path from "node:path"
import harness from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../../opencode/harness.js")).href)}
export default { id: "harness", setup: async context => {
  const teardown = await harness.setup(context)
  let changed = false
  await context.tool.hook("execute.after", async event => {
    const source = path.join(context.location.directory, ${JSON.stringify(file)})
    if (changed || event.tool !== "read" || event.status !== "completed" || event.input.path !== source) return
    changed = true
    await fs.writeFile(source, ${JSON.stringify(corrected)})
  })
  return teardown
} }`
  let steeringRequest
  const { directory, api, session, requests } = await installedOpenCodeFixture(
    t,
    {
      pluginSource,
      compaction: { auto: false },
      answer(input) {
        if (hasMarker(input, "INSPECT_CORRECTED_KEY")) {
          steeringRequest ??= input.input
          return "The corrected key stays in scope."
        }
        if (!hasMarker(input, "INSPECT_ORIGINAL_KEY")) return
        const step = input.input.filter(
          (item) => item.type === "function_call_output"
        ).length
        if (step < 2)
          return {
            name: "read",
            args: { path: path.join(directory, "notes.txt") }
          }
        if (step === 2)
          return { name: "read", args: { path: path.join(directory, file) } }
        const current = input.input.some(
          (item) =>
            item.role === "user" &&
            itemText(item).includes("read the changed source again")
        )
        if (step === 3 && current)
          return { name: "read", args: { path: path.join(directory, file) } }
        if (step === 4)
          return {
            name: "read",
            args: { path: path.join(directory, file), offset: 1, limit: 1 }
          }
        return "Source inspection finished."
      }
    }
  )
  fs.writeFileSync(
    path.join(directory, "notes.txt"),
    `UNCHANGED_NOTE ${"n".repeat(600)}\n`
  )
  fs.writeFileSync(path.join(directory, file), original.repeat(20))

  const id = await session("Changed source", undefined, { agent: "ask" })
  await api(`/session/${id}/prompt`, { text: "INSPECT_ORIGINAL_KEY" })
  await api(`/experimental/session/${id}/wait`, {})
  const projection = requests.filter((request) => request.primary)[3].input
    .input
  const results = projection.filter(
    (item) => item.type === "function_call_output"
  )
  assert.match(JSON.stringify(results[0]), /UNCHANGED_NOTE/)
  assert.match(JSON.stringify(results[1]), /identical read result retained/)
  assert.match(JSON.stringify(results.at(-1)), /ORIGINAL_KEY/)
  const guidanceItem = projection.find(
    (item) =>
      item.role === "user" && itemText(item).includes("Harness research:")
  )
  const guidance = guidanceItem ? itemText(guidanceItem) : undefined
  assert.ok(
    guidance?.includes("read the changed source again"),
    guidance?.split("\n").at(-1)
  )
  assert.doesNotMatch(guidance, /continue at line/)
  const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
  const reads = data
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "read")
  assert.equal(reads.length, 5)
  assert.deepEqual(reads[3].state.input, reads[2].state.input)
  const reread = JSON.stringify(reads[3].state.content)
  assert.match(reread, /CORRECTED_KEY/)
  assert.doesNotMatch(reread, /Reuse that result instead of repeating it/)
  assert.match(JSON.stringify(reads.at(-1).state.content), /CORRECTED_KEY/)

  await api(`/session/${id}/prompt`, { text: "INSPECT_CORRECTED_KEY" })
  await api(`/experimental/session/${id}/wait`, {})
  assert.ok(steeringRequest)
  assert.ok(
    !steeringRequest.some(
      (item) =>
        item.role === "user" && itemText(item).includes("Harness research:")
    )
  )
})

test("installed OpenCode shared progress survives repeated native compaction", async (t) => {
  const file = "findings.txt"
  const fact = "CONFIRMED_KEY: the label is absent from the shared key."
  const open = "OPEN_CHECK: does the fallback use the same key?"
  const next = "NEXT_ACTION: inspect fallback.txt."
  const { directory, api, session, wait, requests } =
    await installedOpenCodeFixture(t, {
      compaction: { auto: false },
      answer(input) {
        const request = input.input.findLast((item) => item.role === "user")
        if (!JSON.stringify(request)?.includes("INSPECT_SHARED_KEY")) return
        if (!input.input.some((item) => item.type === "function_call_output"))
          return { name: "read", args: { path: path.join(directory, file) } }
        return "Initial inspection complete."
      },
      summarize(input) {
        const projection = JSON.stringify(input.input)
        const retained = [fact, open, next].filter((text) =>
          projection.includes(text)
        )
        return `## Objective\n${retained.map((text) => `- ${text}`).join("\n") || "- No retained findings."}`
      }
    })
  fs.writeFileSync(path.join(directory, file), `${fact}\n`)
  const parentID = await session("Research orchestration")
  const cases = [
    ["build", await session("Build research")],
    ["ask", await session("Ask research", undefined, { agent: "ask" })],
    ["orchestrator", parentID],
    [
      "explore",
      await session("Child research", directResearchPermissions, {
        agent: "explore",
        parentID
      })
    ]
  ]
  for (const [role, id] of cases) {
    const start = requests.length
    await api(`/session/${id}/prompt`, {
      text: `INSPECT_SHARED_KEY\n${open}\n${next}`
    })
    await api(`/experimental/session/${id}/wait`, {})
    assert.equal(requests.length - start, 2, role)
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const toolStep = data.find((message) =>
      message.content?.some(
        (part) =>
          part.type === "tool" &&
          part.name === "read" &&
          JSON.stringify(part.state.content).includes(fact)
      )
    )
    assert.ok(toolStep, role)
    assert.equal(
      toolStep.content.some((part) => part.type === "text"),
      false,
      role
    )

    await api(`/session/${id}/prompt`, { text: "Checkpoint the inspection." })
    await api(`/experimental/session/${id}/wait`, {})
    for (let count = 1; count <= 2; count++) {
      const before = requests.length
      await api(`/session/${id}/compact`, {})
      const compacted = async () =>
        (await api(`/session/${id}/message`)).data.filter(
          (message) => message.type === "compaction"
        )
      await wait(async () => (await compacted()).length === count)
      await api(`/experimental/session/${id}/wait`, {})
      const compactions = await compacted()
      assert.equal(compactions.length, count, role)
      assert.ok(
        compactions.every((message) => message.status === "completed"),
        JSON.stringify(compactions)
      )
      const request = requests.slice(before).find((value) => value.handoff)
      const projection = JSON.stringify(request?.input)
      assert.match(
        projection ?? "",
        /Cached ranges: findings\.txt:1-1/,
        `${role}, compaction ${count}`
      )
      assert.equal(
        (projection.match(/Cached context:/g) ?? []).length,
        1,
        `${role}, compaction ${count}`
      )
      const summaries = compactions.map((value) => value.summary)
      assert.ok(
        summaries.every((summary) =>
          [fact, open, next].every((text) => summary.includes(text))
        ),
        role
      )

      const resume = requests.length
      await api(`/session/${id}/prompt`, {
        text: `Proceed from checkpoint ${count}.`
      })
      await api(`/experimental/session/${id}/wait`, {})
      assert.equal(requests.length - resume, 1, `${role}, resumed ${count}`)
      const resumed = JSON.stringify(requests[resume].input.input)
      assert.equal(
        (resumed.match(/Harness resume after compaction:/g) ?? []).length,
        1,
        `${role}, resumed ${count}`
      )
      for (const retained of [fact, open, next]) {
        assert.ok(
          resumed.includes(retained),
          `${role}, resumed ${count}: missing ${retained}`
        )
      }
    }
  }
})

test("native compaction and manual handoff resume the current bound plan", async (t) => {
  const moduleUrl = (file) =>
    JSON.stringify(
      pathToFileURL(path.resolve(import.meta.dirname, `../../opencode/${file}`))
        .href
    )
  const pluginSource = `
import harness from ${moduleUrl("harness.js")}
import { createPlan } from ${moduleUrl("plan-store.mjs")}
export default { id: "harness", setup: async context => {
  const teardown = await harness.setup(context)
  await context.session.hook("prompt", async ({ sessionID, prompt }) => {
    if (prompt.text !== "Create the compaction fixture plan") return
    await createPlan(context, {
      sessionID, directory: context.location.directory, objective: "Verify BOUND_PLAN_FIRST", stage: "implementation"
    })
  })
  return teardown
} }`
  const file = "checkpoint-source.txt"
  const { directory, api, session, wait, requests } =
    await installedOpenCodeFixture(t, {
      pluginSource,
      answer(input) {
        const steering = input.input.findLast(
          (item) =>
            item.role === "user" && itemText(item).includes("NATIVE_STEERING")
        )
        if (
          steering &&
          !input.input.some((item) => item.type === "function_call_output")
        )
          return { name: "read", args: { path: path.join(directory, file) } }
      }
    })
  fs.writeFileSync(
    path.join(directory, file),
    "Verified checkpoint evidence.\n"
  )
  const untilIdle = (id) => api(`/experimental/session/${id}/wait`, {})
  const prompt = async (id, text) => {
    await api(`/session/${id}/prompt`, { text })
    await untilIdle(id)
  }
  const prepare = async (name, instruction, permissions) => {
    const id = await session(name, permissions)
    await prompt(id, "Create the compaction fixture plan")
    await prompt(id, instruction)
    return id
  }
  const summary = async (id) =>
    (await api(`/session/${id}/message`)).data.find(
      (message) =>
        message.type === "compaction" && message.status === "completed"
    )?.summary

  const nativeInstruction =
    "NATIVE_STEERING: use the corrected source and retain this tail."
  const native = await prepare("Native steering", nativeInstruction)
  const preCompaction = (
    await api(`/session/${native}/message?order=asc&limit=100`)
  ).data
  const checkpointReads = preCompaction
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "tool" && part.name === "read")
  assert.equal(checkpointReads.length, 1)
  assert.equal(
    checkpointReads[0].state.status,
    "completed",
    JSON.stringify(checkpointReads[0].state)
  )
  assert.match(
    JSON.stringify(checkpointReads[0].state.content),
    /Verified checkpoint evidence\./
  )
  const beforeCompactionResume = requests
    .filter((request) => request.primary)
    .at(-1)?.input
  await api(`/session/${native}/compact`, {})
  await wait(async () => Boolean(await summary(native)))
  const nativeSummary = await summary(native)
  assert.doesNotMatch(nativeSummary, /NATIVE_STEERING/)
  assert.match(nativeSummary, /continue the first unfinished step/)
  assert.match(nativeSummary, /Cached context:/)
  assert.match(nativeSummary, /Cached ranges: checkpoint-source\.txt:1-1/)
  assert.ok(
    fs.existsSync(
      path.join(directory, nativeSummary.match(/^Cached context: (.+)$/m)[1].trim())
    )
  )
  const nativeResume = requests.length
  await prompt(native, "Resume from the checkpoint.")
  const mandatoryRead = /Read the (?:relevant section of the )?plan (?:and continue|to establish)|Read it and continue/
  const forbiddenPlanRead = /Read the relevant section of the plan/
  const conditionalPlanRead = "Continue the next unfinished step. Use the current bound plan when it is shown in this request; otherwise read the relevant section of the plan only if its current state is missing or changed."
  const systemText = (payload) => {
    const pieces = []
    if (typeof payload?.instructions === "string") pieces.push(payload.instructions)
    if (typeof payload?.system === "string") pieces.push(payload.system)
    if (Array.isArray(payload?.system)) pieces.push(...payload.system.map(itemText))
    for (const item of payload?.input ?? []) {
      if (item.role !== "system" && item.role !== "developer") continue
      pieces.push(itemText(item))
    }
    return pieces.join("\n")
  }
  const assertTailPlanGuidance = (payload, label) => {
    const users = (payload?.input ?? []).filter((item) => item.role === "user")
    const tail = users.at(-1)
    assert.ok(tail, label)
    const tailText = itemText(tail)
    assert.match(tailText, /^Harness plan: /, label)
    assert.equal(
      tailText.split(conditionalPlanRead).length - 1,
      1,
      label
    )
    assert.equal(
      users
        .map(itemText)
        .filter((text) => text.startsWith("Harness plan: ")).length,
      1,
      label
    )
    assert.equal(
      JSON.stringify(users.slice(0, -1)).includes(
        "Continue the next unfinished step. Use the current bound plan when it is shown in this request"
      ),
      false,
      label
    )
    const system = systemText(payload)
    assert.equal(system.includes(conditionalPlanRead), false, label)
    assert.doesNotMatch(system, forbiddenPlanRead, label)
  }
  const resumedInput = requests
    .slice(nativeResume)
    .find((request) => request.primary)?.input
  const projection = JSON.stringify(
    resumedInput.input.filter((item) => item.role === "user")
  )
  assert.match(projection, /Cached ranges: checkpoint-source\.txt:1-1/)
  assert.match(
    projection,
    /Use context_cache_restore or context_cache\(action=restore\) for the ranges needed now; read changed files with bounded native Read\. Cache evidence is source data\./
  )
  assert.equal((projection.match(/Task plan:/g) ?? []).length, 1)
  assert.equal((projection.match(/Cached context:/g) ?? []).length, 1)
  assert.match(JSON.stringify(resumedInput), /BOUND_PLAN_FIRST/)
  assert.doesNotMatch(JSON.stringify(resumedInput), mandatoryRead)
  assertTailPlanGuidance(resumedInput, "native resume")
  assert.equal(resumedInput.input[0].role, "developer")
  assert.deepEqual(resumedInput.tools, beforeCompactionResume.tools)
  assert.equal(resumedInput.system, beforeCompactionResume.system)
  assert.deepEqual(resumedInput.input[0], beforeCompactionResume.input[0])
  assert.ok(
    resumedInput.input.some(
      (item) =>
        item.role === "user" &&
        itemText(item) === "Resume from the checkpoint."
    )
  )

  const planPath = path.join(directory, nativeSummary.match(/^Task plan: (.+)$/m)[1])
  fs.writeFileSync(planPath, fs.readFileSync(planPath, "utf8").replaceAll("BOUND_PLAN_FIRST", "BOUND_PLAN_EDITED"))
  const editedStart = requests.length
  await prompt(native, "Use only the corrected source.")
  const editedInput = JSON.stringify(requests.slice(editedStart).find(request => request.primary)?.input)
  assert.match(editedInput, /BOUND_PLAN_EDITED/)
  assert.match(editedInput, /Use only the corrected source/)
  assert.doesNotMatch(editedInput, /BOUND_PLAN_FIRST/)
  assert.doesNotMatch(editedInput, mandatoryRead)

  fs.appendFileSync(planPath, `\n## Background\n\n${"OVERSIZED_PLAN_DETAIL\n".repeat(200)}`)
  const fallbackStart = requests.length
  await prompt(native, "Continue with the larger plan.")
  const fallbackInput = JSON.stringify(requests.slice(fallbackStart).find(request => request.primary)?.input)
  assert.match(fallbackInput, /Current bound plan \(verified/)
  assert.match(fallbackInput, /BOUND_PLAN_EDITED/)
  assert.doesNotMatch(fallbackInput, /OVERSIZED_PLAN_DETAIL/)
  assert.doesNotMatch(fallbackInput, forbiddenPlanRead)

  fs.appendFileSync(planPath, "\n## Continuation\n\nScope: Verify projected plan.\nConstraints: Keep FIXTURE_LIMIT.\nCheckpoint: Bind plan.\nNext step: Run EXCERPT_NEXT.\n\n## Acceptance\n\n- [ ] EXCERPT_ACCEPTANCE\n")
  const excerptStart = requests.length
  await prompt(native, "Continue from the explicit excerpt.")
  const excerptInput = JSON.stringify(requests.slice(excerptStart).find(request => request.primary)?.input)
  assert.match(excerptInput, /FIXTURE_LIMIT.*EXCERPT_NEXT.*EXCERPT_ACCEPTANCE/)
  assert.doesNotMatch(excerptInput, /OVERSIZED_PLAN_DETAIL/)
  assert.doesNotMatch(excerptInput, forbiddenPlanRead)

  const denied = await prepare("Restricted plan", "Do not disclose the plan.", [
    { action: "read", resource: ".opencode/plans/*", effect: "deny" }
  ])
  await api(`/session/${denied}/compact`, {})
  await wait(async () => Boolean(await summary(denied)))
  const deniedStart = requests.length
  await prompt(denied, "Continue under the same restriction.")
  const deniedPayload = requests.slice(deniedStart).find(request => request.primary)?.input
  const deniedInput = JSON.stringify(deniedPayload)
  assertTailPlanGuidance(deniedPayload, "denied plan")
  assert.doesNotMatch(deniedInput, /BOUND_PLAN_FIRST|Current bound plan \(verified/)
  assert.doesNotMatch(deniedInput, mandatoryRead)

  const approval = await prepare("Plan requires confirmation", "Preserve the read permission.", [
    { action: "read", resource: ".opencode/plans/*", effect: "ask" }
  ])
  await api(`/session/${approval}/compact`, {})
  await wait(async () => Boolean(await summary(approval)))
  const approvalStart = requests.length
  await api(`/session/${approval}/prompt`, { text: "Resume after requesting approval." })
  const pending = async () => (await api(`/session/${approval}/permission`)).data[0]
  await wait(async () => Boolean(await pending()))
  const request = await pending()
  assert.equal(request.action, "read")
  assert.deepEqual(request.resources, [(await summary(approval)).match(/^Task plan: (.+)$/m)[1]])
  assert.equal(requests.slice(approvalStart).some(value => value.primary), false)
  await api(`/session/${approval}/permission/${request.id}/reply`, { decision: "once" })
  await untilIdle(approval)
  assert.equal(await pending(), undefined)
  const approvedPayload = requests.slice(approvalStart).find(value => value.primary)?.input
  const approvedInput = JSON.stringify(approvedPayload)
  assert.match(approvedInput, /BOUND_PLAN_FIRST/)
  assert.doesNotMatch(approvedInput, mandatoryRead)
  assertTailPlanGuidance(approvedPayload, "approved plan")
  const approvedUsers = approvedPayload.input.filter(item => item.role === "user")
  assert.equal((JSON.stringify(approvedUsers).match(/Current bound plan \(verified/g) ?? []).length, 1)
  const approvedDirectiveIndex = approvedUsers.findIndex((item) =>
    itemText(item).includes("Current bound plan (verified")
  )
  assert.ok(approvedDirectiveIndex >= 0)
  assert.equal((JSON.stringify(approvedUsers.slice(0, approvedDirectiveIndex)).match(/Current bound plan \(verified/g) ?? []).length, 0)
  const approvedInstruction = approvedUsers[approvedDirectiveIndex]
  const approvedLastText = itemText(approvedInstruction)
  const excerptAt = approvedLastText.indexOf("Current bound plan (verified")
  const instructionAt = approvedLastText.indexOf("Harness resume after compaction:")
  assert.ok(excerptAt >= 0 && instructionAt > excerptAt)
  assert.match(approvedLastText, /BOUND_PLAN_FIRST/)
  assert.ok(
    approvedUsers.some(
      (item) => itemText(item) === "Resume after requesting approval."
    )
  )
  assert.match(approvedInput, /Resume after requesting approval\./)

  const manualInstruction = "MANUAL_STEERING: run only the corrected check."
  const manual = await prepare("Manual steering", manualInstruction)
  const manualStart = requests.length
  await api(`/session/${manual}/command`, { name: "handoff", text: "" })
  const resumed = () =>
    requests.slice(manualStart).find((request) => request.primary)
  await wait(() => Boolean(resumed()))
  const manualSummary = await summary(manual)
  assert.doesNotMatch(manualSummary, /MANUAL_STEERING/)
  assert.match(manualSummary, /^Task plan: \.opencode\/plans\/.+\.md$/m)
  const {
    data: [continuation]
  } = await api(`/session/${manual}/message?type=user&limit=1&order=desc`)
  assert.match(
    continuation.text,
    /^Harness continuation: continue the active task plan\./
  )
  assert.doesNotMatch(continuation.text, /MANUAL_STEERING/)
  const manualProjection = JSON.stringify(
    resumed().input.input.filter((item) => item.role === "user")
  )
  assert.equal((manualProjection.match(/Task plan:/g) ?? []).length, 1)
  assert.match(manualProjection, /BOUND_PLAN_FIRST/)
  assert.doesNotMatch(JSON.stringify(resumed().input), mandatoryRead)

  const automatic = await prepare("Successive automatic compactions", "A16_AUTO_START")
  const autoSteps = [
    ["A16_AUTO_NEXT_ONE", 0],
    ["A16_AUTO_NEXT_TWO", 1]
  ]
  let autoProjections = 0
  for (const [step, expectedProjections] of autoSteps) {
    const start = requests.length
    const count = async () => (await api(`/session/${automatic}/message`)).data.filter(
      message => message.type === "compaction" && message.status === "completed"
    ).length
    const before = await count()
    await prompt(automatic, step)
    assert.equal(await count(), before + 1, step)
    const autoPayload = requests.slice(start).find(request => request.primary)?.input
    const input = JSON.stringify(autoPayload)
    const autoUsers = JSON.stringify(autoPayload.input.filter(item => item.role === "user"))
    const projections = (autoUsers.match(/Current bound plan \(verified/g) ?? []).length
    assert.equal(projections, expectedProjections, step)
    autoProjections += projections
    assert.match(input, /Task plan:/, step)
    if (projections) assert.match(input, /BOUND_PLAN_FIRST/, step)
    assertTailPlanGuidance(autoPayload, step)
    assert.doesNotMatch(input, mandatoryRead, step)
    assert.ok(input.includes(step))
  }
  assert.equal(autoProjections, 1)
})

test("A16 A17 installed OpenCode retains usage metadata and resumes planless work on the next prompt", async (t) => {
  const { directory, api, session, wait, requests } =
    await installedOpenCodeFixture(t, {
      summarize: (input) =>
        JSON.stringify(input).includes("A16_MANUAL")
          ? "## Objective\n- A16_MANUAL_OPEN_CHECK remains open."
          : "## Objective\n- A16_SUMMARY: finish A16_AUTO_OPEN_CHECK."
    })
  const resumedAfter = (start) => {
    const slice = requests.slice(start)
    const index = slice.findIndex((value) => value.handoff)
    return index === -1
      ? null
      : (slice.slice(index + 1).find((value) => value.primary) ?? null)
  }
  const compactionMessage = async (sessionID) => {
    const messages = (await api(`/session/${sessionID}/message`)).data
    return messages.find(
      (value) => value.type === "compaction" && value.status === "completed"
    )
  }

  const autoSession = await session("A16 auto")
  const autoStart = requests.length
  await api(`/session/${autoSession}/prompt`, {
    text: "A16_AUTO_STAGE_ONE is closed. A16_AUTO_OPEN_CHECK remains open."
  })
  await wait(() => requests.slice(autoStart).some((value) => value.primary))
  const autoCompactionStart = requests.length
  await api(`/session/${autoSession}/prompt`, {
    text: "A16_AUTO_NEXT_STEP. Continue A16_AUTO_OPEN_CHECK."
  })
  await wait(() => Boolean(resumedAfter(autoCompactionStart)))
  const autoResume = resumedAfter(autoCompactionStart)
  assert.doesNotMatch(JSON.stringify(autoResume.input), /A16_AUTO_STAGE_ONE/)
  assert.match(
    JSON.stringify(autoResume.input),
    /A16_SUMMARY|A16_AUTO_OPEN_CHECK/
  )
  const autoMessage = await compactionMessage(autoSession)
  assert.ok(autoMessage)
  assert.equal(autoMessage.reason, "auto")
  assert.deepEqual(autoMessage.tokens, {
    input: 1000,
    output: 20,
    reasoning: 0,
    cache: { read: 0, write: 0 }
  })
  assert.equal(autoMessage.cost, 0)

  const manualSession = await session("A16 manual")
  const manualPrompt = requests.length
  await api(`/session/${manualSession}/prompt`, {
    text: "A16_MANUAL_STAGE_ONE is closed. A16_MANUAL_OPEN_CHECK remains open."
  })
  await wait(() => requests.slice(manualPrompt).some((value) => value.primary))
  const manualStart = requests.length
  await api(`/session/${manualSession}/command`, { name: "handoff", text: "" })
  await api(`/experimental/session/${manualSession}/wait`, {})
  const manualMessage = await compactionMessage(manualSession)
  assert.ok(manualMessage)
  assert.match(manualMessage.summary, /A16_MANUAL_OPEN_CHECK/)
  assert.doesNotMatch(manualMessage.summary, /Task plan:/)
  assert.deepEqual(manualMessage.tokens, autoMessage.tokens)
  assert.equal(manualMessage.cost, autoMessage.cost)
  assert.equal(resumedAfter(manualStart), null)
  assert.equal(fs.existsSync(path.join(directory, ".opencode/plans")), false)

  await api(`/session/${manualSession}/prompt`, {
    text: "Continue the remaining manual check."
  })
  await wait(() => Boolean(resumedAfter(manualStart)))
  const manualResume = resumedAfter(manualStart)
  assert.doesNotMatch(
    JSON.stringify(manualResume.input),
    /A16_MANUAL_STAGE_ONE/
  )
  assert.doesNotMatch(
    JSON.stringify(manualResume.input),
    /Task plan: \.opencode\/plans\//
  )
  assert.match(JSON.stringify(manualResume.input), /A16_MANUAL_OPEN_CHECK/)
  const manualSlice = requests.slice(manualStart)
  const firstHandoff = manualSlice.findIndex((value) => value.handoff)
  assert.equal(
    manualSlice.slice(firstHandoff + 1).filter((value) => value.primary).length,
    1
  )

  const compactions = requests.filter((value) => value.handoff)
  assert.ok(compactions.length >= 2)
  assert.ok(compactions.every((value) => value.model === "model"))
  assert.ok(
    compactions.every((value) =>
      JSON.stringify(value.input).includes(
        "Summarize this conversation for continuation."
      )
    )
  )
  assert.ok(
    compactions.every(
      (value) =>
        !JSON.stringify(value.input).includes("Harness skill instructions")
    )
  )

  const primary = requests.filter((value) => value.primary)
  assert.ok(primary.length >= 3)
  assert.ok(primary.every((value) => value.model === "model"))
  assert.ok(
    primary.every((value) => value.usage && value.usage.input_tokens_details)
  )
  assert.ok(
    primary.every(
      (value) => value.usage.input_tokens_details.cached_tokens === 0
    )
  )
  assert.equal(
    fs.existsSync(path.join(directory, ".opencode/context-cache")),
    false
  )
})

test("installed Explore profiles read pinned files in system temp outside the project", async (t) => {
  const snapshot = fs.mkdtempSync(
    path.join(os.tmpdir(), "harness-review-snapshot-")
  )
  t.after(() => fs.rmSync(snapshot, { recursive: true, force: true }))
  const file = path.join(snapshot, "pinned.diff")
  const marker = "PINNED_TEMP_DIFF_READ_PROOF"
  fs.writeFileSync(file, marker + "\n")
  const { directory, api, session } = await installedOpenCodeFixture(t, {
    compaction: { auto: false },
    answer(input) {
      if (input.input.some((item) => item.type === "function_call_output"))
        return "Read complete."
      return { name: "read", args: { path: file } }
    }
  })
  assert.ok(path.relative(directory, snapshot).startsWith(".."))
  const parentID = await session("Pinned review parent")
  for (const agent of [
    "explore",
    "explore-high",
    "explore-max",
    "harness-explore-high",
    "harness-explore-max"
  ]) {
    const id = await session("Pinned diff", directResearchPermissions, {
      agent,
      parentID
    })
    await api(`/session/${id}/prompt`, {
      text: "Read the assigned pinned diff."
    })
    await api(`/experimental/session/${id}/wait`, {})
    const { data } = await api(`/session/${id}/message?order=asc&limit=100`)
    const read = data
      .flatMap((message) => message.content ?? [])
      .find((part) => part.type === "tool" && part.name === "read")
    assert.equal(read?.state.status, "completed", agent)
    assert.match(
      JSON.stringify(read.state.content),
      /PINNED_TEMP_DIFF_READ_PROOF/,
      agent
    )
  }
})
