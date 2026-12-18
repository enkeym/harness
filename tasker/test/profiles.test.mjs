import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { profileEnvironment, profileNames, profileFile, assertDistinctProfiles, profileLocation } from "../profiles.mjs"
import { assertNoPendingMigration, migrateProfile } from "../profile-storage.mjs"
import { hash } from "../state.mjs"
import { holdMigrationLocks } from "../migration-locks.mjs"
import { dockerSettings, dockerName, hostNetworkMtu } from "../docker.mjs"
import { createAdmission } from "../admission.mjs"
import { classifyTurnFailure } from "../runtime.mjs"
import { config } from "../project.mjs"
import { branchKeys, isStrictTaskKey } from "../../skills/gantus/scripts/keys.mjs"
import { loadEnv } from "../../bin/env.mjs"
import { DatabaseSync } from "node:sqlite"

function tmp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-profiles-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function migrationFixture(t) {
  const root = tmp(t)
  const key = "e".repeat(64)
  const roots = {
    key, root: path.join(root, "local"), runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot"),
    legacyState: path.join(root, "legacy-state"), targetState: path.join(root, "target-state")
  }
  for (const directory of [roots.root, roots.runtime, roots.legacy, roots.legacyState, roots.targetState])
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const profile = {
    enabled: true, backend: "docker", remote: "git@gitlab.test:team/web.git",
    baseBranch: "main", branchPrefix: "feature", dockerImage: "harness:local"
  }
  const source = profileFile("web", roots.legacy)
  fs.writeFileSync(source, JSON.stringify(profile), { mode: 0o600 })
  fs.writeFileSync(path.join(roots.legacy, "web.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  const legacyPrefix = "/home/autopilot/.local/state/harness/autopilot/" + key
  const targetPrefix = "/home/tasker/.local/state/harness/tasker/" + key
  const jobFolder = path.join(roots.legacyState, "jobs", hash("job-1"))
  fs.mkdirSync(path.join(jobFolder, "repo"), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(jobFolder, "repo", "keep.txt"), "checkout-data\n")
  fs.mkdirSync(path.join(jobFolder, "cycle-1"), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(jobFolder, "cycle-1", "turn.json"), JSON.stringify({
    root: legacyPrefix, id: "job-1", cycle: 1, phase: "build", outcome: "completed"
  }))
  const db = new DatabaseSync(path.join(roots.legacyState, "jobs.sqlite"))
  db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL); CREATE TABLE meta (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL, card_id TEXT, updated_at INTEGER NOT NULL)")
  db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)").run("job-1", "STR-1", "queued", 0, JSON.stringify({ id: "job-1", key: "STR-1", phase: "queued", cycle: 1 }))
  db.close()
  return {
    root, key, roots, profile, source, backup: source + ".bak-tasker-migrate", jobFolder, legacyPrefix, targetPrefix,
    marker: path.join(roots.runtime, ".web.migration.json"),
    targetProfile: profileFile("web", roots.root),
    targetJob: path.join(roots.targetState, "jobs", hash("job-1")),
    targetDb: path.join(roots.targetState, "jobs.sqlite")
  }
}

