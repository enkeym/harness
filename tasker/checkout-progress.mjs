import fs from "node:fs"
import { createHash } from "node:crypto"
import { hash } from "./state.mjs"

const unavailableEntry = new Set(["EACCES", "EPERM", "ELOOP", "EINVAL", "ESTALE"])

function entry(root, name, chunk) {
  const components = name.replace(/\/$/, "").split("/")
  let file = Buffer.from(root)
  for (const [index, component] of components.entries()) {
    if (!component || component === "." || component === ".." || component === ".git")
      throw new Error("Invalid checkout entry")
    file = Buffer.concat([file, Buffer.from("/" + component, "latin1")])
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return ["missing"]
    if (index < components.length - 1) {
      if (!stat.isDirectory()) return ["missing"]
      continue
    }
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(file, { encoding: "buffer" })
      return ["symlink", createHash("sha256").update(target).digest("hex")]
    }
    if (!stat.isFile()) return ["special", stat.mode]
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const opened = fs.fstatSync(fd)
      if (!opened.isFile()) return ["unavailable"]
      const digest = createHash("sha256")
      let size
      while ((size = fs.readSync(fd, chunk)) > 0) digest.update(chunk.subarray(0, size))
      return [opened.mode & 0o100 ? "100755" : "100644", digest.digest("hex")]
    } finally {
      fs.closeSync(fd)
    }
  }
}

export function checkoutFingerprint(root, git) {
const paths = ["--", ".", ":(exclude).opencode/plans"]
  const tree = git("rev-parse", "HEAD^{tree}").toString("ascii").trim()
  const tracked = git("ls-files", "--stage", "-z", ...paths).toString("latin1").split("\0")
  const gitlinks = new Map()
  const names = new Set()
  for (const row of tracked) {
    if (!row) continue
    const separator = row.indexOf("\t")
    const [mode, object] = row.slice(0, separator).split(" ")
    const name = row.slice(separator + 1)
    if (mode === "160000") gitlinks.set(name, object)
    names.add(name)
  }
  for (const name of git("ls-files", "--others", "--exclude-standard", "-z", ...paths).toString("latin1").split("\0"))
    if (name) names.add(name)
  const chunk = Buffer.allocUnsafe(64 * 1024)
  const observed = []
  for (const name of [...names].sort()) {
    let current
    try {
      current = entry(root, name, chunk)
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue
      if (!unavailableEntry.has(error.code)) throw error
      current = ["unavailable"]
    }
    if (current[0] === "missing") continue
    observed.push([name, current, gitlinks.get(name) ?? null])
  }
  return hash([tree, observed])
}
