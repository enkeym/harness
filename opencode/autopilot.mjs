import fs from "node:fs/promises"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { acceptanceStatus, criterionKey, readPlan, reopenAutopilotPlan, sameCriterion, verificationKey, verificationReceiptFor } from "./plan-store.mjs"
import { serializeWrite } from "./local-state.mjs"
import {
  acceptanceReviewDigest,
  createCriteria,
  createEvidenceSnapshot,
  planBinding,
  proveIndependentReview,
  readReadyEvidence,
  reviewArtifactVersion,
  reviewSupport,
  reviewToolName,
  reviewerRoles,
  sessionAncestry,
  snapshotFileFor,
  verifyEvidenceSnapshot
} from "./autopilot-evidence.mjs"
import { canonicalProfile } from "./subagent-profiles.mjs"
import { isStrictTaskKey } from "../skills/gantus/scripts/keys.mjs"

async function readJSON(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")) } catch (error) { if (error.code === "ENOENT") return null; throw error }
}
async function syncDirectory(directory) {
  const handle = await fs.open(directory, "r")
  try { await handle.sync() } finally { await handle.close() }
}
async function writeJSON(file, data) {
  const temp = file + "." + randomUUID()
  try {
    const handle = await fs.open(temp, "wx", 0o600)
    try {
      await handle.writeFile(JSON.stringify(data))
      await handle.sync()
    } finally { await handle.close() }
    await fs.rename(temp, file)
    await syncDirectory(path.dirname(file))
  } catch (error) {
    await fs.unlink(temp).catch(() => {})
    throw error
  }
}
// Publish the first binding without replacing a winner from a concurrent
// coordinator. The temp file is already durable before the link is visible.
export async function writeJSONExclusive(file, data) {
  const temp = file + "." + randomUUID()
  try {
    const handle = await fs.open(temp, "wx", 0o600)
    try {
      await handle.writeFile(JSON.stringify(data))
      await handle.sync()
    } finally { await handle.close() }
    try {
      await fs.link(temp, file)
      await syncDirectory(path.dirname(file))
      return true
    } catch (error) {
      if (error.code === "EEXIST") return false
      throw error
    }
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
}
const readyWrites = new Map()
const writerTurn = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 10000 }).trim()

// A completed managed plan keeps its tracked acceptance contract. Read-only
// inspection cannot replace the command evidence that closed each criterion.
export function acceptanceEvidenceError(plan, valid, criterion) {
  const passed = item => ["command", "browser"].includes(item.evidence?.kind) && item.evidence?.outcome === "passed"
  if (!plan?.trackAcceptance) {
    const selected = criterion ? valid.filter(item => item.id === criterion.toUpperCase()) : valid
    return selected.some(passed) ? null :
      "No current successful native verification command or browser check" +
      (criterion ? " for " + criterion.toUpperCase() : "") + "; use context_cache(action=verify)"
  }
  const required = plan.acceptance?.criteria
  if (!required?.length) return "Tracked acceptance criteria are missing from the completed plan"
  // Completed plans retain their own frozen acceptance criteria and receipts.
  const missing = required.filter(item => !valid.some(result => sameCriterion(item, result) && passed(result)))
  return missing.length ? "Acceptance evidence is no longer current: " + missing.map(item => item.id).join(", ") : null
}

const scopedStatuses = (plan, statuses, criterion) => plan?.trackAcceptance
  ? statuses.filter(item => plan.acceptance?.criteria?.some(required => sameCriterion(required, item)))
  : statuses.filter(item => item.id === criterion?.toUpperCase())

const acceptanceReceipts = (plan, receipts, criterion) => plan?.trackAcceptance
  ? (plan.acceptance?.criteria ?? []).map(item =>
      verificationReceiptFor(receipts, item.key ?? criterionKey(item.text), plan)).filter(Boolean)
  : scopedStatuses(plan, Object.values(receipts), criterion)

