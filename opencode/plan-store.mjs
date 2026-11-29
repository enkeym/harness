import fs from "node:fs/promises"
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { cachePolicy } from "./cache-policy.mjs"
import { hash } from "../ai-hooks/bin/context-state.mjs"
import { serialByKey } from "./lifecycle-metrics.mjs"
import {
  parseMachineCheck,
  parseMachineCheckDeclaration,
  testInputFingerprint,
  testReceiptKey
} from "./test-receipts.mjs"
import {
  ensureProjectIgnore,
  inside,
  sessionExists,
  writePrivateText
} from "./local-state.mjs"

export const planKey = (sessionID) => `plan:${sessionID}`
export const planEditorAgent = "plan-editor"
export const planIndexKey = (id) => `plan-index:${id}`
export const steeringKey = (sessionID) => `plan-steering:${sessionID}`
const acceptanceSerial = serialByKey()
const rowBinding = (row) =>
  `${Number(row?.revision ?? 0)}:${normalize(row?.criterion ?? "")}`
export async function recordSteering(context, sessionID, text = "") {
  return acceptanceSerial(sessionID, async () => {
    const previous = await context.storage.get(steeringKey(sessionID))
    const entries = Array.isArray(previous) ? previous : previous ? [previous] : []
    const entry = { at: Date.now(), text }
    let plan = null
    try {
      plan = await readPlan(context, sessionID)
    } catch {}
    if (plan && !plan.completedAt && plan.stage === "implementation") {
      entry.planID = plan.id
      entry.rows = Object.fromEntries(
        (plan.acceptanceBaseline ?? [])
          .filter((row) => row.criterion)
          .map((row) => [row.id.toLowerCase(), rowBinding(row)])
      )
    }
    entries.push(entry)
    await context.storage.set(steeringKey(sessionID), entries.slice(-64))
  })
}
export const checkpointHeading = "## Checkpoint"
export const remainingHeading = "## Оставшиеся шаги"
export const acceptanceHeading = "## Acceptance criteria"
const objectiveHeading = "## Objective"
const acceptanceRow = /^- ([a-z0-9][a-z0-9.-]*) \[(closed|defect|not checked)\] (.+)$/i
const baselineMarker = /^baseline:\s*changed$/i
const checkField = /^check:\s+(test|source)\s+(.+)$/i
const inputsField = /^inputs:\s*(.+)$/i
const evidenceField = /^(test|source):\s*(.+)$/i
const testAnchorPattern =
  /(?:node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|pytest|cargo\s+test|go\s+test|[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?)/i
const scenarioPattern =
  /(?:-t\s+|--test-name-pattern\s+|::|"[^"]+"|'[^']+')/i
const successPattern = /\b(?:pass(?:ed)?|ok|green)\b|(?:^|\s)exit\s*0\b/i
const failurePattern =
  /\b(?:[1-9]\d*\s+failed|fail(?:ed|ure|ing|s)?|not\s+(?:passed|ok|green|pass)|not ok|red)\b|\b0\s+passed\b|(?:^|\s)exit\s*[1-9]\d*\b/i
const zeroTestPattern = /\b0\s+(?:tests?|executed|passed)\b/i
const historicalClause = /^\s*(?:previous\s+run|предыдущий\s+прогон)\s*:/iu
const delegationPrefix =
  /^\s*delegation\s+(?:rejected|refused|declined|cancelled|failed)\s*:\s*/i
const descriptiveStart =
  /\b(?:agent|child|subagent|executor|writer|process)\s+failed\s+to\s+start\b/gi
const currentOutcome = (result) =>
  String(result ?? "")
    .split(";")
    .filter((part) => !historicalClause.test(part))
    .map((part) => part.replace(delegationPrefix, "").replace(descriptiveStart, ""))
    .join("; ")
    .trim()
const sourceAnchorPattern =
  /^((?:\.{0,2}\/)?[\w@./-]+\.[a-z0-9]+)(?::([^\s]+)|#L(\d+)(?:-L?(\d+))?)$/i
const numericRange = /^(\d+)(?:-L?(\d+))?$/

const normalize = (text) => text.trim().replace(/\s+/g, " ").toLowerCase()
const protectLiterals = (text) => {
  const literals = []
  const masked = text.replace(/`[^`]*`|"[^"]*"|'[^']*'/g, (value) => {
    literals.push(value)
    return `\u0000${literals.length - 1}\u0000`
  })
  return {
    masked,
    restore: (value) =>
      value.replace(/\u0000(\d+)\u0000/g, (_, index) => literals[Number(index)])
  }
}
const presentation = (text) => {
  const { masked, restore } = protectLiterals(String(text ?? "").trim())
  let value = masked
    .replace(
      /(?<![\p{L}\p{N}_])\*\*(?=\S)([^*]*?\S)\*\*(?![\p{L}\p{N}_])/gu,
      "$1"
    )
    .replace(/\s+/g, " ")
    .trim()
  if (value.endsWith(".")) {
    const before = value.slice(0, -1).trimEnd()
    const last = before.split(" ").at(-1) ?? ""
    const placeholder = /^\u0000\d+\u0000$/.test(last)
    const meaningful =
      /:\/\//.test(last) ||
      /[\\/]/.test(last) ||
      (!placeholder && /\./.test(last))
    if (!meaningful && before) value = before
  }
  return restore(value)
}
const hasCaseSensitiveSyntax = (text) =>
  /`[^`]*[A-Za-z][^`]*`|"[^"]*[A-Za-z][^"]*"|'[^']*[A-Za-z][^']*'|https?:\/\/\S*[A-Za-z]\S*|(?:^|\s)(?:\.{0,2}\/|\/)?[^\s]*[\\/][^\s]*[A-Za-z][^\s]*|(?:^|\s)[\w@-]+(?:\.[a-z0-9]+)+(?=\s|$)|(?:^|\s)__\w+__(?=\s|$)/.test(
    text
  )
const criterionComparison = (criterion, baselineRow) => {
  const current = presentation(criterion)
  if (baselineRow.text != null)
    return current === presentation(baselineRow.text) ? "same" : "changed"
  if (hasCaseSensitiveSyntax(baselineRow.criterion)) return "ambiguous"
  const legacy = presentation(baselineRow.criterion)
  if (current === legacy) return "same"
  if (current.toLowerCase() === legacy.toLowerCase()) return "ambiguous"
  return "changed"
}
const normalizeAnchor = (text) => text.trim()
const checkKey = (check) =>
  check
    ? `${check.kind}:${normalizeAnchor(check.anchor)}:${(check.inputs ?? []).join(",")}`
    : ""
const criterionHash = (row) =>
  hash(
    JSON.stringify({
      criterion: normalize(row.criterion ?? ""),
      check: checkKey(row.check),
      revision: Number(row.revision ?? 0)
    })
  )

const splitEvidence = (text) => {
  const parts = text.split(/\s*=>\s*/)
  return parts.length > 1
    ? { anchor: parts[0].trim(), result: parts.slice(1).join(" => ").trim() }
    : { anchor: text.trim(), result: "" }
}

const changeDirective =
  /(?<![\p{L}\p{N}_])(?:change|update|replace|set|rewrite|make|use|измени|изменить|замени|заменить|смени|сменить|меняй|менять|обнови|обновить|перепиши|переписать|установи|установить|исправь|исправить|поменяй|поменять)(?![\p{L}\p{N}_])/iu
const changeProhibition =
  /(?:^|[\s,;:—–-])(?:не|not|never|don't|do not|no)\s+(?:\S+\s+){0,4}(?:change|update|replace|set|rewrite|make|use|измен|замен|смен|обнов|перепис|установ|исправ|меня)/i

const revokeDirective =
  /(?:^|[\s,;:—–-])(?:cancel|revoke|withdraw|отмени|отменить|отзови|отозвать)\s+(?:the\s+)?(?:approval|consent|согласие)(?:\s+(?:for|of|on|from|для|на))?\s*/giu

const escapeID = (value) =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const directiveFiller =
  /^(?:[\s:,"'«»“”()\[\]—–-]|(?:the|a|an|criterion|row|item|пункт|критерий|строк[а-яё]*)(?![\p{L}\p{N}_]))*$/iu
const quotedRange = /```[\s\S]*?```|~~~[\s\S]*?~~~|«[^»]*»|“[^”]*”|"[^"]*"|`[^`]*`|'[^']*'/g
const insideQuote = (text, index) => {
  for (const match of text.matchAll(quotedRange))
    if (index > match.index && index < match.index + match[0].length)
      return true
  return false
}

const clauseBounds = (text, index) => {
  const before = text.slice(0, index)
  const start =
    Math.max(
      before.lastIndexOf(". "),
      before.lastIndexOf("! "),
      before.lastIndexOf("? "),
      before.lastIndexOf("; "),
      before.lastIndexOf("\n")
    ) + 1
  const rest = text.slice(index)
  const ends = [". ", "! ", "? ", "; ", "\n"]
    .map((separator) => rest.indexOf(separator))
    .filter((offset) => offset !== -1)
  return {
    start,
    end: ends.length ? index + Math.min(...ends) : text.length
  }
}

const newTextFiller =
  /^(?:[\s:,\-—–"'«»“”()[\]]|(?:to|into|на|as|равно)(?![\p{L}\p{N}_]))*/iu

const unwrapQuotes = (value) => {
  const quoted =
    /^(?:"([^"]*)"|«([^»]*)»|“([^”]*)”|'([^']*)'|`([^`]*)`)$/u.exec(value)
  if (!quoted) return value
  return quoted.slice(1).find((part) => part !== undefined) ?? value
}

const checkApprovalDirective =
  /(?:^|[\s,;:—–-])(?:change|update|replace|set|rewrite|измени|изменить|замени|заменить|смени|сменить|обнови|обновить|поменяй|поменять)\s+(?:check|проверку|проверка|проверки)(?![\p{L}\p{N}_])\s+/giu

const checkTargetClause = new RegExp(checkApprovalDirective.source, "iu")

const steeringDecision = (text, id, ids = [id]) => {
  const known = [...new Set(ids.map(String))]
  if (!known.length) return null
  const idPattern = new RegExp(
    `(?<![\\w.-])(?:${known
      .sort((left, right) => right.length - left.length)
      .map(escapeID)
      .join("|")})(?![\\w.-])`,
    "gi"
  )
  let decision = null
  for (const directive of text.matchAll(
    new RegExp(changeDirective.source, "giu")
  )) {
    if (insideQuote(text, directive.index)) continue
    const { start, end } = clauseBounds(text, directive.index)
    const clause = text.slice(start, end)
    if (checkTargetClause.test(clause)) continue
    const localDirective = directive.index - start
    const localEnd = localDirective + directive[0].length
    const matches = [...clause.matchAll(idPattern)].map((match) => ({
      index: match.index,
      end: match.index + match[0].length,
      id: match[0]
    }))
    const next = matches.find(
      (match) =>
        match.index >= localEnd &&
        directiveFiller.test(clause.slice(localEnd, match.index))
    )
    let target = next
    if (!target) {
      const previous = matches
        .filter((match) => match.end <= localDirective)
        .at(-1)
      if (
        previous &&
        directiveFiller.test(clause.slice(previous.end, localDirective))
      )
        target = previous
    }
    if (!target || target.id.toLowerCase() !== String(id).toLowerCase())
      continue
    if (changeProhibition.test(clause)) {
      decision = { kind: "refuse", criterion: null }
      continue
    }
    const tail = unwrapQuotes(
      clause.slice(Math.max(target.end, localEnd)).replace(newTextFiller, "").trim()
    )
    if (tail)
      decision = { kind: "approve", criterion: normalize(tail), text: tail }
  }
  if (decision) return decision
  for (const directive of text.matchAll(
    new RegExp(revokeDirective.source, "giu")
  )) {
    if (insideQuote(text, directive.index)) continue
    const { start, end } = clauseBounds(text, directive.index)
    const clause = text.slice(start, end)
    const localEnd = directive.index - start + directive[0].length
    const target = [...clause.matchAll(idPattern)].find(
      (match) =>
        match.index >= localEnd &&
        directiveFiller.test(clause.slice(localEnd, match.index))
    )
    if (target && target[0].toLowerCase() === String(id).toLowerCase())
      return { kind: "refuse", criterion: null }
  }
  return decision
}

const checkApprovalDecision = (text, id, ids = [id]) => {
  const known = [...new Set(ids.map(String))]
  if (!known.length) return null
  const idPattern = new RegExp(
    `^(${known
      .sort((left, right) => right.length - left.length)
      .map(escapeID)
      .join("|")})(?![\\w.-])\\s*:\\s*`,
    "iu"
  )
  let decision = null
  for (const directive of text.matchAll(checkApprovalDirective)) {
    if (insideQuote(text, directive.index)) continue
    const { start, end } = clauseBounds(text, directive.index)
    const clause = text.slice(start, end)
    const localEnd =
      directive.index - start + directive[0].length
    const tail = clause.slice(localEnd).trimStart()
    const match = idPattern.exec(tail)
    if (!match || match[1].toLowerCase() !== String(id).toLowerCase())
      continue
    if (changeProhibition.test(clause)) {
      decision = { kind: "refuse" }
      continue
    }
    const body = unwrapQuotes(
      tail.slice(match[0].length).trim()
    )
    const parts = body.split(/\s*\|\s*inputs?\s*:\s*/iu)
    const spec = /^(test|source)\s+([\s\S]+)$/iu.exec(parts[0].trim())
    if (!spec) continue
    const inputs = (parts[1] ?? "")
      .split(",")
      .map((value) => unwrapQuotes(value.trim()))
      .filter(Boolean)
    decision = {
      kind: "approve",
      check: {
        kind: spec[1].toLowerCase(),
        anchor: unwrapQuotes(spec[2].trim()),
        ...(inputs.length ? { inputs } : {})
      }
    }
  }
  return decision
}

const sameCheck = (left, right) =>
  Boolean(left && right) &&
  left.kind === right.kind &&
  normalizeAnchor(left.anchor) === normalizeAnchor(right.anchor) &&
  (left.inputs ?? []).map((value) => value.trim()).join(",") ===
    (right.inputs ?? []).map((value) => value.trim()).join(",")

const checkApprovalHint = (id, check) =>
  check
    ? `Change check ${id}: ${check.kind} ${check.anchor}${
        check.inputs?.length ? ` | inputs: ${check.inputs.join(", ")}` : ""
      }`
    : `Change check ${id}: <kind> <exact anchor>`

const evidenceKey = (evidence) =>
  evidence
    ? `${evidence.kind}:${normalizeAnchor(evidence.anchor)}:${normalize(evidence.result ?? "")}`
    : null

const parseAcceptanceDetail = (detail) => {
  const parts = detail.split(" | ")
  const criterion = parts.shift().trim()
  let changed = false
  let check = null
  let inputs = []
  let evidence = null
  for (const part of parts) {
    const text = part.trim()
    if (baselineMarker.test(text)) {
      changed = true
      continue
    }
    const declared = checkField.exec(text)
    if (declared) {
      check = { kind: declared[1].toLowerCase(), anchor: declared[2].trim() }
      continue
    }
    const declaredInputs = inputsField.exec(text)
    if (declaredInputs) {
      inputs = declaredInputs[1]
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
      continue
    }
    const parsed = evidenceField.exec(text)
    if (parsed) {
      evidence = {
        kind: parsed[1].toLowerCase(),
        ...splitEvidence(parsed[2]),
        raw: text
      }
    }
  }
  if (check && inputs.length) check.inputs = inputs
  return { criterion, changed, check, evidence }
}

const validateTestEvidence = ({ anchor, result }) => {
  const outcome = currentOutcome(result).replace(/\b0\s+failed\b/gi, "")
  return (
    testAnchorPattern.test(anchor) &&
    scenarioPattern.test(anchor) &&
    Boolean(outcome) &&
    successPattern.test(outcome) &&
    !failurePattern.test(outcome) &&
    !zeroTestPattern.test(outcome)
  )
}

const validateTestCheck = (anchor) =>
  testAnchorPattern.test(anchor) && scenarioPattern.test(anchor)

const sourceAnchorText = (anchor, root) => {
  const match = sourceAnchorPattern.exec(anchor)
  if (!match) return null
  const file = path.resolve(root, match[1])
  if (!inside(root, file)) return null
  try {
    if (!statSync(file).isFile()) return null
    const text = readFileSync(file, "utf8")
    const count = text.length
      ? text.split(/\r?\n/).length - (/(?:\r?\n)$/.test(text) ? 1 : 0)
      : 0
    const start = match[3] ? Number(match[3]) : null
    const end = match[4] ? Number(match[4]) : start
    if (start !== null)
      return Number.isSafeInteger(start) &&
        Number.isSafeInteger(end) &&
        start >= 1 &&
        end >= start &&
        end <= count
        ? text
        : null
    const target = match[2]
    const range = numericRange.exec(target)
    if (range) {
      const first = Number(range[1])
      const last = range[2] ? Number(range[2]) : first
      return Number.isSafeInteger(first) &&
        Number.isSafeInteger(last) &&
        first >= 1 &&
        last >= first &&
        last <= count
        ? text
        : null
    }
    if (target.length < 2) return null
    const code = text
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/[^\n]*/g, " ")
      .replace(/"(?:\\.|[^"\\])*"/g, " ")
      .replace(/'(?:\\.|[^'\\])*'/g, " ")
      .replace(/`(?:\\.|[^`\\])*`/g, " ")
    const symbol = new RegExp(
      `(?<![\\w$])${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`
    )
    return symbol.test(code) ? text : null
  } catch {
    return null
  }
}

const validateSourceCheck = (anchor) => {
  const match = sourceAnchorPattern.exec(anchor)
  if (!match) return false
  if (match[3])
    return (
      Number(match[3]) >= 1 &&
      (!match[4] || Number(match[4]) >= Number(match[3]))
    )
  const target = match[2]
  if (!target) return false
  const range = numericRange.exec(target)
  if (range)
    return (
      Number(range[1]) >= 1 &&
      (!range[2] || Number(range[2]) >= Number(range[1]))
    )
  return target.length >= 2
}

const validateSourceEvidence = ({ anchor, result }, root) =>
  result.length >= 3 && sourceAnchorText(anchor, root) !== null

export const planPath = (plan) => path.relative(plan.root, plan.file)

export const planTarget = (plan, directory) => {
  const root = typeof directory === "string" ? path.resolve(directory) : null
  return root === plan.root ? planPath(plan) : plan.file
}

export const planReference = (plan, directory) =>
  `Task plan: ${planTarget(plan, directory)}\nThe plan file is the single source of the objective, decisions, checkpoint and remaining steps. Read it and continue the first unfinished step there. Do not restate its content in this message.`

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

const objectiveSection = (text) =>
  /^##\s/m.test(text) ? text.trim() : `${objectiveHeading}\n\n${text.trim()}`

const indexPlan = (context, plan) =>
  context.storage.set(planIndexKey(plan.id), {
    version: 1,
    id: plan.id,
    file: plan.file,
    root: plan.root,
    sessionID: plan.sessionID,
    updatedAt: plan.updatedAt
  })

const sectionRange = (lines, heading) => {
  const start = lines.findIndex((line) => line.trimEnd() === heading)
  if (start === -1) return null
  const next = lines.findIndex(
    (line, index) => index > start && /^##\s/.test(line)
  )
  return { start, end: next === -1 ? lines.length : next }
}

const sectionContent = (text, heading) => {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const range = sectionRange(lines, heading)
  return range
    ? lines.slice(range.start + 1, range.end).join("\n").trim()
    : ""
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
    if (!(await fs.lstat(plan.file)).isFile())
      throw new Error("Managed plan must be a regular file")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    throw Object.assign(
      new Error(
        `Managed plan file is missing: ${plan.file}. Restore it before completing the task.`
      ),
      { code: "ERR_MISSING_PLAN", planPath: plan.file }
    )
  }
  return plan
}

async function acceptanceFrom(text, { baseline = [], root, receiptFor } = {}) {
  const section = sectionContent(text, acceptanceHeading)
  const issues = []
  const pending = []
  const changed = []
  const rows = []
  const ids = new Map()
  const approved = new Map(
    baseline.filter((row) => row.criterion).map((row) => [row.id.toLowerCase(), row])
  )
  for (const line of section.split("\n").map(line => line.trim()).filter(Boolean)) {
    const match = acceptanceRow.exec(line)
    if (!match) {
      issues.push(`Invalid acceptance row; use \`- ID [not checked] criterion\`: ${line}`)
      continue
    }
    const [, id, rawStatus, detail] = match
    const key = id.toLowerCase()
    if (ids.has(key)) {
      issues.push(`Duplicate acceptance criterion ${id}`)
      continue
    }
    ids.set(key, id)
    const status = rawStatus.toLowerCase()
    const parsed = parseAcceptanceDetail(detail)
    const { criterion, check, evidence } = parsed
    if (!criterion) issues.push(`${id} has no acceptance criterion`)
    const baselineRow = approved.get(key)
    if (!check && !baselineRow?.check)
      issues.push(
        `${id} needs a declared check: test <scenario> or source <anchor> before implementation`
      )
    if (check?.kind === "test" && !validateTestCheck(check.anchor))
      issues.push(
        `${id} declared test check needs an exact scenario/command: ${check.anchor}`
      )
    else if (
      check?.kind === "test" &&
      check.inputs?.some(
        (input) =>
          typeof input !== "string" ||
          !input.trim() ||
          !inside(root, path.resolve(root, input))
      )
    )
      issues.push(`${id} declared test inputs must stay inside the project`)
    else if (check?.kind === "source" && !validateSourceCheck(check.anchor))
      issues.push(
        `${id} declared source check needs an exact file, symbol or range: ${check.anchor}`
      )
    let activeCheck = check
    if (baselineRow) {
      const comparison = criterionComparison(criterion, baselineRow)
      if (comparison !== "same") {
        if (!parsed.changed) {
          issues.push(
            comparison === "ambiguous"
              ? `${id} legacy criterion lost its original case; approve the exact current text explicitly`
              : `${id} criterion changed from its approved baseline; mark the requirement change explicitly`
          )
          continue
        }
        changed.push({
          id,
          criterion,
          check,
          evidence,
          rawLine: line,
          ambiguous: comparison === "ambiguous"
        })
        activeCheck = check ?? baselineRow.check
        pending.push({
          id,
          status: "not checked",
          reason: "requirement changed explicitly; run its check again"
        })
        rows.push({
          id,
          status,
          criterion,
          check: activeCheck,
          evidence,
          changed: true,
          criterionHash: null
        })
        continue
      }
      if (
        baselineRow.check &&
        check &&
        checkKey(baselineRow.check) !== checkKey(check)
      ) {
        issues.push(
          `${id} check changed from its approved baseline; mark the requirement change explicitly`
        )
        continue
      }
      if (!activeCheck) activeCheck = baselineRow.check
    }
    const rowCriterionHash = baselineRow
      ? criterionHash(baselineRow)
      : criterionHash({ criterion, check: activeCheck, revision: 1 })
    if (status === "closed") {
      const mismatch =
        activeCheck &&
        (activeCheck.kind !== evidence?.kind ||
          normalizeAnchor(activeCheck.anchor) !== normalizeAnchor(evidence?.anchor ?? ""))
      const stale =
        baselineRow?.invalidatedEvidence &&
        evidence &&
        evidenceKey(evidence) === evidenceKey(baselineRow.invalidatedEvidence)
      const machine = activeCheck ? parseMachineCheck(activeCheck, root) : null
      const machineChecked = Boolean(
        machine ||
          baselineRow?.machine ||
          (baselineRow?.check &&
            parseMachineCheckDeclaration(baselineRow.check, root))
      )
      if (stale) {
        issues.push(
          `${id} evidence predates the requirement change; run the check again`
        )
      } else if (machineChecked) {
        if (!machine)
          issues.push(
            `${id} machine check needs a recorded passing test run; its test file or inputs are missing or unreadable`
          )
        else {
          const receipt = receiptFor
            ? await receiptFor(id, activeCheck, baselineRow, rowCriterionHash)
            : null
          if (!receipt)
            issues.push(
              `${id} machine check needs a recorded passing test run for ${activeCheck.anchor}`
            )
        }
      } else if (!evidence) {
        pending.push({
          id,
          status: "not checked",
          reason: "missing specific test: or source: evidence"
        })
      } else if (
        evidence.kind === "test" &&
        validateTestCheck(evidence.anchor) &&
        mismatch
      ) {
        issues.push(
          `${id} evidence does not match its declared ${activeCheck.kind} check ${activeCheck.anchor}`
        )
      } else if (
        evidence.kind === "test" &&
        !validateTestEvidence(evidence)
      ) {
        issues.push(
          `${id} test evidence needs an exact scenario/command anchor and observed result: ${evidence.raw}`
        )
      } else if (
        evidence.kind === "source" &&
        !validateSourceEvidence(evidence, root)
      ) {
        issues.push(
          `${id} source evidence needs an existing file, symbol or range and an established finding: ${evidence.raw}`
        )
      } else if (mismatch) {
        issues.push(
          `${id} evidence does not match its declared ${activeCheck.kind} check ${activeCheck.anchor}`
        )
      }
    } else {
      pending.push({ id, status })
    }
    rows.push({
      id,
      status,
      criterion,
      check: activeCheck,
      evidence,
      changed: false,
      criterionHash: rowCriterionHash
    })
  }
  if (!section) issues.push(`Add ${acceptanceHeading} to the task plan before completing`)
  else if (!rows.length) issues.push(`Add at least one acceptance criterion to ${acceptanceHeading}`)
  return { ids, issues, pending, rows, changed }
}

