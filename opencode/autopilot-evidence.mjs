import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { criterionKey } from "./plan-store.mjs"
import { canonicalProfile, researchProfiles } from "./subagent-profiles.mjs"

const version = 1
const kind = "autopilot-ready-evidence"
const reviewTool = "autopilot_review"
const commitPattern = /^[0-9a-f]{40}$/
const maxSessions = 100
const maxDepth = 3

export const reviewerRoles = researchProfiles
export const evidenceKind = kind
export const reviewToolName = reviewTool
export const reviewArtifactVersion = 2
export const snapshotFileFor = readyFile =>
  readyFile.replace(/\.json$/, "") + "-evidence.json"

const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}
const stableDigest = value =>
  createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex")
export const acceptanceReviewDigest = (task, plan, receipts) =>
  stableDigest({
    task,
    plan: planBinding(plan && { ...plan, completedAt: null }),
    receipts: [...receipts].sort((a, b) => a.id.localeCompare(b.id))
  })
export const snapshotDigest = snapshot => {
  if (!snapshot || typeof snapshot !== "object") return null
  const { digest: ignored, ...body } = snapshot
  return stableDigest(body)
}

export const planBinding = plan => plan ? {
  id: plan.id ?? null,
  completedAt: plan.completedAt ?? null,
  trackAcceptance: Boolean(plan.trackAcceptance),
  stage: plan.stage ?? null,
  ...(plan.autopilotRevision ? { autopilotRevision: plan.autopilotRevision, autopilotReopenedAt: plan.autopilotReopenedAt } : {}),
  criteria: (plan.acceptance?.criteria ?? []).map(item => ({
    id: item.id,
    text: item.text,
    key: item.key ?? null
  }))
} : null

export const createCriteria = (statuses, receipts) => {
  const registered = Object.values(receipts ?? {})
  return (statuses ?? []).map(item => {
    const matches = candidate => candidate && item.evidence &&
      (candidate.key ?? criterionKey(candidate.text)) === criterionKey(item.text) &&
      candidate.toolID === item.evidence.toolID && candidate.sessionID === item.evidence.sessionID
    const candidate = item.evidence?.receiptID
      ? receipts?.[item.evidence.receiptID]
      : registered.find(matches)
    const receipt = matches(candidate) ? candidate : null
    return {
      id: item.id,
      text: item.text,
      status: item.status,
      evidence: item.evidence ? {
        sessionID: item.evidence.sessionID ?? null,
        toolID: item.evidence.toolID ?? null,
        kind: item.evidence.kind ?? null,
        outcome: item.evidence.outcome ?? null,
        claim: item.evidence.claim ?? null
      } : null,
      inputs: Array.isArray(receipt?.inputs) ? receipt.inputs.map(input => [...input]) : null
    }
  })
}

const reviewBinding = review => review ? {
  sessionID: review.sessionID,
  agent: review.agent,
  ancestry: [...(review.ancestry ?? [])],
  sha: review.sha,
  verdict: review.verdict,
  toolID: review.toolID,
  shaToolID: review.shaToolID,
  readToolID: review.readToolID,
  observedHead: review.observedHead,
  ...(review.acceptance ? { acceptance: review.acceptance } : {}),
  at: review.at
} : null

const bound = (value, expected) =>
  JSON.stringify(canonical(value)) === JSON.stringify(canonical(expected))

export const createEvidenceSnapshot = input => {
  const criteria = createCriteria(input.statuses, input.receipts)
  const body = {
    version,
    kind,
    id: input.id,
    key: input.key,
    cycle: input.cycle,
    sessionID: input.sessionID,
    root: input.root,
    branch: input.branch,
    head: input.head,
    startHead: input.startHead,
    noChange: Boolean(input.noChange),
    verifiedAt: input.verifiedAt,
    ...(input.taskRevision !== undefined ? { taskRevision: input.taskRevision } : {}),
    ...(input.acceptanceTask ? { acceptanceTask: input.acceptanceTask } : {}),
    turn: input.turn ?? null,
    plan: planBinding(input.plan),
    criteria,
    review: reviewBinding(input.review),
    changedFiles: [...(input.changedFiles ?? [])].sort()
  }
  return { ...body, digest: stableDigest(body) }
}

