import fs from "node:fs/promises"
import path from "node:path"
import { executorConfiguration, parseModelReference } from "./executor-config.mjs"
import { recordLifecycle, serialByKey } from "./lifecycle-metrics.mjs"
import { contextPolicy } from "../ai-hooks/bin/context-policy.mjs"
import { hash, utf8Prefix } from "../ai-hooks/bin/context-state.mjs"
import { planEditorAgent, readPlan } from "./plan-store.mjs"
import { inside } from "./local-state.mjs"
import { commandRunsMachineCheck, parseRunnerOutput, parseTestCommand, shellResult } from "./test-receipts.mjs"

const delegationModelDescription =
  "Effort for this delegation. Set `provider/model#variant` with an advertised variant to choose the effort for the fixed executor deployment; the provider and model stay unchanged. A variant pinned in `OPENCODE_DEFAULT_MODEL` stays fixed. On a follow-up to the same child, omit it to keep the child's current variant."
const delegationEffortDescription =
  "Choose the effort deliberately for a fresh unpinned dispatch through the model field: low for a bounded lookup, edit or check; high for competing hypotheses or a risky integration; max only for coupled invariants. A fresh unpinned child with several advertised variants must name one; omission is rejected instead of assuming low. Omit model only on a follow-up to the same child to keep its variant; a variant pinned in OPENCODE_DEFAULT_MODEL stays fixed."
const reader = "explore"
const writer = "general"
const editor = planEditorAgent
const orchestrator = "orchestrator"
const rootAgents = new Set(["build", orchestrator])
const terminalProviderStatus = new Set([401, 403, 404, 429])
const rootWriteTools = new Set(["edit", "write", "patch"])
const rootBlockedTools = new Set(["shell", "bash", "grep", "glob", "list", "webfetch", "websearch", "isolated_check"])
const rootNativeTools = new Set(["read", "execute", "subagent", "question", "skill"])
const rootControlTools = new Set([
  "plan_edit",
  "plan_ready",
  "brief_transition",
  "context_cache",
  "handoff"
])
const readerEvidenceTools = new Set(["read", "grep", "glob", "list"])
const readerMcpTools = new Set([
  "tokensave_tokensave_search",
  "tokensave_tokensave_read",
  "ragsave_rag_search"
])
const retrievalPath = /[\w./-]+\.[A-Za-z0-9]+(?::\d+)?/
const writerTerminalStates = new Set(["completed", "cancelled", "error", "failed", "interrupted"])
const readerAllowedTools = new Set([
  "read",
  "grep",
  "glob",
  "list",
  "webfetch",
  "websearch",
  "context_cache",
  "skill",
  "isolated_check",
  "tokensave_tokensave_status",
  "tokensave_tokensave_search",
  "tokensave_tokensave_read",
  "ragsave_rag_search"
])
const readerReadKeys = new Set([
  "file",
  "path",
  "mode",
  "lines",
  "start",
  "end",
  "if_digest",
  "force",
  "format",
  "graph_root",
  "graph_branch"
])
const readerSearchKeys = new Set([
  "query",
  "limit",
  "path_include",
  "path_exclude",
  "literal",
  "format",
  "ids",
  "exact_total",
  "timeout_ms",
  "graph_root",
  "graph_branch"
])
const readerRagKeys = new Set([
  "query",
  "limit",
  "path_include",
  "path_exclude",
  "only_outside_tokensave",
  "project"
])
const maxAcceptanceReadLines = 200
const codeCallPattern =
  /^(?:return\s+)?(?:await\s+)?(tools(?:\.[A-Za-z_$][\w$]*)+|search)\s*\(\s*(\{[\s\S]*\})\s*\)\s*;?$/
const patchFileDirective = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/
const patchMoveDirective = /^\*\*\* Move to: (.+)$/
const requiredCheckLine = /^REQUIRED CHECK ([A-Za-z][A-Za-z0-9_-]{0,31}) :: (.+)$/

function sameDeployment(left, right) {
  return left?.providerID === right.providerID && left?.id === right.id
}

