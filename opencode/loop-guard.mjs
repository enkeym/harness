import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { contextPolicy } from "../ai-hooks/bin/context-policy.mjs"
import { boundToolResult } from "./output-bounds.mjs"
import { sanitizeMessageTexts } from "./dsml.mjs"
import { readAcceptance } from "./plan-store.mjs"

const policy = contextPolicy.opencode
const readTools = new Set(["read", "grep", "glob", "skill", "execute", "shell"])
const editTools = new Set(["edit", "write", "apply_patch", "patch"])
const repeatTools = new Set([
  "read",
  "grep",
  "glob",
  "shell",
  "execute",
  "skill",
  "webfetch",
  "websearch"
])
const softNotice = (reads, implementation) =>
  implementation
    ? `Harness progress guard: ${reads} read calls since the last file change. Stop gathering. Make the first edit named in the plan, or report a concrete blocker.`
    : `Harness progress guard: ${reads} read calls without a file change in this session. Stop gathering and reuse confirmed results. For an analysis-only task answer with the verified result or a concrete blocker; move to an edit only when the plan authorizes implementation.`
const hardNotice = (implementation) =>
  implementation
    ? "Harness progress guard: the read budget is exhausted. Do not start another read or shell command. Make the edit named in the plan now, or answer with the verified result or the exact blocker. Any read after this point is a repeated operation the user pays for."
    : "Harness progress guard: the read budget is exhausted without a file change in this session. Do not start another read or shell command for new material; reuse confirmed results and answer with the verified result or the exact blocker. Any further read is a repeated operation the user pays for."
const stopNotice = (implementation) =>
  implementation
    ? "Harness progress guard: the read checkpoint is reached without a file change. Name the current result, the exact remaining check and the gap; tools stay available, but do not repeat a lookup."
    : "Harness progress guard: the read checkpoint is reached without a file change. Verification tools stay available, but do not gather new material: answer with the verified result, or name the exact blocker and the next step."

