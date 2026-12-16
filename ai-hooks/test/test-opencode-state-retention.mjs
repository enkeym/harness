import "./env-isolate.mjs"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { pruneHarnessState } from "../../opencode/state-retention.mjs"

const DAY = 24 * 60 * 60 * 1000

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-state-retention-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const now = Date.now()
  const write = (file, age = 0) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "x\n")
    if (age) {
      const at = new Date(now - age)
      fs.utimesSync(file, at, at)
    }
    return file
  }
  return {
    now,
    write,
    state: path.join(root, "state"),
    logs: path.join(root, "logs")
  }
}

test("retention removes stale state, counters and keeps active or fresh data", async t => {
  const f = fixture(t)
  const optimize = path.join(f.state, "harness/optimize/opencode")
  const stale = "aaaaaaaaaaaaaaaa"
  const fresh = "bbbbbbbbbbbbbbbb"
  const active = "cccccccccccccccc"
  f.write(path.join(optimize, stale, "lifecycle.ndjson"), 8 * DAY)
  f.write(path.join(optimize, fresh, "lifecycle.ndjson"))
  f.write(path.join(optimize, active, "lifecycle.ndjson"))
  fs.utimesSync(path.join(optimize, active), new Date(f.now - 8 * DAY), new Date(f.now - 8 * DAY))
  f.write(path.join(optimize, "reports/2026-11-01.json"), 8 * DAY)
  fs.utimesSync(path.join(optimize, "reports"), new Date(f.now - 8 * DAY), new Date(f.now - 8 * DAY))
  f.write(path.join(f.state, "harness/depth-verification/old.json"), 8 * DAY)
  f.write(path.join(f.state, "harness/depth-verification/new.json"))
  f.write(path.join(f.state, "harness/impact-map-offer/old.json"), 8 * DAY)
  f.write(path.join(f.state, "harness/offers/old"), 8 * DAY)
  f.write(path.join(f.state, "harness/offers/subagent-model"))
  f.write(path.join(f.logs, "sync-counters/old.log"), 8 * DAY)
  f.write(path.join(f.logs, "sync-counters/new.log"))

  await pruneHarnessState({
    stateDirectory: path.join(f.state, "harness"),
    logsDirectory: f.logs,
    now: f.now,
    force: true
  })

  assert.equal(fs.existsSync(path.join(optimize, stale)), false)
  assert.equal(fs.existsSync(path.join(optimize, fresh)), true)
  assert.equal(fs.existsSync(path.join(optimize, active)), true)
  assert.equal(fs.existsSync(path.join(optimize, "reports/2026-11-01.json")), true)
  assert.equal(fs.existsSync(path.join(f.state, "harness/depth-verification/old.json")), false)
  assert.equal(fs.existsSync(path.join(f.state, "harness/depth-verification/new.json")), true)
  assert.equal(fs.existsSync(path.join(f.state, "harness/impact-map-offer/old.json")), false)
  assert.equal(fs.existsSync(path.join(f.state, "harness/offers/old")), false)
  assert.equal(fs.existsSync(path.join(f.state, "harness/offers/subagent-model")), true)
  assert.equal(fs.existsSync(path.join(f.logs, "sync-counters/old.log")), false)
  assert.equal(fs.existsSync(path.join(f.logs, "sync-counters/new.log")), true)
})

test("retention is throttled unless forced", async t => {
  const f = fixture(t)
  const optimize = path.join(f.state, "harness/optimize/opencode")
  const options = {
    stateDirectory: path.join(f.state, "harness"),
    logsDirectory: f.logs
  }

  f.write(path.join(optimize, "dddddddddddddddd/lifecycle.ndjson"), 8 * DAY)
  await pruneHarnessState({ ...options, now: f.now, force: true })
  assert.equal(fs.existsSync(path.join(optimize, "dddddddddddddddd")), false)

  f.write(path.join(optimize, "eeeeeeeeeeeeeeee/lifecycle.ndjson"), 8 * DAY)
  await pruneHarnessState({ ...options, now: f.now + 60_000 })
  assert.equal(fs.existsSync(path.join(optimize, "eeeeeeeeeeeeeeee")), true)

  await pruneHarnessState({ ...options, now: f.now + 120_000, force: true })
  assert.equal(fs.existsSync(path.join(optimize, "eeeeeeeeeeeeeeee")), false)
})

test("retention never follows symlinks outside the state and log trees", async t => {
  const f = fixture(t)
  const state = path.join(f.state, "harness")
  const outside = path.join(f.state, "outside")
  f.write(path.join(outside, "aaaaaaaaaaaaaaaa/lifecycle.ndjson"), 8 * DAY)
  f.write(path.join(outside, "old.json"), 8 * DAY)
  f.write(path.join(outside, "subagent-model"), 8 * DAY)
  fs.mkdirSync(path.join(state, "optimize"), { recursive: true })
  fs.mkdirSync(f.logs, { recursive: true })
  fs.symlinkSync(outside, path.join(state, "optimize/opencode"), "dir")
  fs.symlinkSync(outside, path.join(state, "depth-verification"), "dir")
  fs.symlinkSync(outside, path.join(state, "offers"), "dir")
  fs.symlinkSync(outside, path.join(f.logs, "sync-counters"), "dir")

  await pruneHarnessState({ stateDirectory: state, logsDirectory: f.logs, now: f.now, force: true })

  assert.equal(fs.existsSync(path.join(outside, "aaaaaaaaaaaaaaaa/lifecycle.ndjson")), true)
  assert.equal(fs.existsSync(path.join(outside, "old.json")), true)
  assert.equal(fs.existsSync(path.join(outside, "subagent-model")), true)
})

test("retention skips symlinked state and log roots", async t => {
  const f = fixture(t)
  const outside = path.join(f.state, "outside")
  const depth = f.write(path.join(outside, "depth-verification/old.json"), 8 * DAY)
  const counter = f.write(path.join(outside, "sync-counters/old.log"), 8 * DAY)
  const state = path.join(f.state, "harness")
  fs.symlinkSync(outside, state, "dir")
  fs.symlinkSync(outside, f.logs, "dir")

  await pruneHarnessState({ stateDirectory: state, logsDirectory: f.logs, now: f.now, force: true })

  assert.equal(fs.existsSync(depth), true)
  assert.equal(fs.existsSync(counter), true)
})

test("retention uses the configured counter directory", async t => {
  const f = fixture(t)
  const counters = path.join(f.state, "counters")
  f.write(path.join(counters, "old.log"), 8 * DAY)
  f.write(path.join(counters, "new.log"))
  f.write(path.join(counters, "keep.json"), 8 * DAY)
  const previous = process.env.AI_HOOKS_COUNTER_DIR
  process.env.AI_HOOKS_COUNTER_DIR = counters
  try {
    await pruneHarnessState({
      stateDirectory: path.join(f.state, "harness"),
      logsDirectory: f.logs,
      now: f.now,
      force: true
    })
  } finally {
    if (previous === undefined) delete process.env.AI_HOOKS_COUNTER_DIR
    else process.env.AI_HOOKS_COUNTER_DIR = previous
  }
  assert.equal(fs.existsSync(path.join(counters, "old.log")), false)
  assert.equal(fs.existsSync(path.join(counters, "new.log")), true)
  assert.equal(fs.existsSync(path.join(counters, "keep.json")), true)
})
