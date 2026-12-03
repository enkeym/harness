import path from "node:path"

export const verificationOrder = "For production changes, write a focused regression and observe Red before the fix. Rerun it for Green and obtain independent review. Use focused checks for review fixes. Run a full suite only if the user or project rules explicitly require it, and only after all reviews and resulting fixes are complete. Run it once on the final inputs. Record each check's command, working directory, scope and result, and the next step in the plan. Reuse results after compaction, commit or push while the relevant inputs are unchanged."

const fileTools = new Set([
  "edit", "write", "patch", "apply_patch",
  "tokensave_tokensave_str_replace", "tokensave_tokensave_multi_str_replace"
])
const patchTools = new Set(["patch", "apply_patch"])
export const isFileEdit = tool => fileTools.has(tool)
export const briefEditTargets = (tool, input) => {
  if (!isFileEdit(tool)) return []
  if (patchTools.has(tool) && typeof input?.patchText === "string")
    return [...input.patchText.matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gm)].map(match => match[1])
  const target = input?.path ?? input?.file
  if (typeof target !== "string" || !target) return []
  const root = input?.project_root ?? input?.cwd
  if (tool.startsWith("tokensave_") && typeof root === "string" && path.isAbsolute(root))
    return [path.resolve(root, target)]
  return [target]
}

export const isPlanTarget = (target, directory, file) =>
  path.resolve(directory, target) === file
