import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { profileEnvironment, profileNames, profileFile, assertDistinctProfiles } from "../profiles.mjs"
import { dockerSettings, dockerName, hostNetworkMtu } from "../docker.mjs"
import { createAdmission } from "../admission.mjs"
import { classifyTurnFailure } from "../runtime.mjs"
import { config } from "../project.mjs"
import { branchKeys, isStrictTaskKey } from "../../skills/gantus/scripts/keys.mjs"
import { loadEnv } from "../../bin/env.mjs"

function tmp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-profiles-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
test("profile credentials are not inherited from the other company", t => {
  const root = tmp(t), file = profileFile("webgraza", root)
  const env = file.replace(/\.json$/, ".env")
  fs.writeFileSync(file, "{}", { mode: 0o600 })
  fs.writeFileSync(env, "GITLAB_TOKEN=company-a\nGANTUS_SESSION_COOKIE=a=1\n", { mode: 0o600 })
  const raw = { remote: "git@gitlab.example:group/project.git", sharedEnv: ["PROVIDER_API_KEY"], taskKeyPrefix: "APP" }
  const inherited = { HOME: root, PATH: "/usr/bin", GITLAB_TOKEN: "other", GLAB_TOKEN: "other-glab",
    GANTUS_USER_ID: "42", GANTUS_SESSION_COOKIE: "b=2", PROVIDER_API_KEY: "shared", OTHER_SECRET: "not-shared" }
  const result = profileEnvironment(raw, file, root, inherited)
  assert.equal(result.isolated, true)
  assert.equal(result.env.HARNESS_AUTOPILOT_ISOLATED_ENV, "1")
  assert.equal(result.env.GITLAB_TOKEN, "company-a")
  assert.equal(result.env.GLAB_TOKEN, undefined)
  assert.equal(result.env.GANTUS_USER_ID, undefined)
  assert.equal(result.env.GANTUS_SESSION_COOKIE, "a=1")
  assert.equal(result.env.PROVIDER_API_KEY, "shared")
  assert.equal(result.env.OTHER_SECRET, undefined)
  assert.equal(result.env.GANTUS_TASK_KEY_PREFIX, "APP")
  assert.equal(result.env.GIT_TERMINAL_PROMPT, "0")
  assert.equal(loadEnv({ harnessRoot: root, env: result.env }).GLAB_TOKEN, undefined)
  assert.throws(() => profileEnvironment({ ...raw, sharedEnv: ["GITLAB_TOKEN"] }, file, root, inherited), /sharedEnv/)
  fs.chmodSync(env, 0o644)
  assert.throws(() => profileEnvironment(raw, file, root, inherited), /owner-only/)
})
test("a Docker profile gets the host model from the env file unless the profile overrides it", t => {
  const root = tmp(t), file = profileFile("first", root)
  const profileEnvFile = file.replace(/\.json$/, ".env")
  fs.writeFileSync(path.join(root, ".env.local"), "OPENCODE_DEFAULT_MODEL=custom/default\n")
  fs.writeFileSync(profileEnvFile, "GITLAB_TOKEN=test\n", { mode: 0o600 })
  const raw = { remote: "git@gitlab.test:team/project.git" }
  const inherited = { OPENCODE_DEFAULT_MODEL: "" }

  assert.equal(profileEnvironment(raw, file, root, inherited).env.OPENCODE_DEFAULT_MODEL, "custom/default")

  fs.appendFileSync(profileEnvFile, "OPENCODE_DEFAULT_MODEL=custom/profile\n")
  assert.equal(profileEnvironment(raw, file, root, inherited).env.OPENCODE_DEFAULT_MODEL, "custom/profile")
})

