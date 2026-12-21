import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { openState, hash } from "../state.mjs"
import { atomicJSON } from "../runtime.mjs"
import { cycleDir } from "../sessions.mjs"
import { readinessWaitCardCurrent } from "../controller.mjs"

const controller = new URL("../controller.mjs", import.meta.url).pathname

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-readiness-controller-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const remote = "git@gitlab.test:team/project.git"
  const origin = "https://gantus.test"
  const team = "board"
  const root = path.join(home, ".local/state/harness/tasker", hash([origin, team, remote]))
  const file = path.join(home, "test.json")
  const bin = path.join(home, "bin")
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(file, JSON.stringify({
    enabled: true, backend: "docker", remote, baseBranch: "main", branchPrefix: "feature", envFile: "test.env"
  }), { mode: 0o600 })
  fs.writeFileSync(path.join(home, "test.env"), "GANTUS_BASE_URL=" + origin +
    "\nGANTUS_TEAM_ID=" + team + "\nGANTUS_USER_ID=42\nGANTUS_SESSION_COOKIE=session=x" +
    "\nGANTUS_REVIEW_COLUMN_ID=review\nGANTUS_REVIEW_FROM_COLUMN_IDS=work\nGITLAB_TOKEN=test-token\n", { mode: 0o600 })
  fs.writeFileSync(path.join(bin, "opencode"), "#!/usr/bin/env node\n" +
    'if(process.argv.includes("--help")){console.log("--session --standalone");process.exit(0)}\n', { mode: 0o700 })
  const env = { ...process.env, HOME: home, PATH: bin + ":" + process.env.PATH }
  delete env.HARNESS_TASKER_SCOPE
  const state = openState(root)
  t.after(() => state.close())
  state.add({ id: "one", key: "STR-1", phase: "blocked", blockedFrom: "building", cycle: 2, branch: "feature/STR-1", reason: "Independent readiness confirmation is missing or stale" })
  const job = state.get("one")
  const dir = path.join(home, "checkout")
  fs.mkdirSync(dir, { recursive: true })
  for (const cycle of [1, 2]) {
    fs.mkdirSync(cycleDir({ root }, job, cycle), { recursive: true })
    atomicJSON(path.join(cycleDir({ root }, job, cycle), "session.json"), { cycle, root: dir, sessionID: "ses_cycle" + cycle })
  }
  const run = (operation, ...args) => spawnSync(process.execPath, [controller, operation, file, ...args], {
    env, encoding: "utf8", timeout: 10000
  })
  return { root, run, job, state }
}

test("status reports automatic publication unavailable without a trusted readiness source", t => {
  const { root, run } = fixture(t)

  const result = run("status", "--json")

  assert.equal(result.status, 0, result.stderr)
  const info = JSON.parse(result.stdout)
  assert.equal(info.readiness.automaticPublication, "unavailable")
  assert.match(info.readiness.reason, /not configured/i)
  assert.equal(info.readiness.confirmationDirectory, path.join(root, "readiness-confirmations"))
  assert.match(info.jobs[0].reason, /Independent readiness confirmation/)
})

test("readiness continuation requires the work column even when sourceColumn is todo", () => {
  const identity = { employeeId: 42 }
  const counts = new Map([["STR-1", 1]])
  const job = { id: "one", key: "STR-1", sourceColumn: "todo" }
  const card = { id: "one", taskKey: "STR-1", assignee: 42, columnId: "todo" }

  assert.equal(readinessWaitCardCurrent({ card, job, workId: "work", identity, counts }), false)
  assert.equal(readinessWaitCardCurrent({
    card, job: { ...job, sourceColumn: undefined }, workId: "work", identity, counts
  }), false)
  assert.equal(readinessWaitCardCurrent({
    card: { ...card, columnId: "review" }, job, workId: "work", identity, counts
  }), false)
  assert.equal(readinessWaitCardCurrent({
    card: { ...card, columnId: "work" }, job, workId: "work", identity, counts
  }), true)
})
