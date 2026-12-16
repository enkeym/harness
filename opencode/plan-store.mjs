import fs from "node:fs/promises"
import { constants, lstatSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { execFile } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import { availableParallelism, homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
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
const planWrites = new Map()
export async function recordSteering(context, sessionID, text = "", planID = "") {
  return serializeWrite(planWrites, sessionID, () => context.storage.set(steeringKey(sessionID), {
    id: randomUUID(),
    at: Date.now(),
    text,
    planID: planID || undefined,
    pending: Boolean(text.trim())
  }))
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

const steeringIdentity = steering => steering && (steering.id ?? digest(JSON.stringify([
  steering.planID, steering.at, steering.text
])))

export function setSteeringDelivery(context, sessionID, steering, delivered) {
  return serializeWrite(planWrites, sessionID, () => updateSteeringDelivery(context, sessionID, steering, delivered))
}

async function updateSteeringDelivery(context, sessionID, steering, delivered) {
  const current = await context.storage.get(steeringKey(sessionID))
  if (!current?.pending || steeringIdentity(current) !== steeringIdentity(steering)) return false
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
  `Task plan: ${planTarget(plan, directory)}\nHarness continuation under the existing user instructions. The plan file is the single source of the objective, decisions, checkpoint and remaining steps. ${plan.stage === "planning" ? "Read it. Stay in planning until the plan is ready and implementation is already authorized; then call brief_transition(stage=implement)." : acceptanceBlockerNotice(plan) || "Read it and continue the first unfinished step there."} Do not restate its content in this message.`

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

const headingText = node =>
  node.value ?? node.alt ?? node.children?.map(headingText).join("") ?? ""

const sectionHeadings = (lines) =>
  markdown.parse(lines.join("\n")).children
    .filter(node => node.type === "heading" && node.depth === 2)
    .map(node => ({
      start: node.position.start.line - 1,
      body: node.position.end.line,
      title: headingText(node).trim().toLowerCase()
    }))

const objectiveSection = (text) =>
  sectionHeadings(text.split(/\r?\n/)).length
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
    stage: plan.stage,
    ...(plan.createdAt ? { createdAt: plan.createdAt } : {}),
    ...(plan.trackAcceptance ? { trackAcceptance: true } : {}),
    ...(plan.acceptance ? { acceptance: plan.acceptance } : {}),
    ...(plan.completedAt ? { completedAt: plan.completedAt } : {}),
    ...(plan.cancelledAt ? { cancelledAt: plan.cancelledAt } : {}),
    ...(plan.autopilotRevision ? { autopilotRevision: plan.autopilotRevision, autopilotReopenedAt: plan.autopilotReopenedAt } : {}),
    updatedAt: plan.updatedAt
  })

const bindPlan = async (context, plan, previous) => {
  if (previous?.ownership === "managed" || previous?.completedAt) await indexPlan(context, previous)
  await context.storage.set(planKey(plan.sessionID), plan)
}

const sectionRange = (lines, heading, unique = false) => {
  const headings = sectionHeadings(lines)
  const title = heading.replace(/^##\s+/, "").toLowerCase()
  const index = headings.findIndex(entry => entry.title === title)
  if (index === -1) return null
  const duplicate = unique && headings.slice(index + 1).some(entry => entry.title === title)
  return { ...headings[index], end: headings[index + 1]?.start ?? lines.length, duplicate }
}

const sectionBody = (lines, range) => lines.slice(range.body, range.end).join("\n").trim()

export const sectionContent = (text, heading, unique = false) => {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const range = sectionRange(lines, heading, unique)
  return range && !range.duplicate ? sectionBody(lines, range) : ""
}

function markdownParts(nodes) {
  const parts = []
  for (const { type, position, children, ...values } of nodes) {
    if (type === "emphasis" || type === "strong") parts.push(...markdownParts(children))
    else if (type === "text") parts.push(values.value)
    else if (type === "break") parts.push(" ")
    else parts.push({ type, ...values, ...(children ? { children: markdownParts(children) } : {}) })
  }
  const merged = []
  for (const part of parts) {
    if (typeof part === "string" && typeof merged.at(-1) === "string") merged[merged.length - 1] += part
    else merged.push(part)
  }
  return merged
}

function normalizeMarkdown(parts) {
  return parts.map((part, index) => {
    if (typeof part !== "string")
      return part.children ? { ...part, children: normalizeMarkdown(part.children) } : part
    let value = part.replace(/[ \t\r\n]+/g, " ").split(" ").map(word =>
      /^\p{L}+[.,;!?]?$/u.test(word) ? word.toLowerCase() : word
    ).join(" ")
    if (index === 0) value = value.trimStart()
    if (index === parts.length - 1) value = value.trimEnd()
    return value
  }).filter(part => part !== "")
}

export const criterionKey = text => {
  const parts = markdownParts(markdown.parse(text).children)
  return parts.length ? JSON.stringify(normalizeMarkdown(parts)) : ""
}

export const legacyCriterionKey = text => text.split(/(`[^`]*`)/).map((part, i) => i % 2 ? part :
  part.replace(/\*\*|__|\*/g, "").replace(/\s+/g, " ").toLowerCase()).join("").trim()

export const sameCriterion = (left, right) =>
  typeof left?.text === "string" && typeof right?.text === "string" &&
  criterionKey(left.text) === criterionKey(right.text)

class AcceptanceChecklistError extends Error {}

function acceptanceCriteria(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const range = sectionRange(lines, acceptanceHeading, true)
  if (range?.duplicate)
    throw new AcceptanceChecklistError(`Duplicate ${acceptanceHeading} sections in the Acceptance checklist.`)
  const checklist = range ? sectionBody(lines, range) : ""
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
    throw new AcceptanceChecklistError(`Acceptance checklist required: unique flat criteria in one ${acceptanceHeading} section.`)
  return entries
}

const baselineFor = entries => entries.map(({ text, key }, index) => ({
  id: "AC-" + String(index + 1).padStart(2, "0"), text, key
}))
const digest = value => createHash("sha256").update(value).digest("hex")
const scopeConflict = "AC-SCOPE"

function reconcileAcceptance(plan, text) {
  const baseline = plan.acceptance?.criteria
  const conflicts = new Map()
  let entries
  try {
    entries = acceptanceCriteria(text)
  } catch (error) {
    if (!(error instanceof AcceptanceChecklistError)) throw error
    const criteria = baseline?.length ? baseline : [{ id: scopeConflict, text: acceptanceHeading }]
    for (const item of criteria) conflicts.set(item.id, error.message)
    return { criteria, conflicts }
  }
  if (!baseline) return { criteria: baselineFor(entries), conflicts }
  const remaining = new Set(entries.map(entry => entry.key))
  const criteria = [...baseline]
  for (const item of baseline) {
    if (!remaining.delete(criterionKey(item.text)))
      conflicts.set(item.id, "Frozen criterion is missing or changed.")
  }
  if (remaining.size && !conflicts.size) {
    criteria.push({ id: scopeConflict, text: acceptanceHeading })
    conflicts.set(scopeConflict, "The checklist contains additional criteria.")
  }
  return { criteria, conflicts }
}

function acceptanceEntries(plan, text) {
  const { criteria, conflicts } = reconcileAcceptance(plan, text)
  if (conflicts.size)
    throw Object.assign(new Error("Acceptance requirements changed: " +
      [...conflicts].map(([id, reason]) => `${id}: ${reason}`).join(" ") +
      " Restore original criteria or obtain user authorization for a scope revision."),
    { code: "ERR_ACCEPTANCE_CONFLICT", planID: plan.id, reasonKey: digest(JSON.stringify([
      plan.acceptance?.criteria, [...conflicts], digest(text)
    ])), checklistDigest: digest(text), baselineDigest: digest(JSON.stringify(plan.acceptance?.criteria ?? [])) })
  return criteria
}

export const acceptanceBlockerNotice = plan => {
  const entries = Object.entries(plan?.acceptance?.blockers ?? {})
  return entries.length ? "Blocked acceptance criteria: " +
    entries.map(([id, reason]) => `${id}: ${reason}`).join(" ") +
    " Do not retry these steps. Continue independent work or report the blocker." : ""
}

async function acceptanceControlPlan(context, sessionID) {
  const { owner, plan } = await verificationScope(context, sessionID)
  if (owner.id !== sessionID || plan?.ownership !== "managed" || !plan.trackAcceptance ||
      plan.stage !== "implementation" || !plan.acceptance?.criteria?.length)
    throw new Error("Acceptance control requires the coordinator's open managed implementation plan with frozen criteria.")
  return plan
}

async function acceptanceProposal(plan) {
  if (plan.autopilotRevision)
    throw new Error("Autopilot revisions must use the authorized requirements revision.")
  const entries = acceptanceCriteria(await fs.readFile(plan.file, "utf8"))
  const { criteria, history = [], blockers = {} } = plan.acceptance
  const known = new Map(criteria.map(item => [criterionKey(item.text), item]))
  const remaining = new Set(entries.map(entry => entry.key))
  const removed = criteria.filter(item => !remaining.has(criterionKey(item.text)))
  const added = entries.filter(entry => !known.has(entry.key))
  if (!removed.length && !added.length) throw new Error("The frozen criteria already match the checklist.")
  const token = digest(JSON.stringify([plan.sessionID, plan.file, history.length, criteria, entries]))
  let nextID = Math.max(...[...criteria, ...history.flatMap(item => item.criteria)].map(item => Number(item.id.slice(3))))
  const next = entries.map(entry => known.get(entry.key) ?? { ...entry, id: "AC-" + String(++nextID).padStart(2, "0") })
  return { token, removed, added, acceptance: {
    criteria: next,
    history: [...history, { criteria, revisedAt: Date.now() }],
    blockers: Object.fromEntries(next.filter(item => blockers[item.id]).map(item => [item.id, blockers[item.id]]))
  } }
}

export async function inspectAcceptanceProposal(context, sessionID) {
  const plan = await acceptanceControlPlan(context, sessionID)
  const { token, removed, added } = await acceptanceProposal(plan)
  return { token, removed: removed.map(({ id, text }) => ({ id, text })), added: added.map(({ text }) => text) }
}

export function approveAcceptanceProposal(context, sessionID, token) {
  return serializeWrite(planWrites, sessionID, async () => {
    const plan = await acceptanceControlPlan(context, sessionID)
    if (token && token === plan.acceptance.approvedToken) {
      acceptanceEntries(plan, await fs.readFile(plan.file, "utf8"))
      await indexPlan(context, plan)
      return plan
    }
    const proposal = await acceptanceProposal(plan)
    if (proposal.token !== token) throw new Error("The acceptance proposal changed; request the current proposal.")
    const updated = { ...plan, acceptance: { ...proposal.acceptance, approvedToken: token }, updatedAt: Date.now() }
    await context.storage.set(planKey(sessionID), updated)
    await indexPlan(context, updated)
    return updated
  })
}

export function setAcceptanceBlocker(context, sessionID, criterion, reason) {
  return serializeWrite(planWrites, sessionID, async () => {
    const plan = await acceptanceControlPlan(context, sessionID)
    const id = typeof criterion === "string" && criterion.toUpperCase()
    if (!plan.acceptance.criteria.some(item => item.id === id)) throw new Error("Unknown acceptance criterion.")
    if (reason !== undefined && (typeof reason !== "string" || !reason.trim() || reason.length > 500))
      throw new Error("Provide the concrete acceptance blocker (up to 500 characters).")
    const blockers = { ...plan.acceptance.blockers }
    if (reason) blockers[id] = reason.trim()
    else delete blockers[id]
    const updated = { ...plan, acceptance: { ...plan.acceptance, blockers }, updatedAt: Date.now() }
    await context.storage.set(planKey(sessionID), updated)
    await indexPlan(context, updated)
    return updated
  })
}

// The same receipt registry serves plans, ordinary work and review.
export const verificationKey = sessionID => `verification:${sessionID}`
const supersededObservationLimit = 128
const retainedCheckLimit = 128
const evidenceID = key => "EV-" + digest(key).slice(0, 20).toUpperCase()
const scopedEvidenceID = (key, plan) => evidenceID(plan ? JSON.stringify([plan.id, key]) : key)
export const verificationReceiptFor = (receipts, key, plan) => {
  const proof = receipts[scopedEvidenceID(key, plan)]
  if (proof?.key !== key || (plan ? proof.planID !== plan.id : proof.planID)) return
  const criterion = plan?.acceptance?.criteria?.find(item => item.key === key)
  if (!criterion || sameCriterion(criterion, proof)) return proof
}
const observationKey = (sessionID, toolID) => digest(JSON.stringify([sessionID, toolID]))
const laterCriterionFailure = (receipts, proof, criterion) => Object.values(receipts).find(other =>
  other.outcome === "failed" && other.observedAt >= proof.observedAt && sameCriterion(other, criterion))
const reusableOrdinary = (proof, criterion, record) => proof?.origin === "ordinary" && !proof.planID &&
  sameCriterion(proof, criterion) && proof.outcome === "passed" && ["command", "browser"].includes(proof.kind) &&
  Number.isFinite(proof.observedAt) && Array.isArray(proof.inputs) && proof.inputs.length > 0 &&
  !record.superseded?.[observationKey(proof.sessionID, proof.toolID)] &&
  proof.observedAt > (record.observationCutoff ?? -Infinity) &&
  !laterCriterionFailure(record.receipts ?? {}, proof, criterion)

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

export const statOptions = { bigint: true }
export const sameFileRevision = (before, after) =>
  before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
  before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs

const git = promisify(execFile)
const projectManifest = "\0project-source"
const workspaceLimit = 2000
const skippedProjectEntries = new Set([".git", ".opencode", ".tokensave", ".ragsave", "node_modules"])
const fileInputNames = inputs => inputs.map(([file]) => file).filter(file => file !== projectManifest)
const missingInput = error => ["ENOENT", "ENOTDIR"].includes(error.code)
const changedInput = file => Object.assign(new Error(`Evidence input changed: ${file}`), { code: "ERR_INPUT_CHANGED", file })
const lastFileChange = stat => Math.max(Number(stat.mtimeMs), Number(stat.ctimeMs))

async function projectFiles(root, authorize) {
  try {
    const { stdout } = await git("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root, env: { ...process.env, LC_ALL: "C" }, timeout: 10000
    })
    return [...new Set(stdout.split("\0").filter(file => file &&
      !file.split("/").some(part => skippedProjectEntries.has(part))))].sort()
  } catch (error) {
    if (!/not a git repository/.test(error.stderr ?? "")) throw error
    const files = []
    const directories = [""]
    while (directories.length) {
      const directory = directories.pop()
      const target = path.join(root, directory)
      await authorize?.([target])
      if (await fs.realpath(target) !== target) throw changedInput(directory)
      for (const entry of await fs.readdir(target, { withFileTypes: true })) {
        if (skippedProjectEntries.has(entry.name)) continue
        const name = path.join(directory, entry.name)
        if (entry.isDirectory()) directories.push(name)
        else files.push(name)
        if (files.length + directories.length > workspaceLimit) throw new Error("Project input limit exceeded.")
      }
    }
    return files.sort()
  }
}

async function workspaceFingerprint(root, started, authorize, revisions) {
  const files = await projectFiles(root, authorize)
  if (files.length > workspaceLimit) throw new Error("Project input limit exceeded.")
  if (files.length) await authorize?.(files.map(file => path.join(root, file)))
  const observed = new Map()
  const values = new Array(files.length)
  const authorizationQueue = new Map()
  const authorizeOne = authorize && (resources => serializeWrite(authorizationQueue, root, () => authorize(resources)))
  const read = async file => {
    try {
      const [, hash] = await inputFingerprint(root, file, started, undefined, authorizeOne, observed, true)
      const { real, stat } = observed.get(file)
      return [file, path.relative(root, real), hash, Number(stat.mode)]
    } catch (error) {
      if (!missingInput(error) || await fs.lstat(path.join(root, file)).then(() => true, cause => {
        if (!missingInput(cause)) throw cause
        return false
      })) {
        error.file ??= file
        throw error
      }
      let parent = path.resolve(root, path.dirname(file))
      for (;;) {
        await authorizeOne?.([parent])
        try {
          if (await fs.realpath(parent) !== parent) throw changedInput(file)
          const stat = await fs.stat(parent, statOptions)
          if (started !== undefined && lastFileChange(stat) > started)
            throw changedInput(file)
          observed.set(file, { target: parent, real: parent, stat })
          break
        } catch (cause) {
          if (!missingInput(cause) || parent === root) throw cause
          parent = path.dirname(parent)
        }
      }
      return [file, null]
    }
  }
  let next = 0
  let failure
  const workers = Array.from({ length: Math.min(files.length, availableParallelism()) }, async () => {
    while (!failure && next < files.length) {
      const index = next++
      try {
        values[index] = await read(files[index])
      } catch (error) {
        failure ??= error
      }
    }
  })
  await Promise.all(workers)
  if (failure) throw failure
  const sameFiles = async (checkPermission = authorize) =>
    JSON.stringify(files) === JSON.stringify(await projectFiles(root, checkPermission))
  if (!await sameFiles()) throw changedInput("project file list")
  for (const [file, revision] of observed)
    if (!stillAtRevision(revision)) throw changedInput(file)
  revisions?.set(projectManifest, { observed, sameFiles })
  return [projectManifest, digest(JSON.stringify(values))]
}

async function inputFingerprint(root, file, started, range, authorize, revisions, authorized = false) {
  if (file === projectManifest) return workspaceFingerprint(root, started, authorize, revisions)
  const target = path.resolve(root, file)
  const valid = candidate =>
    inside(root, candidate) && !path.relative(root, candidate).split(path.sep).some(part => part === ".git" || part === ".opencode")
  if (!valid(target)) throw new Error("Evidence input must be a regular project source/test/config file.")
  if (!authorized) await authorize?.([target])
  const entry = await fs.lstat(target, statOptions)
  const real = await fs.realpath(target)
  if (!valid(real)) throw new Error("Evidence input must be a regular project source/test/config file.")
  if (target !== real) await authorize?.([real])
  const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let content, revision
  try {
    const stat = await handle.stat(statOptions)
    if (!stat.isFile()) throw new Error("Evidence input must be a regular file.")
    if (started !== undefined && Math.max(lastFileChange(stat), lastFileChange(entry)) > started)
      throw Object.assign(new Error("Evidence input changed after the check started: " + file),
        { code: "ERR_INPUT_CHANGED", file })
    revision = { target, real, stat, entry }
    if (!stillAtRevision(revision)) throw changedInput(file)
    content = await handle.readFile()
    if (!stillAtRevision(revision)) throw changedInput(file)
  } finally {
    await handle.close()
  }
  if (range) {
    const lines = content.toString("utf8").split(/\r?\n/)
    if (!range.observed.every((line, i) => lines[range.start - 1 + i] === line))
      throw new Error("Observed source lines no longer match: " + file)
  }
  const relative = path.relative(root, target)
  revisions?.set(relative, revision)
  return [relative, digest(content)]
}

export const lacksProjectFingerprint = ({ kind, inputs }) =>
  kind === "command" && !inputs?.some(([file]) => file === projectManifest)

export async function verificationInputsCurrent(root, fingerprints, { legacyCommandAfter } = {}) {
  const observed = new Map()
  try {
    for (const [file, hash] of fingerprints) {
      if (!observed.has(file)) observed.set(file, await inputFingerprint(root, file))
      const [relative, current] = observed.get(file)
      if (file !== relative || hash !== current) return false
    }
    if (legacyCommandAfter !== undefined) await workspaceFingerprint(root, legacyCommandAfter)
    return true
  } catch {
    return false
  }
}

function stillAtRevision({ target, real, stat, entry }) {
  try {
    return realpathSync(target) === real && sameFileRevision(stat, statSync(real, statOptions)) &&
      (!entry || sameFileRevision(entry, lstatSync(target, statOptions)))
  } catch {
    return false
  }
}

async function snapshotInputsCurrent(root, inputs, revisions, authorize) {
  if (!inputs.every(([file]) => revisions.has(file))) return false
  const workspace = revisions.get(projectManifest)
  const observed = [...revisions].filter(([file]) => file !== projectManifest)
  if (workspace) observed.push(...workspace.observed)
  if (authorize && observed.length) {
    const resources = new Set()
    for (const [file, revision] of observed) {
      resources.add(path.resolve(root, file))
      resources.add(revision.target)
      resources.add(revision.real)
    }
    await authorize([...resources])
  }
  if (workspace && !await workspace.sameFiles(authorize)) return false
  return observed.every(([, revision]) => stillAtRevision(revision))
}

const evidencePermission = (context, invocation) => context.permission?.assert
  ? resources => context.permission.assert({
      sessionID: invocation.sessionID, agent: invocation.agent,
      ...(invocation.messageID && invocation.id ? {
        source: { type: "tool", messageID: invocation.messageID, id: invocation.id }
      } : {}), action: "read", resources, save: resources
    })
  : undefined

const verificationReasons = {
  CHECK_MISSING: "No check evidence is recorded for this criterion. Reuse matching evidence or run only the relevant check and register it with context_cache(action=verify).",
  CHECK_FAILED: "The last check failed. Fix the failure, then rerun only the affected check and register its result.",
  CHECK_NOT_EXECUTABLE: "Only an inspection is recorded. Add an executable check only if this criterion requires one, then register its result.",
  INPUT_CHANGED: "A recorded input changed or is missing. Reuse evidence that covers the current inputs or rerun only the affected check and register its result.",
  INPUT_DENIED: "Read access to an evidence input was denied. Resolve access or use an authorized check whose inputs you can read.",
  INPUT_UNAVAILABLE: "An evidence input could not be verified. Resolve the input error and rerun only the affected check if needed."
}

const verificationReason = (code, file) => ({
  code, message: verificationReasons[code], ...(file ? { file } : {})
})

async function currentAcceptance(context, state, invocation, selection, revisions, completedPlan = false, checkedCriteria, fresh) {
  const { bound, receipts, owner } = state
  const plan = completedPlan ? bound : state.plan
  const child = invocation.sessionID !== owner.id
  const required = plan?.trackAcceptance && plan.stage === "implementation"
  const { criteria, conflicts } = required
    ? checkedCriteria || child || plan.completedAt
      ? { criteria: checkedCriteria ?? plan.acceptance?.criteria ?? [] }
      : reconcileAcceptance(plan, await fs.readFile(plan.file, "utf8"))
    : { criteria: Object.values(receipts).filter(proof => {
        return (!proof.planID || proof.planID === bound?.id) &&
          (!selection || proof.id.toUpperCase() === selection.toUpperCase())
      }) }
  const selected = selection ? criteria.filter(item => item.id.toUpperCase() === selection.toUpperCase()) : criteria
  const fingerprints = new Map()
  const permission = evidencePermission(context, invocation)
  const authorize = permission && (async resources => {
    try { await permission(resources) }
    catch (cause) { throw Object.assign(new Error("Evidence input access denied.", { cause }), { code: "EACCES" }) }
  })
  const inputError = (error, file) => {
    const code = ["EACCES", "EPERM"].includes(error.code) ? "INPUT_DENIED" :
      missingInput(error) || error.code === "ERR_INPUT_CHANGED" ? "INPUT_CHANGED" : "INPUT_UNAVAILABLE"
    return verificationReason(code, error.file ?? file)
  }
  const inputProblem = async proof => {
    if (fresh?.inputs === proof.inputs && !lacksProjectFingerprint(proof)) {
      try {
        if (await snapshotInputsCurrent(owner.root, fresh.inputs, fresh.revisions, authorize)) return
      } catch (error) {
        return inputError(error)
      }
    }
    for (const [file, hash] of proof.inputs) {
      if (!fingerprints.has(file))
        fingerprints.set(file, inputFingerprint(owner.root, file, undefined, undefined, authorize, revisions))
      try {
        const [relative, actual] = await fingerprints.get(file)
        if (relative !== file || actual !== hash)
          return verificationReason("INPUT_CHANGED", file === projectManifest ? undefined : file)
      } catch (error) {
        return inputError(error, file === projectManifest ? undefined : file)
      }
    }
    if (lacksProjectFingerprint(proof)) {
      if (!Number.isFinite(proof.observedAt)) return verificationReason("INPUT_UNAVAILABLE")
      try {
        await workspaceFingerprint(owner.root, proof.observedAt, authorize, revisions)
      } catch (error) {
        return inputError(error)
      }
    }
  }
  const statuses = []
  for (const criterion of selected) {
    const conflict = conflicts?.get(criterion.id)
    const blocked = required && plan.acceptance?.blockers?.[criterion.id]
    if (conflict || blocked) {
      statuses.push({ id: criterion.id, text: criterion.text, status: "PENDING",
        reason: conflict ? { code: "ACCEPTANCE_CONFLICT", message: conflict } :
          { code: "AC_BLOCKED", message: blocked } })
      continue
    }
    const proof = required ? verificationReceiptFor(receipts, criterion.key, plan) : receipts[criterion.id]
    if (proof?.reusedFrom && !child && laterCriterionFailure(receipts, proof, criterion)) {
      statuses.push({ id: criterion.id, text: criterion.text, criterionKey: criterion.key, status: "PENDING",
        reason: verificationReason("CHECK_FAILED") })
      continue
    }
    let status = "PENDING"
    let reason
    if (proof?.inputs?.length) {
      if (child) status = "RECORDED"
      else {
        reason = await inputProblem(proof)
        if (!reason) status = proof.outcome === "failed" ? "FAILED" :
          (required && proof.kind === "inspection") || (!proof.planID && proof.origin !== "ordinary") ? "OBSERVED" : "VERIFIED"
      }
    }
    if (!reason && status === "PENDING") reason = verificationReason("CHECK_MISSING")
    if (status === "FAILED") reason = verificationReason("CHECK_FAILED")
    if (status === "OBSERVED" && required) reason = verificationReason("CHECK_NOT_EXECUTABLE")
    const reusable = required && status === "PENDING" && !proof && !plan.completedAt && !child && !revisions
      ? Object.values(receipts).find(candidate => reusableOrdinary(candidate, criterion, state.record))
      : undefined
    const canReuse = reusable && !await inputProblem(reusable)
    statuses.push({ id: completedPlan && plan?.completedAt && proof ? proof.id : criterion.id, text: criterion.text, status,
      ...(required ? { criterionKey: criterion.key } : {}),
      ...(reason ? { reason } : {}),
      ...(canReuse ? {
        reuseReceipt: reusable.id,
        ...(selection ? { reuseClaim: reusable.claim, reuseFiles: fileInputNames(reusable.inputs), reuseCommand: reusable.command } : {})
      } : {}),
      ...(proof && status !== "PENDING" ? { evidence: {
        sessionID: proof.sessionID, toolID: proof.toolID, kind: proof.kind,
        outcome: proof.outcome, claim: proof.claim, receiptID: proof.id,
        ...(selection && !child ? { command: proof.command, files: fileInputNames(proof.inputs), observedAt: proof.observedAt } : {})
      }} : {})
    })
  }
  return statuses
}

export async function acceptanceStatus(context, sessionID, invocation = { sessionID }, selection, { completedPlan = false } = {}) {
  return currentAcceptance(context, await verificationScope(context, sessionID), invocation, selection, undefined, completedPlan)
}

export async function verificationReference(context, sessionID) {
  let owner, stored, bound
  try {
    owner = await verificationOwner(context, sessionID)
    stored = await context.storage.get(verificationKey(owner.id))
    bound = await readPlan(context, owner.id).catch(error => {
      if (error.code !== "ERR_MISSING_PLAN") throw error
      return null
    })
  } catch { return "" }
  const activePlan = bound && !bound.completedAt ? bound : null
  const receipts = Object.values(stored?.receipts ?? {})
  const relevant = receipts.some(proof =>
    activePlan
      ? !proof?.planID || proof?.planID === activePlan.id
      : !proof?.planID || proof?.origin === "ordinary"
  )
  if (stored?.root !== owner.root || !relevant) return ""
  return "Verification evidence: use context_cache(action=status) or context_cache_restore(status=true); review relevance and recheck only invalidated inputs or named gaps. Do not repeat checks or re-prove criteria whose evidence still matches."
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
const checkWord = /^(?:[^\s|;&<>()`$\\'"#]+|'[^'\r\n]*'|"[^"\r\n`$\\]*")+(?=\s|$)/
const briefOutputFile = fileURLToPath(new URL("../ai-hooks/bin/brief-output.sh", import.meta.url))
const directCheckNames = /^(?:node|npm|npx|pnpm|yarn|bun|deno|pytest|python(?:3)?|vitest|jest|make|go|cargo|dotnet|ruff|tsc|eslint|playwright|bash|false)$/

async function assertCheckCommand(command, cwd) {
  const args = []
  for (let rest = command.trim(); rest;) {
    const word = checkWord.exec(rest)?.[0]
    if (!word || /\r|\n/.test(rest.slice(word.length).match(/^\s*/)[0]))
      throw new Error("A pipeline, shell compound command or substitution can mask the check result. Run the check directly or through bash ~/.ai-hooks/bin/brief-output.sh <command> [args...].")
    args.push(word.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double))
    rest = rest.slice(word.length).trimStart()
  }
  if (path.basename(args[0]) === "bash" && path.basename(args[1] ?? "") === "brief-output.sh") {
    const wrapper = args[1].startsWith("~/") ? path.join(homedir(), args[1].slice(2)) : path.resolve(cwd, args[1])
    const original = await fs.realpath(briefOutputFile)
    if (await fs.realpath(wrapper) !== original)
      throw new Error("Use Harness's installed brief-output.sh to preserve the check exit status.")
    args.splice(0, 2)
  }
  const name = path.basename(args[0] ?? "")
  const gitCheck = name === "git" && args[1] === "diff" && args.includes("--check")
  if (!gitCheck && (!directCheckNames.test(name) || name === "bash" || args.includes("--version")))
    throw new Error("Run a relevant test, build, lint or validation command directly; a shell wrapper or status-only command is not evidence.")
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

const nativeTools = messages => messages.flatMap(message => message.content ?? []).filter(completedNativeTool)
const activeObservationScope = state => state.plan?.id ?? state.bound?.completedAt ?? null
const observationStart = state => state.plan?.createdAt ?? state.bound?.completedAt ?? -Infinity

function measuredCheck(part) {
  if (!part.id) return
  const interval = nativeInterval(part)
  if (!reliableInterval(interval)) return
  const command = shellTool(part) && commandResult(part.state)
  const browser = browserTool(part) && browserResult(part.state)
  if (!command && !browser) return
  return {
    toolID: part.id, ...interval, tool: part.name,
    ...(command || { outcome: browser })
  }
}

export async function retainVerificationObservations(context, sessionID, messages) {
  const parts = nativeTools(messages).reverse().map(part => ({ part, check: measuredCheck(part) }))
    .filter(({ check }) => check).slice(0, retainedCheckLimit)
  if (!parts.length) return
  const owner = await verificationOwner(context, sessionID)
  return serializeWrite(planWrites, owner.id, async () => {
    const state = await verificationScope(context, sessionID).catch(error => {
      if (error.code !== "ERR_MISSING_PLAN") throw error
      return null
    })
    if (!state) return
    if (state.owner.id !== owner.id || state.owner.root !== owner.root) return
    const archived = { ...state.record.archived }
    let updated = false
    for (const { part, check } of parts) {
      const cwd = part.state.input?.workdir ?? part.state.input?.cwd ?? "."
      const key = observationKey(sessionID, part.id)
      if (!check || check.startedAt < observationStart(state) || archived[key] ||
          (check.command?.length ?? 0) > 4000 || typeof cwd !== "string" || cwd.length > 4096) continue
      archived[key] = { ...check, scope: activeObservationScope(state), sessionID, cwd,
        resultHash: digest(JSON.stringify(part.state.content ?? null)) }
      updated = true
    }
    if (!updated) return
    const ordered = Object.entries(archived).sort(([, a], [, b]) => b.finishedAt - a.finishedAt)
    const evicted = ordered[retainedCheckLimit]?.[1].finishedAt ?? 0
    await context.storage.set(state.key, { ...state.record,
      archived: Object.fromEntries(ordered.slice(0, retainedCheckLimit)),
      observationCutoff: Math.max(state.record.observationCutoff ?? 0, evicted)
    })
  })
}

export async function recentVerificationObservations(context, sessionID, toolID) {
  const state = await verificationScope(context, sessionID)
  const archived = Object.values(state.record.archived ?? {}).filter(check =>
    check.sessionID === sessionID && check.scope === activeObservationScope(state))
  const archivedIDs = new Set(archived.map(check => check.toolID))
  const messages = await context.session.context({ sessionID })
  const live = nativeTools(messages).reverse().map(measuredCheck).filter(check => check &&
    !archivedIDs.has(check.toolID) &&
    !state.record.archived?.[observationKey(sessionID, check.toolID)] &&
    check.startedAt >= observationStart(state))
  return [...live, ...archived].filter(check => !toolID || check.toolID === toolID)
    .slice(0, toolID ? 1 : 12).map(({ toolID, startedAt, finishedAt, command, exitCode, tool, outcome }) => ({
      toolID, startedAt, finishedAt, ...(command ? { command: command.slice(0, 240), exitCode } : { tool, outcome })
    }))
}

export async function verifyAcceptance(context, sessionID, input, invocation = { sessionID }) {
  // Serialize coordinator registrations, including independent tool calls.
  return serializeWrite(planWrites, sessionID, async () => {
    const state = await verificationScope(context, sessionID)
    const { owner, plan, receipts, key } = state
    if (owner.id !== sessionID) throw new Error("Return evidence references to the coordinator; it owns verification.")
    const { criterion, toolID, evidenceSession, files, claim, reuseReceipt } = input
    if (typeof criterion !== "string" || !criterion.trim() || criterion.length > 2000 ||
        typeof claim !== "string" || !claim.trim() || claim.length > 1000)
      throw new Error("Provide the criterion and what the observed result establishes.")
    if (reuseReceipt === undefined && (!Array.isArray(files) || !files.length || files.length > 100 ||
        files.some(file => typeof file !== "string" || !file.trim() || file.includes("\0"))))
      throw new Error("Provide relevant source/test/config inputs.")
    const tracked = plan?.trackAcceptance
    const frozen = tracked && plan.stage === "implementation"
    const text = frozen ? await fs.readFile(plan.file, "utf8") : null
    const criteria = frozen ? acceptanceEntries(plan, text) : null
    const normalized = criterionKey(criterion)
    const existing = receipts[criterion.toUpperCase()] ?? (!frozen
      ? Object.values(receipts).find(proof => !proof.planID && sameCriterion(proof, { text: criterion }))
      : undefined)
    if (!frozen && existing?.planID) throw new Error("A tracked receipt cannot be registered as ordinary evidence.")
    const item = frozen ? criteria.find(item => item.id === criterion.toUpperCase()) :
      existing ? { id: existing.id, text: existing.text, key: existing.key } :
      { id: evidenceID(normalized), text: criterion.trim(), key: normalized }
    if (!item) throw new Error("Unknown acceptance criterion.")
    if (frozen && plan.acceptance?.blockers?.[item.id])
      throw new Error(`Acceptance ${item.id} is blocked: ${plan.acceptance.blockers[item.id]}`)
    let proof
    const revisions = new Map()
    const authorize = evidencePermission(context, invocation)
    if (reuseReceipt !== undefined) {
      const candidate = typeof reuseReceipt === "string" && receipts[reuseReceipt.toUpperCase()]
      if (!frozen || toolID !== undefined || evidenceSession !== undefined || files !== undefined ||
          !reusableOrdinary(candidate, item, state.record))
        throw new Error("Reuse requires an explicit current ordinary receipt for this criterion; legacy or foreign tracked receipts must be reverified.")
      const inputs = await Promise.all(candidate.inputs.map(([file]) => inputFingerprint(owner.root, file, undefined, undefined, authorize, revisions)))
      if (JSON.stringify(inputs) !== JSON.stringify(candidate.inputs))
        throw new Error("Reusable receipt inputs changed; run the affected check.")
      if (lacksProjectFingerprint(candidate)) inputs.push(await workspaceFingerprint(owner.root, candidate.observedAt, authorize, revisions))
      proof = { ...candidate, ...item, id: scopedEvidenceID(item.key, plan), planID: plan.id, origin: "tracked",
        inputs, reusedFrom: candidate.id, claim: claim.trim() }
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
      const archived = state.record.archived?.[observationKey(sourceID, toolID)]
      if (archived && archived.scope !== activeObservationScope(state))
        throw new Error("Observation belongs to another plan or task; run a check for the current task.")
      const part = nativeTools(messages).find(part => part.id === toolID)
      if (!part && !archived)
        throw new Error("No completed native observation for that tool ID; retain the gap.")
      const native = part?.state
      const interval = archived ?? nativeInterval(part)
      if (!reliableInterval(interval))
        throw new Error("Native observation has no reliable execution interval; retain the gap.")
      const { startedAt: started, finishedAt: finished } = interval
      if (started < observationStart(state) && !currentObservations.length)
        throw new Error("Observation predates the current task; run the check again.")
      if (!superseded && finished <= (state.record.observationCutoff ?? -Infinity))
        throw new Error("Observation predates retained verification history; run a check for the current task.")
      if (frozen && currentObservations.some(receipt => receipt.origin === "ordinary" && !receipt.planID))
        throw new Error("This observation is already recorded as ordinary evidence. Use reuseReceipt to bind relevant evidence explicitly.")
      const cwd = await fs.realpath(path.resolve(sourceSession?.location?.directory ?? owner.root,
        archived?.cwd ?? native.input?.workdir ?? native.input?.cwd ?? "."))
      if (cwd !== owner.root && !inside(owner.root, cwd))
        throw new Error("Observation is from another working directory.")
      let kind, outcome, range, command
      if (archived?.command || part && shellTool(part)) {
        const result = archived ?? commandResult(native)
        if (!result)
          throw new Error("Expected an observed native check command with explicit exit status.")
        command = result.command
        await assertCheckCommand(command, cwd)
        kind = "command"; outcome = result.exitCode === 0 ? "passed" : "failed"
      } else if (archived?.outcome || part && browserTool(part)) {
        outcome = archived?.outcome ?? browserResult(native)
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
      const inputFiles = kind === "command" ? [...selected, projectManifest] : selected
      const inputs = await Promise.all(inputFiles.map(file => inputFingerprint(owner.root, file, started, range, authorize, revisions)))
      proof = { ...item, id: scopedEvidenceID(item.key, frozen ? plan : null),
        ...(frozen ? { planID: plan.id, origin: "tracked" } : { origin: "ordinary" }), sessionID: sourceID, toolID, kind, outcome,
        ...(command ? { command } : {}), cwd: path.relative(owner.root, cwd) || ".",
        observedAt: finished, inputs, claim: claim.trim(),
        resultHash: archived?.resultHash ?? digest(JSON.stringify(native.content ?? null)) }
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
    return currentAcceptance(context, { ...latest, receipts: next }, invocation,
      frozen ? item.id : proof.id, undefined, false, undefined, { inputs: proof.inputs, revisions })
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

async function finalizePlanCompletion(context, sessionID, plan) {
  const index = await context.storage.get(planIndexKey(plan.file))
  if (index?.completedAt !== plan.completedAt) await indexPlan(context, plan)
  if (plan.completedSteering) {
    const steering = await context.storage.get(steeringKey(sessionID))
    if (steering?.pending && steeringIdentity(steering) === plan.completedSteering)
      await updateSteeringDelivery(context, sessionID, steering, true)
  }
  const steering = await context.storage.get(steeringKey(sessionID))
  if (steering?.planID === plan.id && !steering.pending)
    await context.storage.remove(steeringKey(sessionID))
}

export async function completePlan(context, sessionID, { cancelled = false } = {}, invocation = { sessionID }) {
  return serializeWrite(planWrites, sessionID, async () => {
    const plan = await readPlan(context, sessionID)
    if (!plan) return plan
    if (plan.completedAt) {
      await finalizePlanCompletion(context, sessionID, plan)
      return plan
    }
    const steering = await context.storage.get(steeringKey(sessionID))
    let latest = plan
    if (plan.trackAcceptance && !cancelled) {
      if (plan.stage !== "implementation")
        throw new Error("A brief with tracked acceptance must reach implementation before completion.")
      const state = await verificationScope(context, sessionID)
      if (state.owner.id !== sessionID || state.plan?.id !== plan.id || state.plan?.stage !== plan.stage)
        throw new Error("Plan changed during completion; refresh status.")
      const revisions = new Map()
      const before = acceptanceEntries(plan, await fs.readFile(plan.file, "utf8"))
      const statuses = await currentAcceptance(context, state, invocation, undefined, revisions, false, before)
      const workspace = revisions.get(projectManifest)
      latest = await readPlan(context, sessionID)
      if (latest?.id !== plan.id || latest.stage !== plan.stage || latest.completedAt)
        throw new Error("Plan changed during completion; refresh status.")
      const planStat = await fs.lstat(latest.file, statOptions)
      if (!planStat.isFile()) throw new Error("Plan changed during completion; refresh status.")
      const current = acceptanceEntries(latest, await fs.readFile(latest.file, "utf8"))
      if (current.length !== before.length || current.some((item, index) =>
        item.id !== before[index].id || item.key !== before[index].key || !sameCriterion(item, before[index])))
        throw new Error("Acceptance requirements changed during completion.")
      const workspaceFilesMatch = !workspace || await workspace.sameFiles()
      if (!stillAtRevision({ target: latest.file, real: latest.file, stat: planStat }))
        throw new Error("Plan changed during completion; refresh status.")
      revisions.delete(projectManifest)
      const changed = new Set([...revisions].filter(([, revision]) => !stillAtRevision(revision)).map(([file]) => file))
      const workspaceChanged = workspace && (!workspaceFilesMatch ||
        [...workspace.observed.values()].some(revision => !stillAtRevision(revision)))
      if (workspaceChanged) changed.add(projectManifest)
      const open = current.flatMap(({ id, key }, i) => {
        const status = statuses[i]
        if (status.status !== "VERIFIED") return [{ id, reason: status.reason }]
        const proof = verificationReceiptFor(state.receipts, key, plan)
        const stale = proof.inputs.find(([file]) => changed.has(file))
        return stale || workspaceChanged && lacksProjectFingerprint(proof)
          ? [{ id, reason: verificationReason("INPUT_CHANGED", stale && fileInputNames([stale])[0]) }] : []
      })
      if (open.length)
        throw new Error("Unchecked acceptance criteria remain: " + open.map(({ id, reason }) =>
          `${id}: ${reason?.message ?? verificationReasons.CHECK_MISSING}`).join(" ") +
          " Recheck only the listed gaps; reuse evidence that still matches.")
    }
    const completedAt = Date.now()
    const completed = { ...latest, completedAt, updatedAt: completedAt,
      ...(cancelled ? { cancelledAt: completedAt } : {}),
      ...(steering?.planID === plan.id && steering.pending ? { completedSteering: steeringIdentity(steering) } : {})
    }
    await context.storage.set(planKey(sessionID), completed)
    await finalizePlanCompletion(context, sessionID, completed)
    return completed
  })
}

export function createPlan(context, input) {
  return serializeWrite(planWrites, input.sessionID, () => createBoundPlan(context, input))
}

async function createBoundPlan(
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
    createdAt: Date.now(),
    ...(trackAcceptance ? { trackAcceptance: true } : {}),
    updatedAt: Date.now()
  }
  const previous = await context.storage.get(planKey(sessionID))
  await bindPlan(context, plan, previous)
  await indexPlan(context, plan)
  return plan
}

export function adoptPlan(context, input) {
  return serializeWrite(planWrites, input.sessionID, () => adoptBoundPlan(context, input))
}

async function adoptBoundPlan(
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
  if (indexed?.ownership === "managed") {
    if (indexed.root !== root || indexed.id !== id || indexed.sessionID !== sessionID)
      throw new Error("Invalid managed plan index")
    const savedStage = indexed.stage ?? sectionContent(await fs.readFile(target, "utf8"), stageHeading, true)
    if (savedStage && !["handoff", "planning", "implementation"].includes(savedStage))
      throw new Error("Invalid managed plan stage")
    const managed = { ...indexed, stage: savedStage || "handoff" }
    await bindPlan(context, managed, bound)
    await indexPlan(context, managed)
    return managed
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
  return serializeWrite(planWrites, sessionID, async () => {
    let plan = await readPlan(context, sessionID)
    if (plan?.autopilotRevision === revision) return plan
    if ((plan?.autopilotRevision ?? 0) > revision) throw new Error("Stale Autopilot requirements revision")
    const root = await fs.realpath(directory)
    if (!plan) {
      plan = await createBoundPlan(context, {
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

export function updatePlan(context, input) {
  return serializeWrite(planWrites, input.sessionID, () => updateBoundPlan(context, input))
}

async function updateBoundPlan(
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
      const priorKeys = new Set(prior.map(item => criterionKey(item.text)))
      const entryKeys = new Set(entries.map(entry => entry.key))
      if ([...priorKeys].some(key => !entryKeys.has(key)))
        throw new Error("Autopilot scope expansion cannot remove or change frozen acceptance criteria; reconcile conflicting requirements explicitly.")
      const additions = entries.filter(entry => !priorKeys.has(entry.key))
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
