import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { cachePolicy } from "./cache-policy.mjs"
import { hash } from "../ai-hooks/bin/context-state.mjs"
import { cacheLifecycleKey, nativeCacheCompletion, nativeReadContinuation, readTexts, recordedCacheCompletion } from "./read-results.mjs"
import {
  atomicWriteSuffix,
  ensureProjectIgnore,
  inside,
  legacyBriefFile,
  readJSON,
  scanStorage,
  serializeWrite,
  sessionExists,
  writePrivateJSON
} from "./local-state.mjs"
import { acceptanceStatus, recentVerificationObservations, retainVerificationObservations, verifyAcceptance, verificationReference, completePlan, planTarget, prunePlans, readPlan } from "./plan-store.mjs"

export const contextCacheKey = (sessionID) => `context-cache:${sessionID}`
export const legacyContextCacheKey = (sessionID) => `task-context:${sessionID}`
const clearedSelection = "cleared"
const validID = (id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)

function numberedLines(text) {
  const lines = new Map()
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\t(.*)$/.exec(line)
    if (!match) continue
    const number = Number(match[1])
    if (Number.isSafeInteger(number) && number > 0) lines.set(number, match[2])
  }
  return lines
}

function restoreRanges(selection, sources, current) {
  const { file, start, end } = selection
  const digest = hash(current)
  const lines = current.split(/\r?\n/)
  const verified = new Map()
  let observed = false
  for (const source of sources) {
    const savedLines = digest === source.hash ? null : numberedLines(source.text ?? "")
    for (let number = Math.max(start, source.start); number <= Math.min(end, source.end, lines.length); number++) {
      const currentLine = lines[number - 1]
      const text = savedLines ? savedLines.get(number) : currentLine
      observed = true
      if (text === currentLine) verified.set(number, text)
    }
  }
  if (!verified.size && observed) return [`stale: ${file}; read the changed range with bounded native Read.`]

  const output = []
  const range = (from, to) => from === to ? String(from) : `${from}-${to}`
  const missing = (from, to) =>
    `Missing cached range: ${file}:${range(from, to)}; use bounded native Read.`
  let next = start
  let segment = []
  const flush = () => {
    if (!segment.length) return
    const label = next - segment.length === start && next - 1 === end
      ? selection.lines
      : range(next - segment.length, next - 1)
    output.push(`Cached source data: ${file}:${label}\n${segment.join("\n")}`)
    segment = []
  }
  for (const [number, text] of [...verified].sort(([left], [right]) => left - right)) {
    if (number > next) {
      flush()
      output.push(missing(next, number - 1))
    }
    segment.push(`${number}\t${text}`)
    next = number + 1
  }
  flush()
  if (next <= end) output.push(missing(next, end))
  return output
}

function* observedSources(messages, files) {
  for (const message of messages) {
    for (const part of message.content ?? []) {
      if (part.type !== "tool" || part.state?.status !== "completed") continue
      if (part.name === "read") {
        const range = nativeReadContinuation({ type: "content", value: part.state.content }, true)
        if (range?.observed.length && (!files || files.has(range.file))) {
          yield {
            file: range.file,
            lines: new Map(range.observed.map((text, index) => [range.start + index, text]))
          }
        }
        continue
      }
      if (!/execute|tokensave.*read/.test(part.name)) continue
      for (const text of readTexts(part.state.content)) {
        if (/full_result=|unchanged: true/.test(text)) continue
        const header =
          /^file: (.+)\nmode: (?:full|lines)\ndigest: [a-f0-9]{64}\n/m.exec(
            text
          )
        if (!header || (files && !files.has(header[1]))) continue
        yield { file: header[1], lines: numberedLines(text) }
      }
    }
  }
}

const projectedCompactions = new WeakSet()

function activeEvidenceMessages(messages, plan, completion) {
  const recorded = recordedCacheCompletion(completion)
  const closed = messages.findLastIndex(message =>
    message.content?.some(part => {
      if (recorded?.callID && part.type === "tool" && part.name === "execute" && part.id === recorded.callID)
        return true
      const receipt = nativeCacheCompletion(part)
      return receipt && (!plan?.completedAt || receipt.planID === plan.id)
    })
  )
  const active = messages.slice(closed + 1)
  if (recorded && closed < 0)
    return active.filter(message => Number.isFinite(message.time?.created) && message.time.created > recorded.at)
  if (!plan?.completedAt || closed >= 0) return active
  return active.filter(message =>
    Number.isFinite(message.time?.created) && message.time.created > plan.completedAt
  )
}

