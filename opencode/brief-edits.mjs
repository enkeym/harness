import path from "node:path"

export const verificationOrder = "Follow task-brief and the shared verification policy in review-pass: pre-edit Impact for behavior changes; observe Red before a reproducible production fix, then Green and required independent review. Static changes use targeted structural checks, not invented Red. Recover matching evidence before reruns. Run a full suite only when explicitly required, after all reviews and fixes, once on final inputs."

const tokenSaveEditTools = [
  "str_replace", "multi_str_replace", "create_file", "delete_symbol", "insert_at",
  "insert_at_symbol", "rename", "replace_lines", "replace_symbol"
]
const nativeEditTools = ["edit", "write", "patch", "apply_patch"]
const fileTools = new Set([
  ...nativeEditTools,
  ...tokenSaveEditTools.map(name => `tokensave_tokensave_${name}`)
])
const indexedEditCall = new RegExp(`\\btokensave_(?:${tokenSaveEditTools.join("|")})\\b(?:["']\\])?\\s*\\(`)
const nativeNames = nativeEditTools.join("|")
const nativeEditCall = new RegExp(`\\btools\\s*(?:\\.\\s*(?:${nativeNames})|\\[\\s*["'](?:${nativeNames})["']\\s*\\])\\s*\\(`)
const patchTools = new Set(["patch", "apply_patch"])
export const isFileEdit = (tool, input) => fileTools.has(tool) ||
  (tool === "execute" && typeof input?.code === "string" &&
    (indexedEditCall.test(input.code) || nativeEditCall.test(input.code)))
export const briefEditTargets = (tool, input) => {
  if (!fileTools.has(tool)) return []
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
