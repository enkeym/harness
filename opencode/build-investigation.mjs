import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { inside } from "./local-state.mjs"
import { canonicalProfile, researchProfiles } from "./subagent-profiles.mjs"
import { shellResult, splitCommand } from "./test-receipts.mjs"

export const verificationOrder = "For production changes, use a focused test for Red and Green. Save the full suite for after independent review when production changes. Reuse an observed result for the same command, working directory and unchanged test inputs. A plan-only edit does not invalidate a test result."
export const investigationRequired = `Start task-brief before editing project files. Delegate two distinct, independent questions to read-only explore profiles in parallel. Wait for both reports and synthesize the findings before authorizing implementation. ${verificationOrder}`
const redRequired = "Run a focused test and record an observed failing regression test before editing production files. Run it as a standalone shell command without a pipe or output wrapper so the exit code and assertion are observable."
const greenRequired = "Run the same focused test with unchanged assertions after the production edit and observe Green. If the assertions changed before the first Green, use a fresh Red before the next corrective production edit, then run that same test."
const reviewRequired = "Wait for an independent post-Green review of the diff and counterexamples before completion."
const suiteRequired = "Run the full suite after the review and verify it passes."

const fileTools = new Set(["edit", "write", "patch", "apply_patch", "tokensave_tokensave_str_replace"])
const patchTools = new Set(["patch", "apply_patch"])
const testFile = /(?:[._-](?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)tests?\/test-[^/]+\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$|_test\.go$)/
export const isBuildEdit = tool => fileTools.has(tool)
export const isTestFile = file => testFile.test(file) || /(?:^|\/)__tests__\//.test(file)
export const isProductionFile = file => !isTestFile(file) && !/\.(?:md|mdx|rst|txt)$/i.test(file)
export const editTargets = (tool, input) =>
  patchTools.has(tool) && typeof input?.patchText === "string"
    ? [...input.patchText.matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gm)].map(match => match[1])
    : [input?.path ?? input?.file].filter(target => typeof target === "string" && target)

export const isPlanTarget = (target, directory, plan) => {
  const resolved = path.resolve(directory, target)
  return resolved === plan.file ||
    path.relative(directory, resolved) === path.relative(plan.root, plan.file)
}

export const activeInvestigation = (state, directory) =>
  state?.route?.mode === "investigation" && state.route.directory === directory ? state.route : null

const textParts = parts => (parts ?? []).filter(part => part.type === "text").map(part => part.text).join("\n")

async function reports(context, sessionID, messages, since) {
  const delivered = messages.filter(message =>
    message.type === "synthetic" && message.metadata?.source === "subagent" &&
    message.metadata?.state === "completed" && message.metadata.childID &&
    message.time.created >= since && message.text?.trim()
  )
  return (await Promise.all(delivered.map(async message => {
    const childID = message.metadata.childID
    const child = await context.session.get({ sessionID: childID })
    if (child?.parentID !== sessionID || !researchProfiles.includes(canonicalProfile(child.agent))) return null
    const history = await context.session.context({ sessionID: childID })
    const prompt = history.find(entry => entry.type === "user")?.text?.trim()
    const start = history.find(entry => entry.type === "assistant")?.time?.created
    const finish = history.find(entry => entry.type === "idle" && entry.outcome === "succeeded")?.time?.created
    return prompt && start >= since && finish >= start && finish <= message.time.created
      ? { childID, prompt, start, finish, received: message.time.created }
      : null
  }))).filter(Boolean)
}

export async function hasResearch(context, sessionID, route) {
  const messages = await context.session.context({ sessionID })
  const children = await reports(context, sessionID, messages, route.selectedAt)
  return children.some((left, index) => children.slice(index + 1).some(right =>
    left.childID !== right.childID && left.prompt !== right.prompt &&
    left.start < right.finish && right.start < left.finish &&
    messages.some(message => message.type === "assistant" &&
      message.time.created >= Math.max(left.received, right.received) && textParts(message.content).trim())
  ))
}

export async function requireResearch(context, sessionID, route) {
  if (!await hasResearch(context, sessionID, route))
    throw new Error("Complete two overlapping read-only investigations with distinct prompts, then synthesize their delivered findings before starting implementation.")
}