export function verifyEvidenceSnapshot({ snapshot, expected = {} }) {
  if (!snapshot || snapshot.version !== version || snapshot.kind !== kind)
    return { ok: false, reason: "Evidence snapshot version is unsupported" }
  if (snapshotDigest(snapshot) !== snapshot.digest)
    return { ok: false, reason: "Evidence snapshot digest does not match its content" }
  for (const field of ["id", "key", "cycle", "sessionID", "root", "branch", "head", "startHead", "noChange", "verifiedAt", "taskRevision"]) {
    if (Object.hasOwn(expected, field) && snapshot[field] !== expected[field])
      return { ok: false, reason: "Evidence snapshot " + field + " does not match the current task" }
  }
  if (expected.acceptanceTask && !bound(snapshot.acceptanceTask, expected.acceptanceTask))
    return { ok: false, reason: "Acceptance review is for another task snapshot" }
  if (expected.plan !== undefined && !bound(snapshot.plan, expected.plan))
    return { ok: false, reason: "Plan criteria no longer match the readiness snapshot" }
  if (expected.turn !== undefined && !bound(snapshot.turn, expected.turn))
    return { ok: false, reason: "Readiness turn no longer matches the evidence snapshot" }
  if (expected.criteria !== undefined && !bound(snapshot.criteria, expected.criteria))
    return { ok: false, reason: "Current acceptance evidence no longer matches the readiness snapshot" }
  if (expected.review !== undefined && !bound(snapshot.review, reviewBinding(expected.review)))
    return { ok: false, reason: "Independent review no longer matches the readiness snapshot" }
  if (expected.changedFiles !== undefined &&
      !bound(snapshot.changedFiles, [...expected.changedFiles].sort()))
    return { ok: false, reason: "Changed files no longer match the readiness snapshot" }
  return { ok: true }
}

export function verifyReadyBinding({ ready, snapshot, readyFile }) {
  if (!ready || ready.version !== 1)
    return { ok: false, reason: "Readiness receipt is missing or unsupported" }
  if (!snapshot || snapshot.version !== version || snapshot.kind !== kind)
    return { ok: false, reason: "Readiness evidence snapshot is missing or unsupported" }
  if (snapshotDigest(snapshot) !== snapshot.digest)
    return { ok: false, reason: "Evidence snapshot digest does not match its content" }
  if (!ready.evidence || ready.evidence.version !== 1)
    return { ok: false, reason: "Readiness receipt has no evidence binding" }
  if (ready.evidence.file !== path.basename(snapshotFileFor(readyFile)))
    return { ok: false, reason: "Readiness evidence file binding is invalid" }
  if (ready.evidence.digest !== snapshot.digest)
    return { ok: false, reason: "Readiness evidence digest is stale or replaced" }
  if ((ready.taskRevision ?? 0) !== (snapshot.taskRevision ?? 0))
    return { ok: false, reason: "Readiness requirements revision does not match its evidence snapshot" }
  for (const field of ["id", "key", "cycle", "sessionID", "root", "branch", "head", "noChange", "verifiedAt"]) {
    if (Object.hasOwn(ready, field) && ready[field] !== snapshot[field])
      return { ok: false, reason: "Readiness " + field + " does not match its evidence snapshot" }
  }
  const task = snapshot.acceptanceTask
  if (task && (task.id !== snapshot.id || task.key !== snapshot.key || task.cycle !== snapshot.cycle ||
      task.taskRevision !== (snapshot.taskRevision ?? 0) || !/^[a-f0-9]{64}$/.test(task.requirements) ||
      !/^[a-f0-9]{64}$/.test(snapshot.review?.acceptance)))
    return { ok: false, reason: "Readiness review does not match the task snapshot" }
  if (task && (!Array.isArray(snapshot.criteria) || !snapshot.criteria.length ||
      (snapshot.plan?.trackAcceptance ? snapshot.criteria.length !== snapshot.plan.criteria?.length : snapshot.criteria.length !== 1) ||
      snapshot.criteria.some(item => item.status !== "VERIFIED" || item.evidence?.outcome !== "passed" ||
        !["command", "browser"].includes(item.evidence?.kind) || !Array.isArray(item.inputs) || !item.inputs.length)))
    return { ok: false, reason: "Readiness has incomplete acceptance evidence" }
  return { ok: true }
}

