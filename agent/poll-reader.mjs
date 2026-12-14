import { fork } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { boardSnapshot, buildCardObservation, collectFeedback, gitlab, gitlabIdentity, taskSnapshot } from "./project.mjs"

const script = fileURLToPath(import.meta.url)
const transportError = message => Object.assign(new Error(message), { code: "poll_reader" })
const readers = {
  board: boardSnapshot,
  buildCard: buildCardObservation,
  user: gitlabIdentity,
  mr: (c, iid) => gitlab(c, "merge_requests/" + iid),
  feedback: (c, identity, card, mr, user) => ({
    items: collectFeedback(c, { identity }, card, mr, user),
    task: taskSnapshot(c, card)
  })
}

export async function withPollReader(c, signal, observe) {
  signal.throwIfAborted()
  const { env, gantus, host, project, feedbackColumns } = c
  const child = fork(script, [], {
    detached: true, env, execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"]
  })
  let pending, failure
  const stop = () => {
    if (!child.pid) return
    try { process.kill(-child.pid, "SIGKILL") } catch (error) {
      if (error.code !== "ESRCH") failure = transportError(error.message)
    }
  }
  const closed = new Promise(resolve => {
    const exited = () => {
      failure ??= signal.aborted ? signal.reason : transportError("Polling reader exited")
      pending?.reject(failure)
      signal.removeEventListener("abort", stop)
      resolve()
    }
    child.once("error", error => {
      failure = transportError(error.message)
      if (!child.pid) exited()
    })
    child.once("exit", exited)
  })
  signal.addEventListener("abort", stop, { once: true })
  child.on("message", response => {
    if (!pending) return
    const { resolve, reject } = pending
    pending = undefined
    if (signal.aborted) reject(signal.reason)
    else if (response.ok) resolve(response.value)
    else reject(Object.assign(new Error(response.message), { code: response.code }))
  })
  const read = (operation, ...args) => {
    signal.throwIfAborted()
    if (failure) throw failure
    if (pending) throw transportError("Polling reader already has a pending request")
    return new Promise((resolve, reject) => {
      pending = { resolve, reject }
      child.send({ operation, args, config: { gantus, host, project, feedbackColumns } }, error => {
        if (error) {
          failure = transportError(error.message)
          pending = undefined
          reject(failure)
        }
      })
    })
  }
  try {
    return await observe(read)
  } finally {
    // If observe exits with a request still running, disconnect alone cannot
    // interrupt its synchronous child-side work.
    if (pending) stop()
    if (child.connected) child.disconnect()
    await closed
  }
}

if (process.send && process.argv[1] && path.resolve(process.argv[1]) === script) {
  process.on("message", ({ operation, args, config }) => {
    let response
    try {
      if (!Object.hasOwn(readers, operation)) throw new Error("Invalid polling read")
      response = { ok: true, value: readers[operation]({ ...config, env: process.env }, ...args) }
    } catch (error) {
      response = { ok: false, message: error.message, code: error.code }
    }
    if (process.connected) process.send(response, error => { if (error) process.exitCode = 1 })
  })
}
