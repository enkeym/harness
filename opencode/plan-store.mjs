import fs from "node:fs/promises"
import { realpathSync, statSync } from "node:fs"
import path from "node:path"
import { execFile } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { cachePolicy } from "./cache-policy.mjs"
import { nativeReadContinuation, tokenSaveReadRange } from "./read-results.mjs"
import {
  atomicWriteSuffix,
  ensureProjectIgnore,
  inside,
  legacyBriefFile,
  scanStorage,
  serializeWrite,
  sessionExists,
  writePrivateText
} from "./local-state.mjs"

export const briefKey = (sessionID) => `brief:${sessionID}`
export const briefDeliveredKey = (sessionID) => `brief-delivered:${sessionID}`
export const planKey = (sessionID) => `plan:${sessionID}`
export const planIndexKey = (fileOrID) => `plan-index:${fileOrID}`
export const steeringKey = (sessionID) => `plan-steering:${sessionID}`
export async function recordSteering(context, sessionID, text = "", planID = "") {
  await context.storage.set(steeringKey(sessionID), {
    at: Date.now(),
    text,
    planID: planID || undefined,
    pending: Boolean(text.trim())
  })
}

const harnessPrompts =
  (globalThis[Symbol.for("harness.prompt.origin")] ??= new Map())

export const markHarnessPrompt = (sessionID, text) =>
  harnessPrompts.set(sessionID, text)

export const clearHarnessPrompt = (sessionID, text) => {
  if (harnessPrompts.get(sessionID) === text) harnessPrompts.delete(sessionID)
}

export const isHarnessPrompt = (sessionID, text) =>
  harnessPrompts.get(sessionID) === text

export async function setSteeringDelivery(context, sessionID, steering, delivered) {
  const current = await context.storage.get(steeringKey(sessionID))
  if (!current?.pending) return false
  if (steering?.at !== undefined && current.at !== steering.at) return false
  if (steering?.text !== undefined && current.text !== steering.text) return false
  await context.storage.set(steeringKey(sessionID), {
    ...current,
    pending: !delivered,
    retryDelivery: !delivered
  })
  return true
}
export const checkpointHeading = "## Checkpoint"
export const remainingHeading = "## Оставшиеся шаги"
const objectiveHeading = "## Objective"
const stageHeading = "## Стадия"
const acceptanceHeading = "## Acceptance"
const managedPlanName = /^[a-z0-9-]{1,32}-[0-9a-f]{8}\.md$/
const planArtifactMs = 7 * 24 * 60 * 60 * 1000
const markdown = unified().use(remarkParse)
export const planPath = (plan) => path.relative(plan.root, plan.file)

export const planTarget = (plan, directory) => {
  const root = typeof directory === "string" ? path.resolve(directory) : null
  return root === plan.root ? planPath(plan) : plan.file
}

export const continuationPrompt = "Harness continuation: continue the active task plan."

export const planReference = (plan, directory) =>
  `Task plan: ${planTarget(plan, directory)}\nHarness continuation under the existing user instructions. The plan file is the single source of the objective, decisions, checkpoint and remaining steps. ${plan.stage === "planning" ? "Read it. Stay in planning until the plan is ready and implementation is already authorized; then call brief_transition(stage=implement)." : "Read it and continue the first unfinished step there."} Do not restate its content in this message.`

const firstLine = (text) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^#{1,6}\s*/, "")
    .replace(/^[-*]\s*/, "") ?? ""

const checkpointFor = (text) => {
  const line = firstLine(text)
  const summary = line.slice(0, 200) || "continue"
  return `- Текущий шаг: 1 — ${line.length > 200 ? `${summary}…` : summary}`
}

const slug = (text) =>
  firstLine(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)

