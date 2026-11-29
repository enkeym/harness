const retrieval = "For indexed project files, follow the TokenSave/RAGSave route in the harness instructions."

const guidance = {
  read: retrieval,
  grep: retrieval,
  glob: retrieval,
  shell: `${retrieval} A known path or an earlier MCP call does not justify local source retrieval. Resolve skill references against the Base directory returned by skill; never search / or the home tree for an already located skill. Run only a concrete needed command; never create placeholder/background shells or use shells to emulate unrequested subagents.`,
  skill: "Load only a skill whose described scope this task actually touches. Resolve relative links against the returned Base directory.",
  subagent: "Follow the delegation policy in the OpenCode project instructions. Do not emulate workers through shell. A non-exact Root Build cannot call websearch, webfetch, shell, grep, glob or list directly; the exact configured executor Build may use native read, grep and glob. Root web research always delegates to an explore child in the same turn, then continues from its report.",
  websearch: "Only a delegated explore child may call this; root Build must delegate web research to an explore child with subagent in the same turn and continue from its report.",
  webfetch: "Only a delegated explore child may call this; root Build must delegate web research to an explore child with subagent in the same turn and continue from its report.",
  execute: `${retrieval} Discover MCP schemas with search before calling them. Narrow paths, ranges and limits before the call; do not slice serialized MCP results.`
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
}
