import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"
import { readConfig } from "../../opencode/config.mjs"
import { applyDefaultModel } from "../../opencode/model-routing.mjs"

test("a fresh OpenCode profile seeds the default Go model with low reasoning", () => {
  const model = readConfig(new URL("../../opencode/opencode.jsonc", import.meta.url)).model
  const state = JSON.parse(fs.readFileSync(new URL("../../opencode/state/model.json", import.meta.url), "utf8"))

  assert.equal(model, "{env:OPENCODE_DEFAULT_MODEL}")
  assert.equal(state.variant["opencode-go/deepseek-v4.1-flash"], "low")
})

test("a missing default model variable falls back to the bundled model", () => {
  const config = {
    model: "{env:OPENCODE_DEFAULT_MODEL}",
    agents: { compaction: { model: "{env:OPENCODE_DEFAULT_MODEL}#low" } }
  }

  assert.equal(applyDefaultModel(config, undefined), config)
  assert.equal(config.model, "opencode-go/deepseek-v4.1-flash")
  assert.equal(config.agents.compaction.model, "opencode-go/deepseek-v4.1-flash#low")
})

test("a configured default model variable keeps the reference", () => {
  const config = {
    model: "{env:OPENCODE_DEFAULT_MODEL}",
    agents: { compaction: { model: "{env:OPENCODE_DEFAULT_MODEL}#low" } }
  }

  applyDefaultModel(config, "custom/model")
  assert.equal(config.model, "{env:OPENCODE_DEFAULT_MODEL}")
  assert.equal(config.agents.compaction.model, "{env:OPENCODE_DEFAULT_MODEL}#low")
})

test("a user model wins over the fallback", () => {
  const config = {
    model: "custom/model",
    agents: { compaction: { model: "{env:OPENCODE_DEFAULT_MODEL}#low" } }
  }

  applyDefaultModel(config)
  assert.equal(config.model, "custom/model")
  assert.equal(config.agents.compaction.model, "opencode-go/deepseek-v4.1-flash#low")
})