const sectionHeadingLines = (lines) =>
  markdown.parse(lines.join("\n")).children
    .filter(node => node.type === "heading" && node.depth === 2)
    .map(node => node.position.start.line - 1)
    .filter(index => /^##[ \t]/.test(lines[index]))

const objectiveSection = (text) =>
  sectionHeadingLines(text.split(/\r?\n/)).length
    ? text.trim()
    : `${objectiveHeading}\n\n${text.trim()}`

const indexPlan = (context, plan) =>
  context.storage.set(planIndexKey(plan.file), {
    version: 1,
    id: plan.id,
    file: plan.file,
    root: plan.root,
    sessionID: plan.sessionID,
    ownership: plan.ownership,
    ...(plan.trackAcceptance ? { trackAcceptance: true, stage: plan.stage, ...(plan.acceptance ? { acceptance: plan.acceptance } : {}) } : {}),
    ...(plan.completedAt ? { completedAt: plan.completedAt } : {}),
    ...(plan.cancelledAt ? { cancelledAt: plan.cancelledAt } : {}),
    ...(plan.autopilotRevision ? { autopilotRevision: plan.autopilotRevision, autopilotReopenedAt: plan.autopilotReopenedAt } : {}),
    updatedAt: plan.updatedAt
  })

const bindPlan = async (context, plan, previous) => {
  if (previous?.completedAt) await indexPlan(context, previous)
  await context.storage.set(planKey(plan.sessionID), plan)
}

const sectionRange = (lines, heading, unique = false) => {
  const headings = sectionHeadingLines(lines)
  const index = headings.findIndex(start => lines[start].trim().toLowerCase() === heading.toLowerCase())
  if (index === -1) return null
  if (unique && headings.slice(index + 1).some(start => lines[start].trim().toLowerCase() === heading.toLowerCase())) return null
  return { start: headings[index], end: headings[index + 1] ?? lines.length }
}

const sectionContent = (text, heading, unique = false) => {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const range = sectionRange(lines, heading, unique)
  return range
    ? lines.slice(range.start + 1, range.end).join("\n").trim()
    : ""
}

export const criterionKey = text => text.split(/(`[^`]*`)/).map((part, i) => i % 2 ? part :
  part.replace(/\*\*|__|\*/g, "").replace(/\s+/g, " ").toLowerCase()).join("").trim()

function acceptanceCriteria(text) {
  const checklist = sectionContent(text, acceptanceHeading, true)
  const { children } = markdown.parse(checklist)
  const criteria = children.flatMap(node => node.type === "list" ? node.children : [])
  const entries = criteria.map(item => {
    const paragraph = item.children[0]
    if (item.children.length !== 1 || paragraph?.type !== "paragraph") return null
    const raw = checklist.slice(paragraph.position.start.offset, paragraph.position.end.offset)
    const match = /^\[([ xX])\][ \t]+([\s\S]+)$/.exec(raw)
    if (!match) return null
    const text = match[2].trim()
    const key = criterionKey(text)
    return key ? { text, key } : null
  })
  if (!entries.length || entries.includes(null) || children.some(node => node.type !== "list") ||
      new Set(entries.map(entry => entry.key)).size !== entries.length)
    throw new Error(`Acceptance checklist required: unique flat criteria in one ${acceptanceHeading} section.`)
  return entries
}

const baselineFor = entries => entries.map(({ text, key }, index) => ({
  id: "AC-" + String(index + 1).padStart(2, "0"), text, key
}))
const digest = value => createHash("sha256").update(value).digest("hex")
const acceptanceEntries = (plan, text) => {
  const entries = acceptanceCriteria(text)
  const baseline = plan.acceptance?.criteria ?? baselineFor(entries)
  if (entries.length !== baseline.length || baseline.some(item => !entries.some(entry => entry.key === item.key)))
    throw new Error("Acceptance requirements changed. Restore original criteria; material scope changes need user authorization.")
  return baseline
}

// The same receipt registry serves plans, ordinary work and review.
export const verificationKey = sessionID => `verification:${sessionID}`
const verificationWrites = new Map()
const supersededObservationLimit = 128
const evidenceID = key => "EV-" + digest(key).slice(0, 20).toUpperCase()
const scopedEvidenceID = (key, plan) => evidenceID(plan ? JSON.stringify([plan.id, key]) : key)
export const verificationReceiptFor = (receipts, key, plan) => {
  const proof = receipts[scopedEvidenceID(key, plan)]
  return proof?.key === key && (plan ? proof.planID === plan.id : !proof.planID) ? proof : undefined
}
const observationKey = (sessionID, toolID) => digest(JSON.stringify([sessionID, toolID]))
const reusableOrdinary = (proof, key, record) => proof?.origin === "ordinary" && !proof.planID &&
  proof.key === key && proof.outcome === "passed" && ["command", "browser"].includes(proof.kind) &&
  Number.isFinite(proof.observedAt) && Array.isArray(proof.inputs) && proof.inputs.length > 0 &&
  !record.superseded?.[observationKey(proof.sessionID, proof.toolID)] &&
  proof.observedAt > (record.observationCutoff ?? -Infinity)

const foreignObservation = (receipt, plan) => receipt.planID
  ? receipt.planID !== plan?.id : receipt.origin !== "ordinary"

function retainSupersededObservation(record, previous, proof) {
  if (!previous?.sessionID || !previous.toolID || previous.origin === "ordinary" && !previous.planID) return record
  const key = observationKey(previous.sessionID, previous.toolID)
  if (key === observationKey(proof.sessionID, proof.toolID) && previous.planID === proof.planID) return record
  const saved = record.superseded?.[key]
  const planID = previous.planID ?? null
  const observedAt = previous.observedAt ?? Math.max(Date.now(), proof.observedAt)
  const superseded = { ...record.superseded, [key]: {
    planID: saved && saved.planID !== planID ? null : planID,
    observedAt: Math.max(saved?.observedAt ?? 0, observedAt)
  } }
  let observationCutoff = record.observationCutoff ?? 0
  const ordered = Object.entries(superseded).sort(([, left], [, right]) => left.observedAt - right.observedAt)
  for (const [id, observation] of ordered.slice(0, Math.max(0, ordered.length - supersededObservationLimit))) {
    observationCutoff = Math.max(observationCutoff, observation.observedAt)
    delete superseded[id]
  }
  return { ...record, superseded, observationCutoff }
}

async function verificationOwner(context, sessionID) {
  let id = sessionID, root
  const seen = new Set()
  for (;;) {
    if (seen.has(id)) throw new Error("Invalid evidence ancestry.")
    seen.add(id)
    const source = await context.session.get({ sessionID: id })
    const directory = source?.location?.directory ?? (id === sessionID && !source?.parentID ? context.location?.directory : undefined)
    if (!directory) throw new Error("Evidence session location is unavailable.")
    const current = await fs.realpath(directory)
    if (root && current !== root) throw new Error("Evidence belongs to another project location.")
    root = current
    if (!source?.parentID) return { id, root }
    id = source.parentID
  }
}

async function verificationScope(context, sessionID) {
  const owner = await verificationOwner(context, sessionID)
  const bound = await readPlan(context, owner.id)
  const plan = bound && !bound.completedAt ? bound : null
  if (bound && bound.root !== owner.root) throw new Error("Plan belongs to another project location.")
  const key = verificationKey(owner.id)
  const saved = await context.storage.get(key)
  const record = saved?.version === 1 && saved.root === owner.root
    ? saved : { version: 1, root: owner.root, receipts: {} }
  return { owner, plan, bound, key, record, receipts: record.receipts ?? {} }
}

const statOptions = { bigint: true }
const sameFileRevision = (before, after) =>
  before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
  before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs

async function inputFingerprint(root, file, started, range, authorize, revisions) {
  const target = path.resolve(root, file)
  const real = await fs.realpath(target)
  for (const candidate of [target, real])
    if (!inside(root, candidate) || path.relative(root, candidate).startsWith(".opencode" + path.sep))
      throw new Error("Evidence input must be a regular project source/test/config file.")
  await authorize?.([...new Set([target, real])])
  const before = await fs.stat(real, statOptions)
  if (!before.isFile()) throw new Error("Evidence input must be a regular file.")
  if (started !== undefined && Math.max(Number(before.mtimeMs), Number(before.ctimeMs)) > started)
    throw new Error("Evidence input changed after the check started: " + file)
  const content = await fs.readFile(real)
  const after = await fs.stat(real, statOptions)
  if (!sameFileRevision(before, after) || await fs.realpath(target) !== real)
    throw new Error("Evidence input changed during verification: " + file)
  if (range) {
    const lines = content.toString("utf8").split(/\r?\n/)
    if (!range.observed.every((line, i) => lines[range.start - 1 + i] === line))
      throw new Error("Observed source lines no longer match: " + file)
  }
  const relative = path.relative(root, target)
  revisions?.set(relative, { target, real, stat: after })
  return [relative, digest(content)]
}

export async function verificationInputsCurrent(root, fingerprints) {
  const observed = new Map()
  try {
    for (const [file, hash] of fingerprints) {
      if (!observed.has(file)) observed.set(file, await inputFingerprint(root, file))
      const [relative, current] = observed.get(file)
      if (file !== relative || hash !== current) return false
    }
    return true
  } catch {
    return false
  }
}

function stillAtRevision({ target, real, stat }) {
  try {
    return realpathSync(target) === real && sameFileRevision(stat, statSync(real, statOptions))
  } catch {
    return false
  }
}

const evidencePermission = (context, invocation) => context.permission?.assert
  ? resources => context.permission.assert({
      sessionID: invocation.sessionID, agent: invocation.agent,
      ...(invocation.messageID && invocation.id ? {
        source: { type: "tool", messageID: invocation.messageID, id: invocation.id }
      } : {}), action: "read", resources, save: resources
    })
  : undefined

async function currentAcceptance(context, state, invocation, selection, revisions, completedPlan = false) {
  const { bound, receipts, owner } = state
  const plan = completedPlan ? bound : state.plan
  const child = invocation.sessionID !== owner.id
  const required = plan?.trackAcceptance && plan.stage === "implementation"
  const criteria = required
    ? child || plan.completedAt ? plan.acceptance?.criteria ?? [] : acceptanceEntries(plan, await fs.readFile(plan.file, "utf8"))
    : Object.values(receipts).filter(proof => {
      if (selection) return proof.id.toUpperCase() === selection.toUpperCase()
      if (proof.planID) return proof.planID === bound?.id
      return true
    })
  const selected = selection ? criteria.filter(item => item.id.toUpperCase() === selection.toUpperCase()) : criteria
  const fingerprints = new Map()
  const authorize = evidencePermission(context, invocation)
  const inputsMatch = async proof => {
    try {
      const values = []
      for (const [file] of proof.inputs) {
        if (!fingerprints.has(file))
          fingerprints.set(file, inputFingerprint(owner.root, file, undefined, undefined, authorize, revisions))
        values.push(await fingerprints.get(file))
      }
      return JSON.stringify(values) === JSON.stringify(proof.inputs)
    } catch { return false }
  }
  const statuses = []
  for (const criterion of selected) {
    const proof = required ? verificationReceiptFor(receipts, criterion.key, plan) : receipts[criterion.id]
    let status = "PENDING"
    if (proof?.key === criterion.key && proof.inputs?.length) {
      // A child reads references only; it cannot revalidate protected files.
      if (child) status = "RECORDED"
      else if (await inputsMatch(proof))
        status = proof.outcome === "failed" ? "FAILED" :
          (required && proof.kind === "inspection") || (!proof.planID && proof.origin !== "ordinary") ? "OBSERVED" : "VERIFIED"
    }
    const reusable = required && status === "PENDING" && !proof && !plan.completedAt && !child && !revisions
      ? receipts[evidenceID(criterion.key)] : undefined
    const canReuse = reusableOrdinary(reusable, criterion.key, state.record) && await inputsMatch(reusable)
    statuses.push({ id: completedPlan && plan?.completedAt && proof ? proof.id : criterion.id, text: criterion.text, status,
      ...(canReuse ? {
        reuseReceipt: reusable.id,
        ...(selection ? { reuseClaim: reusable.claim, reuseFiles: reusable.inputs.map(([file]) => file), reuseCommand: reusable.command } : {})
      } : {}),
      ...(proof && status !== "PENDING" ? { evidence: {
        sessionID: proof.sessionID, toolID: proof.toolID, kind: proof.kind,
        outcome: proof.outcome, claim: proof.claim, receiptID: proof.id,
        ...(selection && !child ? { command: proof.command, files: proof.inputs.map(([file]) => file), observedAt: proof.observedAt } : {})
      }} : {})
    })
  }
  return statuses
}

export async function acceptanceStatus(context, sessionID, invocation = { sessionID }, selection, { completedPlan = false } = {}) {
  return currentAcceptance(context, await verificationScope(context, sessionID), invocation, selection, undefined, completedPlan)
}

export async function verificationReference(context, sessionID) {
  let owner, stored
  try {
    owner = await verificationOwner(context, sessionID)
    stored = await context.storage.get(verificationKey(owner.id))
  } catch { return "" }
  if (stored?.root !== owner.root || !Object.keys(stored.receipts ?? {}).length) return ""
  return "Verification evidence: use context_cache(action=status) or context_cache_restore(status=true); review relevance, recheck only invalidated inputs or named gaps."
}

const completedNativeTool = part => part?.type === "tool" &&
  part.state?.status === "completed" && part.state.isError !== true
const nativeInterval = part => ({
  startedAt: part.time?.created ?? part.state.time?.start,
  finishedAt: part.time?.completed ?? part.state.time?.end
})
const reliableInterval = ({ startedAt, finishedAt }) =>
  Number.isFinite(startedAt) && Number.isFinite(finishedAt) && startedAt <= finishedAt
const shellTool = part => part.name === "shell" || part.name === "bash"
const commandResult = ({ input, metadata }) => {
  const command = input?.command
  const exitCode = metadata?.exitCode ?? metadata?.exit
  return Number.isInteger(exitCode) && typeof command === "string" && command.trim()
    ? { command, exitCode }
    : null
}
const browserTool = part => part.name === "playwright_browser_evaluate"
const browserResult = ({ content, input }) => {
  if (typeof input?.function !== "string" && typeof input?.expression !== "string") return null
  const text = typeof content === "string" ? content :
    Array.isArray(content) ? content.filter(block => block.type === "text").map(block => block.text).join("\n") : ""
  const match = /^### Result\s*\n([\s\S]+?)(?:\n### |$)/.exec(text.trim())
  if (!match) return null
  let result
  try { result = JSON.parse(match[1]) } catch { return null }
  if (typeof result?.url !== "string" || !/^https?:\/\//.test(result.url) ||
      typeof result.passed !== "boolean" ||
      ![result.viewport?.width, result.viewport?.height].every(value => Number.isInteger(value) && value > 0) ||
      !Object.keys(result).some(key => !["url", "viewport", "passed"].includes(key))) return null
  return result.passed ? "passed" : "failed"
}

export async function recentVerificationObservations(context, sessionID) {
  const messages = await context.session.context({ sessionID })
  const observations = []
  for (const part of messages.flatMap(message => message.content ?? []).reverse()) {
    if (!completedNativeTool(part) || !part.id) continue
    const interval = nativeInterval(part)
    if (!reliableInterval(interval)) continue
    const command = shellTool(part) && commandResult(part.state)
    const browser = browserTool(part) && browserResult(part.state)
    if (command)
      observations.push({ toolID: part.id, ...interval, exitCode: command.exitCode, command: command.command.slice(0, 240) })
    else if (browser)
      observations.push({ toolID: part.id, ...interval, tool: part.name, outcome: browser })
    if (observations.length === 12) break
  }
  return observations
}

export async function verifyAcceptance(context, sessionID, input, invocation = { sessionID }) {
  // Serialize coordinator registrations, including independent tool calls.
  return serializeWrite(verificationWrites, sessionID, async () => {
    const state = await verificationScope(context, sessionID)
    const { owner, plan, receipts, key } = state
    if (owner.id !== sessionID) throw new Error("Return evidence references to the coordinator; it owns verification.")
    const { criterion, toolID, evidenceSession, files, claim, reuseReceipt } = input
    if (typeof criterion !== "string" || !criterion.trim() || criterion.length > 2000 ||
        typeof claim !== "string" || !claim.trim() || claim.length > 1000)
      throw new Error("Provide the criterion and what the observed result establishes.")
    if (reuseReceipt === undefined && (!Array.isArray(files) || !files.length || files.length > 100 ||
        files.some(file => typeof file !== "string" || !file.trim())))
      throw new Error("Provide relevant source/test/config inputs.")
    const tracked = plan?.trackAcceptance
    const frozen = tracked && plan.stage === "implementation"
    const text = frozen ? await fs.readFile(plan.file, "utf8") : null
    const criteria = frozen ? acceptanceEntries(plan, text) : null
    const normalized = criterionKey(criterion)
    const existing = receipts[criterion.toUpperCase()]
    if (!frozen && existing?.planID) throw new Error("A tracked receipt cannot be registered as ordinary evidence.")
    const item = frozen ? criteria.find(item => item.id === criterion.toUpperCase()) :
      existing ? { id: existing.id, text: existing.text, key: existing.key } :
      { id: evidenceID(normalized), text: criterion.trim(), key: normalized }
    if (!item) throw new Error("Unknown acceptance criterion.")
    let proof
    const authorize = evidencePermission(context, invocation)
    if (reuseReceipt !== undefined) {
      const candidate = typeof reuseReceipt === "string" && receipts[reuseReceipt.toUpperCase()]
      if (!frozen || toolID !== undefined || evidenceSession !== undefined || files !== undefined ||
          !reusableOrdinary(candidate, item.key, state.record))
        throw new Error("Reuse requires an explicit current ordinary receipt for this criterion; legacy or foreign tracked receipts must be reverified.")
      const inputs = await Promise.all(candidate.inputs.map(([file]) => inputFingerprint(owner.root, file, undefined, undefined, authorize)))
      if (JSON.stringify(inputs) !== JSON.stringify(candidate.inputs))
        throw new Error("Reusable receipt inputs changed; run the affected check.")
      proof = { ...candidate, ...item, id: scopedEvidenceID(item.key, plan), planID: plan.id, origin: "tracked", claim: claim.trim() }
    } else {
      const sourceID = evidenceSession || sessionID
      const currentObservations = Object.values(receipts).filter(receipt => receipt.sessionID === sourceID && receipt.toolID === toolID)
      const superseded = state.record.superseded?.[observationKey(sourceID, toolID)]
      const scope = frozen ? plan : null
      if (currentObservations.some(receipt => foreignObservation(receipt, scope)) ||
          (superseded && foreignObservation(superseded, scope)))
        throw new Error("Observation belongs to another tracked plan or has ambiguous legacy provenance; run a check for the current task.")
      const sourceOwner = await verificationOwner(context, sourceID)
      if (sourceOwner.id !== owner.id || sourceOwner.root !== owner.root)
        throw new Error("Evidence must belong to this coordinator's session family and location.")
      const sourceSession = await context.session.get({ sessionID: sourceID })
      const messages = await context.session.context({ sessionID: sourceID })
      const part = messages.flatMap(message => message.content ?? [])
        .find(part => part.type === "tool" && part.id === toolID)
      if (!completedNativeTool(part))
        throw new Error("No completed native observation for that tool ID; retain the gap.")
      const native = part.state
      const interval = nativeInterval(part)
      if (!reliableInterval(interval))
        throw new Error("Native observation has no reliable execution interval; retain the gap.")
      const { startedAt: started, finishedAt: finished } = interval
      if (!superseded && finished <= (state.record.observationCutoff ?? -Infinity))
        throw new Error("Observation predates retained verification history; run a check for the current task.")
      const cwd = await fs.realpath(path.resolve(sourceSession?.location?.directory ?? owner.root,
        native.input?.workdir ?? native.input?.cwd ?? "."))
      if (cwd !== owner.root && !inside(owner.root, cwd))
        throw new Error("Observation is from another working directory.")
      let kind, outcome, range, command
      if (shellTool(part)) {
        const result = commandResult(native)
        if (!result)
          throw new Error("Expected an observed native check command with explicit exit status.")
        command = result.command
        kind = "command"; outcome = result.exitCode === 0 ? "passed" : "failed"
      } else if (browserTool(part)) {
        outcome = browserResult(native)
        if (!outcome)
          throw new Error("No measured native browser observation: provide URL, viewport, measured values and passed boolean.")
        kind = "browser"
      } else if (part.name === "read" || part.name === "tokensave_tokensave_read") {
        const result = { type: typeof native.content === "string" ? "text" : "content", value: native.content }
        range = part.name === "read" ? nativeReadContinuation(result, true) : tokenSaveReadRange(result)
        if (!range?.observed?.length)
          throw new Error("No actual source range observed; tool mentions are not evidence.")
        kind = "inspection"; outcome = "observed"
      } else throw new Error("Unsupported native evidence shape; retain the gap, not wrapper/self-report proof.")
      const selected = [...new Set(files.map(file => path.relative(owner.root, path.resolve(owner.root, file))))].sort()
      if (range && (selected.length !== 1 || path.resolve(owner.root, selected[0]) !== path.resolve(cwd, range.file)))
        throw new Error("Inspection must reference exactly the observed file.")
      const inputs = await Promise.all(selected.map(file => inputFingerprint(owner.root, file, started, range, authorize)))
      proof = { ...item, id: scopedEvidenceID(item.key, frozen ? plan : null),
        ...(frozen ? { planID: plan.id, origin: "tracked" } : { origin: "ordinary" }), sessionID: sourceID, toolID, kind, outcome,
        ...(command ? { command } : {}), cwd: path.relative(owner.root, cwd) || ".",
        observedAt: finished, inputs, claim: claim.trim(), resultHash: digest(JSON.stringify(native.content ?? null)) }
    }
    const previous = receipts[proof.id]
    const sameTimeFailure = previous?.observedAt === proof.observedAt &&
      previous.outcome === "failed" && proof.outcome !== "failed"
    if (previous?.observedAt > proof.observedAt || sameTimeFailure) {
      const current = await Promise.all(previous.inputs.map(([file]) => inputFingerprint(owner.root, file, undefined, undefined, authorize).catch(error => {
        if (error.code === "ENOENT") return null
        throw error
      })))
      const changed = previous.inputs.filter((input, i) => JSON.stringify(input) !== JSON.stringify(current[i]))
      const skipsChangedFailureInput = previous.outcome === "failed" && proof.outcome === "passed" &&
        changed.some(([file]) => !proof.inputs.some(([checkedFile]) => checkedFile === file))
      if (!changed.length || skipsChangedFailureInput)
        throw new Error(sameTimeFailure
          ? "A current failure finished at the same time; run a newer check for this criterion."
          : "A newer current observation exists for this criterion; do not overwrite it with an older result.")
    }
    const latest = await verificationScope(context, sessionID)
    if (latest.owner.root !== owner.root || latest.plan?.id !== plan?.id ||
        latest.plan?.stage !== plan?.stage || latest.bound?.id !== state.bound?.id ||
        (frozen && await fs.readFile(plan.file, "utf8") !== text))
      throw new Error("Verification scope changed; refresh the current criteria.")
    // Old receipts lack an observation time. Do not copy or certify them.
    if (frozen && (!plan.acceptance?.criteria || plan.acceptance?.proofs)) {
      const updated = { ...latest.plan, acceptance: { criteria } }
      await context.storage.set(planKey(sessionID), updated)
      await indexPlan(context, updated)
    }
    const next = { ...latest.receipts, [proof.id]: proof }
    const record = retainSupersededObservation(latest.record, previous, proof)
    await context.storage.set(key, { ...record, receipts: next })
    return currentAcceptance(context, { ...latest, receipts: next }, invocation, frozen ? item.id : proof.id)
  })
}

const initialCheckpoint = (text) => {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const range = sectionRange(lines, checkpointHeading)
  const heading = range?.start === 0 ? lines[range.end]?.trimEnd() : undefined
  if (!heading || heading === remainingHeading || heading === checkpointHeading)
    return null
  const objective = heading === objectiveHeading ? sectionContent(text, heading) : heading
  return objective ? checkpointFor(objective) : null
}

export function replaceSection(text, heading, content) {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const range = sectionRange(lines, heading)
  const block = [heading, "", ...content.trim().split("\n")]
  if (!range) {
    const base = lines.join("\n").replace(/\n+$/, "")
    return `${base ? `${base}\n\n` : ""}${block.join("\n")}\n`
  }
  const tail = lines.slice(range.end)
  return [
    ...lines.slice(0, range.start),
    ...block,
    ...(tail.length ? [""] : []),
    ...tail
  ]
    .join("\n")
    .replace(/\n+$/, "\n")
}

export async function readPlan(context, sessionID) {
  const plan = await context.storage.get(planKey(sessionID))
  if (!plan || typeof plan !== "object") return null
  if (
    plan.version !== 1 ||
    (plan.ownership !== "managed" && plan.ownership !== "user")
  )
    throw new Error("Unsupported managed plan")
  if (
    typeof plan.root !== "string" ||
    typeof plan.file !== "string" ||
    !inside(plan.root, plan.file) ||
    path.dirname(plan.file) !== path.join(plan.root, ".opencode", "plans")
  )
    throw new Error("Unsafe managed plan path")
  if (plan.completedAt) return plan
  try {
    const directory = path.dirname(plan.file)
    if ((await fs.realpath(directory)) !== directory)
      throw new Error("Plan directory must not be a symlink")
    if (!(await fs.lstat(plan.file)).isFile())
      throw new Error("Managed plan must be a regular file")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    throw Object.assign(
      new Error(
        `Managed plan file is missing: ${plan.file}. Restore it before completing the task.`
      ),
      { code: "ERR_MISSING_PLAN", planPath: plan.file, planStage: plan.stage }
    )
  }
  return plan
}

export async function completePlan(context, sessionID, { cancelled = false } = {}, invocation = { sessionID }) {
  return serializeWrite(verificationWrites, sessionID, async () => {
    let plan = await readPlan(context, sessionID)
    if (!plan || plan.completedAt) return plan
    if (plan.trackAcceptance && !cancelled) {
      if (plan.stage !== "implementation")
        throw new Error("A brief with tracked acceptance must reach implementation before completion.")
      const state = await verificationScope(context, sessionID)
      if (state.owner.id !== sessionID || state.plan?.id !== plan.id || state.plan?.stage !== plan.stage)
        throw new Error("Plan changed during completion; refresh status.")
      const revisions = new Map()
      const statuses = await currentAcceptance(context, state, invocation, undefined, revisions)
      const latest = await readPlan(context, sessionID)
      if (latest?.id !== plan.id || latest.stage !== plan.stage || latest.completedAt)
        throw new Error("Plan changed during completion; refresh status.")
      const current = acceptanceEntries(latest, await fs.readFile(latest.file, "utf8"))
      if (JSON.stringify(current.map(item => item.key)) !== JSON.stringify(statuses.map(item => criterionKey(item.text))))
        throw new Error("Acceptance requirements changed during completion.")
      const changed = new Set([...revisions].filter(([, revision]) => !stillAtRevision(revision)).map(([file]) => file))
      const open = current.filter(({ key }, i) => statuses[i].status !== "VERIFIED" ||
        verificationReceiptFor(state.receipts, key, plan).inputs.some(([file]) => changed.has(file)))
      if (open.length)
        throw new Error("Unchecked acceptance criteria remain: " + open.map(item => item.id).join(", ") +
          ". Record observed evidence with context_cache(action=verify).")
      plan = latest
    }
    const completedAt = Date.now()
    const completed = { ...plan, completedAt, ...(cancelled ? { cancelledAt: completedAt } : {}), updatedAt: completedAt }
    await context.storage.set(planKey(sessionID), completed)
    await indexPlan(context, completed)
    const steering = await context.storage.get(steeringKey(sessionID))
    if (steering?.planID === completed.id)
      await setSteeringDelivery(context, sessionID, steering, true)
    return completed
  })
}

export async function createPlan(
  context,
  { sessionID, directory, objective, stage, trackAcceptance }
) {
  const root = await fs.realpath(directory)
  const local = await ensureProjectIgnore(root, ["/plans/"])
  const plans = path.join(local, "plans")
  await fs.mkdir(plans, { recursive: true, mode: 0o700 })
  if ((await fs.realpath(plans)) !== plans)
    throw new Error("Plan directory must not be a symlink")
  const text = objective.trim()
  const id = `${slug(text) || "task"}-${randomUUID().slice(0, 8)}`
  const file = path.join(plans, `${id}.md`)
  const document = `${checkpointHeading}\n\n${checkpointFor(text)}\n\n${objectiveSection(text)}\n`
  await writePrivateText(file, stage ? replaceSection(document, stageHeading, stage) : document)
  const plan = {
    version: 1,
    id,
    file,
    root,
    sessionID,
    ownership: "managed",
    stage,
    ...(trackAcceptance ? { trackAcceptance: true } : {}),
    updatedAt: Date.now()
  }
  const previous = await context.storage.get(planKey(sessionID))
  await bindPlan(context, plan, previous)
  await indexPlan(context, plan)
  return plan
}

export async function adoptPlan(
  context,
  { sessionID, directory, file, stage = "handoff" }
) {
  const root = await fs.realpath(directory)
  const plans = path.join(root, ".opencode", "plans")
  const target = path.resolve(root, file)
  if (!inside(root, target) || path.dirname(target) !== plans)
    throw new Error("Plan path must be inside .opencode/plans")
  const stat = await fs.lstat(target).catch((error) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (!stat?.isFile()) throw new Error("Plan path must be a regular file")
  if ((await fs.realpath(plans)) !== plans)
    throw new Error("Plan directory must not be a symlink")
  const id = path.basename(target, ".md")
  const candidate = (await context.storage.get(planIndexKey(target))) ??
    (await context.storage.get(planIndexKey(id)))
  const indexed = candidate?.file === target ? candidate : undefined
  if (indexed?.sessionID && indexed.sessionID !== sessionID)
    throw new Error("Plan is bound to another session")
  const bound = await context.storage.get(planKey(sessionID))
  if (bound?.file === target) return bound
  if (indexed?.completedAt) return indexed
  if (indexed?.trackAcceptance) {
    await bindPlan(context, indexed, bound)
    return indexed
  }
  await ensureProjectIgnore(root, ["/plans/"])
  const plan = {
    version: 1,
    id,
    file: target,
    root,
    sessionID,
    ownership: "user",
    stage,
    updatedAt: Date.now()
  }
  await bindPlan(context, plan, bound)
  return plan
}

// Only the trusted Autopilot prompt hook calls this after a new controller
// requirements revision. Ordinary plan edits cannot reopen a frozen baseline.
export async function reopenAutopilotPlan(context, sessionID, { revision, directory }) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid Autopilot requirements revision")
  return serializeWrite(verificationWrites, sessionID, async () => {
    let plan = await readPlan(context, sessionID)
    if (plan?.autopilotRevision === revision) return plan
    if ((plan?.autopilotRevision ?? 0) > revision) throw new Error("Stale Autopilot requirements revision")
    const root = await fs.realpath(directory)
    if (!plan) {
      plan = await createPlan(context, {
        sessionID, directory: root, stage: "planning", trackAcceptance: true,
        objective: "Reconcile the latest authorized task requirements with existing implementation and verification."
      })
    }
    if (plan.root !== root || plan.ownership !== "managed" || plan.cancelledAt)
      throw new Error("Autopilot cannot reopen this plan; reconcile its ownership or cancellation")
    if ((await fs.realpath(path.dirname(plan.file))) !== path.dirname(plan.file) ||
        !(await fs.lstat(plan.file)).isFile())
      throw new Error("Existing Autopilot plan must be a regular file")
    const original = await fs.readFile(plan.file, "utf8")
    if (plan.stage !== "planning" && plan.acceptance?.criteria?.length) acceptanceEntries(plan, original)
    const { completedAt, cancelledAt, ...previous } = plan
    const updated = {
      ...previous, stage: "planning", trackAcceptance: true, autopilotRevision: revision,
      autopilotReopenedAt: Date.now(), updatedAt: Date.now()
    }
    const document = replaceSection(original, stageHeading, "planning")
    if (document !== original) await writePrivateText(plan.file, document)
    await context.storage.set(planKey(sessionID), updated)
    await indexPlan(context, updated)
    return updated
  })
}

export async function updatePlan(
  context,
  { sessionID, remaining, checkpoint, stage = "implementation" }
) {
  const plan = await readPlan(context, sessionID)
  if (!plan || plan.completedAt) return null
  let acceptance = plan.acceptance
  const hasProgress = Boolean(remaining?.trim() || checkpoint?.trim())
  if (hasProgress || plan.ownership === "managed") {
    const original = await fs.readFile(plan.file, "utf8")
    if (plan.trackAcceptance && plan.stage === "planning" && stage === "implementation") {
      const entries = acceptanceCriteria(original)
      const prior = plan.autopilotRevision ? plan.acceptance?.criteria ?? [] : []
      if (prior.some(item => !entries.some(entry => entry.key === item.key)))
        throw new Error("Autopilot scope expansion cannot remove or change frozen acceptance criteria; reconcile conflicting requirements explicitly.")
      const additions = entries.filter(entry => !prior.some(item => item.key === entry.key))
      if (prior.length && !additions.length)
        throw new Error("Record new acceptance criteria for the changed Autopilot requirements before implementation.")
      acceptance = { criteria: [...prior, ...additions.map(({ text, key }, index) => ({
        id: "AC-" + String(prior.length + index + 1).padStart(2, "0"), text, key
      }))] }
    }
    const current = sectionContent(original, checkpointHeading)
    const fillsRemaining = remaining?.trim() && !sectionContent(original, remainingHeading)
    let text = original
    if (fillsRemaining)
      text = replaceSection(text, remainingHeading, remaining)
    if (checkpoint?.trim())
      text = replaceSection(text, checkpointHeading, checkpointFor(checkpoint))
    else if (hasProgress && (!current || (fillsRemaining && plan.ownership === "managed" && current === initialCheckpoint(original))))
      text = replaceSection(text, checkpointHeading, checkpointFor(remaining ?? ""))
    if (plan.ownership === "managed")
      text = replaceSection(text, stageHeading, stage)
    if (text !== original) await writePrivateText(plan.file, text)
  }
  const updated = {
    ...plan,
    stage,
    ...(acceptance ? { acceptance } : {}),
    updatedAt: Date.now()
  }
  await context.storage.set(planKey(sessionID), updated)
  await indexPlan(context, updated)
  return updated
}

const trackedPlans = (root, plans) =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", root, "ls-files", "-z", "--", path.relative(root, plans)],
      { env: { ...process.env, LC_ALL: "C" } },
      (error, stdout, stderr) => {
        if (error)
          return /not a git repository/.test(stderr) ? resolve(new Set()) : reject(error)
        resolve(
          new Set(
            stdout
              .split("\0")
              .filter(Boolean)
              .map((file) => path.resolve(root, file))
          )
        )
      }
    )
  })

export async function prunePlans(context, root) {
  if (!context.storage.scan) return
  const plans = path.join(root, ".opencode", "plans")
  const real = await fs.realpath(plans).catch((error) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (real !== plans) return
  const planFile = (file) =>
    typeof file === "string" &&
    path.dirname(file) === plans &&
    inside(root, file)
  const bindings = new Map()
  const bind = (file, binding) => {
    const list = bindings.get(file) ?? []
    list.push(binding)
    bindings.set(file, list)
  }
  for await (const { key, value } of scanStorage(context.storage, "plan:")) {
    const sessionID = key.slice("plan:".length)
    if (typeof value?.file === "string" && !planFile(value.file)) continue
    const valid =
      value &&
      typeof value === "object" &&
      value.version === 1 &&
      (value.ownership === "managed" || value.ownership === "user") &&
      value.sessionID === sessionID &&
      planFile(value.file)
    if (!valid) {
      await context.storage.remove(key)
      continue
    }
    bind(value.file, { key, value, sessionID, ownership: value.ownership })
  }
  for await (const { key, value } of scanStorage(context.storage, "plan-index:")) {
    if (typeof value?.file === "string" && !planFile(value.file)) continue
    const valid =
      value &&
      typeof value === "object" &&
      value.version === 1 &&
      typeof value.id === "string" &&
      typeof value.sessionID === "string" &&
      planFile(value.file) &&
      (key === planIndexKey(value.file) || key === planIndexKey(value.id))
    if (!valid) {
      await context.storage.remove(key)
      continue
    }
    bind(value.file, {
      key,
      value,
      sessionID: value.sessionID,
      ownership: value.ownership
    })
  }
  const drop = async (file) => {
    const list = bindings.get(file) ?? []
    const owners = new Map(list.filter(({ key, sessionID }) => key === planKey(sessionID))
      .map(({ sessionID, value }) => [sessionID, value]))
    const status = new Map()
    for (const { key, sessionID } of list) {
      const owner = owners.get(sessionID)
      if (owner && (!owner.completedAt || key === planKey(sessionID))) {
        if (!status.has(sessionID)) status.set(sessionID, await sessionExists(context, sessionID))
        if (status.get(sessionID) !== false) continue
      }
      await context.storage.remove(key)
    }
    bindings.delete(file)
  }
  const entries = await fs.readdir(plans).catch((error) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
    throw error
  })
  const tracked = await trackedPlans(root, plans)
  const boundFiles = new Set(bindings.keys())
  const seen = new Set()
  for (const entry of entries) {
    const file = path.join(plans, entry)
    const stat = await fs.lstat(file).catch((error) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (!stat?.isFile()) continue
    seen.add(file)
    if (tracked.has(file)) continue
    const list = bindings.get(file) ?? []
    const managed = list.some(({ ownership }) => ownership === "managed")
    if (list.some(({ ownership }) => ownership === "user") || (list.length > 0 && !managed))
      continue
    const original = entry.replace(atomicWriteSuffix, "")
    const atomicPlan =
      original !== entry && original.endsWith(".md") &&
      (entry.endsWith(".tmp") ||
        managedPlanName.test(original) ||
        boundFiles.has(path.join(plans, original)))
    const planArtifact = /\.(?:diff|patch)$/i.test(entry)
    if (!list.length && !legacyBriefFile.test(entry) && !atomicPlan && !planArtifact) continue
    const retention = planArtifact ? planArtifactMs : cachePolicy.taskContextMs
    if (Date.now() - stat.mtimeMs < retention) continue
    let keep = false
    let live = false
    for (const sessionID of new Set(list.map(binding => binding.sessionID))) {
      if (list.some(binding => binding.sessionID === sessionID && binding.value.completedAt))
        continue
      const exists = await sessionExists(context, sessionID)
      keep ||= exists !== false
      live ||= exists === true
    }
    if (keep) {
      if (live) await fs.utimes(file, new Date(), new Date())
      bindings.delete(file)
      continue
    }
    await fs.unlink(file)
    await drop(file)
  }
  for (const file of [...bindings.keys()]) if (!seen.has(file)) await drop(file)
}
