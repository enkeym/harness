import fs from "node:fs/promises"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { acceptanceStatus, readPlan } from "./plan-store.mjs"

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
  const scope = await readJSON(file)
  if (!scope || scope.version !== 1 || !["build", "publish"].includes(scope.phase) || !path.isAbsolute(scope.root) ||
      path.dirname(scope.sessionFile) !== path.dirname(file) || path.dirname(scope.readyFile) !== path.dirname(file) ||
      !/^STR-\d+$/.test(scope.key) || !Number.isSafeInteger(scope.cycle)) throw new Error("Invalid autopilot worker scope")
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
  await context.session.hook("prompt", async event => { await bind(event.sessionID) })
  if (scope.phase !== "build") return
  await context.tool.transform(editor => editor.add({
    name: "autopilot_ready",
    description: "Signal readiness after the existing Harness verification, independent review, completed plan (if any), and final local commit. The controller checks the exact clean commit. noChange is only for verified feedback requiring no code change.",
    input: { type: "object", properties: { noChange: { type: "boolean" } }, additionalProperties: false },
    execute: async ({ noChange = false }, invocation) => {
      const sessionID = invocation.sessionID
      if (!await bind(sessionID)) throw new Error("Only the coordinator can finalize")
      const plan = await readPlan(context, sessionID)
      if (plan && (!plan.completedAt || plan.cancelledAt || (plan.trackAcceptance && plan.stage !== "implementation"))) throw new Error("Existing managed plan has not passed completion")
      const statuses = await acceptanceStatus(context, sessionID, invocation)
      const valid = statuses.filter(item => item.status === "VERIFIED")
      if (!valid.some(item => item.evidence?.kind === "command" && item.evidence?.outcome === "passed"))
        throw new Error("No current successful native verification command; use context_cache(action=verify)")
      const required = plan?.trackAcceptance ? plan.acceptance?.criteria : null
      if (plan?.trackAcceptance && (!required?.length || required.some(item => !valid.some(result => result.text === item.text))))
        throw new Error("Acceptance evidence is no longer current")
      if (git(root, "remote", "get-url", "origin") !== scope.remote || git(root, "branch", "--show-current") !== scope.branch ||
          git(root, "status", "--porcelain", "--untracked-files=normal") !== "") throw new Error("Final checkout or commit is not clean and scoped")
      const head = git(root, "rev-parse", "HEAD")
      if (noChange ? (!scope.allowNoChange || head !== scope.startHead) : head === scope.startHead)
        throw new Error("No-change is only authorized for feedback; otherwise commit the verified implementation")
      await writeJSON(scope.readyFile, { version: 1, id: scope.id, cycle: scope.cycle, sessionID, root, branch: scope.branch, head, noChange, verifiedAt: Date.now() })
      return { content: "Autopilot readiness recorded for " + head + ". End the turn without more edits or publication." }
    }
  }))
}
