import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { hash } from "../state.mjs"
import { createEvidenceSnapshot, snapshotDigest, verifyEvidenceSnapshot } from "../../opencode/tasker-evidence.mjs"
import {
  READINESS_CONFIRMATION_BLOCKER,
  controllerReadinessConfirmation,
  inspectControllerConfirmation,
  readinessConfirmationExists,
  readinessConfirmationWait,
  readinessDiagnostics,
  writeReadinessConfirmation
} from "../readiness-verifier.mjs"

const SHA = "a".repeat(40)
const OTHER_SHA = "b".repeat(40)
const CONTAINER = "e".repeat(64)
const REMOTE = "git@gitlab.test:team/project.git"
const CARD_ID = "card-1"
const KEY = "PRJ-1"
const SESSION = "ses_cycle2"
const TURN = "cc951950-4665-491a-980a-152acab5be2b"
const OTHER_TURN = "dd951950-4665-491a-980a-152acab5be2c"
const INPUT_SHA = createHash("sha256").update("confirmed").digest("hex")
const VERIFIER_URL = new URL("../readiness-verifier.mjs", import.meta.url).href

const clone = value => structuredClone(value)

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-readiness-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const checkout = path.join(root, "checkout")
  const acceptance = { id: CARD_ID, key: KEY, cycle: 1, taskRevision: 0, requirements: "d".repeat(64) }
  const ready = {
    version: 1, id: CARD_ID, key: KEY, cycle: 1, sessionID: SESSION, root: checkout,
    branch: "feature/STR-1", head: SHA, noChange: false, verifiedAt: 2, writerTurn: TURN
  }
  const evidence = {
    sessionID: SESSION, toolID: "check", kind: "command", outcome: "passed", claim: "Verified fixture input"
  }
  const snapshotInput = {
    ...ready, startHead: SHA,
    turn: { writerTurn: TURN, messageID: "message", toolID: "ready" },
    acceptanceTask: acceptance,
    statuses: [{ id: "EV-01", text: evidence.claim, status: "VERIFIED", evidence }],
    receipts: { "EV-01": { ...evidence, text: evidence.claim, inputs: [["verified.txt", INPUT_SHA]] } },
    review: { acceptance: "a".repeat(64) }
  }
  const snapshotWith = (overrides = {}) =>
    JSON.parse(JSON.stringify(createEvidenceSnapshot({ ...snapshotInput, ...overrides })))
  const snapshot = snapshotWith()
  const turn = {
    version: 2, backend: "docker", containerId: CONTAINER, root, id: CARD_ID, cycle: 1,
    phase: "build", turn: TURN, stopConfirmed: true, outcome: "returned", code: 0, startedAt: 1, endedAt: 3
  }
  const request = { controllerRoot: root, remote: REMOTE, base: "main", turn, snapshot }
  const c = { root, remote: REMOTE, base: "main" }
  return { root, checkout, turn, snapshot, snapshotWith, snapshotInput, request, c, trusted: clone(request) }
}

test("independent verification writes a private controller confirmation", t => {
  const f = fixture(t)
  assert.equal(verifyEvidenceSnapshot({ snapshot: f.snapshot }).ok, true)

  const result = writeReadinessConfirmation({ root: f.root, request: f.request, trusted: f.trusted })

  assert.equal(result.ok, true, result.reason)
  const directory = path.join(f.root, "readiness-confirmations")
  const file = path.join(directory, TURN + ".json")
  assert.equal(fs.lstatSync(directory).mode & 0o777, 0o700)
  assert.equal(fs.lstatSync(file).mode & 0o777, 0o600)
  const digest = hash({
    controllerRoot: f.root, remote: REMOTE, base: "main", turn: f.turn, snapshot: f.snapshot
  })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { version: 1, requestDigest: digest })
  assert.equal(result.digest, digest)
  assert.deepEqual(fs.readdirSync(directory), [TURN + ".json"])
  assert.equal(controllerReadinessConfirmation(f.c, f.request), true)
})

test("verification validates the real snapshot with the existing evidence validator", t => {
  const f = fixture(t)
  const stale = clone(f.snapshot)
  stale.head = OTHER_SHA
  const cases = [
    ["stale digest", stale, /Evidence snapshot digest/],
    ["unsupported version", { ...clone(f.snapshot), version: 2 }, /Evidence snapshot version/]
  ]
  for (const [name, snapshot, reason] of cases) {
    const request = { ...clone(f.request), snapshot }
    const trusted = { ...clone(f.trusted), snapshot: clone(snapshot) }
    const result = writeReadinessConfirmation({ root: f.root, request, trusted })
    assert.equal(result.ok, false, name)
    assert.match(result.reason, reason, name)
  }
  const request = { ...clone(f.request), snapshot: "writer-supplied" }
  const trusted = { ...clone(f.trusted), snapshot: "writer-supplied" }
  assert.match(writeReadinessConfirmation({ root: f.root, request, trusted }).reason, /snapshot/)
  assert.equal(fs.existsSync(path.join(f.root, "readiness-confirmations")), false)
})

