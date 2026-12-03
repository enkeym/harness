import fs from "node:fs/promises"
import path from "node:path"
import { inside } from "./local-state.mjs"

export const verificationOrder = "For production changes, write a focused regression and observe Red before the fix. Rerun it for Green and obtain independent review. Use focused checks for review fixes. Run a full suite only if the user or project rules explicitly require it, and only after all reviews and resulting fixes are complete. Run it once on the final inputs. Record each check's command, working directory, scope and result, and the next step in the plan. Reuse results after compaction, commit or push while the relevant inputs are unchanged."
export const investigationRequired = `Start task-brief before editing production files: call brief_transition(stage="plan"). Trace the cause and affected callers, and reuse relevant findings from your own investigation and any subagent reports.`
export const investigationRefusal = `Investigation route allows only documentation edits before a plan. Call brief_transition(stage="plan") to edit production files. Do not repeat this edit.`

const documentationExtensions = new Set([".md", ".mdx", ".rst", ".txt"])
const documentationExcluded = (name) => {
  const folded = name.toLowerCase()
  return folded === "agents.md" || folded === "skill.md" ||
    /requirements.*\.txt$/i.test(name) || /constraints.*\.txt$/i.test(name)
}

async function resolvedTarget(target) {
  try {
    return await fs.realpath(target)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  let stat
  try {
    stat = await fs.lstat(target)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  if (stat?.isSymbolicLink()) return null
  const parent = path.dirname(target)
  if (parent === target) return target
  const resolvedParent = await resolvedTarget(parent)
  return resolvedParent === null ? null : path.join(resolvedParent, path.basename(target))
}

const documentationPath = (target, root) => {
  if (!inside(root, target)) return false
  const relative = path.relative(root, target)
  const segments = relative.split(path.sep)
  if (segments.some(segment => segment.toLowerCase() === ".opencode") ||
      segments[0]?.toLowerCase() === "rules") return false
  const name = segments.at(-1)
  return !documentationExcluded(name) &&
    documentationExtensions.has(path.extname(name).toLowerCase())
}

export async function isDocumentationTarget(target, directory) {
  const root = await fs.realpath(directory)
  const resolved = await resolvedTarget(path.resolve(root, target))
  return resolved !== null && documentationPath(resolved, root)
}

const fileTools = new Set([
  "edit", "write", "patch", "apply_patch",
  "tokensave_tokensave_str_replace", "tokensave_tokensave_multi_str_replace"
])
const patchTools = new Set(["patch", "apply_patch"])
export const isBuildEdit = tool => fileTools.has(tool)
export const editTargets = (tool, input) => {
  if (patchTools.has(tool) && typeof input?.patchText === "string")
    return [...input.patchText.matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gm)].map(match => match[1])
  const target = input?.path ?? input?.file
  if (typeof target !== "string" || !target) return []
  const root = input?.project_root ?? input?.cwd
  if (tool.startsWith("tokensave_") && typeof root === "string" && path.isAbsolute(root))
    return [path.resolve(root, target)]
  return [target]
}

export const isPlanTarget = (target, directory, plan) => {
  const resolved = path.resolve(directory, target)
  return resolved === plan.file ||
    path.relative(directory, resolved) === path.relative(plan.root, plan.file)
}

export const activeInvestigation = (state, directory) =>
  state?.route?.mode === "investigation" && state.route.directory === directory ? state.route : null
