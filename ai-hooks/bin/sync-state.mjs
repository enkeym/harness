import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { pathToFileURL } from "node:url"

const execute = promisify(execFile)
const statePath = (root, kind) => path.join(root, `.${kind}`, ".harness-sync.json")

export function databaseVersion(root, kind) {
  const file = path.join(root, kind === "tokensave" ? ".tokensave/tokensave.db" : ".ragsave/rag.db")
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) return ""
  const wal = fs.statSync(`${file}-wal`, { throwIfNoEntry: false })
  return JSON.stringify([stat, wal].map(s => s && [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]))
}

export function syncState(root, kind) {
  try {
    const state = JSON.parse(fs.readFileSync(statePath(root, kind), "utf8"))
    if (state.status === "ok" &&
        (!state.database || state.database !== databaseVersion(root, kind))) return { ...state, status: "unknown" }
    return state
  } catch {
    return { status: "unknown" }
  }
}

async function git(root, ...args) {
  const { stdout } = await execute("git", ["--no-optional-locks", "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null", "-C", root, ...args], {
    maxBuffer: 32 * 1024 * 1024, timeout: 10000
  })
  return stdout
}

const head = root => git(root, "rev-parse", "--verify", "HEAD").then(s => s.trim(), () => "")
const branch = root => git(root, "symbolic-ref", "-q", "HEAD").then(s => s.trim(), () => "")
const excluded = /(^|\/)\.(git|tokensave|ragsave)(\/|$)/

async function plainFiles(root, dir = "") {
  const files = []
  for (const entry of await fs.promises.readdir(path.join(root, dir), { withFileTypes: true })) {
    const name = path.join(dir, entry.name)
    if (excluded.test(name) || entry.name === "node_modules") continue
    if (entry.isDirectory()) files.push(...await plainFiles(root, name))
    else files.push(name)
  }
  return files
}

export async function sourceVersion(root) {
  try {
    const hash = createHash("sha256")
    let files
    try {
      const status = await git(root, "status", "--porcelain=v1", "--no-renames", "--ignore-submodules=dirty", "-z", "-uall",
        "--", ".", ":(glob,exclude)**/.tokensave/**", ":(glob,exclude)**/.ragsave/**")
      const prefix = (await git(root, "rev-parse", "--show-prefix")).trimEnd()
      hash.update(JSON.stringify(await Promise.all([head(root), branch(root)]))).update(status)
      files = status.split("\0").filter(Boolean).map(line => line.slice(3 + prefix.length))
    } catch (error) {
      if (!error.stderr?.includes("not a git repository")) return ""
      files = await plainFiles(root)
    }
    for (let i = 0; i < files.length; i += 64) {
      const records = await Promise.all(files.slice(i, i + 64).map(async file => {
        const stat = await fs.promises.lstat(path.join(root, file), { bigint: true }).catch(error => {
          if (error.code !== "ENOENT") throw error
        })
        return [file, String(stat?.ctimeNs), String(stat?.mtimeNs), String(stat?.size)]
      }))
      hash.update(JSON.stringify(records))
    }
    return hash.digest("hex")
  } catch {
    return ""
  }
}

function acquire(lock) {
  const owner = path.join(lock, String(process.pid))
  try {
    fs.mkdirSync(lock)
  } catch (error) {
    if (error.code !== "EEXIST") throw error
    try {
      const [pid] = fs.readdirSync(lock)
      if (pid && /^\d+$/.test(pid)) {
        try {
          process.kill(Number(pid), 0)
          return false
        } catch (failure) {
          if (failure.code !== "ESRCH") return false
        }
        fs.unlinkSync(path.join(lock, pid))
      } else if (Date.now() - fs.statSync(lock).mtimeMs < 30000) return false
      fs.rmdirSync(lock)
      fs.mkdirSync(lock)
    } catch {
      return false
    }
  }
  fs.writeFileSync(owner, "", { flag: "wx" })
  return () => {
    fs.unlinkSync(owner)
    fs.rmdirSync(lock)
  }
}

async function incompatible(bin, cwd) {
  const channel = await execute(bin, ["channel"], { cwd, timeout: 3000 }).catch(() => null)
  return channel && /(?:\(beta\)|^beta\b)/im.test(`${channel.stdout}\n${channel.stderr}`)
}

async function coordinate([root, kind, bin, warm, script, ...args]) {
  const file = statePath(root, kind)
  const lock = `${file}.lock`
  const pending = `${file}.pending`
  const request = Date.now()
  const publish = state => {
    const tmp = `${file}.${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(state), { flag: "wx", mode: 0o600 })
    fs.renameSync(tmp, file)
  }
  fs.closeSync(fs.openSync(pending, "a"))
  do {
    const release = acquire(lock)
    if (!release) return
    try {
      const previous = syncState(root, kind)
      const binary = `${bin}:${fs.statSync(bin).ctimeMs}`
      let first = true
      do {
        fs.rmSync(pending, { force: true })
        const source = await sourceVersion(root)
        const started = Date.now()
        if (first && previous.binary === binary && previous.finished &&
            (previous.status === "incompatible" && started - previous.finished < 60000 ||
             previous.status === "failed" && started - previous.finished < 10000 && source === previous.source ||
             previous.status === "ok" && source && source === previous.source &&
             (request <= previous.finished || process.env.HARNESS_SYNC_START === "1" && started - previous.finished < 3000))) {
          publish({ ...previous, checked: started })
          break
        }
        const state = { started, head: await head(root), branch: await branch(root), generation: randomUUID(), binary, source }
        publish({ ...state, status: "running" })
        if (first && kind === "tokensave" && await incompatible(bin, root)) {
          publish({ ...state, status: "incompatible", finished: Date.now() })
          break
        }
        const result = await execute("bash", ["-c", script, "_", ...args], {
          env: { ...process.env, HARNESS_SYNC_WARM: first ? warm : "0" }
        }).then(() => "ok", error => error.code === 75 ? "busy" : "failed")
        if (result === "ok" && source && source !== await sourceVersion(root)) {
          if (first) {
            first = false
            continue
          }
          publish({ ...state, status: "unknown", finished: Date.now() })
          break
        }
        publish({ ...state, status: result, database: databaseVersion(root, kind), finished: Date.now() })
        break
      } while (true)
    } finally {
      release()
    }
  } while (fs.existsSync(pending))
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  if (process.argv[2] === "--check-channel") {
    if (await incompatible(process.argv[3], process.argv[4])) {
      process.stderr.write("TokenSave: для .tokensave/tokensave.db требуется канал stable.\n")
      process.exitCode = 1
    }
  } else await coordinate(process.argv.slice(2))
}