const verificationRun =
  /(?:^|[\s;&|(`])(?:npm (?:run )?(?:test|check)|pnpm (?:run )?(?:test|check)|yarn (?:test|check)|node --test|pytest|cargo test|go test|make (?:test|check)|install\.sh --check)\b/
const gathersSources =
  /tokensave_read|tokensave_search|rag_search|harness_read_result|\bread\s*\(|\bgrep\s*\(|\bglob\s*\(/
const planningCall = /\btools\.brief_transition\b/
const discoveryCall = /\bsearch\s*\(\s*\{/

const editSucceeded = (event, code) =>
  event.status === "completed" &&
  !event.error &&
  (editTools.has(event.tool) ||
    (event.tool === "execute" && code.includes("tokensave_multi_str_replace")))

const verificationCall = (tool, input) => {
  const text =
    tool === "shell"
      ? typeof input?.command === "string"
        ? input.command
        : ""
      : tool === "execute" && typeof input?.code === "string"
        ? input.code
        : ""
  if (!text) return false
  if (planningCall.test(text)) return true
  if (gathersSources.test(text)) return false
  return verificationRun.test(text) || discoveryCall.test(text)
}

const stableKey = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableKey(value[key])}`)
      .join(",")}}`
  return JSON.stringify(value ?? null)
}

const retainedReadInput = (input) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null
  if (Object.keys(input).some((key) => !["path", "offset", "limit"].includes(key)))
    return null
  if (typeof input.path !== "string" || !input.path.trim()) return null
  if (!Number.isSafeInteger(input.offset) || input.offset < 1) return null
  if (!Number.isSafeInteger(input.limit) || input.limit < 1) return null
  return input
}

const sameObservation = (a, b) =>
  Boolean(a && b) &&
  a.real === b.real &&
  a.ino === b.ino &&
  a.mtimeNs === b.mtimeNs &&
  a.size === b.size &&
  a.digest === b.digest

const contentDigest = async (base, file) => {
  try {
    const root = await fs.realpath(base)
    const real = await fs.realpath(path.resolve(root, file))
    if (real !== root && !real.startsWith(root + path.sep)) return null
    const stat = await fs.stat(real)
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null
    const bytes = await fs.readFile(real)
    return {
      real,
      ino: stat.ino,
      mtimeNs: stat.mtimeNs,
      size: stat.size,
      text: bytes.toString("utf8"),
      digest: createHash("sha256").update(bytes).digest("hex")
    }
  } catch {
    return null
  }
}

const resultText = (event) => {
  const content = event.result?.content
  if (Array.isArray(content))
    return content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n")
  return typeof event.result === "string" ? event.result : ""
}

const readHeader = /^Read file (.+), lines (\d+)-(\d+)$/
const numberedRecord = /^(\d+):(?: (.*))?$/

const resultCoversObservation = async (event, observation, input, base) => {
  const [header = "", ...records] = resultText(event).split("\n")
  const declaration = readHeader.exec(header)
  if (!declaration || !records.length) return false
  const start = Number(declaration[2])
  if (start !== input.offset) return false
  if (Number(declaration[3]) !== start + records.length - 1) return false
  let declared
  try {
    declared = await fs.realpath(path.resolve(base, declaration[1]))
  } catch {
    return false
  }
  if (declared !== observation.real) return false
  const source = observation.text.split("\n")
  if (source[source.length - 1] === "") source.pop()
  const expected = Math.min(input.limit, source.length - (start - 1))
  if (expected <= 0 || records.length !== expected) return false
  return records.every((record, index) => {
    const match = numberedRecord.exec(record)
    return (
      Boolean(match) &&
      Number(match[1]) === start + index &&
      (match[2] ?? "") === source[start - 1 + index]
    )
  })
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

export async function registerLoopGuard(
  context,
  contextCache,
  { outputDir = undefined } = {}
) {
  const sessions = new Map()
  let currentSession = null
  const state = (sessionID) => {
    if (!sessions.has(sessionID))
      sessions.set(sessionID, {
        reads: 0,
        level: 0,
        edited: false,
        skills: new Set(),
        repeats: new Map(),
        retained: new Map(),
        pending: new Map(),
        lastCall: null,
        verification: null,
        resume: false,
        dsmlLoopWarned: false
      })
    return sessions.get(sessionID)
  }
  const sessionOf = (event) => event.sessionID ?? currentSession

  await context.session.hook("compaction", async (event) => {
    const s = state(sessionOf(event))
    s.resume = true
    s.reads = 0
    s.level = 0
    s.edited = false
    s.verification = null
    s.repeats.clear()
    s.retained.clear()
    s.pending.clear()
    s.lastCall = null
  })

  await context.session.hook("context", async (event) => {
    currentSession = event.sessionID ?? currentSession
    const s = state(sessionOf(event))
    if (Array.isArray(event.messages)) {
      const { changed, repeated } = sanitizeMessageTexts(event.messages)
      if (changed) {
        process.stderr.write(
          `Harness DSML guard: stripped leaked DSML markup from ${changed} outgoing message part(s).\n`
        )
      }
      if (repeated.length && !s.dsmlLoopWarned) {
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
    if (s.resume) {
      s.resume = false
      const reference = await contextCache.reference(sessionOf(event))
      event.messages.push({
        role: "user",
        content: [{ type: "text", text: [
          "Harness resume after compaction:",
          reference ||
            "No cached ranges. Do not rebuild the plan; use the compaction summary and the plan file.",
          s.skills.size
            ? `Active skills before compaction: ${[...s.skills].join(", ")}. Reload only a skill whose text is missing from the current context or has changed; a name alone does not prove its text is loaded.`
            : "",
          s.edited
            ? `Resume protocol: make the first source edit within ${policy.resumeEditBudget} tool calls. Do not call tokensave_read with mode="full". Read only named ranges you still need.`
            : `Resume protocol: continue the next unfinished step of the plan within ${policy.resumeEditBudget} tool calls; for analysis-only work that is the next research or verification step, not an edit the plan does not authorize. Do not call tokensave_read with mode="full". Read only named ranges you still need.`
        ]
          .filter(Boolean)
          .join("\n")
        }]
      })
    }
  })

  await context.tool.hook("execute.before", async (event) => {
    if (event.tool === "read") {
      const input = retainedReadInput(event.input)
      if (!input) return
      const s = state(sessionOf(event))
      const current = await contentDigest(context.location?.directory ?? process.cwd(), input.path)
      const entry = s.retained.get(stableKey(input))
      if (entry && s.lastCall === entry.id && sameObservation(current, entry))
        throw new Error(
          `Harness repeat guard: this exact read call already ran as tool call ${entry.id} and ${input.path} is unchanged since then. Reuse that result instead of repeating it.`
        )
      if (event.id) s.pending.set(event.id, current)
      return
    }
    if (event.tool !== "automation_list" || !event.input || typeof event.input !== "object")
      return
    const s = state(sessionOf(event))
    const key = `${event.tool}|${stableKey(event.input)}`
    const previous = s.repeats.get(key)
    if (previous && previous !== event.id)
      throw new Error(
        `Harness repeat guard: this exact ${event.tool} call already ran as tool call ${previous} since the last file change. Reuse that result instead of repeating it.`
      )
  })

  await context.tool.hook("execute.after", async (event) => {
    if (event.status === "completed")
      boundToolResult(event, outputDir === undefined ? undefined : { dir: outputDir })
    const s = state(sessionOf(event))
    if (event.id) s.lastCall = event.id
    const code = typeof event.input?.code === "string" ? event.input.code : ""
    if (event.tool === "read" && event.id) {
      const pre = s.pending.get(event.id)
      s.pending.delete(event.id)
      const input = retainedReadInput(event.input)
      if (event.status === "completed" && input && pre) {
        const base = context.location?.directory ?? process.cwd()
        const post = await contentDigest(base, input.path)
        if (
          sameObservation(pre, post) &&
          (await resultCoversObservation(event, post, input, base))
        )
          s.retained.set(stableKey(input), { id: event.id, ...post })
      }
    }
    if (
      event.tool === "automation_list" &&
      event.status === "completed" &&
      event.input &&
      typeof event.input === "object"
    ) {
      const key = `${event.tool}|${stableKey(event.input)}`
      if (!s.repeats.has(key)) s.repeats.set(key, event.id ?? key)
    }
    if (
      event.tool === "skill" &&
      event.status === "completed" &&
      typeof event.input?.id === "string"
    )
      s.skills.add(event.input.id)
    if (
      event.status === "completed" &&
      repeatTools.has(event.tool) &&
      event.input &&
      typeof event.input === "object"
    ) {
      const key = `${event.tool}|${stableKey(event.input)}`
      const previous = s.repeats.get(key)
      if (previous && previous !== event.id)
        appendNotice(
          event,
          `Harness repeat guard: this exact ${event.tool} call already ran as tool call ${previous} since the last file change. Reuse that result instead of repeating it.`
        )
      else if (!previous) s.repeats.set(key, event.id ?? key)
    }
    if (editSucceeded(event, code)) {
      s.edited = true
      s.reads = 0
      s.level = 0
      s.verification = null
      s.repeats.clear()
      s.retained.clear()
      s.pending.clear()
      s.lastCall = null
    } else if (
      readTools.has(event.tool) &&
      !verificationCall(event.tool, event.input)
    )
      s.reads++
    const level =
      s.reads >= policy.stopReads
        ? 3
        : s.reads >= policy.hardReads
          ? 2
          : s.reads >= policy.softReads
            ? 1
            : 0
    if (event.status === "completed" && level > s.level) {
      s.level = level
      const acceptance = level >= 2 && event.agent !== "plan"
        ? await readAcceptance(context, sessionOf(event)).catch(() => null)
        : null
      const criterion = acceptance?.pending[0]
      if (acceptance) {
        if (level === 3) s.verification = { warned: false }
        const next = criterion
          ? `Verify acceptance criterion ${criterion.id} with its specific source and check.`
          : acceptance.issues.length
            ? "Resolve the acceptance list issues in the task plan."
            : "Reconcile the plan and run the completion check."
        const reserve = level === 3
          ? ` The next ${policy.verificationReads} reads are a checkpoint, not a tool limit.`
          : ""
        appendNotice(event, `Harness progress guard: stop broad exploration. ${next}${reserve}`)
      } else {
        appendNotice(event, level === 3 ? stopNotice(s.edited) : level === 2 ? hardNotice(s.edited) : softNotice(s.reads, s.edited))
      }
    } else if (event.status === "completed" && s.verification && !s.verification.warned && s.reads >= policy.stopReads + policy.verificationReads) {
      s.verification.warned = true
      const acceptance = await readAcceptance(context, sessionOf(event)).catch(() => null)
      const criterion = acceptance?.pending[0]
      const next = criterion
        ? `Continue ${criterion.id} [${criterion.status}] with its exact check, or report the concrete blocker.`
        : "Follow the remaining acceptance work in the plan or run the completion check."
      appendNotice(event, `Harness progress guard: verification reserve exhausted; tools remain available. ${next} Reuse earlier results instead of repeating a lookup.`)
    }
  })

  return {
    finishTurn(sessionID) {
      const s = state(sessionID ?? currentSession)
      s.reads = 0
      s.level = 0
      s.edited = false
      s.verification = null
      s.repeats.clear()
      s.retained.clear()
      s.pending.clear()
      s.lastCall = null
    }
  }
}
