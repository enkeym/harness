import fs from "node:fs/promises"
import path from "node:path"
import { execFile } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { cachePolicy } from "./cache-policy.mjs"
import {
  atomicWriteSuffix,
  ensureProjectIgnore,
  inside,
  legacyBriefFile,
  scanStorage,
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
    const key = text.split(/(`[^`]*`)/).map((part, i) => i % 2 ? part :
      part.replace(/\*\*|__|\*/g, "").replace(/\s+/g, " ").toLowerCase()).join("").trim()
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

async function evidenceFingerprint(root, files) {
  const result = []
  for (const file of [...new Set(files)].sort()) {
    const target = path.resolve(root, file)
    if (!inside(root, target) || target.startsWith(path.join(root, ".opencode", "plans") + path.sep))
      throw new Error("Evidence must reference project inputs, not plan files.")
    const real = await fs.realpath(target)
    if (!inside(root, real) || !(await fs.stat(real)).isFile())
      throw new Error("Evidence input must be a regular project file.")
    result.push([path.relative(root, target), digest(await fs.readFile(real))])
  }
  return result.sort((a,b) => a[0].localeCompare(b[0]))
}

async function currentAcceptance(plan, text) {
  const statuses = []
  for (const criterion of acceptanceEntries(plan, text)) {
    const proof = plan.acceptance?.proofs?.[criterion.id]
    let valid = false
    if (proof) {
      try {
        valid = JSON.stringify(await evidenceFingerprint(plan.root, proof.inputs.map(([file]) => file))) === JSON.stringify(proof.inputs)
      } catch {
        // Missing or inaccessible inputs cannot confirm a previous check.
      }
    }
    statuses.push({ id: criterion.id, text: criterion.text, status: valid ? "VERIFIED" : "PENDING" })
  }
  return statuses
}

export async function acceptanceStatus(context, sessionID) {
  const plan = await readPlan(context, sessionID)
  if (!plan?.trackAcceptance || plan.completedAt || plan.stage !== "implementation") return []
  return currentAcceptance(plan, await fs.readFile(plan.file, "utf8"))
}

export async function verifyAcceptance(context, sessionID, { criterion, toolID, evidenceSession, files }) {
  const plan = await readPlan(context, sessionID)
  if (!plan?.trackAcceptance || plan.completedAt || plan.stage !== "implementation")
    throw new Error("No active tracked implementation plan.")
  const text = await fs.readFile(plan.file, "utf8")
  const criteria = acceptanceEntries(plan, text)
  const id = typeof criterion === "string" ? criterion.toUpperCase() : ""
  if (!criteria.some(item => item.id === id)) throw new Error("Unknown acceptance criterion.")
  if (!Array.isArray(files) || !files.length || files.length > 100)
    throw new Error("Provide relevant source/test/config inputs for this check.")
  const sourceID = evidenceSession || sessionID
  const session = await context.session.get({ sessionID: sourceID })
  if (sourceID !== sessionID && (session?.parentID !== sessionID ||
      path.resolve(session.location?.directory ?? "") !== plan.root))
    throw new Error("Evidence must come from the owner or its direct child in this project.")
  const messages = await context.session.context({ sessionID: sourceID })
  const part = messages.flatMap(message => message.content ?? [])
    .find(part => part.type === "tool" && part.id === toolID)
  const state = part?.state
  const exit = state?.metadata?.exitCode ?? state?.metadata?.exit
  if (!part || !["shell", "bash"].includes(part.name) || state.status !== "completed" ||
      state.isError === true || exit !== 0)
    throw new Error("Expected an observed native check command with explicit zero exit status.")
  const command = state.input?.command
  if (typeof command !== "string" || !command.trim()) throw new Error("Missing check command.")
  const inputs = await evidenceFingerprint(plan.root, files)
  const updated = { ...plan, acceptance: {
    criteria, proofs: { ...plan.acceptance?.proofs, [id]: {
      toolID, sessionID: sourceID, command, inputs, at: Date.now()
    }}
  }, updatedAt: Date.now() }
  const latest = await readPlan(context, sessionID)
  if (latest?.id !== plan.id || JSON.stringify(latest) !== JSON.stringify(plan) ||
      await fs.readFile(plan.file, "utf8") !== text)
    throw new Error("Plan changed while recording evidence; refresh status.")
  await context.storage.set(planKey(sessionID), updated)
  await indexPlan(context, updated)
  return currentAcceptance(updated, text)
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

export async function completePlan(context, sessionID, { cancelled = false } = {}) {
  const plan = await readPlan(context, sessionID)
  if (!plan || plan.completedAt) return plan
  if (plan.trackAcceptance && !cancelled) {
    if (plan.stage !== "implementation")
      throw new Error("A brief with tracked acceptance must reach implementation before completion.")
    const statuses = await currentAcceptance(plan, await fs.readFile(plan.file, "utf8"))
    const open = statuses.filter(item => item.status !== "VERIFIED")
    if (open.length)
      throw new Error("Unchecked acceptance criteria remain: " + open.map(item => item.id).join(", ") +
        ". Record observed evidence with context_cache(action=verify).")
  }
  const completedAt = Date.now()
  const completed = { ...plan, completedAt, ...(cancelled ? { cancelledAt: completedAt } : {}), updatedAt: completedAt }
  await context.storage.set(planKey(sessionID), completed)
  await indexPlan(context, completed)
  const steering = await context.storage.get(steeringKey(sessionID))
  if (steering?.planID === completed.id)
    await setSteeringDelivery(context, sessionID, steering, true)
  return completed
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
    if (plan.trackAcceptance && plan.stage === "planning" && stage === "implementation")
      acceptance = { criteria: baselineFor(acceptanceCriteria(original)), proofs: {} }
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