const completed = part => part?.type === "tool" && Boolean(part.id) &&
  part.state?.status === "completed" && part.state.isError !== true
const partTime = part => {
  const value = part?.time?.completed ?? part?.state?.time?.end ?? part?.time?.created
  return Number.isFinite(value) ? value : null
}
const partText = part => Array.isArray(part?.state?.content)
  ? part.state.content.filter(item => item?.type === "text").map(item => item.text).join("\n")
  : typeof part?.state?.content === "string" ? part.state.content : ""
const exitCode = part => {
  const value = part?.state?.metadata?.exitCode ?? part?.state?.metadata?.exit
  return Number.isInteger(value) ? value : null
}
const relativeUnder = (root, target) => {
  const relative = path.relative(root, path.resolve(root, target))
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))
    ? relative.split(path.sep).join("/")
    : null
}
const headCommand = (command, root) => {
  if (typeof command !== "string") return false
  let rest = command.trim()
  const cd = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*([\s\S]+)$/.exec(rest)
  if (cd) {
    if (path.resolve(cd[1] ?? cd[2] ?? cd[3]) !== path.resolve(root)) return false
    rest = cd[4].trim()
  }
  const scoped = /^git\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s+rev-parse\s+(?:--verify\s+)?(?:--quiet\s+)?HEAD$/.exec(rest)
  const plain = /^git\s+rev-parse\s+(?:--verify\s+)?(?:--quiet\s+)?HEAD$/.test(rest)
  if (!scoped && !plain) return false
  return !scoped || path.resolve(scoped[1] ?? scoped[2] ?? scoped[3]) === path.resolve(root)
}
const nativeHead = (part, { head, root, commitTime }) => {
  const at = partTime(part)
  const started = part?.time?.created ?? at
  if (!completed(part) || !["shell", "bash"].includes(part.name) || exitCode(part) !== 0 ||
      at === null || started < commitTime || at < commitTime ||
      !headCommand(part.state.input?.command, root)) return false
  const line = partText(part).split(/\r?\n/).map(item => item.trim()).find(Boolean)
  return line === head
}
const nativeRead = (part, { root, changedFiles, commitTime, reviewTime }) => {
  const at = partTime(part)
  const started = part?.time?.created ?? at
  if (!completed(part) || !["read", "grep"].includes(part.name) ||
      at === null || started < commitTime || at < commitTime || at > reviewTime) return false
  const target = part.state.input?.path ?? part.state.input?.filePath
  if (typeof target !== "string" || !target.trim()) return false
  const relative = relativeUnder(root, target)
  if (relative === null) return false
  if (!changedFiles.length) return true
  return changedFiles.includes(relative)
}

