import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { execFile, execFileSync } from "node:child_process"
import { promisify } from "node:util"
import { hash, utf8Prefix } from "../ai-hooks/bin/context-state.mjs"
import { serialByKey } from "./lifecycle-metrics.mjs"
import { inside } from "./local-state.mjs"
import { readAcceptance, readPlan } from "./plan-store.mjs"
import {
  parseMachineCheck,
  parseRunnerOutput,
  testInputFingerprint,
  testReceiptKey
} from "./test-receipts.mjs"

const exec = promisify(execFile)
const reader = "explore"
const bwrapCandidates = ["/usr/bin/bwrap", "/bin/bwrap"]
const lddCandidates = ["/usr/bin/ldd", "/bin/ldd"]
const outputBytes = 8000
const timeoutMs = 120000
const maxBufferBytes = 1_000_000

const accessible = async (file) => {
  try {
    await fs.access(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

const findBwrap = async (override) => {
  if (override !== undefined) return override && (await accessible(override)) ? override : null
  for (const candidate of bwrapCandidates) if (await accessible(candidate)) return candidate
  return null
}

const findNode = async (env = process.env) => {
  const candidates = []
  if (env.HARNESS_NODE) candidates.push(env.HARNESS_NODE)
  for (const dir of String(env.PATH ?? "").split(path.delimiter))
    if (dir) candidates.push(path.join(dir, "node"))
  candidates.push("/usr/bin/node", "/usr/local/bin/node")
  if (path.basename(process.execPath) === "node") candidates.push(process.execPath)
  for (const candidate of candidates) {
    if (!(await accessible(candidate))) continue
    const real = await fs.realpath(candidate).catch(() => candidate)
    if (await accessible(real)) return real
  }
  return null
}

const findLdd = () => {
  for (const candidate of lddCandidates) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" })
      return candidate
    } catch {}
  }
  return null
}

const discoverLibs = (node) => {
  const ldd = findLdd()
  if (!ldd) return []
  try {
    const text = execFileSync(ldd, [node], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    const libs = new Set()
    for (const line of text.split("\n")) {
      const match = /(\/[^\s]+)\s+\(0x/.exec(line)
      if (match) libs.add(match[1])
    }
    return [...libs]
  } catch {
    return []
  }
}

const sandboxArgs = ({ node, libs, work, spec }) => [
  "--unshare-user",
  "--unshare-pid",
  "--unshare-net",
  "--unshare-ipc",
  "--unshare-uts",
  "--die-with-parent",
  "--new-session",
  "--cap-drop",
  "ALL",
  "--ro-bind",
  node,
  node,
  ...libs.flatMap((lib) => ["--ro-bind", lib, lib]),
  "--ro-bind",
  work,
  "/work",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--tmpfs",
  "/tmp",
  "--chdir",
  "/work",
  "--clearenv",
  "--setenv",
  "HOME",
  "/tmp",
  "--setenv",
  "TMPDIR",
  "/tmp",
  "--setenv",
  "PATH",
  "/nonexistent",
  "--",
  node,
  "--test",
  `--test-name-pattern=${spec.pattern ?? spec.testName}`,
  spec.file
]

const commandText = (spec) =>
  `node --test --test-name-pattern=${spec.pattern ?? spec.testName} ${spec.file}`

const snapshot = async (plan, spec) => {
  const root = plan.root
  const rootReal = await fs.realpath(root)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-check-"), { mode: 0o700 })
  const work = path.join(dir, "work")
  await fs.mkdir(work, { recursive: true, mode: 0o700 })
  const manifest = []
  try {
    for (const file of spec.inputs) {
      if (
        typeof file !== "string" ||
        !file.trim() ||
        path.isAbsolute(file) ||
        file === ".." ||
        file.startsWith(`..${path.sep}`)
      )
        throw new Error(`Test input ${String(file)} is not a project-relative path.`)
      const live = path.resolve(root, file)
      if (!inside(root, live)) throw new Error(`Test input ${file} is outside the project.`)
      const real = await fs.realpath(live).catch(() => null)
      if (!real || !inside(rootReal, real))
        throw new Error(`Test input ${file} escapes the project through a link.`)
      const bytes = await fs.readFile(real)
      const dest = path.join(work, file)
      if (!inside(work, dest)) throw new Error(`Test input ${file} is unsafe.`)
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
      await fs.writeFile(dest, bytes, { mode: 0o600 })
      manifest.push({ file, hash: hash(await fs.readFile(dest)) })
    }
    manifest.sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0))
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true })
    throw error
  }
  return { dir, work, manifest }
}