function parseRootCode(value) {
  if (typeof value !== "string") return null
  const match = codeCallPattern.exec(value)
  if (!match) return null
  let args
  try {
    args = JSON.parse(match[2])
  } catch {
    return null
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return null
  return { path: match[1], args }
}

function patchTargets(value) {
  if (typeof value !== "string") throw new Error("Root Build patch request is malformed.")
  const lines = value.replace(/\r\n/g, "\n").split("\n")
  if (lines[0]?.trim() !== "*** Begin Patch" || lines.at(-1)?.trim() !== "*** End Patch")
    throw new Error("Root Build patch request is malformed.")
  const targets = []
  for (const line of lines.slice(1, -1)) {
    const text = line.trim()
    if (text === "*** End of File" || /^\*\*\* (?:Begin|End) Patch$/.test(text)) continue
    const file = patchFileDirective.exec(text)
    const move = patchMoveDirective.exec(text)
    if (file || move) {
      const target = (file ?? move)[1].trim()
      if (!target) throw new Error("Root Build patch request has an empty file path.")
      targets.push(target)
    } else if (/^\*\*\* .*?:/.test(text))
      throw new Error("Root Build patch request has an unknown file directive.")
  }
  if (!targets.length) throw new Error("Root Build patch request has no file path.")
  return targets
}

async function existingPath(file) {
  try {
    return await fs.realpath(file)
  } catch {
    return null
  }
}

function escapesRoot(root, target) {
  const relative = path.relative(root, path.resolve(root, target))
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
}

function escapesPattern(pattern) {
  return typeof pattern !== "string" || !pattern || path.isAbsolute(pattern) ||
    pattern.split(/[\\/]/).includes("..")
}

async function containedTarget(root, target, { allowRoot = false } = {}) {
  if (typeof target !== "string" || !target.trim()) return false
  const base = path.resolve(root)
  const resolved = path.resolve(base, target)
  if (resolved === base) return allowRoot
  if (escapesRoot(base, target)) return false
  const realBase = (await existingPath(base)) ?? base
  const real = await existingPath(resolved)
  if (real) return inside(realBase, real)
  const parent = await existingPath(path.dirname(resolved))
  return Boolean(parent) && (parent === realBase || inside(realBase, parent))
}

async function nearestIndexRoot(start) {
  let dir = path.resolve(start)
  for (;;) {
    if (await existingPath(path.join(dir, ".tokensave", "tokensave.db"))) return dir
    if (await existingPath(path.join(dir, ".ragsave", "rag.db"))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function chooseExecutor(catalog, configured, override, previous) {
  const candidate = catalog.find(model =>
    sameDeployment(model, configured) && (model.type ?? "chat") === "chat" && model.enabled !== false
  )
  if (!candidate) throw new Error("The configured executor is not available in the active chat model catalog.")
  if (candidate.capabilities?.tools !== true) throw new Error("The configured executor does not support tool calling.")
  const variants = new Set(candidate.variants?.map(variant => variant.id))
  const requested = override === undefined ? null : parseModelReference(override)
  if (override !== undefined && !sameDeployment(requested, configured))
    throw new Error("An override must use the configured executor deployment.")
  const pinned = configured.variant
  if (pinned && requested?.variant && requested.variant !== pinned)
    throw new Error("An override must use the configured executor variant.")
  if (previous && pinned && pinned !== previous.variant)
    throw new Error("A follow-up must use the same executor variant.")
  if (!requested?.variant && !pinned && !previous && variants.size > 1)
    throw new Error(
      `A fresh delegation with several advertised variants needs an explicit effort: set model to "${configured.providerID}/${configured.id}#<variant>" using one of ${[...variants].join(", ")}.`
    )
  const defaultVariant = variants.has("low") ? "low" : undefined
  const variant = requested?.variant ?? pinned ?? (previous ? previous.variant : defaultVariant)
  if (variant && !variants.has(variant))
    throw new Error("The requested executor variant is not available. Use an advertised variant or omit it.")
  return `${configured.providerID}/${configured.id}${variant ? `#${variant}` : ""}`
}

export function boundSubagentReports(messages, budget = contextPolicy.opencode.toolOutputBytes) {
  return messages.map(message => {
    const childID = message.metadata?.childID
    if (message.role !== "user" || message.metadata?.source !== "subagent" || typeof childID !== "string")
      return message
    return {
      ...message,
      content: message.content.map(part => {
        if (part.type !== "text" || Buffer.byteLength(part.text) <= budget) return part
        const marker = `\n[Report excerpt. Full evidence: child session ${childID}.]\n</background-result>`
        const excerpt = utf8Prefix(part.text, Math.max(0, budget - Buffer.byteLength(marker)))
        return { ...part, text: `${excerpt}${marker}` }
      })
    }
  })
}

export async function registerDelegation(context, env = process.env) {
  const configured = executorConfiguration(env)
  const slots = new Map()
  const closing = new Set()
  const earlyEnd = new Map()
  const jobState = new Map()
  const steering = new Map()
  const turns = new Map()
  const workDelegations = new Map()
  const pendingWrites = new Map()
  const completedWrites = new Map()
  const acceptedReaders = new Map()
  const leaseEpochs = new Map()
  const observedEpochs = new Map()
  const verification = new Map()
  const shellStarts = new Map()
  const serialWrite = serialByKey()
  let clock = 0
  const workKey = (sessionID) => `work:${sessionID}`
  const leaseKey = (sessionID) => `write:${sessionID}`
  const loadTurn = async (sessionID) => {
    if (turns.has(sessionID)) return turns.get(sessionID)
    const stored = await context.storage.get(workKey(sessionID)).catch(() => undefined)
    const turn = Number.isSafeInteger(stored?.turn) && stored.turn >= 0 ? stored.turn : 0
    if (!turns.has(sessionID)) turns.set(sessionID, turn)
    return turns.get(sessionID)
  }
  const nextTurn = async (sessionID) => {
    const turn = (await loadTurn(sessionID)) + 1
    turns.set(sessionID, turn)
    workDelegations.delete(sessionID)
    await context.storage.set(workKey(sessionID), { turn }).catch(() => {})
    if (turns.size > 128) turns.delete(turns.keys().next().value)
  }
  const readWriteLease = async (sessionID) => {
    const lease = await context.storage.get(leaseKey(sessionID)).catch(() => undefined)
    if (!lease || typeof lease !== "object" || lease.version !== 1 || lease.root !== sessionID) return undefined
    if (lease.mode !== "root" && lease.mode !== "writer") return undefined
    return lease
  }
  const saveWriteLease = async (lease) => {
    await context.storage.set(leaseKey(lease.root), lease)
  }
  const writerMayRun = (lease) => lease?.mode === "writer" && lease.released !== true
  const canRootWrite = (session) => !configured.error && sameDeployment(session.model, configured.model)
  const canDelegateWriter = (session) =>
    !configured.error &&
    (rootAgents.has(session.agent) || canRootWrite(session))
  const assertWriterClear = async (sessionID) => {
    const pendingCheck = [...(verification.get(sessionID)?.checks.values() ?? [])].find(
      check => check.state !== "passed" && check.childID
    )
    if (pendingCheck)
      throw new Error("A delegated source writer owns this work unit; root Build cannot write until a new work unit.")
    const lease = await readWriteLease(sessionID)
    if (!lease || lease.mode !== "writer") return
    const turn = await loadTurn(sessionID)
    if (writerMayRun(lease) || lease.turn === turn)
      throw new Error("A delegated source writer owns this work unit; root Build cannot write until a new work unit.")
  }
  const reserveRootWrite = async (sessionID, planID) => {
    await assertWriterClear(sessionID)
    const lease = await readWriteLease(sessionID)
    const turn = await loadTurn(sessionID)
    if (lease?.mode === "root" && lease.turn === turn && lease.planID === planID) return
    await saveWriteLease({
      version: 1,
      root: sessionID,
      mode: "root",
      turn,
      planID: planID ?? null,
      writer: null,
      updatedAt: Date.now()
    })
  }
  const reserveWriter = async (sessionID, { launchID, childID, planID, generation, allowNextWriter }) => {
    const lease = await readWriteLease(sessionID)
    const turn = await loadTurn(sessionID)
    if (!lease) {
      await saveWriteLease({
        version: 1,
        root: sessionID,
        mode: "writer",
        turn,
        planID: planID ?? null,
        writer: {
          launchID,
          childID: childID ?? null,
          generation: generation ?? 0,
          startedAt: Date.now(),
          reused: Boolean(childID),
          epoch: 0
        },
        updatedAt: Date.now()
      })
      return
    }
    if (lease.mode === "root") {
      if (lease.turn === turn || pendingWrites.get(sessionID)?.size)
        throw new Error("Root Build wrote in this work unit or its write is still in flight; a source writer must wait.")
    } else if (lease.released && (lease.turn !== turn || (allowNextWriter && lease.writer?.childID !== childID))) {
      await saveWriteLease({
        version: 1,
        root: sessionID,
        mode: "writer",
        turn,
        planID: planID ?? lease.planID ?? null,
        writer: {
          launchID,
          childID: childID ?? null,
          generation: generation ?? 0,
          startedAt: Date.now(),
          reused: Boolean(childID),
          epoch: 0
        },
        updatedAt: Date.now()
      })
      return
    } else if (!childID || lease.writer?.childID !== childID)
      throw new Error("A source writer already ran or may still run in this work unit; start a new work unit before delegating another write.")
    const next = {
      ...lease,
      mode: "writer",
      turn,
      planID: planID ?? lease.planID ?? null,
      writer: {
        launchID,
        childID: childID ?? null,
        generation: generation ?? 0,
        startedAt: Date.now(),
        reused: true,
        epoch: (lease.writer?.epoch ?? 0) + 1
      },
      released: false,
      releasedAt: undefined,
      updatedAt: Date.now()
    }
    await saveWriteLease(next)
    if (next.writer.childID) {
      leaseEpochs.set(next.writer.childID, { epoch: next.writer.epoch, startedAt: next.writer.startedAt })
      observedEpochs.delete(next.writer.childID)
    }
  }
  const bindWriter = async (sessionID, launchID, childID) => {
    const lease = await readWriteLease(sessionID)
    if (lease?.mode !== "writer" || lease.writer?.launchID !== launchID) return
    lease.writer = { ...lease.writer, childID }
    lease.updatedAt = Date.now()
    await saveWriteLease(lease)
    leaseEpochs.set(childID, { epoch: lease.writer.epoch ?? 0, startedAt: lease.writer.startedAt ?? 0 })
    observedEpochs.set(childID, lease.writer.epoch ?? 0)
  }
  const releaseWriter = async (sessionID, childID, created) => {
    const lease = await readWriteLease(sessionID)
    if (!writerMayRun(lease) || lease.writer?.childID !== childID) return
    if (!Number.isFinite(created) || !Number.isFinite(lease.writer.generation)) return
    if (created <= lease.writer.generation || created <= (lease.writer.startedAt ?? -Infinity)) return
    if (lease.writer.reused === true && observedEpochs.get(childID) !== (lease.writer.epoch ?? 0)) return
    lease.released = true
    lease.releasedAt = created
    lease.updatedAt = Date.now()
    await saveWriteLease(lease)
  }
  const acceptReader = async (parentID, childID) => {
    const child = await context.session.get({ sessionID: childID }).catch(() => undefined)
    if (child?.parentID !== parentID || child.agent !== reader) return
    let planID = null
    try {
      planID = (await readPlan(context, parentID))?.id ?? null
    } catch {
      planID = undefined
    }
    acceptedReaders.set(childID, { parentID, turn: await loadTurn(parentID), planID })
    if (acceptedReaders.size > 128) acceptedReaders.delete(acceptedReaders.keys().next().value)
  }
  const resultText = (result) => {
    if (!result) return ""
    const parts = Array.isArray(result.content) ? result.content : []
    const text = parts
      .filter((part) => part?.type === "text")
      .map((part) => part.text)
      .join("\n")
    return text || (typeof result.output === "string" ? result.output : "")
  }
  const readerRetrieval = (event) => {
    if (readerEvidenceTools.has(event.tool)) return true
    if (!readerMcpTools.has(event.tool) || event.result?.isError) return false
    const text = resultText(event.result)
    if (!text.trim()) return false
    if (event.tool === "tokensave_tokensave_read") return true
    return retrievalPath.test(text)
  }
  const recordReaderEvidence = async (event) => {
    if (!readerRetrieval(event) || event.status !== "completed") return
    const child = await context.session.get({ sessionID: event.sessionID }).catch(() => undefined)
    if (!child?.parentID || child.agent !== reader) return
    const accepted = acceptedReaders.get(child.id)
    if (accepted?.parentID !== child.parentID) return
    await serialWrite(child.parentID, async () => {
      if (accepted.turn !== await loadTurn(child.parentID)) return
      if (writerMayRun(await readWriteLease(child.parentID))) return
      const current = workDelegations.get(child.parentID)
      workDelegations.set(child.parentID, {
        turn: accepted.turn,
        planID: accepted.planID,
        wrote: current?.turn === accepted.turn && current.wrote === true
      })
      if (workDelegations.size > 128) workDelegations.delete(workDelegations.keys().next().value)
    })
  }
  const recordCompletedRootWrite = async (event) => {
    if (!rootWriteTools.has(event.tool)) return
    const pending = pendingWrites.get(event.sessionID)
    const entry = pending?.get(event.id)
    if (!entry) return
    pending.delete(event.id)
    if (!pending.size) pendingWrites.delete(event.sessionID)
    if (event.status !== "completed") return
    const session = await context.session.get({ sessionID: event.sessionID }).catch(() => undefined)
    if (!session || session.parentID || session.agent !== "build") return
    completedWrites.set(event.sessionID, {
      turn: entry.turn,
      id: event.id,
      targets: entry.targets,
      at: ++clock
    })
    if (completedWrites.size > 128) completedWrites.delete(completedWrites.keys().next().value)
  }
  const rootPlan = (sessionID, action) =>
    readPlan(context, sessionID).catch(error => {
      throw new Error(`Root Build cannot ${action}: the managed plan cannot be verified (${error.message}).`)
    })
  const currentDelegation = async (session, action) => {
    const marker = workDelegations.get(session.id)
    if (!marker || marker.turn !== await loadTurn(session.id))
      throw new Error(`Root Build cannot ${action} without a successful work delegation in the current turn. Delegate the work.`)
    const plan = await rootPlan(session.id, action)
    if (plan && marker.planID !== plan.id)
      throw new Error(`Root Build cannot ${action}: the delegation belongs to another task plan. Delegate the work again.`)
    return plan
  }
  const assertRootWrite = async (session) => {
    if (session.agent === orchestrator)
      throw new Error("Orchestrator cannot write source; delegate the change to a general child.")
    if (configured.error)
      throw new Error(`Root Build cannot write: ${configured.error} Delegate the work.`)
    if (!sameDeployment(session.model, configured.model))
      throw new Error("Root Build cannot write: its model is not the configured executor deployment. Delegate the work.")
    const plan = await rootPlan(session.id, "write")
    const brief = await context.storage.get(`brief:${session.id}`)
    if (brief?.pending || brief?.submitted)
      throw new Error("Root Build cannot write during a brief transfer.")
    if (!plan?.completedAt && (brief?.stage === "planning" || plan?.stage === "planning"))
      throw new Error("Planning phase keeps production files read-only until implementation is authorized.")
    return plan
  }
  const assertRootRead = async (session) => currentDelegation(session, "read")
  const fileIdentity = async (file) => {
    try {
      const stat = await fs.stat(file)
      return `${stat.dev}:${stat.ino}`
    } catch {
      return null
    }
  }
  const planTarget = async (target, plan, base) => {
    const resolved = path.resolve(base, target)
    const real = await existingPath(resolved)
    const plansDir = path.join(path.resolve(base), ".opencode", "plans")
    const realPlans = await existingPath(plansDir)
    const within = (root, file) =>
      typeof root === "string" && Boolean(file) && (file === root || inside(root, file))
    if (within(plansDir, resolved) || within(plansDir, real) || within(realPlans, real)) return true
    const planFile = plan ? path.resolve(plan.file) : null
    const realPlan = planFile ? await existingPath(planFile) : null
    if (planFile && (resolved === planFile || real === planFile || resolved === realPlan || real === realPlan))
      return true
    const identity = await fileIdentity(resolved)
    if (!identity) return false
    const candidates = new Set(planFile ? [planFile] : [])
    try {
      for (const name of await fs.readdir(plansDir)) candidates.add(path.join(plansDir, name))
    } catch {}
    for (const candidate of candidates)
      if ((await fileIdentity(candidate)) === identity) return true
    return false
  }
  const guardRootCode = async (session, input) => {
    const parsed = parseRootCode(input?.code)
    if (!parsed)
      throw new Error("Root Build Code Mode permits only one exact literal control-tool call. Delegate general code and use the documented control syntax.")
    const { path: toolPath, args } = parsed
    const keys = Object.keys(args)
    if (toolPath === "search" || toolPath === "tools.search") {
      if (keys.some((key) => key !== "query" && key !== "limit") ||
          typeof args.query !== "string" || !args.query.trim() ||
          (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1)))
        throw new Error("Root Build search permits only a literal query and optional positive limit.")
      return
    }
    if (toolPath === "tools.context_cache") {
      if (keys.length !== 1 || args.action !== "complete")
        throw new Error("Root Build context_cache permits only action=complete.")
      return
    }
    if (toolPath === "tools.plan_ready" || toolPath === "tools.brief_transition") return
    if (toolPath === "tools.tokensave.tokensave_read") {
      await assertRootRead(session)
      if (keys.length !== 3 || keys.some((key) => key !== "file" && key !== "mode" && key !== "lines") ||
          typeof args.file !== "string" || !args.file.trim() ||
          args.mode !== "lines" || typeof args.lines !== "string")
        throw new Error("Root Build acceptance read must use a literal file, mode=lines and an explicit line range.")
      const range = /^(\d+)(?:-(\d+))?$/.exec(args.lines)
      const first = range ? Number(range[1]) : 0
      const last = range?.[2] ? Number(range[2]) : first
      if (!range || first < 1 || last < first || last - first + 1 > maxAcceptanceReadLines)
        throw new Error("Root Build acceptance read must use a bounded positive line range.")
      return
    }
    throw new Error(`Root Build Code Mode cannot call ${toolPath}; delegate the work.`)
  }
  const planFileTarget = async (target, plan, base) => {
    if (!plan) return false
    const resolved = path.resolve(base, target)
    const real = await existingPath(resolved)
    const planFile = path.resolve(plan.file)
    const realPlan = await existingPath(planFile)
    if (resolved === planFile || real === planFile || resolved === realPlan || real === realPlan)
      return true
    const identity = await fileIdentity(resolved)
    return Boolean(identity) && identity === (await fileIdentity(planFile))
  }
  const guardRootRead = async (session, event) => {
    const input = event.input
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("Root Build read request is malformed. Delegate routine discovery.")
    if (Object.keys(input).some((key) => !["path", "offset", "limit"].includes(key)))
      throw new Error("Root Build read accepts only path, offset and limit from the active read schema.")
    if (typeof input.path !== "string" || !input.path.trim())
      throw new Error("Root Build read needs one concrete file path. Delegate routine discovery.")
    const base = session.location?.directory ?? context.location.directory
    const resolved = path.resolve(base, input.path)
    const real = await existingPath(resolved)
    if (!inside(path.resolve(base), resolved) || (real && !inside(path.resolve(await existingPath(base) ?? base), real)))
      throw new Error("Root Build read must stay inside the project; delegate external inspection.")
    const targetStat = await fs.stat(resolved).catch(() => null)
    if (!targetStat?.isFile())
      throw new Error("Root Build cannot read a directory or a missing path; delegate routine discovery.")
    const plan = await readPlan(context, session.id).catch(() => null)
    if (await planFileTarget(input.path, plan, base)) return
    await assertRootRead(session)
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > maxAcceptanceReadLines)
      throw new Error("Root Build read must declare a bounded line limit; delegate broad reading.")
    if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 1))
      throw new Error("Root Build read must use a positive 1-based line offset.")
  }
  const guardReader = async (session, event) => {
    if (!readerAllowedTools.has(event.tool))
      throw new Error(`A read-only ${reader} child cannot call ${event.tool}; ask the writer instead.`)
    const input = event.input
    if (!input || typeof input !== "object" || Array.isArray(input)) return
    const base = session.location?.directory ?? context.location.directory
    const refuse = (action) => {
      throw new Error(`A read-only ${reader} child cannot ${action} outside its project root; ask the writer instead.`)
    }
    if ("graph_root" in input || "graph_branch" in input || "project" in input)
      refuse("select another project root or branch")
    if (readerMcpTools.has(event.tool) || event.tool === "tokensave_tokensave_status") {
      const bound = (await nearestIndexRoot(base)) ?? base
      const realBase = await existingPath(base)
      const realBound = await existingPath(bound)
      if (!realBase || !realBound || realBase !== realBound)
        throw new Error(
          `A read-only ${reader} child cannot use the indexed project from another workspace location; ` +
          "the MCP server is rooted at the nearest index above this session, not at this session directory. " +
          "Use local project tools in this workspace instead."
        )
    }
    if (event.tool === "read") {
      if (!(await containedTarget(base, input.path))) refuse("read a path")
      return
    }
    if (event.tool === "list") {
      if (input.path !== undefined && !(await containedTarget(base, input.path, { allowRoot: true })))
        refuse("list a path")
      return
    }
    if (event.tool === "grep") {
      if (input.path !== undefined && !(await containedTarget(base, input.path, { allowRoot: true })))
        refuse("search a path")
      if (input.include !== undefined && escapesPattern(input.include)) refuse("search an include pattern")
      return
    }
    if (event.tool === "glob") {
      if (input.path !== undefined && !(await containedTarget(base, input.path, { allowRoot: true })))
        refuse("search a path")
      if (escapesPattern(input.pattern)) refuse("search a pattern")
      return
    }
    if (event.tool === "tokensave_tokensave_read") {
      if (Object.keys(input).some((key) => !readerReadKeys.has(key)))
        refuse("pass an unsupported read argument")
      const targets = []
      for (const key of ["file", "path"]) {
        if (!(key in input)) continue
        if (typeof input[key] !== "string" || !input[key].trim()) refuse(`read an invalid ${key}`)
        if (!(await containedTarget(base, input[key]))) refuse(`read ${key} outside`)
        targets.push(path.resolve(base, input[key]))
      }
      if (!targets.length) refuse("read without a file or path")
      if (targets.length === 2 && targets[0] !== targets[1]) refuse("read conflicting file and path")
      const usesLines = "lines" in input
      const usesRange = "start" in input || "end" in input
      if (usesLines && usesRange) refuse("mix lines with start or end")
      if (usesRange && !("start" in input)) refuse("read end without start")
      if (usesLines && (typeof input.lines !== "string" || !/^\d+(-\d+)?$/.test(input.lines)))
        refuse("read an invalid lines range")
      for (const key of ["start", "end"])
        if (key in input && (!Number.isSafeInteger(input[key]) || input[key] < 1))
          refuse(`read an invalid ${key} range`)
      if (Number.isSafeInteger(input.start) && Number.isSafeInteger(input.end) && input.start > input.end)
        refuse("read a reversed start and end range")
      return
    }
    if (event.tool === "tokensave_tokensave_search" || event.tool === "ragsave_rag_search") {
      const allowed = event.tool === "ragsave_rag_search" ? readerRagKeys : readerSearchKeys
      if (Object.keys(input).some((key) => !allowed.has(key)))
        refuse("pass an unsupported search argument")
      for (const key of ["path_include", "path_exclude"]) {
        const scopes = input[key]
        if (scopes === undefined) continue
        if (!Array.isArray(scopes)) refuse(`search an invalid ${key}`)
        for (const scope of scopes) {
          if (typeof scope !== "string" || !scope.trim()) refuse(`search an invalid ${key}`)
          if (!(await containedTarget(base, scope, { allowRoot: true }))) refuse(`search ${key} outside`)
        }
      }
    }
  }
  const guardChildWrite = async (session, event, tool) => {
    const plan = await readPlan(context, session.parentID).catch(() => null)
    if (!plan) return
    const base = session.location?.directory ?? context.location.directory
    const targets = tool === "patch" ? patchTargets(event.input?.patchText) : [event.input?.path]
    for (const target of targets) {
      if (typeof target !== "string" || !target.trim()) continue
      if (await planTarget(target, plan, base))
        throw new Error("Only the bound plan editor writes the managed plan; use its plan_edit slot.")
    }
  }
  const guardRoot = async (event) => {
    if (typeof event?.tool !== "string") return
    const tool = event.tool === "apply_patch" ? "patch" : event.tool
    const session = await context.session.get({ sessionID: event.sessionID }).catch(() => undefined)
    if (!session)
      throw new Error("Root Build tool access cannot be verified. Delegate the work.")
    if (session.parentID) {
      if (session.agent === reader) await guardReader(session, event)
      if (rootWriteTools.has(tool)) await guardChildWrite(session, event, tool)
      return
    }
    if (!rootAgents.has(session.agent)) return
    if (tool === "subagent") return
    if (session.agent === "build" && canRootWrite(session) && ["read", "grep", "glob"].includes(tool)) return
    if (tool === "websearch" || tool === "webfetch")
      throw new Error(
        `Root Build cannot call ${tool}; delegate this web research to an ${reader} child with subagent in this turn, then continue from its report.`
      )
    if (rootBlockedTools.has(tool))
      throw new Error(`Root Build cannot call ${tool}; delegate routine discovery, checks and review to a child.`)
    if (tool === "execute") {
      await guardRootCode(session, event.input)
      return
    }
    if (tool === "read") {
      await guardRootRead(session, event)
      return
    }
    if (!rootWriteTools.has(tool)) {
      if (rootNativeTools.has(tool) || rootControlTools.has(tool)) return
      throw new Error(`Root Build cannot call ${event.tool}; delegate the work.`)
    }
    if (session.agent === orchestrator)
      throw new Error("Orchestrator cannot write source; delegate the change to a general child.")
    await serialWrite(session.id, async () => {
      await assertWriterClear(session.id)
      const plan = await assertRootWrite(session)
      const base = session.location?.directory ?? context.location.directory
      const targets = tool === "patch" ? patchTargets(event.input?.patchText) : [event.input?.path]
      for (const target of targets) {
        if (typeof target !== "string" || !target.trim())
          throw new Error("Root Build write request is malformed. Delegate ordinary source edits.")
        if (await planTarget(target, plan, base))
          throw new Error("Root Build cannot write the managed plan directly; use the plan_edit editor slot.")
      }
      await reserveRootWrite(session.id, plan?.id ?? null)
      const turn = await loadTurn(session.id)
      if (typeof event.id === "string") {
        const pending = pendingWrites.get(session.id) ?? new Map()
        for (const [id, entry] of pending) if (entry.turn !== turn) pending.delete(id)
        pending.set(event.id, { turn, targets, since: clock })
        pendingWrites.set(session.id, pending)
      }
      const marker = workDelegations.get(session.id)
      if (marker) marker.wrote = true
    })
  }
  const authorizeCheck = async (rootID, childID) => {
    const session = await context.session.get({ sessionID: rootID }).catch(() => undefined)
    if (!session || !canRootWrite(session))
      throw new Error("An isolated check needs the exact default Build deployment.")
    const accepted = acceptedReaders.get(childID)
    if (!accepted || accepted.parentID !== rootID)
      throw new Error("An isolated check needs an accepted read-only child.")
    await serialWrite(rootID, async () => {
      const turn = await loadTurn(rootID)
      if (accepted.turn !== turn)
        throw new Error("An isolated check needs the current work unit of its read-only child.")
      if (writerMayRun(await readWriteLease(rootID)))
        throw new Error("A delegated source writer may still run; the isolated check is unavailable.")
      const pending = pendingWrites.get(rootID)
      if ([...(pending?.values() ?? [])].some((entry) => entry.turn === turn))
        throw new Error("A root source edit is still in flight; the snapshot cannot be trusted yet.")
      const completed = completedWrites.get(rootID)
      if (!completed || completed.turn !== turn)
        throw new Error("An isolated check needs a completed root source edit in this work unit.")
      const marker = workDelegations.get(rootID)
      if (!marker || marker.turn !== turn || marker.wrote !== true)
        throw new Error("An isolated check needs a root source edit after the read-only delegation.")
    })
  }
  const hasBackground = (sessionID) => [...slots.values()].some(slot => slot.parentID === sessionID)
  const runWithoutBackground = async (sessionID, run) => {
    if (hasBackground(sessionID))
      throw new Error("Wait for and reconcile the outstanding subagent reports.")
    if (closing.has(sessionID)) throw new Error("A task transition is already in progress.")
    closing.add(sessionID)
    try {
      return await run()
    } finally {
      closing.delete(sessionID)
    }
  }
  const requiredCheckState = (rootID) => {
    let state = verification.get(rootID)
    if (!state) {
      state = { checks: new Map() }
      verification.set(rootID, state)
      if (verification.size > 64) verification.delete(verification.keys().next().value)
    }
    return state
  }
  const requiredCheckDeclaration = (parent, input) => {
    if (!parent || parent.parentID || !rootAgents.has(parent.agent)) return null
    const first =
      typeof input?.prompt === "string"
        ? input.prompt.replace(/\r\n/g, "\n").split("\n")[0].trim()
        : ""
    if (!/^REQUIRED CHECK\b/.test(first)) return null
    if (input.agent !== writer)
      throw new Error("A REQUIRED CHECK must be delegated to the general writer.")
    const match = requiredCheckLine.exec(first)
    if (!match)
      throw new Error("REQUIRED CHECK needs the first line `REQUIRED CHECK <id> :: <command>`.")
    const command = match[2].trim()
    const spec = parseTestCommand(command, context.location.directory)
    if (!spec)
      throw new Error("REQUIRED CHECK needs one exact `node --test --test-name-pattern` command inside the project.")
    const existing = verification.get(parent.id)?.checks.get(match[1])
    if (existing && (existing.spec.file !== spec.file || existing.spec.testName !== spec.testName))
      throw new Error(`REQUIRED CHECK ${match[1]} already names a different command in this user batch.`)
    return { id: match[1], command, spec }
  }
  const registerRequiredCheck = async (rootID, declared, { childID, launchID }) => {
    const state = requiredCheckState(rootID)
    const existing = state.checks.get(declared.id)
    state.checks.set(declared.id, {
      id: declared.id,
      command: declared.command,
      spec: declared.spec,
      childID: childID ?? existing?.childID ?? null,
      launchID,
      attempt: (existing?.attempt ?? 0) + 1,
      state: "pending",
      seq: (existing?.seq ?? 0) + 1,
      notedSeq: existing?.notedSeq ?? 0
    })
  }
  const bindRequiredCheck = async (rootID, launchID, childID) => {
    const state = verification.get(rootID)
    if (!state) return
    for (const check of state.checks.values())
      if (check.launchID === launchID) check.childID = childID
  }
  const shellStartKey = (event) => `${event.sessionID}\0${event.id}`
  const observeShellStart = async (event) => {
    if (typeof event.id !== "string") return
    const child = await context.session.get({ sessionID: event.sessionID }).catch(() => undefined)
    if (!child?.parentID) return
    const state = verification.get(child.parentID)
    if (!state) return
    const starts = []
    for (const check of state.checks.values()) {
      if (check.childID !== child.id || check.state === "passed") continue
      if (!commandRunsMachineCheck(event.input?.command, check.spec, context.location.directory)) continue
      starts.push({
        id: check.id,
        parentID: child.parentID,
        childID: child.id,
        seq: check.seq,
        command: event.input.command
      })
    }
    if (!starts.length) return
    shellStarts.set(shellStartKey(event), starts)
    if (shellStarts.size > 256) shellStarts.delete(shellStarts.keys().next().value)
  }
  const observeRequiredCheck = async (event) => {
    if (event.tool !== "shell") return
    const key = shellStartKey(event)
    const starts = shellStarts.get(key)
    if (!starts) return
    shellStarts.delete(key)
    const child = await context.session.get({ sessionID: event.sessionID }).catch(() => undefined)
    if (!child?.parentID) return
    const state = verification.get(child.parentID)
    if (!state) return
    const { exitCode, text } = shellResult(event.result)
    for (const start of starts) {
      const check = state.checks.get(start.id)
      if (
        !check ||
        check.childID !== start.childID ||
        check.seq !== start.seq ||
        check.state === "passed"
      )
        continue
      if (event.input?.command !== start.command) continue
      if (!commandRunsMachineCheck(event.input?.command, check.spec, context.location.directory)) continue
      const parsed = parseRunnerOutput(text, check.spec.testName)
      if (!parsed.recognized) continue
      const observed = parsed.ok && (exitCode === undefined || exitCode === 0) ? "passed" : "failed"
      if (check.state === observed) continue
      check.state = observed
      check.seq += 1
    }
  }
  const verificationBlocker = async ({ sessionID, source, injected = false, synthetic }) => {
    if (injected || !sessionID || source?.parentID || !rootAgents.has(source?.agent)) return false
    const state = verification.get(sessionID)
    if (!state || hasBackground(sessionID)) return false
    const pending = [...state.checks.values()].find(
      check => check.state !== "passed" && check.seq > check.notedSeq
    )
    if (!pending) return false
    pending.notedSeq = pending.seq
    const status = pending.state === "failed" ? "failed its exact check" : "has no result yet"
    await synthetic({
      sessionID,
      text: `Harness required check ${pending.id} ${status}. Run \`${pending.command}\` in the delegated child and report its exact result; this verification is required before the task can be accepted. Do not substitute an unrelated turn, child or test.`
    })
    return true
  }

  const markEnded = (childID) => {
    earlyEnd.set(childID, ++clock)
    if (earlyEnd.size > 128) earlyEnd.delete(earlyEnd.keys().next().value)
  }
  const observeJob = (info) => {
    if (info?.kind !== "subagent" || typeof info.childSessionID !== "string") return
    const started = info.time?.started
    if (typeof started !== "number") return
    const starts = jobState.get(info.childSessionID) ?? []
    if (info.status === "running" && starts.at(-1) !== started) starts.push(started)
    if (starts.length > 32) starts.shift()
    jobState.set(info.childSessionID, starts)
    if (jobState.size > 128) jobState.delete(jobState.keys().next().value)
    const epoch = leaseEpochs.get(info.childSessionID)
    if (info.status === "running" && epoch && started >= epoch.startedAt)
      observedEpochs.set(info.childSessionID, epoch.epoch)
  }
  const consumeStart = (childID) => {
    const starts = jobState.get(childID)
    if (!starts?.length) return 0
    starts.shift()
    if (!starts.length) jobState.delete(childID)
    return starts.length
  }
  const observeReport = async (parentID, payload, created) => {
    const childID = payload?.metadata?.childID
    if (payload?.metadata?.source !== "subagent" || typeof childID !== "string") return
    if (/^<background-result [^\n]* state="running"/.test(payload.text)) return
    let releasing = writerTerminalStates.has(payload?.metadata?.state) && Number.isFinite(created)
    let starting = false
    for (const [key, slot] of slots) {
      if (slot.parentID !== parentID) continue
      if (slot.childID === childID) {
        const inFlight = [...steering.values()].filter(entry => entry.slot === slot)
        if (inFlight.length) {
          releasing = false
          for (const entry of inFlight)
            if (typeof created !== "number" || created >= (entry.previous ?? -Infinity)) entry.deferred = true
          continue
        }
        if (typeof created === "number" && slot.steeredAt !== undefined && created < slot.steeredAt) {
          releasing = false
          continue
        }
        if (consumeStart(childID) > 0) {
          releasing = false
          continue
        }
        slots.delete(key)
      } else if (!slot.childID) starting = true
    }
    if (releasing)
      await serialWrite(parentID, () => releaseWriter(parentID, childID, created)).catch(() => {})
    if (starting) markEnded(childID)
  }
  const finishTurn = (sessionID, type) => {
    const terminal =
      type === "session.execution.failed" || type === "session.execution.interrupted"
    if (terminal) workDelegations.delete(sessionID)
    for (const key of shellStarts.keys())
      if (key.startsWith(`${sessionID}\0`)) shellStarts.delete(key)
    for (const [key, slot] of slots) {
      if (!slot.childID && slot.parentID === sessionID) slots.delete(key)
      else if (terminal && slot.childID === sessionID) {
        slots.delete(key)
        jobState.delete(slot.childID)
      }
    }
    if (terminal) markEnded(sessionID)
  }
  const journal = (entry) => {
    void recordLifecycle(entry, { directory: context.location.directory })
  }
  const keyFor = (event) => `${event.sessionID}\0${event.messageID}\0${event.id}`
  const editorSlot = (sessionID) =>
    [...slots.values()].find(
      slot => slot.agent === editor && slot.childID === sessionID
    )

  const resolveSubagent = async (parentID, input) => {
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("Supply subagent arguments as an object.")
    const hasAgent = Object.hasOwn(input, "agent")
    if (!Object.hasOwn(input, "sessionID") && !hasAgent)
      throw new Error("Specify an exact agent ID to start a child, or supply its sessionID to continue.")

    let child
    if (Object.hasOwn(input, "sessionID")) {
      const { sessionID } = input
      if (typeof sessionID !== "string" || !sessionID.trim() || sessionID !== sessionID.trim())
        throw new Error("Use the sessionID returned by subagent, or omit it to start a child.")
      try {
        child = await context.session.get({ sessionID })
      } catch (error) {
        if (error?._tag !== "Session.NotFoundError") throw error
      }
      if (!child)
        throw new Error("Child session not found. Use a current sessionID returned by subagent.")
      if (child.parentID !== parentID)
        throw new Error("Use a direct child of the current session.")
      if (child.id !== sessionID || !child.agent || !child.model?.providerID || !child.model?.id)
        throw new Error("This child's role or model cannot be verified. Start a new child.")
    }

    if (hasAgent && (typeof input.agent !== "string" || !input.agent.trim()))
      throw new Error("Specify an exact agent ID, or omit agent when continuing a child.")
    if (child && hasAgent && input.agent !== child.agent)
      throw new Error("A follow-up must use the same agent role. Use its exact agent ID or omit agent.")
    const agent = child ? child.agent : input.agent
    const { data } = await context.agent.list()
    if (!data.some(entry => entry.id === agent && entry.mode !== "primary"))
      throw new Error(child
        ? "This child's role cannot be verified. Start a new child."
        : "Specify an exact ID of a configured subagent.")
    const description = child && !hasAgent && !Object.hasOwn(input, "description")
      ? "Continue existing child"
      : input.description
    return { input: { ...input, agent, description }, child }
  }

  const launchSubagent = async (event, { input, child }) => {
    const parent = await context.session.get({ sessionID: event.sessionID })
    if (!parent) throw new Error("The parent session is unavailable.")
    if (configured.error) throw new Error(configured.error)
    if (child && !sameDeployment(child.model, configured.model))
      throw new Error("The executor deployment changed. Start a fresh child to keep the previous history on its original deployment.")
    const declared = requiredCheckDeclaration(parent, input)
    if (input.agent === writer && !parent.parentID && rootAgents.has(parent.agent)) {
      const pending = [...(verification.get(event.sessionID)?.checks.values() ?? [])].find(
        check => check.state !== "passed" && check.childID
      )
      if (pending && input.sessionID !== pending.childID) {
        const owner = await context.session.get({ sessionID: pending.childID }).catch(() => undefined)
        if (owner)
          throw new Error(`Required check ${pending.id} is owned by child ${pending.childID}; continue that child with the exact command or start a new session.`)
      }
    }
    const { data } = await context.model.list({ location: { directory: context.location.directory } })
    const model = chooseExecutor(data, configured.model, input.model, child?.model)

    const editorPlan =
      input.agent === editor ? await readPlan(context, event.sessionID) : null
    if (input.agent === editor) {
      if (!editorPlan || editorPlan.ownership !== "managed" || editorPlan.completedAt)
        throw new Error("A plan editor needs an active managed plan bound to its parent.")
    }
    const editorRevision = editorPlan
      ? hash(await fs.readFile(editorPlan.file, "utf8"))
      : undefined

    const brief = await context.storage.get(`brief:${event.sessionID}`)
    if (brief?.pending || brief?.submitted)
      throw new Error("Wait for the brief transfer before delegating.")
    if (closing.has(event.sessionID)) throw new Error("Wait for the current task transition before delegating.")
    const invocation = keyFor(event)
    const active = input.sessionID
      ? [...slots.entries()].find(
          ([, slot]) =>
            slot.parentID === event.sessionID &&
            (slot.targetID === input.sessionID || slot.childID === input.sessionID)
        )
      : undefined
    if (active && [...steering.values()].some(entry => entry.slot === active[1]))
      throw new Error("Wait for the current report before sending a follow-up.")
    if (input.agent === editor && [...slots.values()].some(slot => slot.agent === editor && slot.planID === editorPlan.id && slot !== active?.[1]))
      throw new Error("A plan editor is already active for this plan.")
    if (input.agent === writer && [...slots.values()].some(slot => slot.agent === writer && slot !== active?.[1]))
      throw new Error("A writer is already active. Wait for its report before delegating another write.")
    const steeredAt = input.sessionID ? Date.now() : undefined
    if (input.agent === writer) {
      if (workDelegations.get(event.sessionID)?.wrote)
        throw new Error("Root Build already wrote in this turn; start a new work unit before delegating implementation.")
      if (canDelegateWriter(parent)) {
        const leasePlan = await readPlan(context, event.sessionID).catch(() => null)
        await reserveWriter(event.sessionID, {
          launchID: invocation,
          childID: input.sessionID,
          planID: leasePlan?.id ?? null,
          generation: steeredAt,
          allowNextWriter: parent.agent === "build" && !canRootWrite(parent)
        })
      }
      workDelegations.delete(event.sessionID)
    }
    if (active) {
      steering.set(invocation, { key: active[0], slot: active[1], previous: active[1].steeredAt, deferred: false })
      active[1].childID = input.sessionID
      active[1].steeredAt = steeredAt
    } else {
      const slot = {
        parentID: event.sessionID,
        targetID: input.sessionID,
        ...(input.sessionID ? { childID: input.sessionID } : {}),
        agent: input.agent,
        planID: editorPlan?.id,
        planFile: editorPlan?.file,
        planRoot: editorPlan?.root,
        revision: editorRevision,
        since: clock,
        ...(input.sessionID ? { steeredAt } : {})
      }
      slots.set(invocation, slot)
      if (input.sessionID) steering.set(invocation, { key: invocation, slot, created: true, deferred: false })
    }
    if (declared)
      await registerRequiredCheck(event.sessionID, declared, {
        childID: input.sessionID,
        launchID: invocation
      })
    event.input = { ...input, model }
    journal({
      sessionID: event.sessionID,
      stage: "delegate",
      agent: input.agent,
      model,
      reuse: Boolean(child),
      sameDeployment: sameDeployment(parent.model, configured.model),
      sameVariant: (parent.model?.variant ?? "") === (parseModelReference(model).variant ?? "")
    })
  }

  if (configured.model)
    await context.tool?.transform?.((tools) => {
      tools.update("subagent", (tool) => {
        if (!tool.description?.includes(delegationEffortDescription))
          tool.description = `${tool.description ?? ""}\n\n${delegationEffortDescription}`.trim()
        const signatures = tool.input?.ast?.propertySignatures
        const model = Array.isArray(signatures)
          ? signatures.find(entry => entry.name === "model")
          : undefined
        if (!model?.type?.annotations) return
        model.type.annotations = { ...model.type.annotations, description: delegationModelDescription }
      })
    })

  await context.tool.hook?.("execute.before", async (event) => {
    await guardRoot(event)
    if (event.tool === "shell") {
      await observeShellStart(event)
      return
    }
    if (event.tool !== "subagent") return
    const resolved = await resolveSubagent(event.sessionID, event.input)
    if (resolved.input.agent === writer)
      return serialWrite(event.sessionID, () => launchSubagent(event, resolved))
    return launchSubagent(event, resolved)
  })

  await context.tool.hook?.("execute.after", async (event) => {
    if (event.tool !== "subagent") {
      await recordCompletedRootWrite(event)
      await recordReaderEvidence(event)
      await observeRequiredCheck(event)
      return
    }
    const key = keyFor(event)
    const steer = steering.get(key)
    const slot = steer?.slot ?? slots.get(key)
    const childID = event.result?.output?.sessionID
    if (event.status === "completed" && childID) {
      if (slot && (!slot.childID || slot.childID === childID))
        event.result = {
          ...event.result,
          metadata: { ...event.result.metadata, sessionID: childID, agent: slot.agent }
        }
      await bindRequiredCheck(event.sessionID, key, childID)
    }
    if (steer) {
      steering.delete(key)
      if (event.status === "completed" && childID) {
        await serialWrite(event.sessionID, () => bindWriter(event.sessionID, key, childID))
        if (slots.get(steer.key) === steer.slot) {
          steer.slot.childID = childID
          steer.slot.since = ++clock
          if (steer.deferred) consumeStart(childID)
          await acceptReader(event.sessionID, childID)
        }
      } else if (steer.created) {
        jobState.delete(steer.slot.childID ?? steer.slot.targetID)
        slots.delete(steer.key)
      } else if (steer.deferred) {
        if (slots.get(steer.key) === steer.slot) slots.delete(steer.key)
      } else steer.slot.steeredAt = steer.previous
      return
    }
    if (!slot) {
      if (event.status === "completed" && childID) {
        await serialWrite(event.sessionID, () => bindWriter(event.sessionID, key, childID))
        await acceptReader(event.sessionID, childID)
      }
      return
    }
    if (slot.agent === writer && event.status === "completed" && childID)
      await serialWrite(event.sessionID, () => bindWriter(event.sessionID, key, childID))
    if (event.status !== "completed" || !childID || (earlyEnd.get(childID) ?? -1) > slot.since)
      slots.delete(key)
    else {
      slot.childID = childID
      await acceptReader(event.sessionID, childID)
    }
  })

  await context.session.hook("prompt", async (event) => {
    if (typeof event.sessionID === "string") {
      const pending = [...(verification.get(event.sessionID)?.checks.values() ?? [])].some(
        check => check.state !== "passed"
      )
      if (!pending) verification.delete(event.sessionID)
      await serialWrite(event.sessionID, () => nextTurn(event.sessionID))
    }
  })

  await context.session.hook("retry", async (event) => {
    if (!terminalProviderStatus.has(event.error.status)) return
    const child = await context.session.get({ sessionID: event.sessionID })
    if (child?.parentID && (child.agent === reader || child.agent === writer))
      event.decision = { retry: false }
  })

  return { finishTurn, observeJob, observeReport, hasBackground, runWithoutBackground, editorSlot, authorizeCheck, verificationBlocker }
}