test("invalid OPENCODE_DEFAULT_MODEL values are rejected at profile and Docker boundaries", t => {
  const root = tmp(t), file = profileFile("first", root)
  const profileEnvFile = file.replace(/\.json$/, ".env")
  const raw = { remote: "git@gitlab.test:team/project.git" }
  fs.writeFileSync(profileEnvFile, "GITLAB_TOKEN=test\n", { mode: 0o600 })
  fs.writeFileSync(path.join(root, ".env.local"), "OPENCODE_DEFAULT_MODEL=custom/bad model\n")
  assert.throws(() => profileEnvironment(raw, file, root, {}), /Invalid OPENCODE_DEFAULT_MODEL/)
  fs.writeFileSync(path.join(root, ".env.local"), "OPENCODE_DEFAULT_MODEL=custom/default\n")
  fs.writeFileSync(profileEnvFile, "GITLAB_TOKEN=test\nOPENCODE_DEFAULT_MODEL=custom/bad model\n", { mode: 0o600 })
  assert.throws(() => profileEnvironment(raw, file, root, {}), /Invalid OPENCODE_DEFAULT_MODEL/)
  fs.writeFileSync(profileEnvFile, "GITLAB_TOKEN=test\n", { mode: 0o600 })
  const invalid = {
    backend: "docker", dockerImage: "harness:local",
    env: { OPENCODE_DEFAULT_MODEL: "custom/bad model" }
  }
  assert.throws(
    () => dockerSettings("first", { ...raw, dockerImage: "harness:local" }, root, { validatedConfig: invalid }),
    /Invalid OPENCODE_DEFAULT_MODEL/
  )
})

test("manual priorities are validated and scoped to the profile env file", t => {
  const root = tmp(t)
  const raw = { remote: "git@gitlab.test:team/project.git", baseBranch: "main", branchPrefix: "feature" }
  const credentials = "GITLAB_TOKEN=test\nGANTUS_BASE_URL=https://gantus.test\nGANTUS_TEAM_ID=team\nGANTUS_USER_ID=42\nGANTUS_SESSION_COOKIE=session=x\nGANTUS_REVIEW_COLUMN_ID=review\nGANTUS_REVIEW_FROM_COLUMN_IDS=work\n"
  const first = profileFile("first", root)
  const second = profileFile("second", root)
  const writeEnv = (file, setting = "") => fs.writeFileSync(file.replace(/\.json$/, ".env"), credentials + setting, { mode: 0o600 })
  const load = file => config(file, { raw, allowDisabled: true })
  const inherited = process.env.AUTOPILOT_MANUAL_PRIORITIES
  process.env.AUTOPILOT_MANUAL_PRIORITIES = "P3"
  t.after(() => {
    if (inherited === undefined) delete process.env.AUTOPILOT_MANUAL_PRIORITIES
    else process.env.AUTOPILOT_MANUAL_PRIORITIES = inherited
  })
  writeEnv(first, "AUTOPILOT_MANUAL_PRIORITIES=P0, P2, P0\n")
  writeEnv(second)

  assert.deepEqual(load(first).manualPriorities, new Set(["P0", "P2"]))
  assert.deepEqual(load(second).manualPriorities, new Set())
  writeEnv(second, "AUTOPILOT_MANUAL_PRIORITIES=\n")
  assert.deepEqual(load(second).manualPriorities, new Set())
  for (const invalid of ["P5", "p0", "P0,,P1", "P0,"]) {
    writeEnv(second, `AUTOPILOT_MANUAL_PRIORITIES=${invalid}\n`)
    assert.throws(() => load(second), /AUTOPILOT_MANUAL_PRIORITIES.*P0.*P3/)
  }
  assert.throws(() => profileEnvironment({ ...raw, sharedEnv: ["AUTOPILOT_MANUAL_PRIORITIES"] }, first, root), /sharedEnv/)
})