const sandboxRun = async ({ bwrap, node, libs, work, spec }) => {
  const args = sandboxArgs({ node, libs, work, spec })
  try {
    const { stdout, stderr } = await exec(bwrap, args, {
      timeout: timeoutMs,
      maxBuffer: maxBufferBytes,
      env: {},
      cwd: work
    })
    return { exitCode: 0, text: `${stdout}${stderr}` }
  } catch (error) {
    const stdout = String(error?.stdout ?? "")
    const stderr = String(error?.stderr ?? "")
    if (error?.code === "ENOENT" || /execvp|No such file or directory/.test(stderr))
      throw new Error("OS isolation failed to start; refusing to run the check unsandboxed.")
    return {
      exitCode: Number.isInteger(error?.code) ? error.code : 1,
      text: `${stdout}${stderr}`
    }
  }
}

const planCheck = async (context, rootID, criterionID) => {
  const acceptance = await readAcceptance(context, rootID)
  if (!acceptance)
    throw new Error("An isolated check needs an active managed plan in implementation.")
  const row = acceptance.rows.find(
    (candidate) => candidate.id.toLowerCase() === criterionID.toLowerCase()
  )
  if (!row) throw new Error(`No acceptance criterion ${criterionID} in the managed plan.`)
  if (row.check?.kind !== "test")
    throw new Error(`Criterion ${row.id} does not declare a test check.`)
  const plan = await readPlan(context, rootID)
  if (!plan) throw new Error("The managed plan is unavailable.")
  const spec = parseMachineCheck(row.check, plan.root)
  if (!spec)
    throw new Error(
      `Criterion ${row.id} does not declare a runnable Node test check with project inputs.`
    )
  return { plan, row, spec }
}

export async function registerIsolatedCheck(context, delegation, options = {}) {
  const bwrap = await findBwrap(options.bwrap)
  const node = await findNode()
  const libs = node ? discoverLibs(node) : []
  const serial = serialByKey()

  await context.tool.transform((editor) =>
    editor.add({
      name: "isolated_check",
      description:
        "Run the single Node test check declared by one acceptance criterion of the active managed plan inside an OS sandbox over an immutable read-only snapshot. Available only to a read-only explore child of an eligible exact-default Build root after its source edit.",
      input: {
        type: "object",
        properties: {
          criterionID: { type: "string", minLength: 1 }
        },
        required: ["criterionID"],
        additionalProperties: false
      },
      execute: async (input, invocation) => {
        if (
          !input ||
          typeof input !== "object" ||
          Array.isArray(input) ||
          Object.keys(input).some((key) => key !== "criterionID") ||
          typeof input.criterionID !== "string" ||
          !input.criterionID.trim()
        )
          throw new Error("isolated_check accepts only one criterionID from the active managed plan.")
        const caller = await context.session
          .get({ sessionID: invocation?.sessionID })
          .catch(() => undefined)
        if (!caller?.parentID || caller.agent !== reader)
          throw new Error("Only a read-only explore child can run an isolated check.")
        await delegation.authorizeCheck(caller.parentID, caller.id)
        const { plan, row, spec } = await planCheck(context, caller.parentID, input.criterionID)
        if (!bwrap)
          throw new Error("OS isolation is unavailable; refusing to run the check unsandboxed.")
        if (!node)
          throw new Error("A Node binary is unavailable; refusing to run the check unsandboxed.")

        return serial(caller.parentID, async () => {
          const captured = await snapshot(plan, spec)
          try {
            const result = await sandboxRun({
              bwrap,
              node,
              libs,
              work: captured.work,
              spec
            })
            const text = result.text
            const parsed = parseRunnerOutput(text, spec.testName)
            const ok = result.exitCode === 0 && parsed.ok
            let live = null
            try {
              live = testInputFingerprint(plan.root, spec.inputs)
            } catch {}
            const inputsHash = hash(JSON.stringify(captured.manifest))
            const receipt = {
              version: 1,
              planID: plan.id,
              criterionID: row.id,
              checkHash: spec.checkHash,
              criterionHash: row.criterionHash ?? null,
              inputs: captured.manifest,
              inputsHash,
              command: commandText(spec),
              exitCode: result.exitCode,
              ok,
              stale: !live || JSON.stringify(live) !== JSON.stringify(captured.manifest),
              isolated: true,
              at: Date.now(),
              output: utf8Prefix(text, outputBytes)
            }
            await context.storage.set(
              testReceiptKey(caller.parentID, plan.id, row.id),
              receipt
            )
            return {
              content: JSON.stringify({
                ok,
                exitCode: result.exitCode,
                checkHash: spec.checkHash,
                inputsHash,
                isolated: true,
                output: receipt.output
              })
            }
          } finally {
            await fs.rm(captured.dir, { recursive: true, force: true })
          }
        })
      }
    })
  )
}
