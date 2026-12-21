import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { setTimeout as sleep } from "node:timers/promises"
import { hash } from "../state.mjs"

const source = path.resolve(import.meta.dirname, "../..")
const dockerTestImage = process.env.TASKER_TEST_CONTROLLER_IMAGE

async function waitFor(fn, timeout = 15000) {
  const end = Date.now() + timeout
  while (!fn() && Date.now() < end) await sleep(50)
  assert.ok(fn(), "Expected condition not reached")
}

export function dockerOptions(home, locks) {
  return [
    "--pull=never", "--network", "none", "--user", `${process.getuid()}:${process.getgid()}`,
    "--env", "HOME=" + home, "--env", "PATH=" + path.join(home, "bin") + ":/usr/local/bin:/usr/bin:/bin",
    "--env", "HARNESS_TASKER_DOCKER_BOARD=" + hash(["https://gantus.test", "board"]),
    "--env", "HARNESS_TASKER_DOCKER_REPOSITORY=" + hash(["gitlab.test", "team/project"]),
    "--volume", `${home}:${home}`, "--volume", `${locks}:/run/tasker/locks`,
    ...["tasker", "opencode", "bin", "ai-hooks", "skills/gantus/scripts"].flatMap(dir => ["--volume", `${source}/${dir}:/opt/harness/${dir}:ro`])
  ]
}

function serveProcess({ home, locks, root, file }, cidfile) {
  return spawn("docker", [
    "run", "--rm", "--cidfile", cidfile, ...dockerOptions(home, locks), "--entrypoint", "flock", dockerTestImage,
    "-F", "/run/tasker/locks/repository.lock", "flock", "-F", "/run/tasker/locks/board.lock",
    "flock", "-F", path.join(root, "service.lock"), "node", "/opt/harness/tasker/controller.mjs", "serve", file
  ], { stdio: ["ignore", "pipe", "pipe"] })
}

export async function launchServe(f, label) {
  const cidfile = path.join(f.cidDir, label + ".cid")
  const child = serveProcess(f, cidfile)
  let stderr = ""
  child.stderr.on("data", chunk => { stderr += chunk })
  child.stdout.resume()
  const closed = once(child, "close")
  const readId = () => {
    try { return fs.readFileSync(cidfile, "utf8").trim() || null } catch { return null }
  }
  await waitFor(() => readId() !== null, 10000).catch(error => {
    throw new Error("Container did not register its cidfile: " + stderr, { cause: error })
  })
  const id = readId()
  assert.match(id, /^[0-9a-f]{12,64}$/)
  let finished = false
  const stop = async () => {
    if (finished) return
    const result = spawnSync("docker", ["stop", "-t", "5", id], { encoding: "utf8", timeout: 20000 })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, "")
    const outcome = await Promise.race([closed, sleep(10000).then(() => null)])
    assert.ok(outcome, "Serve container did not close after stop")
    const [code, signal] = outcome
    assert.equal(signal, null, stderr)
    assert.equal(code, 0, stderr)
    assert.equal(stderr, "")
    finished = true
  }
  f.onCleanup(async () => {
    if (finished) return
    const inspected = spawnSync("docker", ["container", "inspect", "--format", "{{.Id}}", id], { encoding: "utf8", timeout: 10000 })
    if (inspected.status === 0 && inspected.stdout.trim() === id) {
      const stopped = spawnSync("docker", ["stop", "-t", "5", id], { encoding: "utf8", timeout: 20000 })
      if (stopped.status !== 0) spawnSync("docker", ["rm", "-f", id], { stdio: "ignore", timeout: 10000 })
      await Promise.race([closed, sleep(5000)])
    }
  })
  return { stop, stderr: () => stderr }
}
