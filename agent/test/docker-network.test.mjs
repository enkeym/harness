import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { hostNetworkMtu } from "../docker.mjs"

const composeFile = fileURLToPath(new URL("../docker/compose.yml", import.meta.url))

function interfaces(t, mtu) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-net-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const [name, value, state] of mtu) {
    fs.mkdirSync(path.join(root, name))
    fs.writeFileSync(path.join(root, name, "mtu"), String(value) + "\n")
    if (state) fs.writeFileSync(path.join(root, name, "operstate"), state + "\n")
  }
  return root
}

test("Docker bridge inherits the smallest active host interface MTU", t => {
  const root = interfaces(t, [
    ["lo", 256, "unknown"],
    ["eth0", 1500, "up"],
    ["eth1", 1240, "up"],
    ["eth2", 700, "down"],
    ["eth3", 9000, "up"]
  ])
  assert.equal(hostNetworkMtu(root), 1240)
})

test("Docker bridge falls back to a routable value without usable MTU data", t => {
  assert.equal(hostNetworkMtu(interfaces(t, [["eth0", 9000, "up"]])), 1500)
  assert.equal(hostNetworkMtu(interfaces(t, [["eth0", 1500, "up"]])), 1500)
  assert.equal(hostNetworkMtu(path.join(os.tmpdir(), "autopilot-net-missing-" + process.pid)), 1500)
  assert.equal(hostNetworkMtu(interfaces(t, [["eth0", 500, "up"]])), 576)
})

test("compose applies the inherited MTU to the profile network", () => {
  const compose = fs.readFileSync(composeFile, "utf8")
  assert.match(compose, /^networks:\n {2}default:\n {4}driver_opts:\n {6}com\.docker\.network\.driver\.mtu: \$\{AUTOPILOT_NETWORK_MTU:-1500\}/m)
})
