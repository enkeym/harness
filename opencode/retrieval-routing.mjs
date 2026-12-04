const retrieval = "For indexed project files, follow the TokenSave/RAGSave route in the harness instructions."
const pathGuidance = "Locate unknown file paths before reading. Resolve skill links from the skill's Base directory, not the project root."
const unqualifiedRead = /^(\s*(?:return[ \t]+)?(?:await\s+)?tools\.)tokensave_read(?=\s*\()/

const guidance = {
  read: retrieval,
  grep: retrieval,
  glob: retrieval,
  shell: `${retrieval} A known path or an earlier MCP call does not justify local source retrieval. Resolve skill references against the Base directory returned by skill; never search / or the home tree for an already located skill. Run only a concrete needed command; never create placeholder/background shells.`,
  skill: "Load only a skill whose described scope this task actually touches. Resolve relative links against the returned Base directory.",
  execute: `${retrieval} Discover MCP schemas with search before calling them. ${pathGuidance} Narrow paths, ranges and limits before the call; do not slice serialized MCP results.`,
  tokensave_tokensave_read: pathGuidance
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
    const code = event.input.code.replace(unqualifiedRead, "$1tokensave.tokensave_read")
    if (code !== event.input.code) event.input = { ...event.input, code }
  })
}