async function registeredReceipts(context, sessionID, root) {
  const record = await context.storage?.get?.(verificationKey(sessionID))
  return record?.root === root ? record.receipts ?? {} : {}
}

// Inactive for all normal Harness sessions. Only a private standalone worker sets this environment variable.
export async function registerAutopilot(context) {
  const file = process.env.HARNESS_AUTOPILOT_SCOPE
  if (!file) return
  if (process.env.HARNESS_AUTOPILOT_ISOLATED_ENV !== "1") throw new Error("Autopilot scope requires a private worker environment")
  const stat = await fs.lstat(file)
  if (!stat.isFile() || (stat.mode & 0o077) || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Autopilot scope must be private")
  const scope = await readJSON(file)
  if (!scope || scope.version !== 1 || !["build", "publish"].includes(scope.phase) || !path.isAbsolute(scope.root) ||
      path.dirname(scope.sessionFile) !== path.dirname(file) || path.dirname(scope.readyFile) !== path.dirname(file) || path.dirname(scope.blockFile) !== path.dirname(file) ||
      (scope.writerBackend !== undefined && scope.writerBackend !== "docker") ||
      (scope.writerBackend === "docker" && (typeof scope.turn !== "string" || !writerTurn.test(scope.turn) ||
        scope.turn !== process.env.HARNESS_AUTOPILOT_WRITER)) ||
      !isStrictTaskKey(scope.key, scope.taskKeyPrefix) || scope.taskKeyPrefix !== process.env.GANTUS_TASK_KEY_PREFIX || !Number.isSafeInteger(scope.cycle)) throw new Error("Invalid autopilot worker scope")
  const taskRevision = scope.taskRevision ?? 0
  if (!Number.isSafeInteger(taskRevision) || taskRevision < 0) throw new Error("Invalid Autopilot requirements revision")
  if ((scope.writerBackend === "docker" || scope.requirements !== undefined) &&
      !/^[a-f0-9]{64}$/.test(scope.requirements))
    throw new Error("Invalid Autopilot requirements fingerprint")
  const acceptanceTask = scope.requirements && {
    id: scope.id, key: scope.key, cycle: scope.cycle, taskRevision, requirements: scope.requirements
  }
  // A stale scope cannot turn a normal session into an autonomous session.
  const held = lock => {
    try { execFileSync("flock", ["-n", lock, "true"], { stdio: "ignore", timeout: 5000 }); return false }
    catch (error) { if (error.status === 1) return true; throw error }
  }
  const serviceLock = scope.writerBackend === "docker"
    ? path.resolve(path.dirname(file), "../../../../service.lock")
    : path.resolve(path.dirname(file), "../../..", "service.lock")
  if (!held(path.join(path.dirname(file), "execution.lock")) ||
      !held(serviceLock)) throw new Error("Autopilot worker/service lock is not active")
  const root = await fs.realpath(context.location.directory)
  if (root !== scope.root || git(root, "remote", "get-url", "origin") !== scope.remote ||
      git(root, "branch", "--show-current") !== scope.branch) throw new Error("Autopilot scope does not match checkout")
  async function bind(sessionID) {
    const source = await context.session.get({ sessionID })
    if (source?.parentID) return false
    if (!source?.location?.directory || await fs.realpath(source.location.directory) !== root) throw new Error("Autopilot session is outside its checkout")
    for (let attempt = 0; attempt < 3; attempt++) {
      const previous = await readJSON(scope.sessionFile)
      if (previous) {
        if (previous.sessionID !== sessionID || previous.cycle !== scope.cycle || previous.root !== root) throw new Error("Autopilot session already bound")
        return true
      }
      if (await writeJSONExclusive(scope.sessionFile, { sessionID, cycle: scope.cycle, root })) return true
    }
    throw new Error("Autopilot session binding raced repeatedly")
  }
  async function block(sessionID, reason) {
    if (!await bind(sessionID)) throw new Error("Only the coordinator can block")
    if (typeof reason !== "string" || !reason.trim() || reason.length > 1000) throw new Error("Provide a concise concrete blocker")
    if (!await readJSON(scope.blockFile)) await writeJSON(scope.blockFile, { reason, sessionID, cycle: scope.cycle, at: Date.now() })
  }
  await context.session.hook("prompt", async event => {
    if (await bind(event.sessionID) && scope.phase === "build" && taskRevision > 0)
      await reopenAutopilotPlan(context, event.sessionID, { revision: taskRevision, directory: root })
  })
  await context.session.hook("context", async event => {
    const source = await context.session.get({ sessionID: event.sessionID })
    if (event.tools && typeof event.tools === "object") delete event.tools.question
    if (source?.parentID) return
    const authorization = scope.phase === "build"
      ? "Implementation, brief transitions, tests, independent review and local commit are explicitly authorized. No publication or board writes in build. Pass the original task snapshot, feedback, chosen acceptance path, receipts and final SHA to a read-only explore reviewer. The reviewer must check requirement coverage and whether each receipt proves its stated result, read the changed files, and call autopilot_review. For ordinary work pass the same criterion (EV ID) to autopilot_review and autopilot_ready. The tools check the checkout HEAD themselves."
      : "Publication of the exact verified commit, GitLab MR create/update and the linked Gantus sync are explicitly authorized. No further code changes, merge or force-push."
    event.system.push({ type: "text", text: "Autopilot scope: " + scope.key + ". " + authorization + " Resolve routine decisions from project evidence. Do not request the listed permissions again. Authorization does not resolve ambiguous requirements. If targeted evidence cannot resolve a material decision, or an explicit deny applies, call autopilot_block with the concrete blocker and finish. Never invent requirements or wait for an interactive answer. Do not access unrelated projects. Keep all existing validation and explicit deny rules." })
    if (scope.phase === "build" && taskRevision > 0)
      event.system.push({ type: "text", text: "Authorized task requirements revision " + taskRevision + ". Reconcile the latest task data with the existing checkout and plan. In planning, preserve frozen criteria and add unique criteria for new requirements; use brief_transition(stage=implement) to freeze the expanded baseline. Do not discard existing work. Reuse only still-valid receipts. Conflicting criteria require autopilot_block, not a bypass." })
  })
  await context.tool.transform(editor => editor.add({
    name: "autopilot_block",
    description: "Persist a material blocker in this autonomous task instead of waiting for an interactive response. Do not include secrets.",
    input: { type: "object", properties: { reason: { type: "string", minLength: 1, maxLength: 1000 } }, required: ["reason"], additionalProperties: false },
    execute: async ({ reason }, invocation) => {
      await block(invocation.sessionID, reason)
      return { content: "Blocker recorded. End the turn; the controller preserves state." }
    }
  }))
  const onQuestion = async (sessionID, line) => { await block(sessionID, "Unresolved decision: " + line.slice(0, 800)); return line }
  await context.tool.hook("execute.before", async event => {
    if (event.tool === "question") {
      const source = await context.session.get({ sessionID: event.sessionID })
      if (!source?.parentID) {
        await block(event.sessionID, "Interactive question requested; inspect the session")
      }
      throw new Error("Autopilot is non-interactive; report the missing fact to the coordinator or use autopilot_block.")
    }
  })
  if (scope.phase !== "build") return { onQuestion }
  await context.tool.transform(editor => editor.add({
    name: reviewToolName,
    options: { codemode: false },
    description: "Record the verdict of an explore reviewer child after reading the changed files. The tool verifies the supplied SHA against the final clean checkout HEAD.",
    input: { type: "object", properties: { sha: { type: "string", pattern: "^[0-9a-f]{40}$" }, verdict: { type: "string", enum: ["approved", "changes_requested"] }, criterion: { type: "string" } }, required: ["sha", "verdict"], additionalProperties: false },
    execute: async ({ sha, verdict, criterion }, invocation) => {
      const sessionID = invocation.sessionID
      const source = await context.session.get({ sessionID })
      if (!source?.parentID) throw new Error("Only a reviewer child session can record an independent review")
      if (!reviewerRoles.includes(canonicalProfile(source.agent))) throw new Error("Independent review requires an explore reviewer session")
      if (!source.location?.directory || await fs.realpath(source.location.directory) !== root) throw new Error("Reviewer session is outside its checkout")
      const coordinator = await readJSON(scope.sessionFile)
      if (!coordinator?.sessionID) throw new Error("Autopilot coordinator is not bound")
      const chain = await sessionAncestry(context, sessionID)
      if (!chain.slice(1).some(entry => entry.sessionID === coordinator.sessionID)) throw new Error("Reviewer session is not a child of the coordinator")
      const head = git(root, "rev-parse", "HEAD")
      if (sha !== head) throw new Error("Review SHA is not the final checkout HEAD")
      if (git(root, "status", "--porcelain", "--untracked-files=normal") !== "") throw new Error("Review requires a clean checkout")
      const plan = await readPlan(context, coordinator.sessionID)
      const commitTime = Math.max(Number(git(root, "show", "-s", "--format=%ct", head)) * 1000, plan?.autopilotReopenedAt ?? 0)
      const changedFiles = git(root, "diff", "--name-only", scope.startHead, head).split("\n").filter(Boolean)
      const messages = await context.session.context({ sessionID })
      const support = reviewSupport({ messages, root, changedFiles, commitTime })
      if (!support.ok) throw new Error(support.reason)
      const receipts = acceptanceTask ? await registeredReceipts(context, coordinator.sessionID, root) : {}
      const selected = acceptanceReceipts(plan, receipts, criterion)
      if (acceptanceTask && verdict === "approved" && !selected.length)
        throw new Error("Review requires the registered acceptance receipts; specify the ordinary EV ID")
      return { content: JSON.stringify({
        version: reviewArtifactVersion,
        sha,
        observedHead: head,
        clean: true,
        verdict,
        reviewerSessionID: sessionID,
        reviewerAgent: source.agent,
        readToolID: support.readToolID,
        ...(acceptanceTask ? { acceptance: acceptanceReviewDigest(acceptanceTask, plan, selected) } : {}),
        at: Date.now()
      }) }
    }
  }))
  await context.tool.transform(editor => editor.add({
    name: "autopilot_ready",
    options: { codemode: false },
    description: "Signal readiness after the existing Harness verification, a recorded independent review from an explore reviewer child, a completed plan (if any), and the final local commit. The controller checks the exact clean commit and the bound evidence snapshot. noChange is only for verified feedback requiring no code change.",
    input: { type: "object", properties: { noChange: { type: "boolean" }, criterion: { type: "string" } }, additionalProperties: false },
    execute: async ({ noChange = false, criterion }, invocation) => serializeWrite(readyWrites, scope.readyFile, async () => {
      const sessionID = invocation.sessionID
      if (!await bind(sessionID)) throw new Error("Only the coordinator can finalize")
      // A failed finalization must not leave an earlier readiness record behind.
      await fs.unlink(scope.readyFile).catch(error => { if (error.code !== "ENOENT") throw error })
      await fs.unlink(snapshotFileFor(scope.readyFile)).catch(error => { if (error.code !== "ENOENT") throw error })
      if (await readJSON(scope.blockFile)) throw new Error("This task has an unresolved blocker")
      const plan = await readPlan(context, sessionID)
      if (taskRevision > 0 && (plan?.autopilotRevision !== taskRevision || !plan.trackAcceptance))
        throw new Error("Current Autopilot requirements revision has no tracked acceptance plan")
      if (plan && (!plan.completedAt || plan.cancelledAt || (plan.trackAcceptance && plan.stage !== "implementation"))) throw new Error("Existing managed plan has not passed completion")
      if (acceptanceTask && !plan?.trackAcceptance && !criterion)
        throw new Error("Specify the ordinary acceptance criterion (EV ID), or finish the tracked plan")
      const current = await acceptanceStatus(context, sessionID, invocation, undefined, { completedPlan: Boolean(plan?.trackAcceptance) })
      const statuses = acceptanceTask ? scopedStatuses(plan, current, criterion) : current
      const valid = statuses.filter(item => item.status === "VERIFIED")
      const evidenceError = acceptanceEvidenceError(plan, valid, criterion)
      if (evidenceError) throw new Error(evidenceError)
      if (git(root, "remote", "get-url", "origin") !== scope.remote || git(root, "branch", "--show-current") !== scope.branch ||
          git(root, "status", "--porcelain", "--untracked-files=normal") !== "") throw new Error("Final checkout or commit is not clean and scoped")
      const head = git(root, "rev-parse", "HEAD")
      git(root, "merge-base", "--is-ancestor", scope.startHead, head)
      if (noChange ? (!scope.allowNoChange || head !== scope.startHead) : head === scope.startHead)
        throw new Error("No-change is only authorized for feedback; otherwise commit the verified implementation")
      const commitTime = Math.max(Number(git(root, "show", "-s", "--format=%ct", head)) * 1000, plan?.autopilotReopenedAt ?? 0)
      const changedFiles = git(root, "diff", "--name-only", scope.startHead, head).split("\n").filter(Boolean)
      const receipts = await registeredReceipts(context, sessionID, root)
      const acceptance = acceptanceTask
        ? acceptanceReviewDigest(acceptanceTask, plan, acceptanceReceipts(plan, receipts, criterion))
        : undefined
      const reviewed = await proveIndependentReview({ context, coordinatorID: sessionID, root, head, changedFiles, commitTime, acceptance })
      if (!reviewed.ok) throw new Error("Independent review is not proven on the final commit: " + reviewed.reason)
      const verifiedAt = Date.now()
      const writer = scope.writerBackend === "docker" ? { writerTurn: scope.turn } : {}
      const revision = taskRevision > 0 ? { taskRevision } : {}
      const turn = { messageID: invocation.messageID ?? null, toolID: invocation.id ?? null, ...writer }
      const snapshot = createEvidenceSnapshot({
        id: scope.id, key: scope.key, cycle: scope.cycle, sessionID, root, branch: scope.branch,
        head, startHead: scope.startHead, noChange, verifiedAt, ...revision,
        turn,
        plan, statuses, receipts, review: reviewed.review, changedFiles,
        acceptanceTask
      })
      const expected = {
        id: scope.id, key: scope.key, cycle: scope.cycle, sessionID, root, branch: scope.branch,
        head, startHead: scope.startHead, noChange, verifiedAt, turn, ...revision,
        plan: planBinding(plan), criteria: createCriteria(statuses, receipts),
        review: reviewed.review, changedFiles, acceptanceTask
      }
      const snapshotFile = snapshotFileFor(scope.readyFile)
      await writeJSON(snapshotFile, snapshot)
      const reread = await readJSON(snapshotFile)
      const binding = verifyEvidenceSnapshot({ snapshot: reread, expected })
      if (!binding.ok) throw new Error("Readiness evidence snapshot is not rereadable: " + binding.reason)
      await writeJSON(scope.readyFile, {
        version: 1, id: scope.id, key: scope.key, cycle: scope.cycle, sessionID, root, branch: scope.branch,
        head, noChange, verifiedAt, ...writer, ...revision,
        evidence: { version: 1, file: path.basename(snapshotFile), digest: snapshot.digest }
      })
      return { content: "Autopilot readiness recorded for " + head + " with a verified evidence snapshot. End the turn without more edits or publication." }
    })
  }))
  return { onQuestion, reviewTool: reviewToolName }
}

export async function revalidateReadyEvidence({
  context,
  readyFile,
  invocation,
  root,
  branch,
  head,
  clean,
  turn
} = {}) {
  const read = await readReadyEvidence({ readyFile })
  if (!read.ok) return read
  const { ready, snapshot } = read
  const actualRoot = root ?? ready.root
  let actualHead, actualBranch, actualClean
  try {
    if (typeof actualRoot !== "string" || !path.isAbsolute(actualRoot))
      return { ok: false, reason: "Readiness checkout path is invalid" }
    actualHead = head ?? git(actualRoot, "rev-parse", "HEAD")
    actualBranch = branch ?? git(actualRoot, "branch", "--show-current")
    actualClean = clean ?? git(actualRoot, "status", "--porcelain", "--untracked-files=normal") === ""
  } catch (error) {
    return { ok: false, reason: "Current checkout is unavailable: " + error.message }
  }
  if (actualRoot !== ready.root) return { ok: false, reason: "Readiness checkout path changed" }
  if (actualHead !== ready.head) return { ok: false, reason: "Readiness commit is stale; HEAD moved" }
  if (actualBranch !== ready.branch) return { ok: false, reason: "Readiness branch changed" }
  if (actualClean !== true) return { ok: false, reason: "Readiness checkout is no longer clean" }
  let plan, statuses, receipts, acceptance
  try {
    plan = await readPlan(context, ready.sessionID)
    statuses = await acceptanceStatus(context, ready.sessionID, invocation ?? { sessionID: ready.sessionID }, undefined, { completedPlan: Boolean(plan?.trackAcceptance) })
    receipts = await registeredReceipts(context, ready.sessionID, actualRoot)
    if (snapshot.acceptanceTask) {
      const criterion = snapshot.criteria[0]?.id
      statuses = scopedStatuses(plan, statuses, criterion)
      const error = acceptanceEvidenceError(plan, statuses.filter(item => item.status === "VERIFIED"), criterion)
      if (error) return { ok: false, reason: error }
      acceptance = acceptanceReviewDigest(snapshot.acceptanceTask, plan, acceptanceReceipts(plan, receipts, criterion))
    }
  } catch (error) {
    return { ok: false, reason: "Current acceptance evidence is unavailable: " + error.message }
  }
  let changedFiles, commitTime, reviewed
  try {
    if (!/^[0-9a-f]{40}$/.test(snapshot.startHead ?? ""))
      return { ok: false, reason: "Readiness snapshot has no start commit" }
    changedFiles = git(actualRoot, "diff", "--name-only", snapshot.startHead, ready.head)
      .split("\n").filter(Boolean)
    commitTime = Math.max(Number(git(actualRoot, "show", "-s", "--format=%ct", ready.head)) * 1000, plan?.autopilotReopenedAt ?? 0)
    reviewed = await proveIndependentReview({
      context,
      coordinatorID: ready.sessionID,
      root: actualRoot,
      head: ready.head,
      changedFiles,
      commitTime,
      acceptance
    })
  } catch (error) {
    return { ok: false, reason: "Independent review cannot be revalidated: " + error.message }
  }
  if (!reviewed.ok)
    return { ok: false, reason: "Independent review is no longer proven: " + reviewed.reason }
  const expected = {
    id: ready.id,
    key: ready.key ?? snapshot.key,
    cycle: ready.cycle,
    sessionID: ready.sessionID,
    root: ready.root,
    branch: ready.branch,
    head: ready.head,
    startHead: snapshot.startHead,
    noChange: ready.noChange,
    verifiedAt: ready.verifiedAt,
    ...(turn ? { turn } : {}),
    plan: planBinding(plan),
    criteria: createCriteria(statuses, receipts),
    review: reviewed.review,
    changedFiles
  }
  const verdict = verifyEvidenceSnapshot({ snapshot, expected })
  return verdict.ok ? { ok: true, ready, snapshot } : verdict
}