const testCommand = /^(?:node\s+--test|(?:python3?\s+-m\s+)?pytest|(?:npm|pnpm|yarn)\s+(?:(?:exec\s+|dlx\s+)?(?:vitest|jest)|(?:run\s+)?test(?::[\w:-]+)?)|(?:npx\s+)?(?:vitest|jest)|(?:go|cargo)\s+test)(?:\s|$)/
const suiteCommand = /^(?:node\s+--test(?:\s+--[\w-]+(?:[=\s]\d+)?)*(?:\s+\S*\*\S*)?|(?:python3?\s+-m\s+)?pytest(?:\s+-[qv]+)*|(?:npm|pnpm|yarn)\s+(?:run\s+)?test(?::[\w:-]+)?|(?:(?:npx|npm exec|pnpm exec|yarn)\s+)?(?:vitest(?:\s+run)?|jest)|go\s+test\s+\.\/\.\.\.|cargo\s+test)$/
const isSuite = command => suiteCommand.test(command) && !/\s--test-name-pattern\b/.test(command)
const testFailure = /(?:\b(?:AssertionError|ERR_ASSERTION)\b|Expected:.*Received:|assertion .+ failed|^--- FAIL:)/ims
const testSuccess = /(?:\bpass(?:ed)?\s+[1-9]\d*|\b[1-9]\d*\s+passed\b|\bPASS\s+\S|^ok\s+\S+\s+\d+(?:\.\d+)?s|^[ \t]*✔ [^\r\n]+ \(\d+(?:\.\d+)?ms\)$)/im

