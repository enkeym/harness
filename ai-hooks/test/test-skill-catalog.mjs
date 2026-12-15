import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

const root = path.resolve(import.meta.dirname, "../..")
const skillsDirectory = path.join(root, "skills")

function frontmatter(name) {
  const text = fs.readFileSync(path.join(skillsDirectory, name, "SKILL.md"), "utf8")
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  assert.ok(match, `${name}: SKILL.md must open with frontmatter`)
  const keys = [...match[1].matchAll(/^([\w-]+):/gm)].map(([, key]) => key)
  assert.equal(new Set(keys).size, keys.length, `${name}: duplicate frontmatter key`)
  const field = key => new RegExp(`^${key}:[ \\t]*(.+)$`, "m").exec(match[1])?.[1]
  return { field }
}

const entries = fs
  .readdirSync(skillsDirectory, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => entry.name)
  .filter(name => fs.existsSync(path.join(skillsDirectory, name, "SKILL.md")))
  .map(name => ({ directory: name, ...frontmatter(name) }))

test("every skill directory declares one unique catalog id matching its directory", () => {
  const ids = new Map()
  for (const entry of entries) {
    const id = (entry.field("name") ?? "").trim()
    assert.equal(id, entry.directory, `${entry.directory}: frontmatter name must match the directory`)
    assert.equal(ids.has(id), false, `duplicate skill id ${id} in ${ids.get(id)} and ${entry.directory}`)
    ids.set(id, entry.directory)
  }
})

test("every skill declares one single-line description", () => {
  for (const entry of entries) {
    const description = (entry.field("description") ?? "").trim()
    assert.ok(description, `${entry.directory}: missing description`)
    assert.ok(Buffer.byteLength(description) <= 400, `${entry.directory}: description exceeds 400 bytes`)
    assert.equal(/^[|>]$/.test(description), false, `${entry.directory}: description must stay on one line`)
  }
})

test("indexed retrieval protocols have one owner outside global and agent instructions", () => {
  const core = fs.readFileSync(path.join(root, "rules/core.md"), "utf8")
  const routing = fs.readFileSync(path.join(skillsDirectory, "tokensave-routing/SKILL.md"), "utf8")
  assert.match(core, /load `tokensave-routing`/)
  const ask = fs.readFileSync(path.join(root, "opencode/agent/ask.md"), "utf8")
  const optimize = fs.readFileSync(path.join(skillsDirectory, "optimize/SKILL.md"), "utf8")
  for (const source of [ask, optimize]) {
    assert.match(source, /Follow `tokensave-routing`/)
    assert.doesNotMatch(source, /TokenSave for structural|RAGSave for semantic/)
  }
  assert.match(routing, /No graph or tokensave_status required/)
  assert.match(routing, /only_outside_tokensave: true only for outside-graph coverage/)
  for (const contract of ["tokensave_status({})", "project_root", "graph_root", "graph_branch", "last_sync_at", "HEAD commit time", "rag_status", "sync_health", "sync_in_progress", "last_sync.at", "only_outside_tokensave"]) {
    assert.ok(routing.includes(contract), contract)
    for (const source of [core, ask, optimize]) assert.ok(!source.includes(contract), `instructions duplicate ${contract}`)
  }
})

function instructionFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) return ["test", "scripts"].includes(entry.name) ? [] : instructionFiles(file)
    return entry.isFile() && entry.name.endsWith(".md") ? [file] : []
  })
}

const instructionPaths = () => [
  path.join(root, "AGENTS.md"),
  ...instructionFiles(path.join(root, "rules")),
  path.join(root, "opencode/AGENTS.md"),
  ...instructionFiles(path.join(root, "opencode/agent")),
  ...instructionFiles(path.join(root, "opencode/commands")),
  ...instructionFiles(skillsDirectory)
]

const instructionLimits = {"global":7830,"skills":89743,"reference":123624,"other":7126}
const maxSkillBytes = 6306

function instructionGroup(file) {
  if (["rules/core.md", "opencode/AGENTS.md"].includes(file)) return "global"
  if (file.endsWith("/SKILL.md")) return "skills"
  return file.startsWith("skills/") ? "reference" : "other"
}

function checkInstructionSizes(sizes) {
  const totals = { global: 0, skills: 0, reference: 0, other: 0 }
  for (const [file, bytes] of sizes) {
    if (file.endsWith("/SKILL.md")) assert.ok(bytes <= maxSkillBytes, `${file}: ${bytes} exceeds ${maxSkillBytes} bytes`)
    totals[instructionGroup(file)] += bytes
  }
  for (const [group, bytes] of Object.entries(totals))
    assert.ok(bytes <= instructionLimits[group], `${group}: ${bytes} exceeds ${instructionLimits[group]} bytes; shorten instructions before adding rules`)
}

test("instruction size budgets cover global rules, skills and references", () => {
  checkInstructionSizes(instructionPaths().map(file => [
    path.relative(root, file).split(path.sep).join("/"),
    fs.statSync(file).size
  ]))
})

test("instruction budgets reject growth in each group and oversized skills", () => {
  for (const [file, group] of [["rules/core.md", "global"], ["skills/shared/example.md", "reference"], ["opencode/agent/ask.md", "other"]])
    assert.throws(() => checkInstructionSizes([[file, instructionLimits[group] + 1]]), new RegExp(group + ":"))
  const each = Math.floor(instructionLimits.skills / 20) + 1
  assert.ok(each <= maxSkillBytes)
  assert.throws(() => checkInstructionSizes(Array.from({ length: 20 }, (_, i) => [`skills/example-${i}/SKILL.md`, each])), /skills:/)
  assert.throws(() => checkInstructionSizes([["skills/example/SKILL.md", maxSkillBytes + 1]]), /exceeds/)
})

test("relative instruction links resolve within the installed Harness tree", () => {
  for (const file of instructionPaths()) {
    const source = fs.readFileSync(file, "utf8").replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60/g, "")
    for (const [, target] of source.matchAll(/\]\(([^ )#]+)(?:#[^ )]*)?\)/g)) {
      if (/^(https?:|mailto:|\/|<)/.test(target)) continue
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), target)), `${file}: missing ${target}`)
    }
  }
})
