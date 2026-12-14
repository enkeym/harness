import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createAdmission } from "../admission.mjs"

const admissionModule = new URL("../admission.mjs", import.meta.url).href

test("a reservation left by a dead controller does not block a single-cpu restart", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-admission-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const program = `
    import { createAdmission } from ${JSON.stringify(admissionModule)}
    const admission = createAdmission(process.argv[1])
    const token = admission.reserve({
      key: "dead",
      lockfile: process.argv[1] + "/dead/job.lock",
      execution: process.argv[1] + "/dead/execution.lock",
      memory: 1, disk: 1
    })
    admission.close()
    process.exit(token ? 0 : 2)
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", program, root], { stdio: "ignore" })
  assert.deepEqual(await once(child, "exit"), [0, null])

  const admission = createAdmission(root, {
    resources: () => ({ cpu: 1, memory: 16, disk: 16 })
  })
  t.after(() => admission.close())
  const token = admission.reserve({
    key: "next",
    lockfile: path.join(root, "next", "job.lock"),
    execution: path.join(root, "next", "execution.lock"),
    memory: 1, disk: 1
  })
  assert.ok(token, "Dead controller reservation still consumes the only CPU slot")
})