function testRun(part, directory) {
  const { command, workdir } = part.state.input ?? {}
  if ((part.name !== "shell" && part.name !== "bash") ||
      typeof command !== "string" || !testCommand.test(command.trim()) || /[`\r\n]|\$\(/.test(command)) return null
  try {
    splitCommand(command)
  } catch {
    return null
  }
  const cwd = path.resolve(directory, workdir ?? ".")
  if (cwd !== directory && !inside(directory, cwd)) return null
  const { text, exitCode } = shellResult({
    output: textParts(part.state.content),
    metadata: part.state.metadata
  })
  const failed = Number.isInteger(exitCode) && exitCode !== 0
  return {
    command: command.trim(), cwd, ran: part.time.ran, finished: part.time.completed,
    failed,
    red: failed && testFailure.test(text),
    green: exitCode === 0 && testSuccess.test(stripVTControlCharacters(text))
  }
}

const mergeTrace = (saved, observed) => [...new Map(
  [...(saved ?? []), ...observed].map(entry => [JSON.stringify(entry), entry])
).values()].sort((left, right) => left.ran - right.ran)

const sameTest = (left, right) => left.command === right.command && left.cwd === right.cwd

async function investigationProgress(context, sessionID, route, plan, messages) {
  const state = await context.storage.get(`brief:${sessionID}`)
  const candidate = state?.investigationEvidence
  const saved = candidate?.planID === plan.id && candidate.selectedAt === route.selectedAt ? candidate : null
  messages ??= await context.session.context({ sessionID })
  const parts = messages.flatMap(message => message.content ?? [])
    .filter(part => part.type === "tool" && part.state?.status === "completed" && part.time?.ran >= route.selectedAt)
  const runs = mergeTrace(saved?.runs, parts.map(part => testRun(part, route.directory)).filter(Boolean))
  const observedWrites = parts.filter(part => isBuildEdit(part.name)).flatMap(part =>
    editTargets(part.name, part.state.input).map(target => ({
      file: path.resolve(route.directory, target), ran: part.time.ran, finished: part.time.completed
    }))
  ).filter(write => !isPlanTarget(write.file, route.directory, plan) && inside(route.directory, write.file))
  const writes = mergeTrace(saved?.writes, observedWrites)
  const snapshot = { planID: plan.id, selectedAt: route.selectedAt, runs, writes }
  const result = flags => ({ snapshot, ...flags })
  const productionEdits = writes.filter(write => isProductionFile(write.file))
  const first = productionEdits[0]
  const lastWrite = Math.max(0, ...writes.map(write => write.finished))
  const testEdits = writes.filter(write => isTestFile(write.file))
  const testsChanged = (since, until = Infinity) =>
    testEdits.some(write => write.ran < until && write.finished >= since)
  const reds = runs.filter(run => run.red && !isSuite(run.command))
  const hasRed = reds.some(run => (!first || run.finished < first.ran) && !testsChanged(run.ran, first?.ran))
  if (first && !hasRed) return result({ needed: redRequired })
  const confirmed = reds.filter(red => {
    const edit = productionEdits.find(write => write.ran > red.finished)
    return edit && runs.some(run => run.green && run.ran > edit.finished &&
      sameTest(run, red) && !testsChanged(red.ran, run.finished))
  })
  const focused = first
    ? runs.filter(run => run.ran > first.finished && confirmed.some(red => sameTest(run, red)))
    : runs.filter(run => run.ran > lastWrite && isSuite(run.command) &&
      testEdits.every(write => inside(run.cwd, write.file)))
  const lastFailure = focused.findLast(run => run.failed)
  const green = first || testEdits.length
    ? focused.find(run => run.green && run.ran > lastWrite && (!lastFailure || run.ran > lastFailure.finished))
    : undefined
  if (!green && (first || testEdits.length)) {
    const needed = first ? greenRequired : "For test-only completion, run the full suite as the passing test after the test edit."
    return result({ hasRed, needed })
  }
  const reviewAfter = green?.finished ?? Math.max(lastWrite, route.selectedAt)
  let reviewAt = (saved?.reviewAfter ?? saved?.greenAt) === reviewAfter ? saved.reviewAt : undefined
  if (!reviewAt) {
    const reviewers = await reports(context, sessionID, messages, reviewAfter)
    reviewAt = reviewers.find(child => child.start > reviewAfter && (green
      ? child.prompt.includes(green.command) && child.prompt.includes(green.cwd) &&
        /(?:pass|green|успеш|прош[её]л)/i.test(child.prompt)
      : /\bdiff\b/i.test(child.prompt) && /(?:review|counterexample|ревью|контрпример)/i.test(child.prompt) &&
        writes.every(write => child.prompt.includes(path.relative(route.directory, write.file)))))?.received
  }
  if (!reviewAt) {
    if (!green)
      return result({ hasRed, needed: "Wait for a fresh independent review of the diff and applicable checks before completion. Include the diff and changed paths in the review request." })
    const evidence = `Green passed: ${green.command} (working directory: ${green.cwd}). Give this exact command, working directory, successful result, current diff and original request to a fresh read-only explore reviewer. Do not rerun this test on unchanged inputs. Ask for counterexamples and wait for its report.`
    return result({ hasRed, needed: reviewRequired, evidence })
  }
  snapshot.reviewAfter = reviewAfter
  snapshot.reviewAt = reviewAt
  if (first && !runs.findLast(run => run.ran > reviewAt && isSuite(run.command))?.green)
    return result({ hasRed, needed: suiteRequired })
  return result({ hasRed, complete: true })
}

export async function saveInvestigationProgress(context, sessionID, plan, messages) {
  const key = `brief:${sessionID}`
  const state = await context.storage.get(key)
  const route = state?.route
  if (route?.mode !== "investigation" || (route.root ?? route.directory) !== plan.root) return
  const { snapshot } = await investigationProgress(context, sessionID, route, plan, messages)
  const current = await context.storage.get(key)
  if (current?.route?.selectedAt === route.selectedAt)
    await context.storage.set(key, { ...current, investigationEvidence: snapshot })
}

export async function investigationGuidance(context, sessionID, route, plan) {
  const progress = await investigationProgress(context, sessionID, route, plan)
  const beforeProduction = !progress.hasRed && !progress.snapshot.writes.length
    ? `If this task requires a production edit, first obtain Red. ${redRequired}` : ""
  return [beforeProduction, progress.needed, progress.evidence].filter(Boolean).join(" ")
}

export async function requireRed(context, sessionID, route, plan) {
  const progress = await investigationProgress(context, sessionID, route, plan)
  if (!progress.hasRed) throw new Error(redRequired)
}

export async function requireInvestigationCompletion(context, sessionID, plan) {
  const state = await context.storage.get(`brief:${sessionID}`)
  const route = state?.route
  if (route?.mode !== "investigation" || (route.root ?? route.directory) !== plan.root) return
  const progress = await investigationProgress(context, sessionID, route, plan)
  if (!progress.complete) throw new Error(progress.needed ?? greenRequired)
}