const snapshotAcceptance = (rows, root) =>
  rows.map((row) => {
    const check =
      row.check ??
      (row.evidence
        ? { kind: row.evidence.kind, anchor: row.evidence.anchor }
        : null)
    const revision = Number(row.revision ?? 1)
    return {
      id: row.id,
      criterion: normalize(row.criterion),
      text: row.criterion.trim(),
      check,
      machine: Boolean(check && parseMachineCheckDeclaration(check, root)),
      revision,
      criterionHash: criterionHash({ criterion: row.criterion, check, revision }),
      evidence: row.evidence
        ? {
            kind: row.evidence.kind,
            anchor: row.evidence.anchor,
            result: row.evidence.result,
            raw: row.evidence.raw
          }
        : null
    }
  })

export async function readAcceptance(context, sessionID, options = {}) {
  return acceptanceSerial(sessionID, () =>
    acceptanceSnapshot(context, sessionID, options)
  )
}

const acceptanceSnapshot = async (context, sessionID, { apply = false } = {}) => {
  const plan = await readPlan(context, sessionID)
  if (plan?.stage !== "implementation" || plan.completedAt) return null

  let text = await fs.readFile(plan.file, "utf8")
  let baseline =
    plan.acceptanceBaseline ??
    (plan.acceptanceIDs ?? []).map((id) => ({ id, criterion: "", check: null }))
  const receiptFor = async (criterionID, check, baselineRow, rowCriterionHash) => {
    const spec = parseMachineCheck(check, plan.root)
    if (!spec) return null
    const receipt = await context.storage.get(
      testReceiptKey(sessionID, plan.id, criterionID)
    )
    if (!receipt || receipt.checkHash !== spec.checkHash) return null
    if (receipt.isolated === true && (receipt.ok !== true || receipt.stale === true))
      return null
    const expectedCriterionHash =
      baselineRow?.criterionHash ?? rowCriterionHash
    if (
      expectedCriterionHash &&
      receipt.criterionHash !== expectedCriterionHash
    )
      return null
    try {
      const current = testInputFingerprint(plan.root, spec.inputs)
      if (JSON.stringify(current) !== JSON.stringify(receipt.inputs)) return null
    } catch {
      return null
    }
    return receipt
  }
  let acceptance = await acceptanceFrom(text, {
    baseline,
    root: plan.root,
    receiptFor
  })
  if (apply && acceptance.changed.length) {
    const steering = await context.storage.get(steeringKey(sessionID))
    const recent = (Array.isArray(steering) ? steering : steering ? [steering] : [])
      .map((entry) =>
        typeof entry === "string"
          ? { at: 0, text: entry }
          : {
              at: Number(entry?.at) || 0,
              text: typeof entry?.text === "string" ? entry.text : "",
              planID: entry?.planID,
              rows: entry?.rows
            }
      )
    const knownIDs = [...acceptance.ids.values()]
    const approved = new Map(
      baseline
        .filter((row) => row.criterion)
        .map((row) => [row.id.toLowerCase(), row])
    )
    const decisionFor = (change) => {
      const key = change.id.toLowerCase()
      const row = approved.get(key)
      if (!row) return { decision: null, checkDecision: null, seen: false }
      const binding = rowBinding(row)
      let decision = null
      let checkDecision = null
      let seen = false
      for (const entry of recent) {
        if (entry.planID !== plan.id || !entry.rows) continue
        if (entry.rows[key] !== binding) continue
        seen = true
        const found = steeringDecision(entry.text, change.id, knownIDs)
        if (found) decision = found
        const foundCheck = checkApprovalDecision(
          entry.text,
          change.id,
          knownIDs
        )
        if (foundCheck) checkDecision = foundCheck
      }
      return { decision, checkDecision, seen }
    }
    const evaluated = acceptance.changed.map((change) => ({
      change,
      ...decisionFor(change)
    }))
    const checkChanged = (change) => {
      const previous = approved.get(change.id.toLowerCase())?.check ?? null
      const next = change.check ?? null
      if (!next || !previous) return Boolean(next) !== Boolean(previous)
      return !sameCheck(previous, next)
    }
    const authorized = ({ change, decision }) => {
      if (decision?.kind !== "approve") return false
      if (change.ambiguous)
        return (
          presentation(decision.text ?? "") === presentation(change.criterion)
        )
      return decision.criterion === normalize(change.criterion)
    }
    const checkAuthorized = ({ change, checkDecision }) =>
      !checkChanged(change) ||
      (checkDecision?.kind === "approve" &&
        sameCheck(checkDecision.check, change.check))
    const unauthorized = evaluated.filter((entry) => !authorized(entry))
    for (const { change, seen } of unauthorized)
      acceptance.issues.push(
        seen
          ? `${change.id} requirement change needs an explicit new criterion in a user message after the approved baseline`
          : `${change.id} requirement change needs a new user message after the approved baseline`
      )
    const unauthorizedCheck = evaluated.filter(
      (entry) =>
        authorized(entry) &&
        !checkAuthorized(entry)
    )
    for (const { change, checkDecision, seen } of unauthorizedCheck)
      acceptance.issues.push(
        checkDecision?.kind === "approve"
          ? `${change.id} check change needs its own explicit approval matching ${checkApprovalHint(
              change.id,
              change.check
            )} exactly`
          : seen
            ? `${change.id} check change needs its own explicit approval in a user message: ${checkApprovalHint(
                change.id,
                change.check
              )}`
            : `${change.id} check change needs a new user message with its own explicit approval: ${checkApprovalHint(
                change.id,
                change.check
              )}`
      )
    acceptance.changed = evaluated
      .filter(
        (entry) => authorized(entry) && checkAuthorized(entry)
      )
      .map(({ change }) => change)
    if (acceptance.changed.length) {
      for (const change of acceptance.changed) {
        const previous = approved.get(change.id.toLowerCase())
        const activeCheck = change.check ?? previous?.check
        const revision = Number(previous?.revision ?? 0) + 1
        approved.set(change.id.toLowerCase(), {
          id: change.id,
          criterion: normalize(change.criterion),
          text: change.criterion,
          check: activeCheck ?? null,
          machine: Boolean(
            activeCheck &&
              parseMachineCheckDeclaration(activeCheck, plan.root)
          ),
          revision,
          criterionHash: criterionHash({
            criterion: change.criterion,
            check: activeCheck,
            revision
          }),
          evidence: null,
          invalidatedEvidence:
            change.evidence ?? previous?.evidence ?? previous?.invalidatedEvidence ?? null
        })
        const replacement = `- ${change.id} [not checked] ${change.criterion}${
          activeCheck
            ? ` | check: ${activeCheck.kind} ${activeCheck.anchor}${
                activeCheck.inputs?.length
                  ? ` | inputs: ${activeCheck.inputs.join(", ")}`
                  : ""
              }`
            : ""
        }`
        text = text.replace(change.rawLine, replacement)
      }
      await writePrivateText(plan.file, text)
      baseline = [...approved.values()]
      const updated = {
        ...plan,
        acceptanceBaseline: baseline,
        acceptanceBaselineAt: Date.now(),
        updatedAt: Date.now()
      }
      await context.storage.set(planKey(sessionID), updated)
      await indexPlan(context, updated)
      const changedIDs = new Set(acceptance.changed.map((change) => change.id))
      acceptance = await acceptanceFrom(text, {
        baseline,
        root: plan.root,
        receiptFor
      })
      acceptance.pending = acceptance.pending.map((problem) =>
        changedIDs.has(problem.id)
          ? {
              ...problem,
              reason: "requirement changed explicitly; run its check again"
            }
          : problem
      )
    }
  }
  for (const id of plan.acceptanceIDs ?? []) {
    if (!acceptance.ids.has(id.toLowerCase()))
      acceptance.issues.push(`Missing original acceptance criterion ${id}`)
  }
  return acceptance
}