test("autoMerge is an explicit opt-in boolean", t => {
  const root = tmp(t)
  const base = { remote: "git@gitlab.test:team/project.git", baseBranch: "main", branchPrefix: "feature" }
  const file = profileFile("merge", root)
  fs.writeFileSync(file, JSON.stringify(base), { mode: 0o600 })
  fs.writeFileSync(
    file.replace(/\.json$/, ".env"),
    "GITLAB_TOKEN=test\nGANTUS_BASE_URL=https://gantus.test\nGANTUS_TEAM_ID=team\nGANTUS_USER_ID=42\nGANTUS_SESSION_COOKIE=session=x\nGANTUS_REVIEW_COLUMN_ID=review\nGANTUS_REVIEW_FROM_COLUMN_IDS=work\n",
    { mode: 0o600 }
  )

  assert.equal(config(file, { allowDisabled: true }).autoMerge, false)
  assert.equal(config(file, { allowDisabled: true, raw: { ...base, autoMerge: true } }).autoMerge, true)
  assert.equal(config(file, { allowDisabled: true, raw: { ...base, autoMerge: false } }).autoMerge, false)
  assert.throws(
    () => config(file, { allowDisabled: true, raw: { ...base, autoMerge: "true" } }),
    /autoMerge/
  )
})

test("profile identity and docker HOME cannot overlap through profile names", t => {
  const root = tmp(t)
  for (const name of ["company-a","company-b"]) {
    fs.writeFileSync(profileFile(name, root), JSON.stringify({ backend:"docker", remote:"git@gitlab.test:team/"+name+".git", baseBranch:"main",branchPrefix:"feature",dockerImage:"harness:local" }))
    fs.writeFileSync(path.join(root, name + ".env"), "GITLAB_TOKEN=test\nGANTUS_BASE_URL=https://gantus.test\nGANTUS_TEAM_ID="+name+"\nGANTUS_USER_ID=42\nGANTUS_SESSION_COOKIE=session=x\nGANTUS_REVIEW_COLUMN_ID=review\nGANTUS_REVIEW_FROM_COLUMN_IDS=work\n", { mode: 0o600 })
  }
  assert.deepEqual(profileNames(root), ["company-a","company-b"])
  assert.throws(() => profileFile("../other", root), /Invalid/)
  const raw = { backend: "docker", dockerImage: "harness:local" }
  const a = dockerSettings("company-a", raw, root), b = dockerSettings("company-b", raw, root)
  assert.notEqual(a.container, b.container)
  assert.notEqual(a.home, b.home)
  assert.notEqual(a.env.AUTOPILOT_BOARD_LOCK,b.env.AUTOPILOT_BOARD_LOCK)
  assert.notEqual(a.env.AUTOPILOT_REPOSITORY_LOCK,b.env.AUTOPILOT_REPOSITORY_LOCK)
  assert.equal(a.container, dockerName("company-a"))
  assert.equal(a.env.AUTOPILOT_ENV, path.join(root, "company-a.env"))
  assert.equal(a.writerMemory, 6144 * 1048576)
  assert.equal(a.env.AUTOPILOT_MEMORY, "8192")
  assert.equal(a.env.AUTOPILOT_NETWORK_MTU, String(hostNetworkMtu()))
  const limited = dockerSettings("company-a", { ...raw, dockerMemoryMiB: 4096 }, root)
  assert.equal(limited.writerMemory, 4096 * 1048576)
  assert.throws(() => dockerSettings("company-a", { ...raw, envFile: "../other.env" }, root), /relative/)
  const config = (origin, teamId, project, isolated = true) => ({ gantus: { origin, teamId }, host: "gitlab.test", project, isolated })
  const first = { name: "a", config: config("https://a.test", "1", "team/a") }
  const second = { name: "b", config: config("https://b.test", "1", "team/b") }
  assert.doesNotThrow(() => assertDistinctProfiles([first,second]))
  assert.throws(() => assertDistinctProfiles([first,{ ...second, config: config("https://a.test", "1", "team/b") }]), /Board is shared/)
  assert.throws(() => assertDistinctProfiles([first,{ ...second, config: config("https://b.test", "1", "team/a") }]), /repository is shared/)
  assert.throws(() => assertDistinctProfiles([first,{ ...second, config: config("https://b.test", "1", "team/b", false) }]), /separate .env/)
})
test("global admission is atomic across controllers and reclaims only dead reservations", t => {
  const root = tmp(t), held = new Set()
  let now = 100
  const deps = { now: () => now, busy: file => held.has(file), resources: () => ({ cpu: 2, memory: 8, disk: 8 }) }
  const a = createAdmission(root,deps), b = createAdmission(root,deps)
  t.after(() => { a.close(); b.close() })
  const request = key => ({ key, lockfile: path.join(root,key,"job.lock"), execution: key+"-execution", memory: 4, disk: 4 })
  const one = a.reserve(request("a")), two = b.reserve(request("b"))
  assert.ok(one && two)
  assert.equal(b.reserve(request("a")), null)
  assert.equal(b.reserve(request("c")), null)
  held.add("a-execution")
  a.release("a",one)
  assert.equal(a.list().length,2)
  now += 31000
  assert.ok(b.reserve(request("c")))
  assert.deepEqual(a.list().map(row => row.key).sort(), ["a","c"])
  fs.mkdirSync(path.dirname(request("a").lockfile))
  fs.writeFileSync(path.join(root,"a","execution.json"),"{incomplete")
  held.clear()
  a.release("a",one)
  now += 31000
  assert.ok(b.reserve(request("d")))
  assert.deepEqual(a.list().map(row => row.key).sort(), ["a","d"])
})
test("ordinary branch parsing stays STR; autonomous prefix is scoped", t => {
  const original = { mode: process.env.HARNESS_AUTOPILOT_ISOLATED_ENV, prefix: process.env.GANTUS_TASK_KEY_PREFIX }
  t.after(() => { for (const [k,v] of [["HARNESS_AUTOPILOT_ISOLATED_ENV",original.mode],["GANTUS_TASK_KEY_PREFIX",original.prefix]]) v === undefined ? delete process.env[k] : process.env[k] = v })
  delete process.env.HARNESS_AUTOPILOT_ISOLATED_ENV
  process.env.GANTUS_TASK_KEY_PREFIX = "APP"
  assert.deepEqual(branchKeys("feature/STR-1"),["STR-1"])
  assert.deepEqual(branchKeys("feature/APP-1"),[])
  process.env.HARNESS_AUTOPILOT_ISOLATED_ENV = "1"
  assert.deepEqual(branchKeys("feature/APP-1"),["APP-1"])
  assert.equal(isStrictTaskKey("APP-12","APP"),true)
  assert.equal(isStrictTaskKey("APP-12","STR"),false)
})
test("shell startup cannot reload the default company's credentials in isolated mode", t => {
  const root = tmp(t), conf = path.join(root,".config","harness","repo")
  fs.mkdirSync(conf,{ recursive:true })
  fs.writeFileSync(path.join(conf,".env.local"),"GITLAB_TOKEN=manual\n")
  const shell = new URL("../../shell/harness.bash",import.meta.url).pathname
  const run = isolated => spawnSync("bash",["-c",'source "$1"; printf "%s" "$GITLAB_TOKEN"',"_",shell],{ encoding:"utf8",
    env:{ PATH:process.env.PATH,HOME:root,GITLAB_TOKEN:"worker",...(isolated?{HARNESS_AUTOPILOT_ISOLATED_ENV:"1"}:{}) } })
  assert.equal(run(false).stdout,"manual")
  assert.equal(run(true).stdout,"worker")
})
test("retry classification ignores arbitrary assistant text", () => {
  assert.equal(classifyTurnFailure(JSON.stringify({ type:"error",error:{ name:"RateLimitError" } })),"transient")
  assert.equal(classifyTurnFailure(JSON.stringify({ type:"error",error:{ name:"AuthenticationError" } })),"auth")
  assert.equal(classifyTurnFailure(JSON.stringify({ type:"error",error:{ name:"PermissionDenied" } })),"permission")
  assert.equal(classifyTurnFailure(JSON.stringify({ type:"text",text:"HTTP 429" })),null)
})