const sessionReview = (messages, { sessionID, agent, root, head, changedFiles, commitTime, acceptance }) => {
  const parts = (messages ?? []).flatMap(message => message.content ?? [])
  const reviews = parts
    .filter(part => completed(part) && part.name === reviewTool && part.state.input?.sha === head)
    .sort((left, right) => (partTime(right) ?? 0) - (partTime(left) ?? 0))
  if (!reviews.length) return { ok: false, reason: "No approved native review exists for the final commit" }
  const part = reviews[0]
  const at = partTime(part)
  if (at === null || at < commitTime)
    return { ok: false, reason: "Review predates the final commit" }
  let artifact
  const raw = partText(part)
  try { artifact = JSON.parse(raw) } catch {
    const start = raw.indexOf("{")
    const end = raw.lastIndexOf("}")
    try { artifact = start >= 0 && end > start ? JSON.parse(raw.slice(start, end + 1)) : null }
    catch { artifact = null }
  }
  if (!artifact) return { ok: false, reason: "Review artifact is malformed" }
  if (![1, reviewArtifactVersion].includes(artifact.version) || artifact.sha !== head ||
      artifact.observedHead !== head || artifact.clean !== true)
    return { ok: false, reason: "Review artifact is not bound to the final clean commit" }
  if (artifact.reviewerSessionID !== sessionID || artifact.reviewerAgent !== agent)
    return { ok: false, reason: "Review artifact was not produced by this reviewer session" }
  if (acceptance && artifact.acceptance !== acceptance)
    return { ok: false, reason: "Review does not cover the current task and acceptance receipts" }
  if (part.state.input?.verdict !== artifact.verdict)
    return { ok: false, reason: "Review verdict is inconsistent" }
  if (artifact.verdict !== "approved")
    return { ok: false, reason: "Independent review requested changes on the final commit" }
  if (artifact.version === 1) {
    const headPart = parts.find(item => item.id === artifact.shaToolID)
    if (!headPart || !nativeHead(headPart, { head, root, commitTime }))
      return { ok: false, reason: "Review has no native git rev-parse proof at the final commit" }
  }
  const readPart = parts.find(item => item.id === artifact.readToolID)
  if (!readPart || !nativeRead(readPart, { root, changedFiles, commitTime, reviewTime: at }))
    return { ok: false, reason: "Review has no native read of the changed files at the final commit" }
  return {
    ok: true,
    review: {
      sha: head,
      observedHead: artifact.observedHead,
      verdict: artifact.verdict,
      toolID: part.id,
      shaToolID: artifact.shaToolID,
      readToolID: artifact.readToolID,
      ...(artifact.acceptance ? { acceptance: artifact.acceptance } : {}),
      at
    }
  }
}

const descendants = async (context, parentID) => {
  const found = []
  const seen = new Set([parentID])
  let frontier = [parentID]
  for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
    const next = []
    for (const id of frontier) {
      let cursor
      do {
        const page = await context.session.list({
          parentID: id,
          limit: 100,
          ...(cursor ? { cursor } : { order: "asc" })
        })
        if (!Array.isArray(page?.data) || !page.cursor)
          throw new Error("Reviewer session list is unavailable")
        for (const item of page.data) {
          if (!item?.id || seen.has(item.id)) continue
          seen.add(item.id)
          found.push(item.id)
          next.push(item.id)
          if (found.length >= maxSessions) return found
        }
        cursor = page.cursor.next
      } while (cursor)
    }
    frontier = next
  }
  return found
}

export async function sessionAncestry(context, sessionID) {
  const chain = []
  const seen = new Set()
  let id = sessionID
  while (id) {
    if (seen.has(id) || chain.length > maxDepth) throw new Error("Invalid reviewer session ancestry")
    seen.add(id)
    const source = await context.session.get({ sessionID: id })
    if (!source) throw new Error("Reviewer session is unavailable")
    chain.push({ sessionID: id, parentID: source.parentID ?? null, agent: source.agent ?? null })
    id = source.parentID
  }
  return chain
}