function noStateMigrationFixture(t, kind) {
  const root = tmp(t)
  const key = "f".repeat(64)
  const roots = {
    key, root: path.join(root, "local"), runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot")
  }
  if (kind === "legacy-autopilot") roots.legacyState = path.join(root, "legacy-state")
  for (const directory of [roots.root, roots.runtime, roots.legacy, roots.legacyState].filter(Boolean))
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const profile = {
    enabled: true, backend: "docker", remote: "git@gitlab.test:team/web.git",
    baseBranch: "main", branchPrefix: "feature", dockerImage: "harness:local"
  }
  const sourceDir = kind === "legacy-autopilot" ? roots.legacy : roots.runtime
  const source = profileFile("web", sourceDir)
  fs.writeFileSync(source, JSON.stringify(profile), { mode: 0o600 })
  fs.writeFileSync(path.join(sourceDir, "web.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  const targetState = roots.targetState ?? path.join(roots.runtime, "containers", "web", "home", ".local", "state", "harness", "tasker", key)
  return {
    root, key, roots, source, backup: source + ".bak-tasker-migrate", profile,
    marker: path.join(roots.runtime, ".web.migration.json"),
    targetProfile: profileFile("web", roots.root), targetState,
    targetDb: path.join(targetState, "jobs.sqlite")
  }
}

function failAfterPublish(f) {
  const link = fs.linkSync
  let injected = false
  fs.linkSync = (from, to) => {
    if (!injected && to === f.targetProfile) {
      injected = true
      throw new Error("Injected publish failure")
    }
    return link(from, to)
  }
  try { assert.throws(() => migrateProfile("web", () => {}, f.roots), /Injected publish failure/) }
  finally { fs.linkSync = link }
  assert.ok(fs.existsSync(f.marker))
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
  assert.equal(result.env.HARNESS_TASKER_ISOLATED_ENV, "1")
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
  assert.throws(() => profileEnvironment({ ...raw, sharedEnv: ["AUTOPILOT_MANUAL_PRIORITIES"] }, file, root, inherited), /sharedEnv/)
  assert.equal(profileEnvironment(raw, file, root, { ...inherited, AUTOPILOT_MANUAL_PRIORITIES: "P0" }).env.AUTOPILOT_MANUAL_PRIORITIES, undefined)
  fs.chmodSync(env, 0o644)
  assert.throws(() => profileEnvironment(raw, file, root, inherited), /owner-only/)
})
test("a Docker profile gets the host model from the env file unless the profile overrides it", t => {
  const root = tmp(t), file = profileFile("first", root)
  const profileEnvFile = file.replace(/\.json$/, ".env")
  fs.writeFileSync(path.join(root, ".env"), "OPENCODE_DEFAULT_MODEL=custom/default\n")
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
  fs.writeFileSync(path.join(root, ".env"), "OPENCODE_DEFAULT_MODEL=custom/bad model\n")
  assert.throws(() => profileEnvironment(raw, file, root, {}), /Invalid OPENCODE_DEFAULT_MODEL/)
  fs.writeFileSync(path.join(root, ".env"), "OPENCODE_DEFAULT_MODEL=custom/default\n")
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
  const inherited = process.env.TASKER_MANUAL_PRIORITIES
  process.env.TASKER_MANUAL_PRIORITIES = "P3"
  t.after(() => {
    if (inherited === undefined) delete process.env.TASKER_MANUAL_PRIORITIES
    else process.env.TASKER_MANUAL_PRIORITIES = inherited
  })
  writeEnv(first, "TASKER_MANUAL_PRIORITIES=P0, P2, P0\n")
  writeEnv(second)

  assert.deepEqual(load(first).manualPriorities, new Set(["P0", "P2"]))
  assert.deepEqual(load(second).manualPriorities, new Set())
  writeEnv(second, "TASKER_MANUAL_PRIORITIES=\n")
  assert.deepEqual(load(second).manualPriorities, new Set())
  for (const invalid of ["P5", "p0", "P0,,P1", "P0,"]) {
    writeEnv(second, `TASKER_MANUAL_PRIORITIES=${invalid}\n`)
    assert.throws(() => load(second), /TASKER_MANUAL_PRIORITIES.*P0.*P3/)
  }
  assert.throws(() => profileEnvironment({ ...raw, sharedEnv: ["TASKER_MANUAL_PRIORITIES"] }, first, root), /sharedEnv/)
})

test("legacy autopilot profiles require migration and conflicts stop selection", t => {
  const root = tmp(t)
  const roots = {
    root: path.join(root, "local"), runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot")
  }
  for (const directory of Object.values(roots)) fs.mkdirSync(directory, { mode: 0o700 })
  fs.writeFileSync(path.join(roots.legacy, "web.json"), '{"backend":"docker"}', { mode: 0o600 })
  const legacy = profileLocation("web", roots)
  assert.equal(legacy.migrationRequired, true)
  assert.equal(legacy.source, "legacy-autopilot")
  assert.equal(legacy.conflict, false)

  fs.writeFileSync(path.join(roots.runtime, "web.json"), '{"backend":"docker"}', { mode: 0o600 })
  const conflicted = profileLocation("web", roots)
  assert.equal(conflicted.conflict, true)
  assert.equal(conflicted.migrationRequired, false)
  assert.throws(
    () => migrateProfile("web", () => {}, roots),
    /multiple legacy sources/
  )
})

test("explicit migration from legacy autopilot preserves the source and stops safely", t => {
  const root = tmp(t)
  const roots = {
    key: "c".repeat(64), root: path.join(root, "local"), runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot")
  }
  for (const directory of [roots.root, roots.runtime, roots.legacy]) fs.mkdirSync(directory, { mode: 0o700 })
  const profile = { enabled: true, backend: "docker", remote: "git@gitlab.test:team/web.git", baseBranch: "main", branchPrefix: "feature", dockerImage: "harness:local" }
  const source = profileFile("web", roots.legacy)
  fs.writeFileSync(source, JSON.stringify(profile), { mode: 0o600 })
  fs.writeFileSync(path.join(roots.legacy, "web.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  fs.writeFileSync(path.join(roots.legacy, "web.writer.env"), "WRITER_TOKEN=fixture\n", { mode: 0o600 })

  assert.throws(
    () => migrateProfile("web", () => { throw new Error("Stop the Docker profile before migration") }, roots),
    /Stop the Docker profile before migration/
  )
  assert.ok(fs.existsSync(source))
  assert.equal(fs.existsSync(profileFile("web", roots.root)), false)
  assert.equal(fs.existsSync(path.join(roots.root, "web.env")), false)

  let stopped = 0
  assert.equal(migrateProfile("web", () => { stopped++ }, roots), true)
  assert.ok(stopped >= 1)
  assert.ok(fs.existsSync(profileFile("web", roots.root)))
  assert.equal(fs.readFileSync(path.join(roots.root, "web.json"), "utf8"), JSON.stringify(profile))
  assert.equal(fs.readFileSync(path.join(roots.root, "web.env"), "utf8"), "GITLAB_TOKEN=fixture\n")
  assert.equal(fs.readFileSync(path.join(roots.root, "web.writer.env"), "utf8"), "WRITER_TOKEN=fixture\n")
  assert.equal(fs.existsSync(source), false)
  assert.ok(fs.existsSync(path.join(roots.root, "web.writer.env")))
  assert.ok(fs.existsSync(path.join(roots.root, "web.env")))
  const backup = source + ".bak-tasker-migrate"
  assert.ok(fs.existsSync(path.join(backup, "complete")))
  assert.equal(migrateProfile("web", () => { throw new Error("should not run") }, roots), false)
})

test("interrupted or conflicting migration keeps legacy data and refuses unsafe paths", t => {
  const root = tmp(t)
  const roots = {
    root: path.join(root, "local"), runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot")
  }
  for (const directory of Object.values(roots)) fs.mkdirSync(directory, { mode: 0o700 })
  const profile = { backend: "docker", remote: "git@gitlab.test:team/web.git", baseBranch: "main", branchPrefix: "feature", dockerImage: "harness:local" }
  const source = profileFile("web", roots.legacy)
  fs.writeFileSync(source, JSON.stringify(profile), { mode: 0o600 })
  fs.writeFileSync(path.join(roots.legacy, "web.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  fs.writeFileSync(path.join(roots.root, "web.env"), "GITLAB_TOKEN=other\n", { mode: 0o600 })

  assert.throws(() => migrateProfile("web", () => {}, roots), /Profile file conflict/)
  assert.ok(fs.existsSync(source))
  assert.equal(fs.readFileSync(path.join(roots.root, "web.env"), "utf8"), "GITLAB_TOKEN=other\n")

  fs.rmSync(path.join(roots.root, "web.env"))
  const linked = path.join(root, "linked-autopilot")
  fs.mkdirSync(path.join(linked), { mode: 0o700 })
  fs.writeFileSync(profileFile("other", linked), JSON.stringify(profile), { mode: 0o600 })
  fs.writeFileSync(path.join(linked, "other.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  const unsafe = path.join(root, "unsafe-autopilot")
  fs.symlinkSync(linked, unsafe)
  assert.throws(
    () => migrateProfile("other", () => {}, { ...roots, legacy: unsafe }),
    /Invalid profile directory/
  )
  assert.ok(fs.existsSync(profileFile("other", linked)))
})

test("legacy and current manual priority variables conflict without leaking values", t => {
  const root = tmp(t)
  const file = profileFile("priorities", root)
  const raw = { remote: "git@gitlab.test:team/project.git", baseBranch: "main", branchPrefix: "feature" }
  const credentials = "GITLAB_TOKEN=test\nGANTUS_BASE_URL=https://gantus.test\nGANTUS_TEAM_ID=team\nGANTUS_USER_ID=42\nGANTUS_SESSION_COOKIE=session=x\nGANTUS_REVIEW_COLUMN_ID=review\nGANTUS_REVIEW_FROM_COLUMN_IDS=work\n"
  const env = file.replace(/\.json$/, ".env")
  fs.writeFileSync(env, credentials + "TASKER_MANUAL_PRIORITIES=P0\nAUTOPILOT_MANUAL_PRIORITIES=P2\n", { mode: 0o600 })
  let error
  try { config(file, { raw, allowDisabled: true }) } catch (caught) { error = caught }
  assert.match(error?.message ?? "", /conflicts with legacy AUTOPILOT_MANUAL_PRIORITIES/)
  assert.doesNotMatch(error?.message ?? "", /P0|P2/)

  fs.writeFileSync(env, credentials + "TASKER_MANUAL_PRIORITIES=P0\nAUTOPILOT_MANUAL_PRIORITIES=P0\n", { mode: 0o600 })
  assert.deepEqual(config(file, { raw, allowDisabled: true }).manualPriorities, new Set(["P0"]))
  fs.writeFileSync(env, credentials + "AUTOPILOT_MANUAL_PRIORITIES=P2\n", { mode: 0o600 })
  assert.deepEqual(config(file, { raw, allowDisabled: true }).manualPriorities, new Set(["P2"]))
})

test("migration snapshots WAL state and reconciles jobs ownership meta history before activation", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const root = tmp(t)
  const key = "a".repeat(64)
  const roots = {
    key, root: path.join(root, "local"), runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot"),
    legacyState: path.join(root, "legacy-state"), targetState: path.join(root, "target-state")
  }
  for (const directory of [roots.root, roots.runtime, roots.legacy, roots.legacyState]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const profile = { enabled: true, backend: "docker", remote: "git@gitlab.test:team/web.git", baseBranch: "main", branchPrefix: "feature", dockerImage: "harness:local", envFile: "custom.env" }
  fs.writeFileSync(profileFile("web", roots.legacy), JSON.stringify(profile), { mode: 0o600 })
  fs.writeFileSync(path.join(roots.legacy, "custom.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  const legacyCheckout = path.join(roots.legacyState, "jobs", hash("job-1"), "repo")
  fs.mkdirSync(legacyCheckout, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(legacyCheckout, "keep.txt"), "checkout-data\n")
  const db = new DatabaseSync(path.join(roots.legacyState, "jobs.sqlite"))
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE jobs (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL); CREATE TABLE meta (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL, card_id TEXT, updated_at INTEGER NOT NULL)")
  const job = { id: "job-1", key: "STR-1", phase: "queued", cycle: 2,
    checkout: "/home/autopilot/.local/state/harness/autopilot/" + key + "/jobs/" + hash("job-1") + "/repo",
    sessions: [{ cycle: 1, sessionID: "ses_1" }, { cycle: 2, sessionID: "ses_2" }] }
  db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)").run("job-1", "STR-1", "queued", 0, JSON.stringify(job))
  db.prepare("INSERT INTO ownership VALUES(?,?,?,?)").run("STR-1", "manual", null, 1)
  db.prepare("INSERT INTO meta VALUES(?,?)").run("lastPoll", JSON.stringify({ at: 1 }))
  t.after(() => db.close())

  assert.equal(migrateProfile("web", () => {}, roots), true)
  assert.ok(fs.existsSync(path.join(roots.legacyState, "jobs.sqlite")))
  assert.ok(fs.existsSync(path.join(roots.legacy, "custom.env")))
  assert.ok(fs.existsSync(path.join(roots.root, "custom.env")))
  const target = new DatabaseSync(path.join(roots.targetState, "jobs.sqlite"), { readOnly: true })
  try {
    assert.deepEqual({ ...target.prepare("SELECT id, task_key, phase FROM jobs").get() }, { id: "job-1", task_key: "STR-1", phase: "queued" })
    assert.equal(target.prepare("SELECT mode FROM ownership WHERE task_key='STR-1'").get().mode, "manual")
    assert.equal(target.prepare("SELECT data FROM meta WHERE key='lastPoll'").get().data, JSON.stringify({ at: 1 }))
    const data = JSON.parse(target.prepare("SELECT data FROM jobs").get().data)
    assert.deepEqual(data.sessions.map(s => s.sessionID), ["ses_1", "ses_2"])
    assert.equal(data.checkout, "/home/tasker/.local/state/harness/tasker/" + key + "/jobs/" + hash("job-1") + "/repo")
    assert.equal(fs.readFileSync(path.join(roots.targetState, "jobs", hash("job-1"), "repo", "keep.txt"), "utf8"), "checkout-data\n")
  } finally { target.close() }
})

test("incompatible or conflicting state stops migration and preserves the legacy source", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const root = tmp(t)
  const makeRoots = name => {
    const base = path.join(root, name)
    const roots = { key: "a".repeat(64), root: path.join(base, "local"), runtime: path.join(base, "runtime"), legacy: path.join(base, "autopilot"),
      legacyState: path.join(base, "legacy-state"), targetState: path.join(base, "target-state") }
    for (const directory of [roots.root, roots.runtime, roots.legacy, roots.legacyState]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    fs.writeFileSync(profileFile("web", roots.legacy), '{"backend":"docker","dockerImage":"harness:local"}', { mode: 0o600 })
    fs.writeFileSync(path.join(roots.legacy, "web.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
    return roots
  }

  const bad = makeRoots("bad")
  const badDb = new DatabaseSync(path.join(bad.legacyState, "jobs.sqlite"))
  badDb.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY)")
  badDb.close()
  assert.throws(() => migrateProfile("web", () => {}, bad), /schema is incompatible/)
  assert.ok(fs.existsSync(profileFile("web", bad.legacy)))
  assert.equal(fs.existsSync(profileFile("web", bad.root)), false)

  const conflict = makeRoots("conflict")
  const legacyDb = new DatabaseSync(path.join(conflict.legacyState, "jobs.sqlite"))
  legacyDb.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL); CREATE TABLE meta (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL, card_id TEXT, updated_at INTEGER NOT NULL)")
  legacyDb.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)").run("job-1", "STR-1", "queued", 0, JSON.stringify({ id: "job-1", key: "STR-1" }))
  legacyDb.close()
  fs.mkdirSync(conflict.targetState, { recursive: true, mode: 0o700 })
  const targetDb = new DatabaseSync(path.join(conflict.targetState, "jobs.sqlite"))
  targetDb.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL); CREATE TABLE meta (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL, card_id TEXT, updated_at INTEGER NOT NULL)")
  targetDb.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)").run("job-2", "STR-2", "queued", 0, JSON.stringify({ id: "job-2", key: "STR-2" }))
  targetDb.close()
  assert.throws(() => migrateProfile("web", () => {}, conflict), /state conflict/)
  assert.ok(fs.existsSync(profileFile("web", conflict.legacy)))
  assert.equal(fs.existsSync(profileFile("web", conflict.root)), false)
})

test("migration rejects conflicting legacy env names and priority variables without exposing values", t => {
  const root = tmp(t)
  const roots = { root: path.join(root, "local"), runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot") }
  for (const directory of Object.values(roots)) fs.mkdirSync(directory, { mode: 0o700 })
  fs.writeFileSync(profileFile("web", roots.legacy), '{"backend":"docker","dockerImage":"harness:local","envFile":"custom.env"}', { mode: 0o600 })
  fs.writeFileSync(path.join(roots.legacy, "custom.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  fs.writeFileSync(path.join(roots.legacy, "web.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  assert.throws(() => migrateProfile("web", () => {}, roots), /both legacy env names/)
  assert.ok(fs.existsSync(profileFile("web", roots.legacy)))
  fs.rmSync(path.join(roots.legacy, "web.env"))
  fs.writeFileSync(path.join(roots.legacy, "custom.env"), "TASKER_MANUAL_PRIORITIES=P0\nAUTOPILOT_MANUAL_PRIORITIES=P2\n", { mode: 0o600 })
  let error
  try { migrateProfile("web", () => {}, roots) } catch (caught) { error = caught }
  assert.match(error?.message ?? "", /conflicting TASKER_MANUAL_PRIORITIES/)
  assert.doesNotMatch(error?.message ?? "", /P0|P2/)
  assert.equal(fs.existsSync(profileFile("web", roots.root)), false)
})

test("migration locks are held exclusively and fail closed when flock is unavailable", t => {
  const root = tmp(t)
  const roots = { runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot") }
  for (const directory of Object.values(roots)) fs.mkdirSync(directory, { mode: 0o700 })
  const first = holdMigrationLocks({ name: "web", runtime: roots.runtime, legacy: roots.legacy, targetState: null, legacyState: null })
  try {
    assert.throws(() => holdMigrationLocks({ name: "web", runtime: roots.runtime, legacy: roots.legacy, targetState: null, legacyState: null }), /lock is held/)
  } finally { first.release() }
  const released = holdMigrationLocks({ name: "web", runtime: roots.runtime, legacy: roots.legacy, targetState: null, legacyState: null })
  released.release()
  const originalPath = process.env.PATH
  process.env.PATH = ""
  try {
    assert.throws(() => holdMigrationLocks({ name: "web", runtime: roots.runtime, legacy: roots.legacy, targetState: null, legacyState: null }), /Could not inspect migration lock/)
  } finally { process.env.PATH = originalPath }
})

test("failed migration after database publication blocks use and rolls back only unchanged own artifacts", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const root = tmp(t)
  const key = "d".repeat(64)
  const roots = {
    key, root: path.join(root, "local"), runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot"),
    legacyState: path.join(root, "legacy-state"), targetState: path.join(root, "target-state")
  }
  for (const directory of [roots.root, roots.runtime, roots.legacy, roots.legacyState, roots.targetState])
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const serviceLock = path.join(roots.targetState, "service.lock")
  fs.writeFileSync(serviceLock, "", { mode: 0o644 })
  fs.chmodSync(serviceLock, 0o644)
  const profile = {
    enabled: true, backend: "docker", remote: "git@gitlab.test:team/web.git",
    baseBranch: "main", branchPrefix: "feature", dockerImage: "harness:local"
  }
  const source = profileFile("web", roots.legacy)
  fs.writeFileSync(source, JSON.stringify(profile), { mode: 0o600 })
  fs.writeFileSync(path.join(roots.legacy, "web.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  const legacyPrefix = "/home/autopilot/.local/state/harness/autopilot/" + key
  const targetPrefix = "/home/tasker/.local/state/harness/tasker/" + key
  const jobFolder = path.join(roots.legacyState, "jobs", hash("job-1"))
  fs.mkdirSync(path.join(jobFolder, "repo"), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(jobFolder, "repo", "keep.txt"), "checkout-data\n")
  for (const cycle of [1, 2]) {
    const writer = path.join(jobFolder, "cycle-" + cycle, "writer-output")
    fs.mkdirSync(writer, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(writer, "session.json"), JSON.stringify({
      sessionID: "ses_" + cycle, cycle, root: legacyPrefix + "/jobs/" + hash("job-1") + "/repo"
    }))
    fs.writeFileSync(path.join(jobFolder, "cycle-" + cycle, "turn.json"), JSON.stringify({
      root: legacyPrefix, id: "job-1", cycle, phase: "build", outcome: "completed"
    }))
  }
  const db = new DatabaseSync(path.join(roots.legacyState, "jobs.sqlite"))
  db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL); CREATE TABLE meta (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE ownership (task_key TEXT PRIMARY KEY, mode TEXT NOT NULL, card_id TEXT, updated_at INTEGER NOT NULL)")
  db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)").run("job-1", "STR-1", "queued", 0, JSON.stringify({ id: "job-1", key: "STR-1", phase: "queued", cycle: 2 }))
  db.close()

  const targetProfile = path.join(roots.root, "web.json")
  const link = fs.linkSync
  let injected = false
  fs.linkSync = (from, to) => {
    if (!injected && to === targetProfile) {
      injected = true
      throw new Error("Injected publish failure")
    }
    return link(from, to)
  }
  try {
    assert.throws(() => migrateProfile("web", () => {}, roots), /Injected publish failure/)
  } finally { fs.linkSync = link }
  assert.equal(fs.existsSync(targetProfile), false)
  assert.ok(fs.existsSync(path.join(roots.root, "web.env")))
  assert.ok(fs.existsSync(path.join(roots.targetState, "jobs.sqlite")))
  assert.ok(fs.existsSync(path.join(roots.targetState, "jobs", hash("job-1"), "cycle-2", "writer-output", "session.json")))
  const marker = path.join(roots.runtime, ".web.migration.json")
  assert.ok(fs.existsSync(marker))
  assert.throws(() => assertNoPendingMigration("web", { runtime: roots.runtime }), /Incomplete profile migration/)
  assert.ok(fs.existsSync(serviceLock))
  assert.equal(fs.statSync(serviceLock).mode & 0o777, 0o644)

  fs.writeFileSync(source, JSON.stringify({ ...profile, branchPrefix: "fixed" }), { mode: 0o600 })
  assert.equal(migrateProfile("web", () => {}, roots), true)
  assert.equal(fs.existsSync(marker), false)
  assert.equal(fs.existsSync(serviceLock), true)
  assert.equal(fs.statSync(serviceLock).mode & 0o777, 0o644)
  assert.equal(JSON.parse(fs.readFileSync(targetProfile, "utf8")).branchPrefix, "fixed")
  assert.equal(fs.readFileSync(path.join(roots.targetState, "jobs", hash("job-1"), "repo", "keep.txt"), "utf8"), "checkout-data\n")
  assert.equal(JSON.parse(fs.readFileSync(path.join(roots.targetState, "jobs", hash("job-1"), "cycle-2", "turn.json"), "utf8")).root, targetPrefix)
  assert.ok(fs.existsSync(path.join(roots.legacy, "web.json.bak-tasker-migrate", "complete")))
})

test("pending migration recovery confirms both versions are stopped while locks are held", t => {
  const f = migrationFixture(t)
  failAfterPublish(f)
  assert.throws(() => migrateProfile("web", () => {
    assert.throws(() => holdMigrationLocks({
      name: "web", runtime: f.roots.runtime, legacy: f.roots.legacy,
      targetState: f.roots.targetState, legacyState: f.roots.legacyState
    }), /lock is held/)
    throw new Error("Premature recovery")
  }, f.roots), /Premature recovery/)
  assert.ok(fs.existsSync(f.marker))
  assert.ok(fs.existsSync(f.targetDb))
  assert.ok(fs.existsSync(f.source))
  assert.equal(migrateProfile("web", () => {}, f.roots), true)
  assert.equal(fs.existsSync(f.marker), false)
})

test("pending migration recovery rejects tampered marker paths and symlinked job ancestors", t => {
  const f = migrationFixture(t)
  failAfterPublish(f)
  const original = fs.readFileSync(f.marker)
  const rewrite = mutate => {
    fs.writeFileSync(f.marker, original, { mode: 0o600 })
    const { checksum, ...payload } = JSON.parse(fs.readFileSync(f.marker, "utf8"))
    mutate(payload)
    fs.writeFileSync(f.marker, JSON.stringify({ ...payload, checksum: hash(payload) }), { mode: 0o600 })
  }
  const cases = [
    payload => { payload.source = path.join(f.roots.legacy, "..", "other.json") },
    payload => { payload.root = path.join(f.root, "escape") },
    payload => { payload.targetState = path.join(f.root, "escape-state") },
    payload => { payload.key = "0".repeat(64) },
    payload => { payload.targetDb.file = path.join(f.roots.targetState, "..", "other.sqlite") },
    payload => { payload.targetDb.fingerprint = null; payload.targetDb.file = null },
    payload => { payload.jobFolders[0].relative = "jobs/../../escape" },
    payload => { payload.profileFiles[0].file = path.join(f.roots.root, "../escape") }
  ]
  for (const mutate of cases) {
    rewrite(mutate)
    assert.throws(() => migrateProfile("web", () => {}, f.roots), /marker is invalid|invalid/)
    assert.ok(fs.existsSync(f.marker))
    assert.ok(fs.existsSync(path.join(f.targetJob, "repo", "keep.txt")))
  }
  fs.writeFileSync(f.marker, original, { mode: 0o600 })
  const jobs = path.join(f.roots.targetState, "jobs")
  const foreign = path.join(f.root, "foreign-jobs")
  fs.renameSync(jobs, foreign)
  fs.symlinkSync(foreign, jobs)
  assert.throws(() => migrateProfile("web", () => {}, f.roots), /symlink/)
  assert.ok(fs.existsSync(f.marker))
  assert.equal(fs.readFileSync(path.join(foreign, hash("job-1"), "repo", "keep.txt"), "utf8"), "checkout-data\n")
})

test("job publication happens after marker write and leaves no untracked copies on failure", t => {
  const f = migrationFixture(t)
  const cp = fs.cpSync
  let injected = false
  let markerSeen = false
  fs.cpSync = (from, to, ...rest) => {
    if (!injected && from === f.jobFolder) {
      injected = true
      markerSeen = fs.existsSync(f.marker)
      throw new Error("Injected job copy failure")
    }
    return cp(from, to, ...rest)
  }
  try { assert.throws(() => migrateProfile("web", () => {}, f.roots), /Injected job copy failure/) }
  finally { fs.cpSync = cp }
  assert.equal(markerSeen, true)
  assert.ok(fs.existsSync(f.marker))
  assert.ok(fs.existsSync(f.targetDb))
  assert.equal(fs.existsSync(f.targetJob), false)
  const jobs = path.join(f.roots.targetState, "jobs")
  if (fs.existsSync(jobs)) assert.deepEqual(fs.readdirSync(jobs), [])
  assert.equal(migrateProfile("web", () => {}, f.roots), true)
  assert.equal(fs.existsSync(f.marker), false)
  assert.equal(fs.readFileSync(path.join(f.targetJob, "repo", "keep.txt"), "utf8"), "checkout-data\n")
})

test("pending migration recovers runtime and autopilot profiles without a state database", t => {
  for (const kind of ["runtime", "legacy-autopilot"]) {
    const f = noStateMigrationFixture(t, kind)
    failAfterPublish(f)
    assert.ok(fs.existsSync(f.marker))
    assert.equal(fs.existsSync(f.targetDb), false)
    assert.equal(migrateProfile("web", () => {}, f.roots), true)
    assert.equal(fs.existsSync(f.marker), false)
    assert.ok(fs.existsSync(f.targetProfile))
    assert.equal(fs.existsSync(f.targetState), false)
    assert.equal(fs.existsSync(f.targetDb), false)
  }
})

test("archived pending migration without a state database completes until after complete", t => {
  const before = noStateMigrationFixture(t, "runtime")
  const open = fs.openSync
  let injected = false
  const complete = path.join(before.backup, "complete")
  fs.openSync = (file, ...rest) => {
    if (!injected && file === complete) {
      injected = true
      throw new Error("Injected complete failure")
    }
    return open(file, ...rest)
  }
  try { assert.throws(() => migrateProfile("web", () => {}, before.roots), /Injected complete failure/) }
  finally { fs.openSync = open }
  assert.ok(fs.existsSync(before.marker))
  assert.equal(fs.existsSync(before.source), false)
  assert.equal(fs.existsSync(complete), false)
  assert.equal(migrateProfile("web", () => {}, before.roots), false)
  assert.equal(fs.existsSync(before.marker), false)
  assert.ok(fs.existsSync(complete))
  assert.ok(fs.existsSync(before.targetProfile))
  assert.equal(fs.existsSync(before.targetState), false)

  const after = noStateMigrationFixture(t, "legacy-autopilot")
  const rm = fs.rmSync
  let markerFailure = false
  fs.rmSync = (file, options) => {
    if (!markerFailure && file === after.marker) {
      markerFailure = true
      throw new Error("Injected marker failure")
    }
    return rm(file, options)
  }
  try { assert.throws(() => migrateProfile("web", () => {}, after.roots), /Injected marker failure/) }
  finally { fs.rmSync = rm }
  assert.ok(fs.existsSync(after.marker))
  assert.ok(fs.existsSync(path.join(after.backup, "complete")))
  assert.equal(fs.existsSync(after.source), false)
  assert.equal(migrateProfile("web", () => {}, after.roots), false)
  assert.equal(fs.existsSync(after.marker), false)
  assert.ok(fs.existsSync(path.join(after.backup, "complete")))
  assert.ok(fs.existsSync(after.targetProfile))
  assert.equal(fs.existsSync(after.targetState), false)
})

test("empty backup directory before archive rename allows a safe retry", t => {
  const f = migrationFixture(t)
  const rename = fs.renameSync
  let injected = false
  fs.renameSync = (from, to) => {
    if (!injected && from === f.source && path.dirname(to) === f.backup) {
      injected = true
      throw new Error("Injected archive mkdir failure")
    }
    return rename(from, to)
  }
  try { assert.throws(() => migrateProfile("web", () => {}, f.roots), /Injected archive mkdir failure/) }
  finally { fs.renameSync = rename }
  assert.ok(fs.existsSync(f.backup))
  assert.deepEqual(fs.readdirSync(f.backup), [])
  assert.ok(fs.existsSync(f.source))
  assert.ok(fs.existsSync(f.marker))
  assert.equal(migrateProfile("web", () => {}, f.roots), true)
  assert.equal(fs.existsSync(f.marker), false)
  assert.ok(fs.existsSync(path.join(f.backup, "complete")))
  assert.ok(fs.existsSync(f.targetProfile))
  assert.equal(fs.readFileSync(path.join(f.targetJob, "repo", "keep.txt"), "utf8"), "checkout-data\n")
})

test("missing source database never accepts a foreign target database or sidecars", t => {
  const prepared = noStateMigrationFixture(t, "legacy-autopilot")
  fs.mkdirSync(prepared.targetState, { recursive: true, mode: 0o700 })
  fs.writeFileSync(prepared.targetDb, "foreign")
  assert.throws(() => migrateProfile("web", () => {}, prepared.roots), /Profile state conflict/)
  assert.equal(fs.readFileSync(prepared.targetDb, "utf8"), "foreign")
  assert.ok(fs.existsSync(prepared.source))

  const f = noStateMigrationFixture(t, "runtime")
  failAfterPublish(f)
  fs.mkdirSync(f.targetState, { recursive: true, mode: 0o700 })
  const cases = [
    [() => fs.writeFileSync(f.targetDb, "foreign"), () => fs.unlinkSync(f.targetDb)],
    [() => fs.writeFileSync(f.targetDb + "-wal", "pending"), () => fs.unlinkSync(f.targetDb + "-wal")],
    [() => fs.mkdirSync(path.join(f.targetState, "jobs")), () => fs.rmdirSync(path.join(f.targetState, "jobs"))]
  ]
  for (const [create, cleanup] of cases) {
    create()
    assert.throws(() => migrateProfile("web", () => {}, f.roots), /data preserved|conflict/)
    assert.ok(fs.existsSync(f.marker))
    cleanup()
  }
  assert.equal(migrateProfile("web", () => {}, f.roots), true)
  assert.equal(fs.existsSync(f.marker), false)
})

test("archive failure with a real marker completes safely before and after the complete marker", t => {
  const before = migrationFixture(t)
  const open = fs.openSync
  let injected = false
  const complete = path.join(before.backup, "complete")
  fs.openSync = (file, ...rest) => {
    if (!injected && file === complete) {
      injected = true
      throw new Error("Injected complete failure")
    }
    return open(file, ...rest)
  }
  try { assert.throws(() => migrateProfile("web", () => {}, before.roots), /Injected complete failure/) }
  finally { fs.openSync = open }
  assert.ok(fs.existsSync(before.marker))
  assert.equal(fs.existsSync(before.source), false)
  const archived = fs.readdirSync(before.backup).filter(name => name !== "complete")
  assert.equal(archived.length, 1)
  assert.equal(fs.existsSync(complete), false)
  assert.equal(migrateProfile("web", () => {}, before.roots), false)
  assert.equal(fs.existsSync(before.marker), false)
  assert.ok(fs.existsSync(complete))
  assert.equal(fs.readFileSync(path.join(before.targetJob, "repo", "keep.txt"), "utf8"), "checkout-data\n")

  const after = migrationFixture(t)
  const rm = fs.rmSync
  let markerFailure = false
  fs.rmSync = (file, options) => {
    if (!markerFailure && file === after.marker) {
      markerFailure = true
      throw new Error("Injected marker failure")
    }
    return rm(file, options)
  }
  try { assert.throws(() => migrateProfile("web", () => {}, after.roots), /Injected marker failure/) }
  finally { fs.rmSync = rm }
  assert.ok(fs.existsSync(after.marker))
  assert.ok(fs.existsSync(path.join(after.backup, "complete")))
  assert.equal(migrateProfile("web", () => {}, after.roots), false)
  assert.equal(fs.existsSync(after.marker), false)
  assert.ok(fs.existsSync(path.join(after.backup, "complete")))

  const changed = migrationFixture(t)
  const openAgain = fs.openSync
  let injectedAgain = false
  const completeAgain = path.join(changed.backup, "complete")
  fs.openSync = (file, ...rest) => {
    if (!injectedAgain && file === completeAgain) {
      injectedAgain = true
      throw new Error("Injected complete failure")
    }
    return openAgain(file, ...rest)
  }
  try { assert.throws(() => migrateProfile("web", () => {}, changed.roots), /Injected complete failure/) }
  finally { fs.openSync = openAgain }
  const [archivedFile] = fs.readdirSync(changed.backup).filter(name => name !== "complete")
  fs.writeFileSync(path.join(changed.backup, archivedFile), JSON.stringify({ ...changed.profile, branchPrefix: "changed" }), { mode: 0o600 })
  assert.throws(() => migrateProfile("web", () => {}, changed.roots), /Profile archive conflict/)
  assert.ok(fs.existsSync(changed.marker))
  assert.ok(fs.existsSync(path.join(changed.targetJob, "repo", "keep.txt")))
})

test("migration restores an incomplete legacy backup after JSON rename before complete", t => {
  const root = tmp(t)
  const key = "b".repeat(64)
  const roots = { key, root: path.join(root, "local"), runtime: path.join(root, "runtime"), legacy: path.join(root, "autopilot") }
  for (const directory of [roots.root, roots.runtime, roots.legacy]) fs.mkdirSync(directory, { mode: 0o700 })
  const source = profileFile("web", roots.legacy)
  fs.writeFileSync(source, JSON.stringify({ backend: "docker", dockerImage: "harness:local" }), { mode: 0o600 })
  fs.writeFileSync(path.join(roots.legacy, "web.env"), "GITLAB_TOKEN=fixture\n", { mode: 0o600 })
  const backup = source + ".bak-tasker-migrate"
  fs.mkdirSync(backup, { mode: 0o700 })
  fs.renameSync(source, path.join(backup, "profile.json"))
  assert.equal(migrateProfile("web", () => {}, roots), true)
  assert.ok(fs.existsSync(profileFile("web", roots.root)))
  assert.ok(fs.existsSync(path.join(backup, "complete")))
  assert.ok(fs.existsSync(path.join(roots.legacy, "web.env")))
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
  assert.notEqual(a.env.TASKER_BOARD_LOCK,b.env.TASKER_BOARD_LOCK)
  assert.notEqual(a.env.TASKER_REPOSITORY_LOCK,b.env.TASKER_REPOSITORY_LOCK)
  assert.equal(a.container, dockerName("company-a"))
  assert.equal(a.env.TASKER_ENV, path.join(root, "company-a.env"))
  assert.equal(a.writerMemory, 6144 * 1048576)
  assert.equal(a.env.TASKER_MEMORY, "8192")
  assert.equal(a.env.TASKER_NETWORK_MTU, String(hostNetworkMtu()))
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
  const original = { mode: process.env.HARNESS_TASKER_ISOLATED_ENV, prefix: process.env.GANTUS_TASK_KEY_PREFIX }
  t.after(() => { for (const [k,v] of [["HARNESS_TASKER_ISOLATED_ENV",original.mode],["GANTUS_TASK_KEY_PREFIX",original.prefix]]) v === undefined ? delete process.env[k] : process.env[k] = v })
  delete process.env.HARNESS_TASKER_ISOLATED_ENV
  process.env.GANTUS_TASK_KEY_PREFIX = "APP"
  assert.deepEqual(branchKeys("feature/STR-1"),["STR-1"])
  assert.deepEqual(branchKeys("feature/APP-1"),[])
  process.env.HARNESS_TASKER_ISOLATED_ENV = "1"
  assert.deepEqual(branchKeys("feature/APP-1"),["APP-1"])
  assert.equal(isStrictTaskKey("APP-12","APP"),true)
  assert.equal(isStrictTaskKey("APP-12","STR"),false)
})
test("shell startup cannot reload the default company's credentials in isolated mode", t => {
  const root = tmp(t), conf = path.join(root,".config","harness","repo")
  fs.mkdirSync(conf,{ recursive:true })
  fs.writeFileSync(path.join(conf,".env"),"GITLAB_TOKEN=manual\n")
  const shell = new URL("../../shell/harness.bash",import.meta.url).pathname
  const run = isolated => spawnSync("bash",["-c",'source "$1"; printf "%s" "$GITLAB_TOKEN"',"_",shell],{ encoding:"utf8",
    env:{ PATH:process.env.PATH,HOME:root,GITLAB_TOKEN:"worker",...(isolated?{HARNESS_TASKER_ISOLATED_ENV:"1"}:{}) } })
  assert.equal(run(false).stdout,"manual")
  assert.equal(run(true).stdout,"worker")
})
test("retry classification ignores arbitrary assistant text", () => {
  assert.equal(classifyTurnFailure(JSON.stringify({ type:"error",error:{ name:"RateLimitError" } })),"transient")
  assert.equal(classifyTurnFailure(JSON.stringify({ type:"error",error:{ name:"AuthenticationError" } })),"auth")
  assert.equal(classifyTurnFailure(JSON.stringify({ type:"error",error:{ name:"PermissionDenied" } })),"permission")
  assert.equal(classifyTurnFailure(JSON.stringify({ type:"text",text:"HTTP 429" })),null)
})
