import { spawnSync } from "node:child_process"
import { dockerName, isDockerContainerId, profileStopMarker, writerLaunchJournal, writerStopJournal, writerTurnPattern } from "./docker.mjs"
import { withLifecycleLock } from "./locks.mjs"
import { runtimeRoot, validProfile } from "./profiles.mjs"
import { hash } from "./state.mjs"

const dockerCaptureTimeoutMs = 30000
const dockerCaptureMaxBuffer = 32 * 1024 * 1024
export const writerProfileLabel = "org.harness.autopilot.profile"
const writerJobLabel = "org.harness.autopilot.job"
const writerCycleLabel = "org.harness.autopilot.cycle"

export function dockerCall(args, capture = false, env = process.env, lifecycleLock, executionLock) {
  const stdio = capture ? ["ignore", "pipe", "pipe"] : ["inherit", "inherit", "inherit"]
  if (lifecycleLock !== undefined) stdio.push(lifecycleLock)
  if (executionLock !== undefined) stdio.push(executionLock)
  const result = spawnSync("docker", args, { env, encoding: "utf8", stdio, timeout: capture ? dockerCaptureTimeoutMs : 0, maxBuffer: dockerCaptureMaxBuffer })
  return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "", error: result.error?.code ?? (result.status === 0 ? null : "exit " + result.status) }
}
function parseContainerState(json) {
  const state = JSON.parse(json)
  if (typeof state?.Status !== "string" || typeof state.Running !== "boolean" || typeof state.Restarting !== "boolean" ||
      !Number.isSafeInteger(state.Pid) || state.Pid < 0) throw new Error("Invalid Docker container state")
  return state
}
export function dockerState(name, id = null, env = process.env) {
  const container = id ?? dockerName(name)
  const result = dockerCall(["inspect", "--type", "container", "--format", "{{.Id}} {{.RestartCount}} {{json .State}}", container], true, env)
  if (!result.ok) {
    if (id === null) {
      const listed = dockerCall(["ps", "--all", "--filter", "name=^/?" + container + "$", "--quiet"], true, env)
      if (listed.ok && !listed.stdout.trim()) return null
    }
    throw new Error("Docker inspect failed for " + name + " (" + result.error + ")")
  }
  try {
    const [, Id, count, json] = /^([a-f0-9]{64}) (0|[1-9]\d*) (.+)$/s.exec(result.stdout.trim())
    const RestartCount = Number(count)
    if (!Number.isSafeInteger(RestartCount)) throw new Error()
    return { ...parseContainerState(json), Id, RestartCount }
  } catch {
    throw new Error("Invalid Docker inspect response for " + name)
  }
}
export function stoppedContainer(state) {
  return !state.Running && !state.Restarting && state.Pid === 0 && ["created", "exited"].includes(state.Status)
}
const writerName = (profile, turn) => `${profile}-writer-${turn}`
export function writerState(profile, id, launch, env = process.env, allowMissing = false) {
  const name = writerName(profile, launch?.turn ?? writerTurnPattern)
  const target = id ?? name
  const labels = launch ? ` {{index .Config.Labels "${writerJobLabel}"}} {{index .Config.Labels "${writerCycleLabel}"}}` : ""
  const format = `{{.Id}} {{.Name}} {{.HostConfig.RestartPolicy.Name}} {{index .Config.Labels "${writerProfileLabel}"}}${labels} {{json .State}}`
  const result = dockerCall(["inspect", "--type", "container", "--format", format, target], true, env)
  if (!result.ok) {
    if (allowMissing) {
      const filter = id === null ? `name=^/?${name}$` : "id=" + id
      const listed = dockerCall(["ps", "--all", "--filter", filter, "--quiet", "--no-trunc"], true, env)
      if (listed.ok && !listed.stdout.trim()) return null
    }
    throw new Error("Docker writer inspect failed for " + target)
  }
  const binding = launch ? ` ${hash(launch.id)} ${launch.cycle}` : ""
  const identity = new RegExp(`^(${id ?? "[a-f0-9]{64}"}) /?${name} no ${profile}${binding} (.+)$`, "s")
  const match = identity.exec(result.stdout.trim())
  if (!match) throw new Error("Invalid Docker writer identity for " + target)
  return { ...parseContainerState(match[2]), Id: match[1] }
}
export function launchWriter(name, binding, writerArgs, { root = runtimeRoot(), env = process.env } = {}) {
  if (!validProfile(name) || !isDockerContainerId(binding?.controllerId))
    throw new Error("Invalid Docker writer controller identity")
  const profile = dockerName(name)
  return withLifecycleLock(root, profile, fd => {
    if (profileStopMarker(name, root).pending || writerStopJournal(name, root).pending.size)
      throw new Error("Docker profile stop not confirmed")
    const checkController = () => {
      const controller = dockerState(name, null, env)
      if (controller?.Id !== binding.controllerId || controller.Status !== "running" ||
          !controller.Running || controller.Restarting || controller.Pid === 0)
        throw new Error("Docker writer controller is no longer running")
      return controller
    }
    const controller = checkController()
    const launches = writerLaunchJournal(name, root)
    const launch = launches.reserve(binding)
    const create = dockerCall(["create", "--name", writerName(profile, launch.turn), "--restart", "no",
      "--label", `${writerProfileLabel}=${profile}`, "--label", `${writerJobLabel}=${hash(launch.id)}`,
      "--label", `${writerCycleLabel}=${launch.cycle}`, ...writerArgs], true, env, fd)
    const id = create.stdout.trim()
    if (!isDockerContainerId(id)) throw new Error("Docker writer create not confirmed")
    const bound = launches.bind(launch, id)
    if (!create.ok) throw new Error("Docker writer create not confirmed")
    const created = writerState(profile, id, bound, env)
    if (created.Status !== "created" || !stoppedContainer(created)) throw new Error("Docker writer was not created in a stopped state")
    const current = checkController()
    if (current.RestartCount !== controller.RestartCount || current.StartedAt !== controller.StartedAt || current.Pid !== controller.Pid)
      throw new Error("Docker writer controller restarted")
    launches.armStart(bound)
    if (!dockerCall(["start", id], true, env, fd).ok) throw new Error("Docker writer start not confirmed")
    return id
  })
}