export async function proveIndependentReview({
  context,
  coordinatorID,
  root,
  head,
  changedFiles = [],
  commitTime,
  acceptance
}) {
  if (!commitPattern.test(head ?? ""))
    return { ok: false, reason: "Final commit identity is invalid" }
  if (!Number.isFinite(commitTime))
    return { ok: false, reason: "Final commit time is unavailable" }
  let candidates
  try { candidates = await descendants(context, coordinatorID) }
  catch { return { ok: false, reason: "Reviewer sessions are unavailable" } }
  if (!candidates.length)
    return { ok: false, reason: "No independent reviewer session is bound to the coordinator" }
  const failures = []
  for (const id of candidates) {
    let source, chain
    try {
      source = await context.session.get({ sessionID: id })
      chain = await sessionAncestry(context, id)
    } catch (error) {
      failures.push(error.message)
      continue
    }
    if (!reviewerRoles.includes(canonicalProfile(source?.agent))) {
      failures.push("Reviewer session " + id + " uses a non-reviewer role; use an explore reviewer")
      continue
    }
    if (!chain.slice(1).some(entry => entry.sessionID === coordinatorID)) {
      failures.push("Reviewer session " + id + " is outside the coordinator ancestry")
      continue
    }
    let location
    try {
      location = source?.location?.directory ? await fs.realpath(source.location.directory) : null
    } catch { location = null }
    if (location !== root) {
      failures.push("Reviewer session " + id + " is outside the checkout")
      continue
    }
    let messages
    try { messages = await context.session.context({ sessionID: id }) }
    catch {
      failures.push("Reviewer session context is unavailable")
      continue
    }
    const result = sessionReview(messages, {
      sessionID: id,
      agent: source.agent,
      root,
      head,
      changedFiles,
      commitTime,
      acceptance
    })
    if (result.ok) return {
      ok: true,
      review: {
        sessionID: id,
        agent: source.agent,
        ancestry: chain.map(entry => entry.sessionID),
        ...result.review
      }
    }
    failures.push(result.reason)
  }
  return { ok: false, reason: failures[0] ?? "No independent review is proven" }
}

export const reviewSupport = ({ messages, root, changedFiles = [], commitTime }) => {
  if (!Number.isFinite(commitTime)) return { ok: false, reason: "Final commit time is unavailable" }
  const parts = (messages ?? []).flatMap(message => message.content ?? [])
    .filter(part => completed(part))
    .sort((left, right) => (partTime(right) ?? 0) - (partTime(left) ?? 0))
  const readPart = parts.find(part => nativeRead(part, {
    root,
    changedFiles,
    commitTime,
    reviewTime: Number.POSITIVE_INFINITY
  }))
  if (!readPart)
    return { ok: false, reason: "Read the changed files in the checkout before recording the review" }
  return { ok: true, readToolID: readPart.id }
}

const readJSON = async file => {
  try { return JSON.parse(await fs.readFile(file, "utf8")) }
  catch (error) { if (error.code === "ENOENT") return null; throw error }
}

export async function readReadyEvidence({ readyFile, evidenceFile }) {
  if (typeof readyFile !== "string" || !path.isAbsolute(readyFile))
    return { ok: false, reason: "Readiness path is not absolute" }
  const file = evidenceFile ?? snapshotFileFor(readyFile)
  let ready, snapshot, stat
  try {
    ready = await readJSON(readyFile)
    stat = await fs.lstat(file)
    snapshot = await readJSON(file)
  } catch (error) {
    if (error.code === "ENOENT")
      return { ok: false, reason: ready ? "Readiness evidence snapshot is missing" : "Readiness receipt is missing" }
    return { ok: false, reason: "Readiness evidence is not valid JSON" }
  }
  if (!ready) return { ok: false, reason: "Readiness receipt is missing" }
  if (!snapshot) return { ok: false, reason: "Readiness evidence snapshot is missing" }
  if (!stat.isFile() || (stat.mode & 0o077) ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid()))
    return { ok: false, reason: "Readiness evidence snapshot must be a private regular file" }
  const binding = verifyReadyBinding({ ready, snapshot, readyFile })
  return binding.ok ? { ok: true, ready, snapshot } : binding
}