export async function completePlan(context, sessionID) {
  const plan = await readPlan(context, sessionID)
  if (!plan) return null
  if (plan.completedAt) return plan
  return acceptanceSerial(sessionID, async () => {
    const current = await readPlan(context, sessionID)
    if (!current) return null
    if (current.completedAt) return current
    const revoked = await revokedApproval(context, sessionID, current)
    if (revoked)
      throw new Error(`${revoked} requirement changed explicitly; run its exact check again before reporting completion.`)
    const completed = { ...current, completedAt: Date.now(), updatedAt: Date.now() }
    await context.storage.set(planKey(sessionID), completed)
    await indexPlan(context, completed)
    return completed
  })
}

const revokedApproval = async (context, sessionID, plan) => {
  const baseline = plan.acceptanceBaseline ?? []
  const changed = baseline.filter((row) => Number(row.revision ?? 1) > 1)
  if (!changed.length) return null
  const previous = await context.storage.get(steeringKey(sessionID))
  const entries = (Array.isArray(previous) ? previous : previous ? [previous] : []).map(
    (entry) =>
      typeof entry === "string"
        ? { at: 0, text: entry }
        : {
            at: Number(entry?.at) || 0,
            text: typeof entry?.text === "string" ? entry.text : "",
            planID: entry?.planID,
            rows: entry?.rows
          }
  )
  const ids = baseline.map((row) => row.id)
  for (const row of changed) {
    const key = row.id.toLowerCase()
    const binding = rowBinding(row)
    let decision = null
    let seen = false
    for (const entry of entries) {
      if (entry.planID !== plan.id || !entry.rows) continue
      if (entry.rows[key] !== binding) continue
      seen = true
      const found = steeringDecision(entry.text, row.id, ids)
      if (found) decision = found
    }
    if (seen && decision?.kind === "refuse") return row.id
  }
  return null
}

