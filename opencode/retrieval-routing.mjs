import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const retrieval = "Exact lookup: native. Structural (TokenSave) and semantic (RAGSave): load tokensave-routing. In an indexed project keep the indexed route for structural or semantic questions instead of substituting native grep/read."
const routePrefix = "Harness indexed retrieval route:"
const skillFile = fileURLToPath(new URL("../skills/tokensave-routing/SKILL.md", import.meta.url))
const skillDirectory = path.dirname(skillFile)
const physical = directory => {
  try {
    return fs.realpathSync(directory)
  } catch {
    return path.resolve(directory)
  }
}
const home = physical(os.homedir())
const isFile = file => {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}
const gitWorktreeRoot = start => {
  let directory = start
  for (;;) {
    if (fs.existsSync(path.join(directory, ".git"))) return directory
    const parent = path.dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

export function projectIndexMarkers(directory) {
  const markers = { tokensave: false, ragsave: false }
  if (!directory) return markers
  const start = physical(directory)
  if (start === "/" || start === home) return markers
  const boundary = gitWorktreeRoot(start)
  if (boundary && (boundary === "/" || boundary === home)) return markers
  let current = start
  for (;;) {
    if (!boundary && (current === "/" || current === home)) break
    if (!markers.tokensave && isFile(path.join(current, ".tokensave", "tokensave.db")))
      markers.tokensave = true
    if (!markers.ragsave && isFile(path.join(current, ".ragsave", "rag.db")))
      markers.ragsave = true
    if (markers.tokensave && markers.ragsave) break
    if (boundary && current === boundary) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return markers
}

const readRoutingSkill = () => {
  try {
    const source = fs.readFileSync(skillFile, "utf8")
    const body = source
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
      .replace(/\r\n/g, "\n")
      .trim()
    return body ? { body, base: skillDirectory } : null
  } catch {
    return null
  }
}

const resultText = result => {
  if (!result) return ""
  if (typeof result === "string") return result
  if (result.type === "text" && typeof result.value === "string") return result.value
  if (result.type === "content" && Array.isArray(result.value))
    return result.value
      .map(item => item?.type === "text" && typeof item.text === "string" ? item.text : "")
      .join("\n")
  return typeof result.content === "string" ? result.content : ""
}

const messageText = messages => {
  const chunks = []
  for (const message of messages ?? []) {
    if (!message) continue
    if (typeof message.content === "string") {
      chunks.push(message.content)
      continue
    }
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!part || typeof part !== "object") continue
      if (part.type === "text" && typeof part.text === "string") chunks.push(part.text)
      else if (part.type === "tool-result") chunks.push(resultText(part.result))
      else if (typeof part.content === "string") chunks.push(part.content)
    }
  }
  return chunks.join("\n").replace(/\r\n/g, "\n")
}

const routeText = (markers, skill, bodyPresent) => {
  const indexed = markers.tokensave && markers.ragsave
    ? "TokenSave (.tokensave/) is available for structural questions and RAGSave (.ragsave/rag.db) is available for semantic questions."
    : markers.tokensave
      ? "TokenSave (.tokensave/) is available for structural questions; no RAGSave marker (.ragsave/rag.db) exists, so use native tools without RAGSave discovery/status for semantic questions."
      : "RAGSave (.ragsave/rag.db) is available for semantic questions; no TokenSave marker (.tokensave/) exists, so use native tools without TokenSave discovery/status for structural questions."
  const lines = [
    `${routePrefix} ${indexed}`,
    "Exact path/text lookup stays native. For indexed structural or semantic questions do not substitute native grep/read for the indexed route; use the current tokensave-routing policy, reuse status and confirmed evidence, and refresh only affected boundaries."
  ]
  if (skill && !bodyPresent)
    lines.push("Current tokensave-routing instructions:", skill.body, `Base directory for this skill: ${skill.base}`)
  return lines.join("\n")
}

export function applyRetrievalRoutingContext(event, context) {
  if (!event || !Array.isArray(event.system)) return
  event.system = event.system.filter(part =>
    !(part?.type === "text" && typeof part.text === "string" && part.text.startsWith(routePrefix))
  )
  if (event.tools && typeof event.tools === "object" && Object.keys(event.tools).length === 0)
    return
  const markers = projectIndexMarkers(context?.location?.directory)
  if (!markers.tokensave && !markers.ragsave) return
  const skill = readRoutingSkill()
  const bodyPresent = Boolean(skill && messageText(event.messages).includes(skill.body))
  event.system.push({ type: "text", text: routeText(markers, skill, bodyPresent) })
}
const pathGuidance = "Locate unknown file paths before reading. Resolve skill links from the skill's Base directory, not the project root."
const logicalTools = {
  tokensave: new Set(["read", "search", "status", "context", "files", "callers", "callees", "impact", "more", "diff"]),
  rag: new Set(["search", "status", "index"])
}
const namespaces = { tokensave: "tokensave", rag: "ragsave" }
const toolCall = /tools\.(tokensave|rag)_([a-z0-9_]+)/y
const toolsIdentifier = /tools(?![\p{ID_Continue}$\u200c\u200d])/uy
const identifierEnd = /[\p{ID_Continue}$\u200c\u200d]$/u
const repairTools = (code) => {
  if (!code.includes("tools.")) return code
  let result = ""
  let index = 0
  let state = "code"
  let previous = ""
  const frames = []
  const copy = (char) => {
    result += char
    index += 1
  }
  while (index < code.length) {
    const char = code[index]
    if (state === "line") {
      copy(char)
      if (/[\r\n\u2028\u2029]/.test(char)) state = "code"
      continue
    }
    if (state === "block") {
      copy(char)
      if (char === "*" && code[index] === "/") {
        copy("/")
        state = "code"
      }
      continue
    }
    if (state === "single" || state === "double") {
      copy(char)
      if (char === "\\" && index < code.length) copy(code[index])
      else if (char === (state === "single" ? "'" : '"') || char === "\n") state = "code"
      continue
    }
    if (state === "template") {
      copy(char)
      if (char === "\\" && index < code.length) copy(code[index])
      else if (char === "`") state = "code"
      else if (char === "$" && code[index] === "{") {
        copy("{")
        frames.push(0)
        previous = "{"
        state = "code"
      }
      continue
    }
    if (char === "/" && code[index + 1] === "/") {
      result += "//"
      index += 2
      state = "line"
      continue
    }
    if (char === "/" && code[index + 1] === "*") {
      result += "/*"
      index += 2
      state = "block"
      continue
    }
    if (char === "/" || char === "\\") return code
    if (char === "'" || char === '"' || char === "`") {
      previous = char
      copy(char)
      state = char === "'" ? "single" : char === '"' ? "double" : "template"
      continue
    }
    if (frames.length) {
      const top = frames[frames.length - 1]
      if (char === "{") frames[frames.length - 1] = top + 1
      else if (char === "}") {
        if (top === 0) {
          frames.pop()
          state = "template"
          copy(char)
          continue
        }
        frames[frames.length - 1] = top - 1
      }
    }
    if (char === "t" && !identifierEnd.test(code.slice(Math.max(0, index - 2), index))) {
      toolsIdentifier.lastIndex = index
      if (toolsIdentifier.test(code) && code[toolsIdentifier.lastIndex] !== ".") return code
      toolCall.lastIndex = index
      const match = previous === "." ? null : toolCall.exec(code)
      if (match) {
        const prefix = match[1]
        const raw = match[2]
        const base = raw.startsWith(`${prefix}_`) ? raw.slice(prefix.length + 1) : raw
        let cursor = index + match[0].length
        while (/\s/.test(code[cursor] ?? "")) cursor += 1
        if (logicalTools[prefix].has(base) && code[cursor] === "(") {
          result += `tools.${namespaces[prefix]}.${prefix}_${base}`
          index += match[0].length
          previous = base.at(-1)
          continue
        }
      }
    }
    if (!/\s/.test(char)) previous = char
    copy(char)
  }
  return result
}

const guidance = {
  read: retrieval,
  grep: retrieval,
  glob: retrieval,
  shell: `${retrieval} Prefer bounded native tools to shell reads; resolve skill links from the skill base and never scan / or the home tree. Run only a concrete needed command, never a placeholder or background shell.`,
  skill: "Load only a skill whose described scope this task actually touches. Resolve relative links against the returned Base directory.",
  execute: `${retrieval} Use exact MCP paths and schemas from the active catalog; discover only missing operations and reuse known schemas. ${pathGuidance} Narrow paths, ranges and limits before the call; do not slice serialized MCP results.`,
  tokensave_tokensave_read: `${pathGuidance} Read only repository-relative files in the selected graph. Temporary diffs and files outside the graph use native read.`,
  tokensave_tokensave_status: "Check an existing indexed project only; do not query temporary snapshots without an index.",
  ragsave_rag_status: "Check an existing semantic index only; ordinary files and unindexed snapshots use native read."
}

export async function registerRetrievalRouting(context) {
  await context.tool.transform(editor => {
    for (const [name, instruction] of Object.entries(guidance)) {
      if (!editor.get(name)) continue
      editor.update(name, tool => {
        if (!tool.description?.startsWith(instruction)) {
          tool.description = `${instruction}\n\n${tool.description ?? ""}`
        }
      })
    }
  })
  await context.tool.hook("execute.before", event => {
    if (event.tool !== "execute" || typeof event.input?.code !== "string") return
    const code = repairTools(event.input.code)
    if (code !== event.input.code) event.input = { ...event.input, code }
  })
  if (context.session?.hook)
    await context.session.hook("context", async event => {
      applyRetrievalRoutingContext(event, context)
    })
}
