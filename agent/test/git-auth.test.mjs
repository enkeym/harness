import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createBareRepository, withAuthenticatedRemote } from "./git-remote.mjs"
import { gitAuthEnvironment } from "../git-auth.mjs"

const token = "profile-api-token"
const gitModule = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "project.mjs")
const runner = `
import { git } from ${JSON.stringify(gitModule)}
try {
  git(process.argv[1], ...process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
`

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-git-auth-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function controllerGit(root, args, env) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", runner, root, ...args], {
    env, stdio: ["ignore", "ignore", "pipe"]
  })
  let error = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", chunk => { error += chunk })
  return new Promise(resolve => child.once("close", status => resolve({ status, error })))
}

test("controller Git uses the profile GitLab token for an authenticated HTTPS remote", async t => {
  const root = sandbox(t), bare = createBareRepository(root)
  const env = { ...process.env, GIT_ASKPASS: "/bin/false", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" }
  for (const key of ["GITLAB_TOKEN", "GLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "GITLAB_USERNAME", "GANTUS_GIT_REMOTE", "GITLAB_HOST"]) delete env[key]

  await withAuthenticatedRemote(t, bare, token, async remote => {
    const denied = await controllerGit(root, ["clone", "--no-checkout", remote, path.join(root, "denied")], env)
    assert.equal(denied.status, 1, "a token-free controller must not clone an authenticated remote")
    assert.match(denied.error, /authentication|failed/)
  })

  await withAuthenticatedRemote(t, bare, token, async remote => {
    const clone = path.join(root, "clone")
    const allowed = await controllerGit(root, ["clone", "--no-checkout", remote, clone],
      { ...env, GITLAB_TOKEN: token, GANTUS_GIT_REMOTE: remote })
    assert.equal(allowed.status, 0, allowed.error)
    assert.equal(fs.readFileSync(path.join(clone, ".git", "HEAD"), "utf8").trim().startsWith("ref:"), true)
  })
})

test("the askpass helper answers only for the profile GitLab host and removes itself", t => {
  const env = {
    GITLAB_TOKEN: token,
    GANTUS_GIT_REMOTE: "https://git.example.test/team/project.git",
    GIT_ASKPASS: "/bin/false"
  }
  const auth = gitAuthEnvironment(env)
  t.after(auth.cleanup)
  const file = auth.env.GIT_ASKPASS
  assert.equal(auth.env.AUTOPILOT_GIT_HOST, "git.example.test")
  assert.equal(fs.statSync(file).mode & 0o777, 0o700)
  const answer = prompt => spawnSync(file, [prompt], { encoding: "utf8", env: auth.env })

  assert.equal(answer("Username for 'https://git.example.test': ").stdout, "oauth2\n")
  assert.equal(answer("Password for 'https://oauth2@git.example.test': ").stdout, token + "\n")
  assert.equal(answer("Password for 'https://oauth2@git.example.test:8443': ").stdout, token + "\n")
  assert.equal(answer("Password for 'https://git.example.test.evil.test': ").status, 1)
  assert.equal(answer("Password for 'https://user@git.example.test.evil.test': ").status, 1)
  assert.equal(answer("Password for 'https://evilgit.example.test': ").status, 1)

  const ssh = gitAuthEnvironment({ GITLAB_TOKEN: token, GANTUS_GIT_REMOTE: "git@git.example.test:team/project.git" })
  t.after(ssh.cleanup)
  assert.equal(ssh.env.AUTOPILOT_GIT_HOST, "git.example.test")
  assert.equal(spawnSync(ssh.env.GIT_ASKPASS, ["Username for 'https://git.example.test': "],
    { encoding: "utf8", env: ssh.env }).stdout, "oauth2\n")

  const unbound = gitAuthEnvironment({ GITLAB_TOKEN: token, GIT_ASKPASS: "/bin/false" })
  t.after(unbound.cleanup)
  assert.equal(spawnSync(unbound.env.GIT_ASKPASS, ["Password for 'https://git.example.test': "],
    { encoding: "utf8", env: unbound.env }).status, 1)

  auth.cleanup()
  assert.equal(fs.existsSync(path.dirname(file)), false)
})

test("controller Git ignores user credential helpers and stores no token", async t => {
  const root = sandbox(t), bare = createBareRepository(root)
  const home = path.join(root, "home")
  fs.mkdirSync(home)
  fs.writeFileSync(path.join(home, ".gitconfig"), "[credential]\n\thelper = store\n")
  const env = {
    ...process.env,
    HOME: home,
    GIT_ASKPASS: "/bin/false",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    GITLAB_TOKEN: token
  }
  for (const key of ["GLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "GITLAB_USERNAME", "GANTUS_GIT_REMOTE", "GITLAB_HOST"]) delete env[key]

  await withAuthenticatedRemote(t, bare, token, async remote => {
    const clone = path.join(root, "isolated")
    const result = await controllerGit(root, ["clone", "--no-checkout", remote, clone],
      { ...env, GANTUS_GIT_REMOTE: remote })
    assert.equal(result.status, 0, result.error)
    assert.equal(fs.existsSync(path.join(home, ".git-credentials")), false)
  })
})
