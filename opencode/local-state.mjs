import fs from "node:fs/promises"
import path from "node:path"
import writeFileAtomic from "write-file-atomic"
import { cachePolicy } from "./cache-policy.mjs"

export const legacyBriefFile = /^brief-[0-9a-f]{16}\.md$/
export const atomicWriteSuffix = /\.(?:\d{1,10}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp)$/

export async function serializeWrite(writes, key, write) {
  const prior = writes.get(key) ?? Promise.resolve()
  const pending = prior.catch(() => {}).then(write)
  writes.set(key, pending)
  try { return await pending }
  finally { if (writes.get(key) === pending) writes.delete(key) }
}

export async function* scanStorage(storage, prefix) {
  let after
  do {
    const page = await storage.scan({
      prefix,
      limit: cachePolicy.scanEntries,
      ...(after ? { after } : {})
    })
    yield* page.entries
    after = page.next
  } while (after)
}

export async function readJSON(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"))
  } catch (error) {
    if (error.code === "ENOENT") return fallback
    throw error
  }
}

export const inside = (root, file) =>
  file !== root &&
  !path.relative(root, file).startsWith(`..${path.sep}`) &&
  path.relative(root, file) !== ".." &&
  !path.isAbsolute(path.relative(root, file))

export async function sessionExists(context, sessionID) {
  try {
    await context.session.get({ sessionID })
    return true
  } catch (error) {
    if (error?.status === 404 || error?.code === "ENOENT") return false
    return undefined
  }
}

export async function writePrivateText(file, text) {
  const directory = path.dirname(file)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await fs.chmod(directory, 0o700)
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (stat?.isSymbolicLink()) throw new Error("Private state file must not be a symlink")
  await writeFileAtomic(file, text, { mode: 0o600, chown: false })
  return file
}

export const writePrivateJSON = (file, value) => writePrivateText(file, `${JSON.stringify(value, null, 2)}\n`)

export async function ensureProjectIgnore(directory, rules) {
  const root = await fs.realpath(directory)
  const local = path.join(root, ".opencode")
  await fs.mkdir(local, { recursive: true })
  if (await fs.realpath(local) !== local) throw new Error("Project state directory must not be a symlink")
  const file = path.join(local, ".gitignore")
  try {
    if ((await fs.lstat(file)).isSymbolicLink()) throw new Error("Project ignore file must not be a symlink")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const ignored = await fs.readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return ""
    throw error
  })
  const missing = rules.filter(rule => !ignored.split(/\r?\n/).includes(rule))
  if (missing.length) await fs.appendFile(file, `${ignored && !ignored.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`, { mode: 0o600 })
  return local
}
