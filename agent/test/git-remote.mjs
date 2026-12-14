import fs from "node:fs"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"

const serverScript = `
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
const [root, token] = process.argv.slice(1)
const expected = "Basic " + Buffer.from("oauth2:" + token).toString("base64")
const server = http.createServer((request, response) => {
  if (request.headers.authorization !== expected) {
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' })
    response.end()
    return
  }
  const target = decodeURIComponent(new URL(request.url, "http://localhost").pathname).replace(/^\\/remote\\.git/, "")
  const file = path.join(root, target)
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) {
    response.writeHead(404)
    response.end()
    return
  }
  response.writeHead(200, { "Content-Length": stat.size })
  fs.createReadStream(file).pipe(response)
})
server.listen(0, "127.0.0.1", () => console.log(server.address().port))
`

/**
 * Serve a bare repository over authenticated HTTP so Git runs the real
 * credential path instead of a local transport. The server lives in a child
 * process because callers use synchronous Git.
 */
export async function withAuthenticatedRemote(t, root, token, run) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", serverScript, root, token], {
    stdio: ["ignore", "pipe", "inherit"]
  })
  t.after(() => child.kill())
  const nextChunk = () => new Promise((resolve, reject) => {
    const onData = chunk => { child.off("close", onClose); resolve(chunk) }
    const onClose = code => { child.stdout.off("data", onData); reject(new Error("Git test server exited before listening (" + code + ")")) }
    child.stdout.once("data", onData)
    child.once("close", onClose)
  })
  let output = ""
  child.stdout.setEncoding("utf8")
  while (!/^\d+$/m.test(output.trim())) output += await nextChunk()
  try {
    return await run("http://127.0.0.1:" + output.trim() + "/remote.git")
  } finally {
    child.kill()
    if (child.exitCode === null && child.signalCode === null) await once(child, "close").catch(() => {})
  }
}

/** Create a bare repository with a single commit on `dev`. */
export function createBareRepository(root) {
  const bare = path.join(root, "remote.git"), work = path.join(root, "work")
  const run = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
    if (result.status !== 0) throw new Error(result.stderr || "git failed")
    return result.stdout.trim()
  }
  run("init", "--quiet", "--bare", "--initial-branch=dev", bare)
  run("clone", "--quiet", bare, work)
  fs.writeFileSync(path.join(work, "file.txt"), "content\n")
  run("-C", work, "add", "file.txt")
  run("-C", work, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "Initial")
  run("-C", work, "push", "--quiet", "origin", "HEAD:refs/heads/dev")
  run("--git-dir", bare, "update-server-info")
  return bare
}
