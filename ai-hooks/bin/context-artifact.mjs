import fs from "node:fs"
import path from "node:path"

export const artifactReaderName = "harness_read_artifact"
export const mcpArtifactReaderName = "harness_read_result"

export const artifactInput = {
  type: "object",
  properties: {
    path: { type: "string" },
    offset: { type: "integer", minimum: 0 },
    bytes: { type: "integer", minimum: 1 },
    full: { type: "boolean" }
  },
  required: ["path"],
  additionalProperties: false
}

const artifactCache = new Map()
const artifactCacheSize = 4

function readArtifact(file) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  )
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || (stat.mode & 0o077) !== 0)
      throw new Error("Artifact must be a private regular file")
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`
    const cached = artifactCache.get(file)
    if (cached?.stamp === stamp) return cached.value
    const value = JSON.parse(fs.readFileSync(fd, "utf8"))
    artifactCache.delete(file)
    artifactCache.set(file, { stamp, value })
    while (artifactCache.size > artifactCacheSize)
      artifactCache.delete(artifactCache.keys().next().value)
    return value
  } finally {
    fs.closeSync(fd)
  }
}

export function readArtifactResult(input, directory, defaultBytes, maxBytes = Infinity) {
  const { offset = 0 } = input
  if (
    typeof input.path !== "string" ||
    path.dirname(input.path) !== directory ||
    !/^[a-f0-9-]{36}\.json$/.test(path.basename(input.path)) ||
    Object.keys(input).some((key) => !Object.hasOwn(artifactInput.properties, key)) ||
    (input.full !== undefined && typeof input.full !== "boolean") ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(input.bytes ?? defaultBytes) ||
    (input.bytes ?? defaultBytes) < 1
  )
    throw new Error("Invalid artifact arguments")

  const result = readArtifact(input.path)
  const original = result.content.map((block) => block.text).join("")
  if (input.full) return { result, text: original }

  const data = Buffer.from(original)
  if (offset > data.length)
    throw new Error("offset must be within the artifact")
  let start = offset
  while (start < data.length && (data[start] & 0xc0) === 0x80) start++
  const length = Math.min(input.bytes ?? defaultBytes, maxBytes)
  let end = Math.min(data.length, start + length)
  while (end > start && end < data.length && (data[end] & 0xc0) === 0x80) end--
  if (end === start && start < data.length)
    throw new Error("bytes must fit at least one UTF-8 character")
  return {
    text: data.subarray(start, end).toString("utf8"),
    offset: start,
    nextOffset: end === data.length ? null : end,
    totalBytes: data.length
  }
}