export async function acceptanceStatus(context, sessionID) {
  let plan
  try {
    plan = await readPlan(context, sessionID)
  } catch (error) {
    if (error.code !== "ERR_MISSING_PLAN") throw error
    return {
      kind: "missing",
      path: error.planPath,
      message: `Task acceptance is unfinished: the managed plan file is missing at ${error.planPath}. Restore it instead of treating the task as complete.`
    }
  }
  if (!plan || plan.stage !== "implementation" || plan.completedAt) return null
  const acceptance = await readAcceptance(context, sessionID)
  if (!acceptance) return null
  if (!acceptance.issues.length && !acceptance.pending.length)
    return {
      kind: "unfinalized",
      planID: plan.id,
      message:
        "Task acceptance is not finalized: every criterion is checked but context_cache(action=complete) was not called. Finalize it before reporting completion."
    }
  const first = acceptance.pending[0]?.id ?? acceptance.issues[0]
  return {
    kind: "unfinished",
    planID: plan.id,
    first,
    criterion: acceptance.pending[0]?.id ?? null,
    message: `Task acceptance is unfinished: ${first}. Finish its exact check before reporting completion.`
  }
}

export async function createPlan(
  context,
  { sessionID, directory, objective, stage }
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
  await writePrivateText(
    file,
    `${checkpointHeading}\n\n${checkpointFor(text)}\n\n${objectiveSection(text)}\n`
  )
  const plan = {
    version: 1,
    id,
    file,
    root,
    sessionID,
    ownership: "managed",
    stage,
    updatedAt: Date.now()
  }
  await context.storage.set(planKey(sessionID), plan)
  await indexPlan(context, plan)
  return plan
}