test("verification refuses to invent trusted data from the writer snapshot", t => {
  const f = fixture(t)
  const writerSnapshot = clone(f.snapshot)
  writerSnapshot.trusted = clone(f.request)
  writerSnapshot.digest = snapshotDigest(writerSnapshot)
  assert.equal(verifyEvidenceSnapshot({ snapshot: writerSnapshot }).ok, true)
  const request = { ...clone(f.request), snapshot: writerSnapshot, trusted: clone(f.request) }

  const result = writeReadinessConfirmation({ root: f.root, request, trusted: undefined })

  assert.equal(result.ok, false)
  assert.match(result.reason, /Independent trusted readiness data is unavailable/)
  assert.equal(fs.existsSync(path.join(f.root, "readiness-confirmations")), false)
  assert.equal(controllerReadinessConfirmation(f.c, request), false)
})

test("verification rejects substituted request fields while trusted data stays unchanged", t => {
  const f = fixture(t)
  const receipt = f.snapshotInput.receipts["EV-01"]
  const status = f.snapshotInput.statuses[0]
  const snapshots = [
    ["head", f.snapshotWith({ head: OTHER_SHA })],
    ["id", f.snapshotWith({ id: "card-2" })],
    ["review", f.snapshotWith({ review: { acceptance: "b".repeat(64) } })],
    ["inputs", f.snapshotWith({ receipts: { "EV-01": { ...receipt, inputs: [["verified.txt", "f".repeat(64)]] } } })],
    ["criteria", f.snapshotWith({
      statuses: [{ ...status, text: "Replaced" }],
      receipts: { "EV-01": { ...receipt, text: "Replaced" } }
    })]
  ]
  for (const [name, snapshot] of snapshots) {
    assert.equal(verifyEvidenceSnapshot({ snapshot }).ok, true, name)
    const request = { ...clone(f.request), snapshot }
    const result = writeReadinessConfirmation({ root: f.root, request, trusted: f.trusted })
    assert.equal(result.ok, false, name)
    assert.match(result.reason, /snapshot/, name)
  }
  const requestMutations = [
    ["remote", request => { request.remote = "git@gitlab.test:other/project.git" }],
    ["base", request => { request.base = "develop" }],
    ["turn", request => { request.turn.turn = OTHER_TURN }]
  ]
  for (const [field, mutate] of requestMutations) {
    const request = clone(f.request)
    mutate(request)
    const result = writeReadinessConfirmation({ root: f.root, request, trusted: f.trusted })
    assert.equal(result.ok, false, field)
    assert.match(result.reason, new RegExp(field), field)
  }
  const trusted = clone(f.trusted)
  trusted.controllerRoot = path.join(f.root, "other")
  const result = writeReadinessConfirmation({ root: f.root, request: clone(f.request), trusted })
  assert.equal(result.ok, false)
  assert.match(result.reason, /controllerRoot/)
  assert.equal(fs.existsSync(path.join(f.root, "readiness-confirmations")), false)
})

test("confirmation cannot be reused for another request, profile or turn", t => {
  const f = fixture(t)
  writeReadinessConfirmation({ root: f.root, request: f.request, trusted: f.trusted })
  const receipt = f.snapshotInput.receipts["EV-01"]
  const changedSnapshots = [
    f.snapshotWith({ head: OTHER_SHA }),
    f.snapshotWith({ id: "card-2" }),
    f.snapshotWith({ review: { acceptance: "b".repeat(64) } }),
    f.snapshotWith({ receipts: { "EV-01": { ...receipt, inputs: [["verified.txt", "f".repeat(64)]] } } })
  ]
  for (const snapshot of changedSnapshots) {
    const changed = { ...clone(f.request), snapshot }
    assert.match(inspectControllerConfirmation(f.c, changed).reason, /does not match the current request/)
  }

  const foreignTurn = clone(f.request)
  foreignTurn.turn.turn = OTHER_TURN
  assert.match(inspectControllerConfirmation(f.c, foreignTurn).reason, /Independent readiness confirmation is missing/)

  const otherProfile = { ...f.c, remote: "git@gitlab.test:other/project.git" }
  assert.match(inspectControllerConfirmation(otherProfile, f.request).reason, /does not match the controller profile/)

  const changedCycle = clone(f.request)
  changedCycle.turn.cycle = 2
  assert.match(inspectControllerConfirmation(f.c, changedCycle).reason, /does not match the current request/)
})

