import path from "node:path"
import { objectLiteralAfter, objectProperties, stringValueAt } from "./code-arguments.mjs"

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
const indexedEditCall = new RegExp(`\\btokensave_(?:${tokenSaveEditTools.join("|")})\\b`)
const nativeNames = nativeEditTools.join("|")
const toolReference = names => new RegExp(
  `(?:\\btools\\s*(?:\\??\\.\\s*(?:${names})|\\[\\s*["'\`](?:${names})["'\`]\\s*\\])|\\{[^}]*\\b(?:${names})\\b[^}]*\\}\\s*=\\s*tools\\b)`
)
const nativeEditCall = toolReference(nativeNames)
const shellCall = toolReference("shell|bash")
const shellTools = new Set(["shell", "bash"])
const patchTools = new Set(["patch", "apply_patch"])
export const isFileEdit = (tool, input) => fileTools.has(tool) ||
  (tool === "execute" && typeof input?.code === "string" &&
    (indexedEditCall.test(input.code) || nativeEditCall.test(input.code)))
export const isShellCall = (tool, input) => shellTools.has(tool) ||
  (tool === "execute" && typeof input?.code === "string" && shellCall.test(input.code))
const propertyString = (properties, key) => {
  const raw = properties.get(key)
  return raw === undefined ? null : stringValueAt(raw, 0)
}
const executeEditPattern = new RegExp(
  `(?:\\btools\\s*(?:\\??\\.\\s*(?:${nativeNames})|\\[\\s*["'\`](?:${nativeNames})["'\`]\\s*\\])|\\b(?:tokensave_)+(?:${tokenSaveEditTools.join("|")})\\b)\\s*\\(`,
  "g"
)
const indirectEditReference = new RegExp(
  `(?:\\b(?:const|let|var)\\s+[A-Za-z_$][\\w$]*\\s*=\\s*tools\\s*(?:\\??\\.\\s*(?:${nativeNames})|\\[\\s*["'\`](?:${nativeNames})["'\`]\\s*\\])|\\{[^}]*\\b(?:${nativeNames})\\b[^}]*\\}\\s*=\\s*tools\\b)`
)
const executeEditTargets = code => {
  if (indirectEditReference.test(code)) return []
  const targets = []
  let calls = 0
  for (const match of code.matchAll(executeEditPattern)) {
    calls++
    const object = objectLiteralAfter(code, match.index + match[0].length)
    const properties = object && objectProperties(object)
    if (!properties) return []
    if (/patch/i.test(match[0])) {
      const patch = propertyString(properties, "patchText")
      if (patch === null) return []
      const found = [...patch.matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gm)]
        .map(entry => entry[1])
      if (!found.length) return []
      targets.push(...found)
      continue
    }
    const target = properties.has("path")
      ? propertyString(properties, "path")
      : propertyString(properties, "file")
    if (!target) return []
    const root = properties.has("project_root")
      ? propertyString(properties, "project_root")
      : propertyString(properties, "cwd")
    targets.push(/tokensave_/.test(match[0]) && root && path.isAbsolute(root)
      ? path.resolve(root, target) : target)
  }
  return calls && targets.length ? targets : []
}
export const briefEditTargets = (tool, input) => {
  if (tool === "execute") return typeof input?.code === "string" ? executeEditTargets(input.code) : []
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
