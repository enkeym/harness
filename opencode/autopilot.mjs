import fs from "node:fs/promises"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { acceptanceStatus, readPlan } from "./plan-store.mjs"
import { isStrictTaskKey } from "../skills/gantus/scripts/keys.mjs"

async function readJSON(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")) } catch (error) { if (error.code === "ENOENT") return null; throw error }
}
async function writeJSON(file, data) {
  const temp = file + "." + randomUUID()
  await fs.writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" })
  await fs.rename(temp, file)
}
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 10000 }).trim()

// Inactive for all normal Harness sessions. Only a private standalone worker sets this environment variable.
export async function registerAutopilot(context) {
  const file = process.env.HARNESS_AUTOPILOT_SCOPE
  if (!file) return
  if (process.env.HARNESS_AUTOPILOT_ISOLATED_ENV !== "1") throw new Error("Autopilot scope requires a private worker environment")
  const stat = await fs.lstat(file)
  if (!stat.isFile() || (stat.mode & 0o077) || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Autopilot scope must be private")
  const scope = await readJSON(file)
  if (!scope || scope.version !== 1 || !["build", "publish"].includes(scope.phase) || !path.isAbsolute(scope.root) ||
      path.dirname(scope.sessionFile) !== path.dirname(file) || path.dirname(scope.readyFile) !== path.dirname(file) || path.dirname(scope.blockFile) !== path.dirname(file) ||
      !isStrictTaskKey(scope.key, scope.taskKeyPrefix) || scope.taskKeyPrefix !== process.env.GANTUS_TASK_KEY_PREFIX || !Number.isSafeInteger(scope.cycle)) throw new Error("Invalid autopilot worker scope")
  // A stale scope cannot turn a normal session into an autonomous session.
  const held = lock => {
    try { execFileSync("flock", ["-n", lock, "true"], { stdio: "ignore", timeout: 5000 }); return false }
    catch (error) { if (error.status === 1) return true; throw error }
  }
  if (!held(path.join(path.dirname(file), "execution.lock")) ||
      !held(path.resolve(path.dirname(file), "../../..", "service.lock"))) throw new Error("Autopilot worker/service lock is not active")
  const root = await fs.realpath(context.location.directory)
  if (root !== scope.root || git(root, "remote", "get-url", "origin") !== scope.remote ||
      git(root, "branch", "--show-current") !== scope.branch) throw new Error("Autopilot scope does not match checkout")
  async function bind(sessionID) {
    const source = await context.session.get({ sessionID })
    if (source?.parentID) return false
    if (!source?.location?.directory || await fs.realpath(source.location.directory) !== root) throw new Error("Autopilot session is outside its checkout")
    const previous = await readJSON(scope.sessionFile)
    if (previous && (previous.sessionID !== sessionID || previous.cycle !== scope.cycle || previous.root !== root)) throw new Error("Autopilot session already bound")
    if (!previous) await writeJSON(scope.sessionFile, { sessionID, cycle: scope.cycle, root })
    return true
  }
  async function block(sessionID, reason) {
    if (!await bind(sessionID)) throw new Error("Only the coordinator can block")
    if (typeof reason !== "string" || !reason.trim() || reason.length > 1000) throw new Error("Provide a concise concrete blocker")
    if (!await readJSON(scope.blockFile)) await writeJSON(scope.blockFile, { reason, sessionID, cycle: scope.cycle, at: Date.now() })
  }
  await context.session.hook("prompt", async event => { await bind(event.sessionID) })
  await context.session.hook("context", async event => {
    const source = await context.session.get({ sessionID: event.sessionID })
    if (event.tools && typeof event.tools === "object") delete event.tools.question
    if (source?.parentID) return
    const authorization = scope.phase === "build"
      ? "Implementation, brief transitions, tests, independent review and local commit are explicitly authorized. No publication or board writes in build. Use autopilot_ready only after current evidence and the final commit."
      : "Publication of the exact verified commit, GitLab MR create/update and the linked Gantus sync are explicitly authorized. No further code changes, merge or force-push."
    event.system.push({ type: "text", text: "Autopilot scope: " + scope.key + ". " + authorization + " Resolve ordinary decisions from project evidence without questions. All listed operations are already explicitly authorized; never ask again. For a material blocker or an explicit deny call autopilot_block and finish. Do not access unrelated projects. Keep all existing validation and explicit deny rules." })
  })
  await context.tool.transform(editor => editor.add({
    name: "autopilot_block",
    description: "Persist a material blocker in this autonomous task instead of waiting for an interactive response. Do not include secrets.",
    input: { type: "object", properties: { reason: { type: "string", minLength: 1, maxLength: 1000 } }, required: ["reason"], additionalProperties: false },
    execute: async ({ reason }, invocation) => {
      await block(invocation.sessionID, reason)
      return { content: "Blocker recorded. End the turn; the controller preserves state." }
    }
  }))
  const onQuestion = async (sessionID, line) => { await block(sessionID, "Unresolved decision: " + line.slice(0, 800)); return line }
  await context.tool.hook("execute.before", async event => {
    if (event.tool === "question") {
      const source = await context.session.get({ sessionID: event.sessionID })
      if (!source?.parentID) {
        await block(event.sessionID, "Interactive question requested; inspect the session")
      }
      throw new Error("Autopilot is non-interactive; report the missing fact to the coordinator or use autopilot_block.")
    }
  })
  if (scope.phase !== "build") return { onQuestion }
  await context.tool.transform(editor => editor.add({
    name: "autopilot_ready",
    description: "Signal readiness after the existing Harness verification, independent review, completed plan (if any), and final local commit. The controller checks the exact clean commit. noChange is only for verified feedback requiring no code change.",
    input: { type: "object", properties: { noChange: { type: "boolean" } }, additionalProperties: false },
    execute: async ({ noChange = false }, invocation) => {
      const sessionID = invocation.sessionID
      if (!await bind(sessionID)) throw new Error("Only the coordinator can finalize")
      if (await readJSON(scope.blockFile)) throw new Error("This task has an unresolved blocker")
      const plan = await readPlan(context, sessionID)
      if (plan && (!plan.completedAt || plan.cancelledAt || (plan.trackAcceptance && plan.stage !== "implementation"))) throw new Error("Existing managed plan has not passed completion")
      const statuses = await acceptanceStatus(context, sessionID, invocation)
      const valid = statuses.filter(item => item.status === "VERIFIED")
      if (!valid.some(item => item.evidence?.kind === "command" && item.evidence?.outcome === "passed"))
        throw new Error("No current successful native verification command; use context_cache(action=verify)")
      const required = plan?.trackAcceptance ? plan.acceptance?.criteria : null
      if (plan?.trackAcceptance && (!required?.length || required.some(item => !valid.some(result => result.id === item.id && result.text === item.text))))
        throw new Error("Acceptance evidence is no longer current")
      if (git(root, "remote", "get-url", "origin") !== scope.remote || git(root, "branch", "--show-current") !== scope.branch ||
          git(root, "status", "--porcelain", "--untracked-files=normal") !== "") throw new Error("Final checkout or commit is not clean and scoped")
      const head = git(root, "rev-parse", "HEAD")
      git(root, "merge-base", "--is-ancestor", scope.startHead, head)
      if (noChange ? (!scope.allowNoChange || head !== scope.startHead) : head === scope.startHead)
        throw new Error("No-change is only authorized for feedback; otherwise commit the verified implementation")
      await writeJSON(scope.readyFile, { version: 1, id: scope.id, cycle: scope.cycle, sessionID, root, branch: scope.branch, head, noChange, verifiedAt: Date.now() })
      return { content: "Autopilot readiness recorded for " + head + ". End the turn without more edits or publication." }
    }
  }))
  return { onQuestion }
}