export async function ensurePlan(context, options) {
  const plan = await readPlan(context, options.sessionID)
  return plan && !plan.completedAt ? plan : createPlan(context, options)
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
  const id = path.basename(target, ".md")
  const indexed = await context.storage.get(planIndexKey(id))
  if (indexed?.sessionID && indexed.sessionID !== sessionID)
    throw new Error("Plan is bound to another session")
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
  await context.storage.set(planKey(sessionID), plan)
  return plan
}

export async function updatePlan(
  context,
  { sessionID, remaining, checkpoint, stage = "implementation" }
) {
  const plan = await readPlan(context, sessionID)
  if (!plan || plan.completedAt) return null
  let acceptanceIDs = plan.acceptanceIDs
  let acceptanceBaseline = plan.acceptanceBaseline
  let acceptanceBaselineAt = plan.acceptanceBaselineAt
  const startingImplementation = stage === "implementation" && plan.stage !== stage
  if (startingImplementation || remaining?.trim() || checkpoint?.trim()) {
    const original = await fs.readFile(plan.file, "utf8")
    const current = sectionContent(original, checkpointHeading)
    const fillsRemaining = remaining?.trim() && !sectionContent(original, remainingHeading)
    let text = original
    if (fillsRemaining)
      text = replaceSection(text, remainingHeading, remaining)
    if (checkpoint?.trim())
      text = replaceSection(text, checkpointHeading, checkpointFor(checkpoint))
    else if (!current || (fillsRemaining && plan.ownership === "managed" && current === initialCheckpoint(original)))
      text = replaceSection(text, checkpointHeading, checkpointFor(remaining ?? ""))
    if (startingImplementation) {
      const acceptance = await acceptanceFrom(text, { root: plan.root })
      if (acceptance.issues.length)
        throw new Error(
          `Plan is not ready for implementation: ${acceptance.issues.join("; ")}. Stay in planning and fix the plan; do not transfer again.`
        )
      acceptanceBaseline = snapshotAcceptance(acceptance.rows, plan.root)
      acceptanceIDs = [...acceptance.ids.values()]
      acceptanceBaselineAt = Date.now()
    }
    if (text !== original) await writePrivateText(plan.file, text)
  }
  const updated = {
    ...plan,
    stage,
    ...(acceptanceIDs?.length ? { acceptanceIDs } : {}),
    ...(acceptanceBaseline?.length ? { acceptanceBaseline } : {}),
    ...(acceptanceBaselineAt ? { acceptanceBaselineAt } : {}),
    updatedAt: Date.now()
  }
  await context.storage.set(planKey(sessionID), updated)
  await indexPlan(context, updated)
  return updated
}

