import { boundTextResult, contextOutputDir } from "../ai-hooks/bin/context-state.mjs"
import { contextPolicy } from "../ai-hooks/bin/context-policy.mjs"
import { artifactInput, artifactReaderName, readArtifactResult } from "../ai-hooks/bin/context-artifact.mjs"

export async function registerArtifactReader(context, dir = contextOutputDir()) {
  const { toolOutputBytes, artifactFullOutputBytes } = contextPolicy.opencode
  await context.tool.transform(editor => editor.add({
    name: artifactReaderName,
    description: "Read only the exact full_result path from a Harness preview, not ordinary files or directories. Use full=true for a complete result within the output limit; otherwise read UTF-8 byte ranges and follow nextOffset until it is null.",
    input: artifactInput,
    options: { codemode: false },
    execute: async (input) => {
      const artifact = readArtifactResult(input, dir, toolOutputBytes, toolOutputBytes)
      if (input.full) {
        if (Buffer.byteLength(artifact.text) > artifactFullOutputBytes)
          throw new Error("Artifact exceeds the full output limit; read ranges with offset and bytes.")
        return { content: artifact.text }
      }
      return { content: JSON.stringify(artifact) }
    }
  }))
}

const boundedTools = new Set([
  "read",
  "grep",
  "glob",
  "shell",
  "webfetch",
  "execute",
  "skill"
])

const textBlocks = (content) => {
  if (Array.isArray(content))
    return content.every(
      (part) => part.type === "text" && typeof part.text === "string"
    )
      ? content
      : null
  if (typeof content === "string") return [{ type: "text", text: content }]
  return null
}

const fullArtifact = (content, dir, budget) => {
  const text = content.length === 1 ? content[0].text : ""
  if (!text) return null
  if (!text.startsWith("{")) return null
  try {
    const value = JSON.parse(text)
    if (value?.harnessArtifact !== true || value.full !== true || typeof value.text !== "string")
      return null
    const artifact = readArtifactResult({ path: value.path, full: true }, dir, budget)
    return artifact.text === value.text ? value : null
  } catch {
    return null
  }
}

export function boundToolResult(
  event,
  {
    budget = contextPolicy.opencode.toolOutputBytes,
    dir = contextOutputDir()
  } = {}
) {
  if (
    event?.status !== "completed" ||
    !event.result ||
    !boundedTools.has(event.tool)
  )
    return false
  const result = event.result
  const provided = textBlocks(result.content)
  if (Array.isArray(result.content) && !provided) return false
  const content =
    provided ??
    (typeof result.output === "string"
      ? [{ type: "text", text: result.output }]
      : null)
  if (!content?.length) return false
  const bytes = content.reduce((sum, part) => sum + Buffer.byteLength(part.text), 0)
  if (
    bytes <= budget ||
    (event.tool === "skill" && bytes <= contextPolicy.opencode.artifactFullOutputBytes)
  ) return false
  const artifact = event.tool === "execute" ? fullArtifact(content, dir, budget) : null
  if (artifact && bytes <= contextPolicy.opencode.artifactFullOutputBytes)
    return false
  const source = typeof artifact?.path === "string" && typeof artifact.text === "string"
    ? {
        harnessFullResult: artifact.path,
        originalTextBytes: Buffer.byteLength(artifact.text)
      }
    : {}
  let bounded
  try {
    bounded = boundTextResult(
      { ...result, content, _meta: { ...result._meta, ...source } },
      budget,
      dir,
      undefined,
      {
        anyText: true,
        artifactReader: artifactReaderName,
        suggestFullRead: !artifact,
        fullReadMaxBytes: contextPolicy.opencode.artifactFullOutputBytes
      }
    )
  } catch (error) {
    process.stderr.write(`Harness output bounds skipped: ${error.message}\n`)
    return false
  }
  const text = bounded.content.map((part) => part.text).join("")
  event.result = Object.assign(
    result,
    bounded,
    provided || typeof result.output !== "string" ? {} : { output: text }
  )
  return true
}
