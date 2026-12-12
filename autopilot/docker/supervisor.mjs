import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"

export function nextCrashState(previous, instance, now, stableMs = 300000, limit = 3) {
  const same = previous?.instance === instance
  const failures = !same || !Number.isFinite(previous.startedAt) || now - previous.startedAt >= stableMs ? 0 : (previous.failures ?? 0) + 1
  return { instance, startedAt: now, failures, state: failures >= limit ? "circuit_open" : "starting" }
}
async function main() {
  const file = path.join(os.homedir(), ".local/state/harness/autopilot/supervisor.json")
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  let previous
  try { previous = JSON.parse(fs.readFileSync(file, "utf8")) } catch {}
  const state = nextCrashState(previous, os.hostname(), Date.now())
  const save = () => { fs.writeFileSync(file + ".tmp", JSON.stringify(state), { mode: 0o600 }); fs.renameSync(file + ".tmp",file) }
  save()
  let child, stopping = false
  const abort = new AbortController()
  for (const signal of ["SIGINT","SIGTERM"]) process.on(signal, () => {
    stopping = true
    abort.abort()
    if (child?.pid) {
      try { process.kill(-child.pid, signal) } catch (error) { if (error.code !== "ESRCH") console.error(error.code) }
    }
  })
  if (state.state === "circuit_open") {
    console.error("Autopilot circuit open: repeated short-lived startup failures. Inspect logs; use autopilot restart after repair.")
    while (!stopping) await sleep(60000, undefined, { signal: abort.signal }).catch(() => {})
    return
  }
  if (state.failures) await sleep(15000 * 2 ** (state.failures - 1), undefined, { signal: abort.signal }).catch(() => {})
  if (stopping) return
  async function run(binary,args) {
    return await new Promise(resolve => {
      child = spawn(binary,args,{ stdio:"inherit",detached:true })
      child.once("error", error => { console.error("Startup failed:",error.code); resolve(1) })
      child.once("close", code => resolve(code ?? 1))
    })
  }
  const install = await run("bash",["/opt/harness/install.sh"])
  if (stopping) return
  if (install !== 0) { state.state = "install_failed"; save(); process.exitCode=1; return }
  state.state="controller"; save()
  const code = await run(process.execPath,["/opt/harness/autopilot/controller.mjs",...process.argv.slice(2)])
  if (stopping) { state.state="stopped"; state.startedAt=0; save(); return }
  state.state="controller_exited"; state.exitCode=code; save()
  process.exitCode=1
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) main().catch(error => { console.error("Autopilot supervisor:", error.message); process.exitCode=1 })
