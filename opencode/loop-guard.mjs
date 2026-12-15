import { constants } from "node:fs"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { artifactReaderName, mcpArtifactReaderName } from "../ai-hooks/bin/context-artifact.mjs"
import { contextPolicy } from "../ai-hooks/bin/context-policy.mjs"
import { briefEditTargets, isFileEdit } from "./brief-edits.mjs"
import { deduplicateContext } from "./context-cache.mjs"
import { projectedTextLines } from "./instructions.mjs"
import { boundToolResult, registerArtifactReader } from "./output-bounds.mjs"
import { sanitizeMessageTexts } from "./dsml.mjs"
import { inside } from "./local-state.mjs"
import { acceptanceBlockerNotice, readPlan } from "./plan-store.mjs"
import { cacheCompletion, cacheLifecycleKey, executeResearchEvidence, isIndexedResearchTool, isUnchangedRead, nativeReadContinuation, recordedCacheCompletion, repeatNoticePrefix, researchEvidence, tokenSaveReadRange } from "./read-results.mjs"
import { canonicalProfile, researchProfiles } from "./subagent-profiles.mjs"

const repeatTools = new Set([
  "read",
  "grep",
  "glob",
  "shell",
  "execute",
  "skill",
  "webfetch",
  "websearch",
  "ragsave_rag_search"
])
const isArtifactReader = (name) =>
  name === artifactReaderName ||
  name === mcpArtifactReaderName ||
  name?.endsWith(`.${mcpArtifactReaderName}`) ||
  name?.endsWith(`_${mcpArtifactReaderName}`)
const resumeParts = new WeakSet()
const stableKey = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableKey(value[key])}`)
      .join(",")}}`
  return JSON.stringify(value ?? null)
}

const appendNotice = (event, text) => {
  const result = event.result
  if (!result) return
  if (Array.isArray(result.content)) result.content.push({ type: "text", text })
  else if (typeof result.content === "string")
    result.content = [
      { type: "text", text: result.content },
      { type: "text", text }
    ]
  else if (typeof result.output === "string")
    result.output = `${result.output}\n\n${text}`
  else result.content = [{ type: "text", text }]
}

const reviewSourceExtension = /^\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|php|swift|cpp|cc|c|h|sh|bash|sql|vue|svelte|css|scss|html)$/i
const hasReviewSource = (event) =>
  briefEditTargets(event.tool, event.input).some((target) =>
    reviewSourceExtension.test(path.extname(target)) &&
    !/(?:^|\/)\.opencode\/plans\//.test(path.normalize(target))
  )

