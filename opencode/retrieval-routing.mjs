import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const retrieval = "Exact lookup: native. Structural (TokenSave) and semantic (RAGSave): load tokensave-routing. In an indexed project keep the indexed route for structural or semantic questions instead of substituting native grep/read."
const routePrefix = "Harness indexed retrieval route:"
const semanticRoute = "Unknown implementation? For a behavior or symptom in code, docs or config use rag_search first, even with a known path."
const graphRoute = "Use TokenSave for symbols, callers and dependencies."
const searchOrder = markers => [markers.ragsave && semanticRoute, markers.tokensave && graphRoute].filter(Boolean).join(" ")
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

export function indexedRetrievalDirective(directory) {
  const markers = projectIndexMarkers(directory)
  if (!markers.tokensave && !markers.ragsave) return ""
  const routes = []
  if (markers.tokensave)
    routes.push("TokenSave (.tokensave/) for structural questions via Code Mode tools.tokensave.tokensave_status, tools.tokensave.tokensave_search, tools.tokensave.tokensave_callers, tools.tokensave.tokensave_impact and read-only tools.tokensave.*")
  if (markers.ragsave)
    routes.push("RAGSave (.ragsave/rag.db) for semantic questions via Code Mode tools.ragsave.rag_status and tools.ragsave.rag_search")
  return `Harness indexed retrieval: ${searchOrder(markers)} ${routes.join("; ")}. Load tokensave-routing if missing; reuse status and evidence. Exact path/text lookup stays native; prefer native read/grep/glob over shell commands such as sed -n or cat for bounded reads. Use shell for pipelines, scripts, git or temporary/outside files. Do not re-read evidence already in context or reload retained skills.`
}

export function applyIndexedRetrievalDirective(event, directory) {
  if (event?.tool !== "subagent" || event.input?.sessionID ||
      typeof event.input?.prompt !== "string" ||
      event.input.prompt.includes("Harness indexed retrieval:")) return false
  const directive = indexedRetrievalDirective(directory)
  if (!directive) return false
  event.input = { ...event.input, prompt: `${event.input.prompt}\n\n${directive}` }
  return true
}

const routeText = markers => {
  const indexed = markers.tokensave && markers.ragsave
    ? "TokenSave (.tokensave/) is available for structural questions and RAGSave (.ragsave/rag.db) is available for semantic questions."
    : markers.tokensave
      ? "TokenSave (.tokensave/) is available for structural questions; no RAGSave marker (.ragsave/rag.db) exists, so use native tools without RAGSave discovery/status for semantic questions."
      : "RAGSave (.ragsave/rag.db) is available for semantic questions; no TokenSave marker (.tokensave/) exists, so use native tools without TokenSave discovery/status for structural questions."
  const lines = [
    `${routePrefix} ${indexed}`,
    searchOrder(markers),
    "Exact path/text lookup stays native. For indexed questions load tokensave-routing once when its current instructions are missing; refresh only affected boundaries.",
    "Prefer native read/grep/glob over shell sed/cat/head/tail for simple bounded reads; use shell when a pipeline, script, git command or temporary/outside file needs it."
  ]
  if (markers.tokensave)
    lines.push("Code Mode indexed calls: tools.tokensave.tokensave_status, tools.tokensave.tokensave_search, tools.tokensave.tokensave_callers, tools.tokensave.tokensave_impact and read-only tools.tokensave.*.")
  if (markers.ragsave)
    lines.push("Code Mode semantic calls: tools.ragsave.rag_status and tools.ragsave.rag_search.")
  lines.push("Do not repeat status/discovery, re-read evidence already in context, or reload a skill whose current text is retained.")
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
  event.system.push({ type: "text", text: routeText(markers) })
}
const pathGuidance = "Locate unknown file paths before reading. Resolve skill links from the skill's Base directory, not the project root."
const logicalTools = {
  tokensave: new Set(["read", "search", "status", "context", "files", "callers", "callees", "impact", "more", "diff"]),
  rag: new Set(["search", "status"])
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
  shell: `${retrieval} Prefer bounded native read/grep/glob (and the indexed route for structural or semantic questions) to shell commands such as sed -n or cat for simple file reads; use shell for pipelines, scripting, git and temporary or outside files. Resolve skill links against the skill base and never scan / or the home tree. Run only a concrete needed command, never a placeholder or background shell.`,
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
  const sessionDirectory = async sessionID => {
    const session = sessionID && context.session?.get
      ? await context.session.get({ sessionID }).catch(() => undefined)
      : undefined
    return session?.location?.directory ?? context.location?.directory
  }
  await context.tool.hook("execute.before", event => {
    if (event.tool === "subagent" && !event.input?.sessionID)
      return sessionDirectory(event.sessionID).then(directory => {
        applyIndexedRetrievalDirective(event, directory)
      })
    if (event.tool !== "execute" || typeof event.input?.code !== "string") return
    const code = repairTools(event.input.code)
    if (code !== event.input.code) event.input = { ...event.input, code }
  })
  if (context.session?.hook)
    await context.session.hook("context", async event => {
      const directory = await sessionDirectory(event.sessionID)
      applyRetrievalRoutingContext(event, { location: { directory } })
    })
}