test("verification refuses overwrite and rejects insecure directory or file permissions", t => {
  const f = fixture(t)
  const first = writeReadinessConfirmation({ root: f.root, request: f.request, trusted: f.trusted })
  assert.equal(first.ok, true, first.reason)
  const before = fs.readFileSync(first.file, "utf8")
  const again = writeReadinessConfirmation({ root: f.root, request: f.request, trusted: f.trusted })
  assert.equal(again.ok, false)
  assert.match(again.reason, /already exists/)
  assert.equal(fs.readFileSync(first.file, "utf8"), before)
  assert.deepEqual(fs.readdirSync(path.dirname(first.file)), [TURN + ".json"])

  fs.chmodSync(first.file, 0o644)
  assert.match(inspectControllerConfirmation(f.c, f.request).reason, /0600/)
  fs.chmodSync(first.file, 0o600)
  fs.chmodSync(path.dirname(first.file), 0o755)
  assert.match(inspectControllerConfirmation(f.c, f.request).reason, /0700/)
  fs.chmodSync(path.dirname(first.file), 0o700)
  assert.match(inspectControllerConfirmation(f.c, f.request, process.getuid() + 1).reason, /owned/)

  const other = fixture(t)
  const directory = path.join(other.root, "readiness-confirmations")
  fs.mkdirSync(directory, { mode: 0o755 })
  fs.chmodSync(directory, 0o755)
  const insecure = writeReadinessConfirmation({ root: other.root, request: other.request, trusted: other.trusted })
  assert.equal(insecure.ok, false)
  assert.match(insecure.reason, /0700/)
})

test("verification rejects mismatched root profile and unsafe turn IDs", t => {
  const f = fixture(t)
  const wrongRoot = { ...clone(f.request), controllerRoot: path.join(f.root, "other") }
  const rootResult = writeReadinessConfirmation({ root: f.root, request: wrongRoot, trusted: f.trusted })
  assert.equal(rootResult.ok, false)
  assert.match(rootResult.reason, /root/)

  const traversal = clone(f.request)
  traversal.turn.turn = "../escape"
  assert.equal(writeReadinessConfirmation({ root: f.root, request: traversal, trusted: f.trusted }).ok, false)
  assert.match(inspectControllerConfirmation(f.c, traversal).reason, /turn ID is invalid/)
})

test("failed confirmation creation cleans up temporary files", t => {
  const f = fixture(t)
  const directory = path.join(f.root, "readiness-confirmations")
  fs.mkdirSync(directory, { mode: 0o700 })
  fs.chmodSync(directory, 0o700)
  fs.mkdirSync(path.join(directory, TURN + ".json"))

  const result = writeReadinessConfirmation({ root: f.root, request: f.request, trusted: f.trusted })

  assert.equal(result.ok, false)
  assert.deepEqual(fs.readdirSync(directory), [TURN + ".json"])
})

test("automatic continuation only resumes a structurally marked confirmed readiness wait", t => {
  const job = {
    phase: "blocked", blockedFrom: "building", blockedKind: READINESS_CONFIRMATION_BLOCKER,
    reason: "Independent readiness confirmation required"
  }
  assert.equal(readinessConfirmationWait(job), true)
  assert.equal(readinessConfirmationWait({
    phase: "blocked", blockedFrom: "building", reason: "Independent readiness confirmation required"
  }), false)
  assert.equal(readinessConfirmationWait({
    phase: "blocked", blockedFrom: "building", blockedKind: "other",
    reason: "Independent readiness confirmation required"
  }), false)
  assert.equal(readinessConfirmationExists({ root: "/missing" }, TURN), false)
})

test("diagnostics distinguish external confirmation files from a missing built-in source", () => {
  const unavailable = readinessDiagnostics({ root: "/state" })
  assert.deepEqual(Object.keys(unavailable).sort(), [
    "automaticPublication", "builtInTrustSource", "confirmationDirectory", "confirmationReader", "reason"
  ])
  assert.equal(unavailable.automaticPublication, "unavailable")
  assert.equal(unavailable.confirmationReader, "not-configured")
  assert.equal(unavailable.builtInTrustSource, "unavailable")
  assert.match(unavailable.reason, /not configured/)
  assert.equal(unavailable.confirmationDirectory, path.join("/state", "readiness-confirmations"))
  const available = readinessDiagnostics({ root: "/state", confirmReadiness: () => true })
  assert.equal(available.automaticPublication, "external-confirmation-required")
  assert.equal(available.confirmationReader, "configured")
  assert.match(available.reason, /externally produced/)
  assert.equal(readinessDiagnostics({}).confirmationDirectory, null)
})

