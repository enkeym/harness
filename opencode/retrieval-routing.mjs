const retrieval = "Exact lookup: native. Structural (TokenSave) and semantic (RAGSave): load tokensave-routing."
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
}
