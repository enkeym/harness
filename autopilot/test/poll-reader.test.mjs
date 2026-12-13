import test from "node:test"
import assert from "node:assert/strict"
import { withPollReader } from "../poll-reader.mjs"

test("poll reader rejects overlapping reads without losing the first response", async () => {
  const signal = AbortSignal.timeout(5000)
  await withPollReader({ env: process.env }, signal, async read => {
    const first = read("invalid-operation")
    assert.throws(() => read("invalid-operation"), /pending request/)
    await assert.rejects(first, /Invalid polling read/)
    await assert.rejects(read("invalid-operation"), /Invalid polling read/)
  })
})

test("poll reader tears down an outstanding request when its observer fails", async () => {
  const signal = AbortSignal.timeout(5000)
  let pending
  await assert.rejects(withPollReader({ env: process.env }, signal, read => {
    pending = read("invalid-operation").catch(error => error)
    throw Error("observer failed")
  }), /observer failed/)
  assert.ok(await pending instanceof Error)
})