const planEditorCheck = (value, root) => {
  const match = /^(test|source)\s+(.+)$/i.exec(String(value ?? "").trim())
  if (!match) throw new Error("A declared check must start with test or source.")
  const [declaration, inputsText] = match[2].split(" | inputs: ")
  const check = { kind: match[1].toLowerCase(), anchor: declaration.trim() }
  if (check.kind === "test" && !validateTestCheck(check.anchor))
    throw new Error(
      `Declared test check needs an exact scenario/command: ${check.anchor}`
    )
  if (check.kind === "source" && !validateSourceCheck(check.anchor))
    throw new Error(
      `Declared source check needs an exact file, symbol or range: ${check.anchor}`
    )
  if (inputsText) {
    check.inputs = inputsText
      .split(",")
      .map((input) => input.trim())
      .filter(Boolean)
    if (
      check.inputs.some(
        (input) => !inside(root, path.resolve(root, input))
      )
    )
      throw new Error("Declared test inputs must stay inside the project.")
  }
  return check
}

const planEditorEvidence = (value, root, expected) => {
  const expectation = expected
    ? ` Use the declared check: ${expected.kind} ${expected.anchor}.`
    : ""
  const match = /^(test|source)\s+(.+)$/i.exec(String(value ?? "").trim())
  if (!match)
    throw new Error(
      `Evidence must start with "test " or "source ", e.g. test node --test file.test.mjs -t "scenario" => 1 passed, or source path/file.mjs:symbol => observed result.${expectation}`
    )
  const parsed = splitEvidence(match[2])
  const evidence = {
    kind: match[1].toLowerCase(),
    anchor: parsed.anchor,
    result: parsed.result,
    raw: `${match[1].toLowerCase()}: ${match[2].trim()}`
  }
  if (evidence.kind === "test" && !validateTestEvidence(evidence))
    throw new Error(
      `Test evidence must record a passing scenario and result, e.g. test node --test file.test.mjs -t "scenario" => 1 passed (no failures, no 0 tests). Got: ${evidence.anchor}${evidence.result ? ` => ${evidence.result}` : ""}.${expectation}`
    )
  if (evidence.kind === "source" && !validateSourceEvidence(evidence, root))
    throw new Error(
      `Source evidence must reference the declared source and result, e.g. source path/file.mjs:symbol => observed result, with an existing file and symbol or in-range lines. Got: ${evidence.anchor}${evidence.result ? ` => ${evidence.result}` : ""}.${expectation}`
    )
  return evidence
}

