import os from "node:os"
import path from "node:path"

export function harnessConfigHome(env = process.env) {
  return env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
}

export function harnessEnvironmentFile(env = process.env) {
  return path.join(harnessConfigHome(env), "harness", "env")
}