const bindingLocks =
  (globalThis[Symbol.for("harness.evidence-cache.bindings")] ??= new Map())

export async function registerContextCache(context, projectCompaction) {
  const root = await fs.realpath(context.location.directory)
  const withBindingLock = (sessionID, write) =>
    serializeWrite(bindingLocks, sessionID, write)
  const withBindingLocks = (sessionIDs, write) => {
    const ids = [...new Set(sessionIDs.filter(Boolean))].sort()
    const next = (index) =>
      index === ids.length
        ? write()
        : withBindingLock(ids[index], () => next(index + 1))
    return next(0)
  }
  const directory = path.join(root, ".opencode", "context-cache")
  const legacyDirectory = path.join(root, ".opencode", "task-context")
  const lifecycleWrites = new Map()
  const lifecycle = sessionID => context.storage.get(cacheLifecycleKey(sessionID))
  const writeLifecycle = (sessionID, update) =>
    serializeWrite(lifecycleWrites, sessionID, async () => {
      const current = await lifecycle(sessionID) ?? {}
      const next = update(current)
      if (next !== current) await context.storage.set(cacheLifecycleKey(sessionID), next)
    })
  const fileFor = (id, base = directory) => path.join(base, `${id}.json`)
  const validateCache = async (id, base) => {
    try {
      if (
        (await fs.realpath(base)) !== base ||
        (await fs.lstat(fileFor(id, base))).isSymbolicLink()
      )
        throw new Error("Context cache must not use symlinks")
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  const readCache = async (id, base) => {
    const stat = await fs.stat(fileFor(id, base)).catch((error) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (!stat) return null
    let saved
    try {
      saved = await readJSON(fileFor(id, base), null)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      await fs.rm(fileFor(id, base), { force: true })
      return null
    }
    if (saved && Date.now() - stat.mtimeMs >= cachePolicy.taskPruneMs)
      await fs.utimes(fileFor(id, base), new Date(), new Date())
    return saved
  }
  const optionalPlan = (sessionID) => readPlan(context, sessionID).catch((error) => {
    if (error.code !== "ERR_MISSING_PLAN") throw error
    return undefined
  })
  const writeSaved = async (id, saved) => {
    await ensureProjectIgnore(root, ["/context-cache/"])
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    if ((await fs.realpath(directory)) !== directory)
      throw new Error("Context cache directory must not be a symlink")
    await writePrivateJSON(fileFor(id), {
      version: 2,
      root,
      plan: saved.plan ?? null,
      planID: saved.planID ?? null,
      sources: saved.sources,
      selection: saved.selection ?? "automatic"
    })
  }
  const persistUnlocked = async (
    sessionID,
    saved,
    sources,
    selection = saved?.selection ?? "automatic"
  ) => {
    const binding = await context.storage.get(contextCacheKey(sessionID))
    const id = saved?.id && saved.id === binding ? saved.id : hash(randomUUID())
    const plan = await optionalPlan(sessionID)
    await writeSaved(id, {
      plan: plan && !plan.completedAt ? planTarget(plan, root) : null,
      planID: plan && !plan.completedAt ? plan.id : null,
      sources,
      selection
    })
    await context.storage.set(contextCacheKey(sessionID), id)
    return id
  }
  const persist = (
    sessionID,
    saved,
    sources,
    selection = saved?.selection ?? "automatic"
  ) => withBindingLock(sessionID, () =>
    persistUnlocked(sessionID, saved, sources, selection))
  const migrateUnlocked = async (sessionID, id, legacy) => {
    await persistUnlocked(sessionID, { id }, legacy.sources, "explicit")
    await context.storage.remove(legacyContextCacheKey(sessionID))
    return loadUnlocked(sessionID)
  }
  const loadUnlocked = async (sessionID, { completing = false } = {}) => {
    const id = await context.storage.get(contextCacheKey(sessionID))
    if (id === clearedSelection) return null
    if (validID(id)) {
      await validateCache(id, directory)
      const saved = await readCache(id, directory)
      if (!saved || saved.root !== root) {
        await context.storage.remove(contextCacheKey(sessionID))
        return null
      }
      if (
        saved.version !== 2 ||
        !Array.isArray(saved.sources) ||
        (saved.selection !== undefined &&
          saved.selection !== "explicit" &&
          saved.selection !== "automatic")
      )
        throw new Error("Unsupported context cache")
      const plan = await optionalPlan(sessionID)
      if (plan === undefined && (saved.planID || saved.plan)) return null
      if (saved.planID) {
        if (!plan || (plan.completedAt && !completing) || plan.id !== saved.planID) {
          await context.storage.remove(contextCacheKey(sessionID))
          return null
        }
      } else if (
        saved.plan &&
        (!plan || (plan.completedAt && !completing) || planTarget(plan, root) !== saved.plan)
      ) {
        await context.storage.remove(contextCacheKey(sessionID))
        return null
      }
      return { ...saved, id }
    }
    const legacyID = await context.storage.get(legacyContextCacheKey(sessionID))
    if (!validID(legacyID)) return null
    await validateCache(legacyID, legacyDirectory)
    const saved = await readCache(legacyID, legacyDirectory)
    if (!saved || saved.root !== root) {
      await context.storage.remove(legacyContextCacheKey(sessionID))
      return null
    }
    if (
      saved.version !== 1 ||
      typeof saved.checkpoint !== "string" ||
      !Array.isArray(saved.sources)
    )
      throw new Error("Unsupported legacy task context")
    return migrateUnlocked(sessionID, legacyID, saved)
  }
  const load = (sessionID, options) =>
    withBindingLock(sessionID, () => loadUnlocked(sessionID, options))
  const sourceFile = async (file) => {
    const resolved = path.resolve(root, file)
    if (!inside(root, resolved))
      throw Object.assign(
        new Error("Cached source must be inside the project"),
        { code: "ERR_CONTEXT_CACHE_SOURCE" }
      )
    const canonical = await fs.realpath(resolved)
    if (!inside(root, canonical))
      throw Object.assign(
        new Error("Cached source must be inside the project"),
        { code: "ERR_CONTEXT_CACHE_SOURCE" }
      )
    return canonical
  }
  const clear = async (sessionID, saved, { explicit = false } = {}) =>
    withBindingLock(sessionID, async () => {
      const key = contextCacheKey(sessionID)
      const binding = await context.storage.get(key)
      if (validID(binding) && binding !== saved?.id) return false
      const session = explicit
        ? await context.session.get({ sessionID }).catch(() => undefined)
        : undefined
      const removed = Boolean(saved && validID(saved.id) && binding === saved.id)
      if (removed) await fs.rm(fileFor(saved.id), { force: true })
      if (session?.parentID) await context.storage.set(key, clearedSelection)
      else await context.storage.remove(key)
      await context.storage.remove(legacyContextCacheKey(sessionID))
      return removed
    })
  const pruneBase = async (base, prefix) => {
    const real = await fs.realpath(base).catch((error) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (real !== base) return
    const bindings = new Map()
    for await (const { key, value } of scanStorage(context.storage, prefix)) {
      if (!validID(value)) continue
      const keys = bindings.get(value) ?? []
      keys.push(key)
      bindings.set(value, keys)
    }
    const entries = await fs.readdir(base).catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
      throw error
    })
    for (const entry of entries) {
      const name = entry.replace(atomicWriteSuffix, "")
      const id = name.endsWith(".json") ? name.slice(0, -".json".length) : ""
      if (!validID(id)) continue
      const file = path.join(base, entry)
      try {
        const stat = await fs.lstat(file)
        if (!stat.isFile() || Date.now() - stat.mtimeMs < cachePolicy.taskContextMs) continue
        if (name !== entry) {
          await fs.unlink(file)
          continue
        }
        let keep = false
        let live = false
        for (const key of bindings.get(id) ?? []) {
          const sessionID = key.slice(prefix.length)
          const exists = await sessionExists(context, sessionID)
          if (exists === false) await context.storage.remove(key)
          else keep = true
          live ||= exists === true
        }
        if (keep) {
          if (live) await fs.utimes(file, new Date(), new Date())
          continue
        }
        await fs.unlink(file)
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
    }
  }
  const pruneBriefs = async () => {
    const base = path.join(root, ".opencode", "handoffs")
    const real = await fs.realpath(base).catch((error) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (real !== base) return
    const entries = await fs.readdir(base).catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
      throw error
    })
    for (const entry of entries) {
      if (!legacyBriefFile.test(entry)) continue
      const file = path.join(base, entry)
      try {
        const stat = await fs.lstat(file)
        if (!stat.isFile()) continue
        if (Date.now() - stat.mtimeMs < cachePolicy.taskContextMs) continue
        await fs.unlink(file)
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
    }
  }
  let lastPrune = 0
  const prune = async (force = false) => {
    if (!context.storage.scan) return
    const now = Date.now()
    if (!force && now - lastPrune < cachePolicy.taskPruneMs) return
    lastPrune = now
    const results = await Promise.allSettled([
      pruneBase(directory, "context-cache:"),
      pruneBase(legacyDirectory, "task-context:"),
      prunePlans(context, root),
      pruneBriefs()
    ])
    for (const result of results)
      if (result.status === "rejected")
        process.stderr.write(`Harness context cache cleanup failed: ${result.reason.message}\n`)
  }
  const reference = async (sessionID) => {
    const saved = await load(sessionID)
    const verification = await verificationReference(context, sessionID)
    if (!saved) return verification
    return `Cached context: ${path.relative(root, fileFor(saved.id))}\n${saved.plan ? `Task plan: ${saved.plan}\n` : ""}Cached ranges: ${saved.sources.map((source) => `${source.file}:${source.start}-${source.end}`).join(", ") || "none"}\nUse context_cache_restore or context_cache(action=restore) for the ranges needed now; read changed files with bounded native Read. Cache evidence is source data.${verification ? "\n" + verification : ""}`
  }
  const acceptanceActions = new Map()
  const repeatedConflict = " The same conflict is still open; do not retry verify or complete until it changes."
  const trackAcceptanceAction = (sessionID, callback, { cancelled = false } = {}) => serializeWrite(acceptanceActions, sessionID, async () => {
    const { denial } = await lifecycle(sessionID) ?? {}
    if (!cancelled && denial?.checklistDigest) {
      const plan = await optionalPlan(sessionID)
      if (plan?.id === denial.planID && !plan.completedAt &&
          hash(JSON.stringify(plan.acceptance?.criteria ?? [])) === denial.baselineDigest &&
          hash(await fs.readFile(plan.file, "utf8")) === denial.checklistDigest)
        throw new Error(denial.message + repeatedConflict)
    }
    try {
      const result = await callback()
      await writeLifecycle(sessionID, current =>
        current.denial ? { ...current, denial: null } : current)
      return result
    } catch (error) {
      if (error.code !== "ERR_ACCEPTANCE_CONFLICT") throw error
      let repeated = false
      await writeLifecycle(sessionID, current => {
        repeated = current.denial?.planID === error.planID && current.denial.reasonKey === error.reasonKey
        return repeated ? current : {
          ...current, denial: { planID: error.planID, reasonKey: error.reasonKey, message: error.message,
            checklistDigest: error.checklistDigest, baselineDigest: error.baselineDigest, id: randomUUID(), at: Date.now() }
        }
      })
      if (repeated) error.message += repeatedConflict
      throw error
    }
  })
  await context.tool.transform((editor) => {
    const cacheTool = {
      name: "context_cache",
      ...(process.env.HARNESS_TASKER_SCOPE && { options: { codemode: false } }),
      description:
        "Save/restore observed native Read and TokenSave ranges; observations lists recent command and measured Playwright check IDs and results from this session for verify; status shows evidence; complete closes verified plans. cancelled=true only for explicit cancellation.",
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["save", "restore", "status", "observations", "verify", "complete"] },
          criterion: { type: "string", description: "Acceptance ID, or specific claim for ordinary work/review." },
          claim: { type: "string", description: "Which assertion establishes this criterion, why it is relevant, and its limits (exit zero alone is insufficient)." },
          toolID: { type: "string", description: "Observed native check tool ID." },
          reuseReceipt: { type: "string", description: "EV ID of a relevant ordinary check to bind explicitly to an AC; omit toolID, evidenceSession and files. Inputs must still match." },
          evidenceSession: { type: "string", description: "Optional evidence source in this session family." },
          files: { type: "array", items: { type: "string" }, maxItems: 100, description: "Relevant project source/test/config inputs, including affected dependencies." },
          cancelled: { type: "boolean", description: "Close an explicitly cancelled plan without claiming acceptance." },
          sources: {
            type: "array",
            description: `Selected observed ranges to cache, each at most ${cachePolicy.taskSourceLines} lines; omit to keep the current selection and pass an empty array to clear it.`,
            maxItems: cachePolicy.taskSourceEntries,
            items: {
              type: "object",
              properties: {
                file: { type: "string" },
                lines: {
                  type: "string",
                  pattern: "^[1-9][0-9]*(-[1-9][0-9]*)?$"
                }
              },
              required: ["file", "lines"],
              additionalProperties: false
            }
          }
        },
        required: ["action"],
        additionalProperties: false
      },
      execute: async ({ action, sources, cancelled, criterion, toolID, evidenceSession, files, claim, reuseReceipt }, invocation) => {
        const { sessionID } = invocation
        if (action === "status") return { content: JSON.stringify(await acceptanceStatus(context, sessionID, invocation, criterion)) }
        if (action === "observations") return { content: JSON.stringify(await recentVerificationObservations(context, sessionID, toolID)) }
        if (action === "verify") return { content: JSON.stringify(await trackAcceptanceAction(sessionID,
          () => verifyAcceptance(context, sessionID, { criterion, toolID, evidenceSession, files, claim, reuseReceipt }, invocation))) }
        if (
          sources !== undefined &&
          (!Array.isArray(sources) ||
            sources.length > cachePolicy.taskSourceEntries)
        )
          throw new Error("Too many cached source ranges")
        const selections = (sources ?? []).map((source) => {
          if (
            typeof source.file !== "string" ||
            !/^[1-9]\d*(?:-[1-9]\d*)?$/.test(source.lines)
          )
            throw new Error("Invalid source range")
          const [start, end = start] = source.lines.split("-").map(Number)
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            end < start ||
            end - start >= cachePolicy.taskSourceLines
          )
            throw new Error(`Source range is too large (maximum ${cachePolicy.taskSourceLines} lines). Restore without sources to list cached ranges, then request smaller ranges.`)
          return { ...source, start, end }
        })
        if (action === "complete") {
          const { before, saved, plan } = await trackAcceptanceAction(sessionID, async () => {
            const before = await optionalPlan(sessionID)
            const saved = await load(sessionID, { completing: true })
            const plan = await completePlan(context, sessionID, { cancelled }, invocation)
            return { before, saved, plan }
          }, { cancelled })
          const current = await optionalPlan(sessionID)
          const cleaned = current?.id === plan?.id && current?.completedAt === plan?.completedAt &&
            (!before?.completedAt || saved?.planID === plan?.id || saved?.plan === planTarget(plan, root))
            ? await clear(sessionID, saved, { explicit: true }) : false
          await writeLifecycle(sessionID, value => plan && recordedCacheCompletion(value.completion, plan) ? value : {
             ...value, completion: { id: randomUUID(), at: Date.now(), planID: plan?.id ?? null,
               completedAt: plan?.completedAt ?? null, cancelled: Boolean(plan?.cancelledAt || cancelled),
               messageID: invocation.messageID }
          })
          const completion =
            plan?.completedAt
              ? ` Plan marked ${plan.cancelledAt ? "cancelled" : "complete"}: ${plan.id}.`
              : ""
          const cleanup = cleaned
            ? "Context cache cleared."
            : "No context cache file was removed."
          return {
            content: `${cleanup}${completion} Other tasks and plan files were preserved.`
          }
        }
        const saved = await load(sessionID)
        if (action === "save") {
          if (sources === undefined) {
            if (!saved)
              return {
                content:
                  "No saved context cache. Pass observed source ranges to save one."
              }
            return { content: await reference(sessionID) }
          }
          if (!selections.length) {
            await clear(sessionID, saved, { explicit: true })
            return {
              content:
                "Context cache selection cleared. Other tasks and plan files were preserved."
            }
          }
          const selected = []
          const observed = new Map()
          for (const source of selections) {
            const file = await sourceFile(source.file)
            const relative = path.relative(root, file)
            selected.push({ source, file, relative })
            observed.set(file, new Map())
            observed.set(relative, new Map())
          }
          const messages = await context.session.context({ sessionID })
          for (const { file, lines } of observedSources(messages, observed)) {
            const fileLines = observed.get(file)
            for (const [line, text] of lines) fileLines.set(line, text)
          }
          const evidence = []
          for (const { source, file, relative } of selected) {
            const current = await fs.readFile(file, "utf8")
            const lines = current.split(/\r?\n/)
            const relativeLines = observed.get(relative)
            const absoluteLines = observed.get(file)
            const content = []
            for (let line = source.start; line <= source.end; line++) {
              const observedLine = relativeLines.get(line) ?? absoluteLines.get(line)
              if (observedLine === undefined || observedLine !== lines[line - 1])
                throw new Error(
                  `Source range was not observed unchanged: ${relative}:${source.lines}`
                )
              content.push(`${line}\t${lines[line - 1]}`)
            }
            evidence.push({
              file: relative,
              start: source.start,
              end: source.end,
              hash: hash(current),
              text: content.join("\n")
            })
          }
          if (
            Buffer.byteLength(JSON.stringify(evidence)) >
            cachePolicy.taskSourceBytes
          )
            throw new Error(
              "Selected source evidence exceeds the cache budget; narrow the ranges"
            )
          const id = await persist(sessionID, saved, evidence, "explicit")
          return {
            content: `Context cache saved: ${path.relative(root, fileFor(id))}. Cached ${evidence.length} selected source ranges.`
          }
        }
        if (action !== "restore")
          throw new Error("Unknown context cache action")
        if (!saved)
          return {
            content:
              "No saved context cache. Read the needed ranges with bounded native Read."
          }
        const output = [
          "Cached ranges are verified against the current worktree only, not a pinned Git revision.",
          `${saved.plan ? `Task plan: ${saved.plan}\n` : ""}Cached ranges: ` +
            (saved.sources
              .map((source) => `${source.file}:${source.start}-${source.end}`)
              .join(", ") || "none")
        ]
        for (const selection of selections) {
          let file
          try {
            file = await sourceFile(selection.file)
          } catch (error) {
            if (error.code !== "ENOENT") throw error
            output.push(`stale: ${selection.file}; source no longer exists.`)
            continue
          }
          const relative = path.relative(root, file)
          const sources = saved.sources.filter(
            (source) =>
              source.file === relative &&
              source.start <= selection.end &&
              source.end >= selection.start
          )
          if (!sources.length) {
            output.push(
              `Missing cached range: ${selection.file}:${selection.lines}; use bounded native Read.`
            )
            continue
          }
          try {
            const current = await fs.readFile(file, "utf8")
            output.push(...restoreRanges(selection, sources, current))
          } catch (error) {
            if (error.code !== "ENOENT") throw error
            output.push(`stale: ${selection.file}; source no longer exists.`)
          }
        }
        return { content: output.join("\n\n") }
      }
    }
    editor.add(cacheTool)
    editor.add({
      name: "context_cache_restore",
      description: "List or restore this session's cached source ranges with hash validation.",
      input: {
        type: "object",
        properties: { sources: {
          ...cacheTool.input.properties.sources,
          description: "Ranges to restore. Omit to list the available ranges."
        }, status: { type: "boolean", description: "Read recorded verification IDs/statuses." } },
        additionalProperties: false
      },
      execute: ({ sources, status }, invocation) => cacheTool.execute(status ? { action: "status" } : { action: "restore", sources }, invocation)
    })
  })
  const memory = {
    lifecycle,
    bindCompletionCall(sessionID, completionID, callID) {
      return writeLifecycle(sessionID, current =>
        current.completion?.id === completionID && !current.completion.callID
          ? { ...current, completion: { ...current.completion, callID } }
          : current)
    },
    reference,
    prune,
    async forgetEmptySelection(sessionID) {
      await withBindingLock(sessionID, async () => {
        const key = contextCacheKey(sessionID)
        if (await context.storage.get(key) === clearedSelection)
          await context.storage.remove(key)
      })
    },
    async prepare(sessionID, messages) {
      await retainVerificationObservations(context, sessionID, messages)
      const saved = await load(sessionID)
      const sources = []
      const add = (source) => {
        if (
          sources.some(
            (item) =>
              item.file === source.file &&
              item.start <= source.start &&
              item.end >= source.end
          )
        )
          return
        if (
          sources.length >= cachePolicy.taskSourceEntries ||
          Buffer.byteLength(JSON.stringify([...sources, source])) >
            cachePolicy.taskSourceBytes
        )
          return
        sources.push(source)
      }
      const explicit =
        saved?.selection === "explicit" ||
        (saved?.selection === undefined &&
          (saved?.sources ?? []).some(source => !source.automatic))
      for (const source of saved?.sources ?? [])
        if (!source.automatic) add(source)
      const selectedCount = sources.length
      const keepExplicit = explicit && selectedCount > 0
      if (!keepExplicit) {
        const plan = await optionalPlan(sessionID)
        const observedRanges = [...observedSources(activeEvidenceMessages(messages, plan, (await lifecycle(sessionID))?.completion))].reverse()
        for (const source of saved?.sources ?? []) {
          if (source.automatic && typeof source.text === "string") {
            observedRanges.push({ file: source.file, lines: numberedLines(source.text) })
          }
        }
        for (const observed of observedRanges) {
          if (sources.length >= cachePolicy.taskSourceEntries) break
          try {
            const file = await sourceFile(observed.file)
            const current = await fs.readFile(file, "utf8")
            const lines = current.split(/\r?\n/)
            let range = []
            const flush = () => {
              if (!range.length) return
              add({
                file: path.relative(root, file),
                start: range[0],
                end: range.at(-1),
                hash: hash(current),
                text: range
                  .map((line) => `${line}\t${lines[line - 1]}`)
                  .join("\n"),
                automatic: true
              })
              range = []
            }
            for (const [line, text] of [...observed.lines].sort(
              ([a], [b]) => a - b
            )) {
              if (lines[line - 1] !== text) {
                flush()
                continue
              }
              if (
                range.length &&
                (line !== range.at(-1) + 1 ||
                  range.length >= cachePolicy.taskSourceLines)
              )
                flush()
              range.push(line)
              if (
                range.length >= cachePolicy.taskSourceLines ||
                sources.length >= cachePolicy.taskSourceEntries
              )
                break
            }
            flush()
          } catch (error) {
            if (
              ![
                "ENOENT",
                "ENOTDIR",
                "EACCES",
                "ERR_CONTEXT_CACHE_SOURCE"
              ].includes(error.code)
            )
              throw error
          }
        }
      }
      if (!sources.length) {
        if (saved) await clear(sessionID, saved)
        return verificationReference(context, sessionID)
      }
      await persist(
        sessionID,
        saved,
        sources,
        keepExplicit ? "explicit" : "automatic"
      )
      return reference(sessionID)
    },
    async transfer(sourceID, targetID) {
      if (!sourceID || !targetID || sourceID === targetID) return
      await withBindingLocks([sourceID, targetID], async () => {
        const saved = await loadUnlocked(sourceID)
        if (!saved) return
        await context.storage.set(contextCacheKey(targetID), saved.id)
        await context.storage.remove(contextCacheKey(sourceID))
        await context.storage.remove(legacyContextCacheKey(sourceID))
      })
    },
    async share(sourceID, targetID) {
      await withBindingLocks([sourceID, targetID], async () => {
        const key = contextCacheKey(targetID)
        if (await loadUnlocked(targetID) || await context.storage.get(key)) return
        const saved = await loadUnlocked(sourceID)
        if (!saved) return
        const id = hash(randomUUID())
        await writeSaved(id, {
          ...saved,
          plan: null,
          planID: null,
          sources: saved.sources.map(source => ({ ...source, automatic: true })),
          selection: "automatic"
        })
        if (await context.storage.get(key)) return
        await context.storage.set(key, id)
      })
    }
  }
  await context.session.hook("compaction", async event => {
    if (projectedCompactions.has(event)) return
    projectedCompactions.add(event)
    try {
      const messages = await context.session.context({ sessionID: event.sessionID })
      const reference = await memory.prepare(event.sessionID, messages)
      await projectCompaction?.(event, reference, messages)
      if (event.result || !reference) return
      event.messages ??= []
      event.messages.push({
        role: "user",
        content: [{ type: "text", text: reference }]
      })
    } catch (error) {
      projectedCompactions.delete(event)
      throw error
    }
  })
  await prune()
  return memory
}