const planEditorText = (text, changes, root) => {
  const lines = sectionContent(text, acceptanceHeading)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  const rows = new Map()
  for (const line of lines) {
    const match = acceptanceRow.exec(line)
    if (match) rows.set(match[1].toLowerCase(), {
      id: match[1],
      status: match[2],
      detail: match[3]
    })
  }
  const replacements = new Map()
  for (const change of changes) {
    const id = String(change.id).trim()
    const key = id.toLowerCase()
    const current = rows.get(key)
    if (current) {
      if (change.criterion !== undefined)
        throw new Error(`${id} criterion text is immutable once declared.`)
      if (change.check !== undefined)
        throw new Error(`${id} declared check is immutable once declared.`)
      const parsed = parseAcceptanceDetail(current.detail)
      const status = change.status ?? current.status
      if (!["not checked", "closed", "defect"].includes(status))
        throw new Error(`Unsupported acceptance status: ${status}`)
      if (change.evidence !== undefined && change.result !== undefined)
        throw new Error(`${id} accepts either result or evidence, not both.`)
      let evidence = parsed.evidence
      if (change.result !== undefined) {
        if (!parsed.check)
          throw new Error(
            `${id} has no declared check; supply full evidence as "test ... => ..." or "source ... => ...".`
          )
        evidence = planEditorEvidence(
          `${parsed.check.kind} ${parsed.check.anchor} => ${change.result}`,
          root,
          parsed.check
        )
      } else if (change.evidence !== undefined)
        evidence = planEditorEvidence(change.evidence, root, parsed.check)
      if (status === "closed" && !evidence)
        throw new Error(`${id} cannot be closed without evidence.`)
      if (
        status === "closed" &&
        parsed.check &&
        evidence &&
        (parsed.check.kind !== evidence.kind ||
          normalizeAnchor(parsed.check.anchor) !== normalizeAnchor(evidence.anchor))
      )
        throw new Error(
          `${id} evidence does not match its declared ${parsed.check.kind} check; use "${parsed.check.kind} ${parsed.check.anchor}".`
        )
      const parts = current.detail.split(" | ")
      const criterion = parts.shift().trim()
      const kept = parts.filter((part) => !evidenceField.test(part.trim()))
      const detail = [
        criterion,
        ...kept,
        ...(evidence ? [evidence.raw] : [])
      ].join(" | ")
      replacements.set(key, `- ${current.id} [${status}] ${detail}`)
      continue
    }
    if (change.status !== undefined && change.status !== "not checked")
      throw new Error(`${id} is a future criterion; add it as not checked.`)
    if (typeof change.criterion !== "string" || !change.criterion.trim())
      throw new Error(`${id} needs a criterion.`)
    if (change.evidence !== undefined || change.result !== undefined)
      throw new Error(
        `${id} is a future criterion; record evidence after its check runs.`
      )
    const check = planEditorCheck(change.check, root)
    const detail = `${change.criterion.trim()} | check: ${check.kind} ${check.anchor}${
      check.inputs?.length ? ` | inputs: ${check.inputs.join(", ")}` : ""
    }`
    replacements.set(key, `- ${id} [not checked] ${detail}`)
  }
  const next = lines.map((line) => {
    const match = acceptanceRow.exec(line)
    return match ? replacements.get(match[1].toLowerCase()) ?? line : line
  })
  for (const [key, line] of replacements) {
    const present = lines.some((value) => {
      const match = acceptanceRow.exec(value)
      return match && match[1].toLowerCase() === key
    })
    if (!present) next.push(line)
  }
  return replaceSection(text, acceptanceHeading, next.join("\n"))
}