const researchTools = new Set(["read", "grep", "glob", "ragsave_rag_search"])
const shellTools = new Set(["shell", "bash"])
const isShellResearch = call => {
  const command = call?.input?.command
  return shellTools.has(call?.name) && typeof command === "string" &&
    !/[\r\n|;&<>`$]/.test(command) &&
    /^(?:cat|head|tail|wc|grep|rg|ls|pwd|stat|file|readlink|realpath|sed\s+-n|git\s+(?:diff|show|log|status|ls-files|grep))(?=\s|$)/.test(command.trim())
}
const isResearchResult = (part, call, executeEvidence) => {
  if (part.type !== "tool-result" || part.providerExecuted || !part.id)
    return false
  const { type, value } = part.result ?? {}
  const hasText = type === "text"
    ? typeof value === "string" && Boolean(value.trim())
    : type === "content" && Array.isArray(value) &&
      value.some((entry) => entry.type === "text" &&
        typeof entry.text === "string" && entry.text.trim())
  if (!hasText) return false
  if (part.name === "tokensave_tokensave_read" && isUnchangedRead(part.result)) return false
  if (part.name === "execute") {
    if (isFileEdit("execute", call?.input)) return false
    const blocks = executeResearchEvidence(part.result)
    if (blocks.length) {
      executeEvidence.set(part.id, blocks)
      return true
    }
    return Boolean(tokenSaveReadRange(part.result))
  }
  return researchTools.has(part.name) || isIndexedResearchTool(part.name) || isShellResearch(call)
}

const isResearchAction = (part) =>
  part.type === "tool-call" &&
      (isFileEdit(part.name, part.input) ||
        (shellTools.has(part.name) && !isShellResearch(part)) || part.name === "subagent")

function researchRange(part, includeComplete) {
  if (part.name === "read") return nativeReadContinuation(part.result, includeComplete)
  if (part.name === "execute" || part.name === "tokensave_tokensave_read")
    return tokenSaveReadRange(part.result)
  return null
}

async function sourcePath(root, name) {
  if (!root) return null
  try {
    const resolved = path.resolve(root, name)
    if (!inside(root, resolved)) return null
    const file = await fs.realpath(resolved)
    return inside(root, file) ? file : null
  } catch {
    return null
  }
}

async function stillMatchesSource(file, range) {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!(await handle.stat()).isFile()) return null
      const stream = handle.createReadStream({ autoClose: false })
      const lines = createInterface({ input: stream, crlfDelay: Infinity })
      try {
        let line = 0
        for await (const text of lines) {
          line++
          if (line < range.start) continue
          if (range.observed[line - range.start] !== text) return false
          if (line === range.end) return true
        }
      } finally {
        lines.close()
        stream.destroy()
      }
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
  return false
}

async function extendCoverage(root, file, range, earlierReads) {
  const { next } = range
  if (!next) return []
  const candidates = earlierReads.flatMap((read) => {
    const earlier = researchRange(read, true)
    return earlier?.observed.length && earlier.end >= next ? [{ read, range: earlier }] : []
  })
  candidates.sort((left, right) => left.range.start - right.range.start || right.range.end - left.range.end)
  if (!candidates.length || candidates[0].range.start >= next) return []

  const extensions = []
  let frontier = range
  for (const candidate of candidates) {
    const earlier = candidate.range
    if (earlier.start > frontier.end) break
    if (earlier.end <= frontier.end ||
        earlier.observed[frontier.end - earlier.start] !== frontier.observed.at(-1))
      continue
    if (await sourcePath(root, earlier.file) !== file || !await stillMatchesSource(file, earlier)) continue
    extensions.push(candidate)
    frontier = earlier
  }
  return extensions
}

function schemaMissingKey(error) {
  const match = /(?:^|\n|\s)([\w.\[\]-]+)\s*:\s*missing key\b/i.exec(error)
  return match?.[1] ?? null
}

function toolErrorMessage(part) {
  if (part.type !== "tool-result" || !part.result) return undefined
  const { type, value } = part.result
  const message = type === "error-text" ? value : type === "error" ? value?.error?.message : undefined
  return typeof message === "string" ? message : undefined
}

async function researchActionPrompt(event, messages, retainedCalls, directory) {
  if (!Array.isArray(event.system) || messages?.at(-1)?.role !== "tool") return

  const latest = messages.at(-1).content
  if (Array.isArray(latest)) {
    const hints = new Set()
    for (const part of latest) {
      const error = toolErrorMessage(part)
      if (!error) continue
      const indexed = /^(?:tokensave_|ragsave_)/.test(part.name ?? "") || part.name === "execute"
      const artifact = isArtifactReader(part.name)
      const denied = /permission (?:denied|rejected)|cannot ask the user for permission, so the request was rejected|access denied|not allowed|external_directory/i.test(error)
      const disconnected = /MCP server [^\r\n]+ lost its connection|\bMCP backend exited\b/i.test(error)
      if (indexed && /outside (?:the )?selected graph root|outside (?:the )?graph root|graph root.*(?:not initialized|not indexed)|(?:index|graph).*not (?:initialized|found)|not an indexed project/i.test(error))
        hints.add("The selected graph cannot read this path/revision. Use native read/search on the exact authorized file or pinned snapshot; do not try other MCP tools or initialize an index merely to read it.")
      else if (artifact && /invalid (?:artifact )?arguments|missing key|artifact.*(?:not found|must be)|ENOENT/i.test(error))
        hints.add("Artifact readers require the exact full_result marker path and reader name. Ordinary files and directories use native read. If the artifact is unavailable, obtain the specific missing evidence from the coordinator or original source.")
      else if (["read", "grep", "glob"].includes(part.name) && denied)
        hints.add("Do not retry the same route or bypass the permission. Request access or ask the coordinator for the missing authorized evidence.")
      else if (indexed && researchProfiles.includes(canonicalProfile(event.agent)) && disconnected)
        hints.add("Do not retry the same route or query other tools on the disconnected MCP server for this step. Use permitted native read/search or ask the coordinator for the specific missing evidence.")
      else if (indexed && researchProfiles.includes(canonicalProfile(event.agent)) && (denied || /unknown tool|not available/i.test(error)))
        hints.add("Do not retry the same route. Discover a corrected callable only if it is actually exposed; otherwise use permitted native read/search or ask the coordinator for the specific missing evidence.")
      else if ((indexed || artifact) && /invalid arguments|missing key|schema (?:error|validation)/i.test(error)) {
        const start = messages.findLastIndex(message => message.role === "user")
        const key = schemaMissingKey(error)
        const previous = messages.slice(start + 1, -1).some(message =>
          message.role === "tool" && Array.isArray(message.content) && message.content.some(other => {
            if (other.id === part.id || other.name !== part.name) return false
            const earlierError = toolErrorMessage(other)
            return earlierError && (earlierError === error || (key !== null && schemaMissingKey(earlierError) === key))
          }))
        if (previous) hints.add("The same schema error already occurred. Do not retry unchanged arguments; use a different authorized route or request the missing evidence.")
      }
    }
    if (hints.size) {
      const text = "Harness research: " + [...hints].join(" ") + " Continue the assigned task with available evidence."
      if (!event.system.some(part => part.text === text)) event.system.push({ type: "text", text })
    }
  }

  let researchBatch = false
  for (let index = messages.length - 1; index >= 0 && messages[index].role === "tool"; index--) {
    if (messages[index].content?.some?.(part =>
      part.type === "tool-result" && !part.providerExecuted && part.id &&
      (researchTools.has(part.name) || isIndexedResearchTool(part.name) ||
        part.name === "execute" || shellTools.has(part.name))
    )) {
      researchBatch = true
      break
    }
  }
  if (!researchBatch) return

  const threshold = contextPolicy.opencode.researchActionAfter
  const calls = new Map()
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === "user") break
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue
    for (const part of message.content)
      if (part.type === "tool-call" && part.id) calls.set(part.id, part)
    if (message.content.some(isResearchAction)) break
  }
  let latestBatch = true
  const latestBatches = []
  const earlierBatches = []
  const executeEvidence = new Map()
  for (let index = messages.length - 1; index >= 0; index--) {
    const { role, content } = messages[index]
    if (role === "user") break
    if (!Array.isArray(content)) continue
    if (role === "assistant") {
      latestBatch = false
      if (content.some(isResearchAction)) break
    }
    if (role !== "tool") continue
    const reads = content.filter(part => isResearchResult(part, calls.get(part.id), executeEvidence))
    if (reads.length) (latestBatch ? latestBatches : earlierBatches).push(reads)
  }
  const latestReads = latestBatches.reverse().flat()
  if (!latestReads.length) return
  const earlierReads = earlierBatches.reverse().flat()
  const fingerprint = part => {
    if (part.name !== "execute" && !calls.get(part.id)?.input) return null
    const blocks = part.name === "execute" ? executeEvidence.get(part.id) : researchEvidence(part.result)
    return blocks && createHash("sha256").update(JSON.stringify([part.namespace, part.name, part.name === "execute" ? null : calls.get(part.id)?.input, blocks])).digest("hex")
  }
  const latestKeys = latestReads.map(part => ({ part, key: fingerprint(part) }))
  const sought = new Set(latestKeys.map(item => item.key).filter(Boolean))
  const names = new Set(latestKeys.filter(item => item.key).map(item => item.part.name))
  const seen = new Map()
  if (sought.size) for (const part of earlierReads) {
    if (!names.has(part.name)) continue
    const key = fingerprint(part)
    if (sought.has(key) && !seen.has(key)) seen.set(key, part.id)
    if (seen.size === sought.size) break
  }
  const repeated = latestKeys.flatMap(({ part, key }) => {
    if (!key) return []
    const previous = seen.get(key)
    if (!previous) seen.set(key, part.id)
    return previous && previous !== part.id ? [{part, previous}] : []
  })
  const total = earlierReads.length + latestReads.length
  // Keep the cadence, but do not go silent after the first boundary.
  const due = Math.floor(total / threshold) > Math.floor(earlierReads.length / threshold)
  if (!due && !repeated.length) return

  let evidence = repeated.at(-1)?.part ?? latestReads.at(-1)
  let range
  for (let index = latestReads.length - 1; index >= 0; index--) {
    const read = latestReads[index]
    range = researchRange(read, true)
    if (range) {
      evidence = read
      break
    }
  }
  const action = event.agent === "build"
    ? "With sufficient evidence, take the next authorized action now: the current plan step, focused check, implementation or delegation."
    : "With sufficient evidence, take the next authorized action now or deliver the supported read-only conclusion."
  let instruction = `Use the available ${evidence.name} result (tool call ${retainedCalls.get(evidence.id) ?? evidence.id}) and prior findings.`
  if (range) {
    const root = directory ? await fs.realpath(directory).catch(() => null) : null
    const indexed = evidence.name !== "read"
    const file = indexed ? null : await sourcePath(root, range.file)
    const matches = !indexed && file && range.observed.length ? await stillMatchesSource(file, range) : null
    if (indexed) {
      instruction += ` Indexed evidence is scoped to the graph used by that call; do not compare it with another worktree. If needed, continue the same graph/range${range.next ? " at line " + range.next : ""}.`
      if (range.hasArtifact) instruction += " The full_result marker names the reader for the saved result."
    } else if (root && !inside(root, path.resolve(root, range.file))) {
      instruction += ` The authorized external read returned ${range.next ? "a preview" : "source evidence"} of ${JSON.stringify(range.file)}; freshness was not rechecked. Reuse the observed lines for the pinned snapshot.`
      if (range.next) instruction += ` If you need its tail, continue at line ${range.next}.`
      if (range.hasArtifact) instruction += " The full_result marker names the reader for the saved result."
    } else if (matches === false) {
      instruction = `The result for ${JSON.stringify(range.file)} no longer matches the current file. If it is needed, read the changed source again.`
    } else if (!file || (matches === null && range.observed.length)) {
      instruction = `The earlier result for ${JSON.stringify(range.file)} could not be verified against the current file. If it is needed, verify the current source before continuing.`
    } else {
      const formatRange = ({ start, end }) => start === end ? `line ${end}` : `lines ${start}–${end}`
      instruction += range.observed.length
        ? ` ${JSON.stringify(range.file)} already shows ${formatRange(range)}.`
        : ` ${JSON.stringify(range.file)} is only partially shown.`
      const candidates = [...earlierReads, ...latestReads.filter(read => read.id !== evidence.id)]
      const extensions = matches ? await extendCoverage(root, file, range, candidates) : []
      for (const { read, range: earlier } of extensions) {
        instruction += ` The tool call ${retainedCalls.get(read.id) ?? read.id} also shows ${formatRange(earlier)}.`
      }
      const next = extensions.length ? extensions.at(-1).range.end + 1 : range.next
      if (next) instruction += ` If you need its tail, continue at line ${next}.`
      if (range.hasArtifact)
        instruction += " The full_result marker names the reader for the saved result."
    }
  }
  if (repeated.length) {
    const { part, previous } = repeated.at(-1)
    instruction = `Tool call ${part.id} returned the same complete evidence as ${retainedCalls.get(previous) ?? previous}. No additional text evidence was returned; reuse the result if the scope and inputs match. ${instruction}`
  }
  const count = due ? `${total} research results since the last action. ` : ""
  const text = `Harness research: ${count}${instruction} ${action} If a decision-critical fact is missing, retrieve only that fact, then proceed. Do not restart broad research or stop work merely because the threshold was reached.`
  if (!event.system.some(part => part.text === text)) event.system.push({ type: "text", text })
}

export async function registerLoopGuard(
  context,
  contextCache,
  { outputDir = undefined } = {}
) {
  await registerArtifactReader(context, outputDir)
  const sessions = new Map()
  const state = (sessionID) => {
    if (!sessions.has(sessionID))
      sessions.set(sessionID, {
        skills: new Set(),
        skillVersions: new Map(),
        repeats: new Map(),
        compacting: false,
        resume: null,
        dsmlLoopWarned: false,
        reviewReminded: false,
        taskClosed: false
      })
    return sessions.get(sessionID)
  }
  const closeTask = s => {
    s.skills.clear()
    s.resume = null
    s.repeats.clear()
    s.taskClosed = true
  }
  const syncLifecycle = async (sessionID, s, wrapper) => {
    const lifecycle = await context.storage.get(cacheLifecycleKey(sessionID))
    const completed = recordedCacheCompletion(lifecycle?.completion)
    if (completed && completed.id !== s.completionID && completed.at >= (s.startedAt ?? 0)) {
      s.completionID = completed.id
      closeTask(s)
    }
    if (completed?.callID) s.completionCall = completed.callID
    else if (completed && wrapper?.id && completed.messageID === wrapper.messageID) {
      await contextCache?.bindCompletionCall?.(sessionID, completed.id, wrapper.id)
      s.completionCall = wrapper.id
    }
    s.denial = lifecycle?.denial ?? null
  }

  await context.session.hook("compaction", async (event) => {
    if (event.sessionID) {
      const s = state(event.sessionID)
      await syncLifecycle(event.sessionID, s)
      s.compacting = true
    }
  })

  await context.session.hook("context", async (event) => {
    const s = event.sessionID ? state(event.sessionID) : null
    if (s && s.denial === undefined) await syncLifecycle(event.sessionID, s)
    const denial = s?.denial
    if (denial && denial.at >= (s.startedAt ?? 0) && denial.id !== s.denialID &&
        Array.isArray(event.system) && (await readPlan(context, event.sessionID))?.id === denial.planID) {
      s.denialID = denial.id
      event.system.push({ type: "text", text: `${denial.message} Do not retry verify or complete until the conflict changes. Use status for unaffected progress.` })
    }
    if (Array.isArray(event.messages)) {
      const { changed, repeated } = sanitizeMessageTexts(event.messages)
      if (changed) {
        process.stderr.write(
          `Harness DSML guard: stripped leaked DSML markup from ${changed} outgoing message part(s).\n`
        )
      }
      const { messages } = event
      const retainedCalls = new Map()
      event.messages = deduplicateContext(messages, retainedCalls, s?.skillVersions, s?.completionCall)
      await researchActionPrompt(event, messages, retainedCalls, context.location?.directory)
      if (s && repeated.length && !s.dsmlLoopWarned) {
        s.dsmlLoopWarned = true
        event.messages.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `Harness DSML guard: ${repeated.length} repeated assistant block(s) contained raw DSML tool-call markup instead of an executed tool call. Do not copy that markup. Emit the tool call through the tool interface, or answer in prose if the tool result is already available.`
            }
          ]
        })
      }
    }
    if (s?.resume && Array.isArray(event.messages)) {
      const skills = s.resume
      s.resume = null
      if (event.messages.some(message => message.content?.some?.(part => resumeParts.has(part)))) return
      const projectedLines = projectedTextLines(event.messages)
      const plan = await readPlan(context, event.sessionID)
      const closed = Boolean(plan?.completedAt)
      const reference = closed ? "" : await contextCache.reference(event.sessionID)
      const cacheInstructions = reference
        ? reference.split("\n").filter((line) => !projectedLines.has(line)).join("\n")
        : closed ? "" : "No cached ranges. Do not rebuild the plan; follow the current resume instructions."
      const resume = {
        type: "text",
        text: [
          "Harness resume after compaction:",
          cacheInstructions,
          skills.size
            ? `Active skills before compaction: ${[...skills].join(", ")}. Select only skills relevant to the current step. Reload only a skill whose text is missing from the current context or has changed; a name alone does not prove its text is loaded.`
            : "",
          closed
            ? "Resume protocol: the previous plan is complete. Continue only the current user request."
            : acceptanceBlockerNotice(plan) || "Resume protocol: continue the next unfinished step authorized by the plan or user request. Prefer named ranges; read a whole file only when you need the entire contract of a small file."
        ]
          .filter(Boolean)
          .join("\n")
      }
      resumeParts.add(resume)
      event.messages.push({ role: "user", content: [resume] })
    }
  })

  await context.tool.hook("execute.after", async (event) => {
    if (event.status === "completed")
      boundToolResult(
        event,
        outputDir === undefined ? undefined : { dir: outputDir }
      )
    if (!event.sessionID) return
    const s = state(event.sessionID)
    if (event.tool === "execute" || event.tool === "context_cache")
      await syncLifecycle(event.sessionID, s, event.tool === "execute" ? event : undefined)
    if (event.tool === "context_cache" && event.status === "completed" &&
        !event.error && !event.result?.isError &&
        cacheCompletion(event.input, {
          type: typeof event.result?.content === "string" ? "text" : "content",
          value: event.result?.content
        })) {
      closeTask(s)
    }
    if (
      event.tool === "skill" &&
      event.status === "completed" &&
      !event.error && !event.result?.isError &&
      typeof event.input?.id === "string"
    )
      s.skills.add(event.input.id)
    if (event.tool === "skill" && event.status === "completed") s.skillVersions.clear()
    if (
      event.status === "completed" &&
      !event.error && !event.result?.isError &&
      (repeatTools.has(event.tool) || isIndexedResearchTool(event.tool) || isArtifactReader(event.tool)) &&
      event.input &&
      typeof event.input === "object"
    ) {
      const key = `${event.tool}|${stableKey(event.input)}`
      const previous = s.repeats.get(key)
      if (previous && previous !== event.id)
        appendNotice(
          event,
          `${repeatNoticePrefix}${event.tool} call already ran as tool call ${previous}. Use the current result. Reuse earlier findings only where the evidence still matches.`
        )
      else if (!previous) s.repeats.set(key, event.id ?? key)
    }
    if (event.status !== "completed" || event.error || event.result?.isError || !isFileEdit(event.tool, event.input)) return
    s.repeats.clear()
    s.skillVersions.clear()
    if (s.reviewReminded || !event.result || event.result.isError ||
        event.agent === "ask" || event.agent === "plan" ||
        researchProfiles.includes(canonicalProfile(event.agent)) || !hasReviewSource(event)) return
    const child = await context.session.get?.({ sessionID: event.sessionID })
    if (child?.parentID) return
    appendNotice(event, "Harness: use the short pass in skills/shared/review-pass.md before staging or reporting source changes.")
    s.reviewReminded = true
  })

  return {
    startTurn(sessionID, { child = false } = {}) {
      const s = state(sessionID)
      s.taskClosed = false
      s.denial = undefined
      s.startedAt = Date.now()
      if (child) s.skills.clear()
      s.skillVersions.clear()
    },
    finishCompaction(sessionID, completed) {
      const s = sessions.get(sessionID)
      if (!s?.compacting) return
      s.compacting = false
      if (!completed) return
      s.resume = s.taskClosed ? null : new Set([...(s.resume ?? []), ...s.skills])
      s.skills.clear()
      s.skillVersions.clear()
      s.repeats.clear()
    },
    forgetSession(sessionID) {
      sessions.delete(sessionID)
    },
    finishTurn(sessionID) {
      if (!sessionID) return
    const s = state(sessionID)
      s.repeats.clear()
      s.reviewReminded = false
      s.dsmlLoopWarned = false
    }
  }
}