test("verification cross-checks turn fields and snapshot shape even when trusted matches request", t => {
  const f = fixture(t)
  const mutations = [
    ["turn.id", value => { value.turn.id = "card-2" }],
    ["turn.cycle", value => { value.turn.cycle = 2 }],
    ["turn.root", value => { value.turn.root = path.join(f.root, "other") }],
    ["turn.status", value => { value.turn.status = "stopped" }],
    ["turn.stopConfirmed", value => { value.turn.stopConfirmed = false }],
    ["turn.outcome", value => { value.turn.outcome = "crashed" }],
    ["turn.code", value => { value.turn.code = 1 }],
    ["turn.turn", value => { value.turn.turn = OTHER_TURN }]
  ]
  for (const [name, mutate] of mutations) {
    const request = clone(f.request)
    mutate(request)
    const result = writeReadinessConfirmation({ root: f.root, request, trusted: clone(request) })
    assert.equal(result.ok, false, name)
    assert.match(result.reason, /turn|snapshot/, name)
  }
  const snapshot = { ...clone(f.snapshot), trusted: clone(f.request) }
  snapshot.digest = snapshotDigest(snapshot)
  const request = { ...clone(f.request), snapshot }
  const result = writeReadinessConfirmation({ root: f.root, request, trusted: clone(request) })
  assert.equal(result.ok, false)
  assert.match(result.reason, /trusted data/)
  assert.match(inspectControllerConfirmation(f.c, { ...f.request, snapshot: [] }).reason, /snapshot/)
})

test("confirmation reader never blocks on a FIFO", t => {
  const f = fixture(t)
  const directory = path.join(f.root, "readiness-confirmations")
  fs.mkdirSync(directory, { mode: 0o700 })
  fs.chmodSync(directory, 0o700)
  const fifo = path.join(directory, TURN + ".json")
  const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" })
  assert.equal(made.status, 0, made.stderr)
  fs.chmodSync(fifo, 0o600)
  const script = `
    import { inspectControllerConfirmation } from ${JSON.stringify(VERIFIER_URL)};
    console.log(JSON.stringify(inspectControllerConfirmation(${JSON.stringify(f.c)}, ${JSON.stringify(f.request)})))
  `
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 5000
  })
  assert.equal(result.error?.code, undefined, result.error?.message)
  assert.equal(result.status, 0, result.stderr)
  const inspection = JSON.parse(result.stdout)
  assert.equal(inspection.ok, false)
  assert.match(inspection.reason, /regular file/)
})

async function waitUntil(check, timeout = 10000) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for race workers")
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test("concurrent confirmation writes create exactly one record without overwriting", async t => {
  const f = fixture(t)
  const race = path.join(f.root, "race")
  const signals = path.join(race, "signals")
  fs.mkdirSync(signals, { recursive: true })
  const barrier = path.join(race, "go")
  const requests = [
    f.request,
    { ...clone(f.request), snapshot: f.snapshotWith({ head: OTHER_SHA }) }
  ].map((request, index) => {
    const file = path.join(race, "request-" + index + ".json")
    fs.writeFileSync(file, JSON.stringify(request), { mode: 0o600 })
    return file
  })
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    import { writeReadinessConfirmation } from ${JSON.stringify(VERIFIER_URL)};
    const request = JSON.parse(fs.readFileSync(process.env.TASKER_REQUEST, "utf8"));
    fs.writeFileSync(path.join(process.env.TASKER_SIGNALS, String(process.pid)), "");
    while (!fs.existsSync(process.env.TASKER_BARRIER)) {}
    process.stdout.write(JSON.stringify(writeReadinessConfirmation({
      root: process.env.TASKER_ROOT, request, trusted: request
    })));
  `
  const workers = requests.map((requestFile, index) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        ...process.env,
        TASKER_ROOT: f.root,
        TASKER_REQUEST: requestFile,
        TASKER_SIGNALS: signals,
        TASKER_BARRIER: barrier,
        TASKER_INDEX: String(index)
      },
      stdio: ["ignore", "pipe", "pipe"]
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    const done = new Promise((resolve, reject) => {
      child.on("error", reject)
      child.on("exit", code => resolve({ code, stdout, stderr }))
    })
    return done
  })
  await waitUntil(() => fs.readdirSync(signals).length === requests.length)
  fs.writeFileSync(barrier, "go")
  const results = await Promise.all(workers.map(async (worker, index) => {
    const outcome = await worker
    assert.equal(outcome.code, 0, outcome.stderr)
    return JSON.parse(outcome.stdout)
  }))
  const succeeded = results.filter(result => result.ok)
  const refused = results.filter(result => !result.ok)
  assert.equal(succeeded.length, 1)
  assert.equal(refused.length, requests.length - 1)
  for (const result of refused) assert.match(result.reason, /already exists/)
  const directory = path.join(f.root, "readiness-confirmations")
  const file = path.join(directory, TURN + ".json")
  assert.equal(succeeded[0].file, file)
  assert.deepEqual(fs.readdirSync(directory), [TURN + ".json"])
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    version: 1,
    requestDigest: succeeded[0].digest
  })
})