export async function registerPlanEditor(context, delegation) {
  await context.tool.transform((editor) => editor.add({
    name: "plan_edit",
    description: "Edit only the managed plan bound to this editor's parent: add future acceptance criteria or record evidence for an existing criterion. Criterion text and declared checks are immutable. Never edits code, another plan or an arbitrary path. For an existing criterion with a declared check, pass `result` with only the observed outcome; its immutable kind and anchor become the evidence anchor. Alternatively pass one full `evidence` line: `test <exact test command with -t/--test-name-pattern or a *.test/*.spec file::scenario> => <current pass such as 1 passed>` or `source <file:symbol|file:start-end|file#Lstart-Lend> => <observed result>`. A test result must be a passing run with no failures; a source anchor must name an existing file and symbol or in-range lines in this project. When the edit is rejected, correct that one field from the message instead of retrying a guessed format.",
    input: {
      type: "object",
      properties: {
        expectedRevision: { type: "string", minLength: 1 },
        criteria: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              id: { type: "string", minLength: 1 },
              status: {
                type: "string",
                enum: ["not checked", "closed", "defect"]
              },
              criterion: { type: "string", minLength: 1 },
              check: { type: "string", minLength: 1 },
              evidence: { type: "string", minLength: 1 },
              result: { type: "string", minLength: 1 }
            },
            required: ["id"],
            additionalProperties: false
          }
        }
      },
      required: ["criteria"],
      additionalProperties: false
    },
    execute: async (input, invocation) => {
      const keys = new Set(["expectedRevision", "criteria"])
      if (Object.keys(input).some((key) => !keys.has(key)))
        throw new Error("plan_edit accepts only expectedRevision and criteria.")
      if (
        !Array.isArray(input.criteria) ||
        input.criteria.some((change) =>
          Object.keys(change).some(
            (key) =>
              !["id", "status", "criterion", "check", "evidence", "result"].includes(key)
          )
        )
      )
        throw new Error("plan_edit accepts only id, status, criterion, check, evidence and result.")
      if (
        input.criteria.some(
          (change) =>
            typeof change.id !== "string" ||
            !/^[a-z0-9][a-z0-9.-]*$/i.test(change.id) ||
            ["criterion", "check", "evidence", "result"].some(
              (key) =>
                typeof change[key] === "string" && /[\r\n]/.test(change[key])
            )
        )
      )
        throw new Error("plan_edit rejects an invalid id or a multi-line field.")
      const { expectedRevision, criteria } = input
      const slot = delegation.editorSlot?.(invocation.sessionID)
      if (!slot?.planFile)
        throw new Error("Only the active plan editor child can edit its bound plan.")
      return acceptanceSerial(slot.parentID, async () => {
        const active = delegation.editorSlot?.(invocation.sessionID)
        if (
          !active ||
          active.parentID !== slot.parentID ||
          active.planID !== slot.planID ||
          active.planFile !== slot.planFile
        )
          throw new Error("The plan editor binding is stale.")
        const child = await context.session.get({ sessionID: invocation.sessionID })
        if (
          !child ||
          child.parentID !== slot.parentID ||
          child.agent !== planEditorAgent
        )
          throw new Error("The plan editor binding is stale.")
        const plan = await readPlan(context, slot.parentID)
        if (
          !plan ||
          plan.completedAt ||
          plan.ownership !== "managed" ||
          plan.id !== slot.planID ||
          plan.file !== slot.planFile ||
          plan.root !== slot.planRoot
        )
          throw new Error("The managed plan binding is stale.")
        const text = await fs.readFile(plan.file, "utf8")
        const revision = hash(text)
        const expected =
          expectedRevision === undefined ? slot.revision : expectedRevision
        if (expected !== revision)
          throw new Error("The managed plan changed since the expected revision.")
        const next = planEditorText(text, criteria, plan.root)
        const stillActive = delegation.editorSlot?.(invocation.sessionID)
        if (!stillActive || stillActive.planID !== slot.planID)
          throw new Error("The plan editor binding is stale.")
        const current = await fs.readFile(plan.file, "utf8")
        if (hash(current) !== revision)
          throw new Error("The managed plan changed while the edit was prepared.")
        await writePrivateText(plan.file, next)
        const updated = { ...plan, updatedAt: Date.now() }
        await context.storage.set(planKey(slot.parentID), updated)
        await indexPlan(context, updated)
        slot.revision = hash(next)
        return { content: `Plan updated. Revision ${slot.revision}.` }
      })
    }
  }))
}

const scanAll = async (context, prefix) => {
  const entries = []
  let after
  do {
    const page = await context.storage.scan({
      prefix,
      limit: cachePolicy.scanEntries,
      ...(after ? { after } : {})
    })
    for (const entry of page.entries) entries.push(entry)
    after = page.next
  } while (after)
  return entries
}

const trackedPlans = (root, plans) =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["-C", root, "ls-files", "-z", "--", path.relative(root, plans)],
      (error, stdout) => {
        if (error) return resolve(new Set())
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
  for (const { key, value } of await scanAll(context, "plan:")) {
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
  for (const { key, value } of await scanAll(context, "plan-index:")) {
    if (typeof value?.file === "string" && !planFile(value.file)) continue
    const valid =
      value &&
      typeof value === "object" &&
      value.version === 1 &&
      typeof value.id === "string" &&
      typeof value.sessionID === "string" &&
      planFile(value.file) &&
      key === planIndexKey(value.id)
    if (!valid) {
      await context.storage.remove(key)
      continue
    }
    bind(value.file, {
      key,
      value,
      sessionID: value.sessionID,
      ownership: "managed"
    })
  }
  const drop = async (file) => {
    for (const { key } of bindings.get(file) ?? [])
      await context.storage.remove(key)
    bindings.delete(file)
  }
  const entries = await fs.readdir(plans).catch((error) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
    throw error
  })
  const tracked = await trackedPlans(root, plans)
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
    if (list.some(({ ownership }) => ownership === "user")) continue
    if (Date.now() - stat.mtimeMs < cachePolicy.taskContextMs) continue
    const live = []
    for (const binding of list)
      if (await sessionExists(context, binding.sessionID)) live.push(binding)
    if (live.length) {
      await fs.utimes(file, new Date(), new Date())
      for (const { key, value } of live)
        await context.storage.set(key, { ...value, updatedAt: Date.now() })
      bindings.delete(file)
      continue
    }
    await fs.unlink(file)
    await drop(file)
  }
  for (const file of [...bindings.keys()]) if (!seen.has(file)) await drop(file)
}
