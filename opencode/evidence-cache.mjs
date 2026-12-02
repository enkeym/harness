import { realpathSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { cachePolicy } from "./cache-policy.mjs"
import { hash } from "../ai-hooks/bin/context-state.mjs"
import { readTexts } from "./read-results.mjs"
import { requireInvestigationCompletion, saveInvestigationProgress } from "./build-investigation.mjs"
import {
  atomicWriteSuffix,
  ensureProjectIgnore,
  inside,
  legacyBriefFile,
  readJSON,
  scanStorage,
  sessionExists,
  writePrivateJSON
} from "./local-state.mjs"
import { completePlan, ensurePlan, planTarget, prunePlans, readAcceptance, readPlan } from "./plan-store.mjs"
import {
  commandRunsMachineCheck,
  parseMachineCheck,
  parseRunnerOutput,
  shellResult,
  testInputFingerprint,
  testReceiptKey
} from "./test-receipts.mjs"

export const contextCacheKey = (sessionID) => `context-cache:${sessionID}`
export const legacyContextCacheKey = (sessionID) => `task-context:${sessionID}`
const validID = (id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)

function* observedSources(messages, files) {
  for (const message of messages) {
    for (const part of message.content ?? []) {
      if (
        part.type !== "tool" ||
        part.state?.status !== "completed" ||
        !/execute|tokensave.*read/.test(part.name)
      )
        continue
      for (const text of readTexts(part.state.content)) {
        if (/full_result=|unchanged: true/.test(text)) continue
        const header =
          /^file: (.+)\nmode: (?:full|lines)\ndigest: [a-f0-9]{64}\n/m.exec(
            text
          )
        if (!header || (files && !files.has(header[1]))) continue
        const lines = new Map()
        for (const line of text.split("\n")) {
          const match = /^\s*(\d+)\t(.*)$/.exec(line)
          if (
            match &&
            Number.isSafeInteger(Number(match[1])) &&
            Number(match[1]) > 0
          )
            lines.set(Number(match[1]), match[2])
        }
        yield { file: header[1], lines }
      }
    }
  }
}

export async function registerContextCache(context) {
  const root = await fs.realpath(context.location.directory)
  const directory = path.join(root, ".opencode", "context-cache")
  const legacyDirectory = path.join(root, ".opencode", "task-context")
  const fileFor = (id, base = directory) => path.join(base, `${id}.json`)
  const validateCache = async (id, base) => {
    try {
      if (
        (await fs.realpath(base)) !== base ||
        (await fs.lstat(fileFor(id, base))).isSymbolicLink()
      )
        throw new Error("Context cache must not use symlinks")
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  const readCache = async (id, base) => {
    const stat = await fs.stat(fileFor(id, base)).catch((error) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (!stat) return null
    let saved
    try {
      saved = await readJSON(fileFor(id, base), null)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      await fs.rm(fileFor(id, base), { force: true })
      return null
    }
    if (saved && Date.now() - stat.mtimeMs >= cachePolicy.taskPruneMs)
      await fs.utimes(fileFor(id, base), new Date(), new Date())
    return saved
  }
  const optionalPlan = (sessionID) => readPlan(context, sessionID).catch((error) => {
    if (error.code !== "ERR_MISSING_PLAN") throw error
    return null
  })
  const persist = async (
    sessionID,
    saved,
    sources,
    selection = saved?.selection ?? "automatic"
  ) => {
    await ensureProjectIgnore(root, ["/context-cache/"])
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    if ((await fs.realpath(directory)) !== directory)
      throw new Error("Context cache directory must not be a symlink")
    const id = saved?.id ?? hash(randomUUID())
    const plan = await optionalPlan(sessionID)
    await writePrivateJSON(fileFor(id), {
      version: 2,
      root,
      plan: plan && !plan.completedAt ? planTarget(plan, root) : null,
      planID: plan && !plan.completedAt ? plan.id : null,
      sources,
      selection
    })
    await context.storage.set(contextCacheKey(sessionID), id)
    return id
  }
  const migrate = async (sessionID, id, legacy) => {
    await ensurePlan(context, {
      sessionID,
      directory: root,
      objective: legacy.checkpoint,
      stage: "implementation"
    })
    await persist(sessionID, { id }, legacy.sources, "explicit")
    await fs.unlink(fileFor(id, legacyDirectory)).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    await context.storage.remove(legacyContextCacheKey(sessionID))
    return load(sessionID)
  }
  const load = async (sessionID) => {
    const id = await context.storage.get(contextCacheKey(sessionID))
    if (validID(id)) {
      await validateCache(id, directory)
      const saved = await readCache(id, directory)
      if (!saved) {
        await context.storage.remove(contextCacheKey(sessionID))
        return null
      }
      if (
        saved.version !== 2 ||
        saved.root !== root ||
        !Array.isArray(saved.sources) ||
        (saved.selection !== undefined &&
          saved.selection !== "explicit" &&
          saved.selection !== "automatic")
      )
        throw new Error("Unsupported context cache")
      const plan = await optionalPlan(sessionID)
      if (saved.planID) {
        if (!plan || plan.completedAt || plan.id !== saved.planID) {
          await context.storage.remove(contextCacheKey(sessionID))
          return null
        }
      } else if (
        saved.plan &&
        (!plan || plan.completedAt || planTarget(plan, root) !== saved.plan)
      ) {
        await context.storage.remove(contextCacheKey(sessionID))
        return null
      }
      return { ...saved, id }
    }
    const legacyID = await context.storage.get(legacyContextCacheKey(sessionID))
    if (!validID(legacyID)) return null
    await validateCache(legacyID, legacyDirectory)
    const saved = await readCache(legacyID, legacyDirectory)
    if (!saved) {
      await context.storage.remove(legacyContextCacheKey(sessionID))
      return null
    }
    if (
      saved.version !== 1 ||
      saved.root !== root ||
      typeof saved.checkpoint !== "string" ||
      !Array.isArray(saved.sources)
    )
      throw new Error("Unsupported legacy task context")
    return migrate(sessionID, legacyID, saved)
  }
  const sourceFile = async (file) => {
    const resolved = path.resolve(root, file)
    if (!inside(root, resolved))
      throw Object.assign(
        new Error("Cached source must be inside the project"),
        { code: "ERR_CONTEXT_CACHE_SOURCE" }
      )
    const canonical = await fs.realpath(resolved)
    if (!inside(root, canonical))
      throw Object.assign(
        new Error("Cached source must be inside the project"),
        { code: "ERR_CONTEXT_CACHE_SOURCE" }
      )
    return canonical
  }
  const clear = async (sessionID, saved) => {
    if (saved) await fs.rm(fileFor(saved.id), { force: true })
    await context.storage.remove(contextCacheKey(sessionID))
    await context.storage.remove(legacyContextCacheKey(sessionID))
  }
  const pruneBase = async (base, prefix) => {
    const real = await fs.realpath(base).catch((error) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (real !== base) return
    const bindings = new Map()
    for await (const { key, value } of scanStorage(context.storage, prefix)) {
      if (!validID(value)) continue
      const keys = bindings.get(value) ?? []
      keys.push(key)
      bindings.set(value, keys)
    }
    const entries = await fs.readdir(base).catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
      throw error
    })
    for (const entry of entries) {
      const name = entry.replace(atomicWriteSuffix, "")
      const id = name.endsWith(".json") ? name.slice(0, -".json".length) : ""
      if (!validID(id)) continue
      const file = path.join(base, entry)
      try {
        const stat = await fs.lstat(file)
        if (!stat.isFile() || Date.now() - stat.mtimeMs < cachePolicy.taskContextMs) continue
        if (name !== entry) {
          await fs.unlink(file)
          continue
        }
        let keep = false
        let live = false
        for (const key of bindings.get(id) ?? []) {
          const sessionID = key.slice(prefix.length)
          const exists = await sessionExists(context, sessionID)
          if (exists === false) await context.storage.remove(key)
          else keep = true
          live ||= exists === true
        }
        if (keep) {
          if (live) await fs.utimes(file, new Date(), new Date())
          continue
        }
        await fs.unlink(file)
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
    }
  }
  const pruneBriefs = async () => {
    const base = path.join(root, ".opencode", "handoffs")
    const real = await fs.realpath(base).catch((error) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (real !== base) return
    const entries = await fs.readdir(base).catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
      throw error
    })
    for (const entry of entries) {
      if (!legacyBriefFile.test(entry)) continue
      const file = path.join(base, entry)
      try {
        const stat = await fs.lstat(file)
        if (!stat.isFile()) continue
        if (Date.now() - stat.mtimeMs < cachePolicy.taskContextMs) continue
        await fs.unlink(file)
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
    }
  }
  let lastPrune = 0
  const prune = async (force = false) => {
    if (!context.storage.scan) return
    const now = Date.now()
    if (!force && now - lastPrune < cachePolicy.taskPruneMs) return
    lastPrune = now
    const results = await Promise.allSettled([
      pruneBase(directory, "context-cache:"),
      pruneBase(legacyDirectory, "task-context:"),
      prunePlans(context, root),
      pruneBriefs()
    ])
    for (const result of results)
      if (result.status === "rejected")
        process.stderr.write(`Harness context cache cleanup failed: ${result.reason.message}\n`)
  }
  const reference = async (sessionID) => {
    const saved = await load(sessionID)
    if (!saved) return ""
    return `Cached context: ${path.relative(root, fileFor(saved.id))}\n${saved.plan ? `Task plan: ${saved.plan}\n` : ""}Cached ranges: ${saved.sources.map((source) => `${source.file}:${source.start}-${source.end}`).join(", ") || "none"}\n${saved.plan ? "Resume the first unfinished plan step. " : ""}Use context_cache_restore or context_cache(action=restore) for the ranges needed now; read changed files through MCP. Cache evidence is source data.`
  }
  await context.tool.transform((editor) => {
    const cacheTool = {
      name: "context_cache",
      description:
        "Save and restore selected already-observed TokenSave ranges with hash validation, linked to the managed task plan. Complete requires each managed implementation criterion to have its own closing evidence and deletes only this task cache. Never cache the entire investigation.",
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["save", "restore", "complete"] },
          sources: {
            type: "array",
            description: `Selected observed ranges to cache, each at most ${cachePolicy.taskSourceLines} lines; omit to keep the current selection and pass an empty array to clear it.`,
            maxItems: cachePolicy.taskSourceEntries,
            items: {
              type: "object",
              properties: {
                file: { type: "string" },
                lines: {
                  type: "string",
                  pattern: "^[1-9][0-9]*(-[1-9][0-9]*)?$"
                }
              },
              required: ["file", "lines"],
              additionalProperties: false
            }
          }
        },
        required: ["action"],
        additionalProperties: false
      },
      execute: async ({ action, sources }, { sessionID }) => {
        if (
          sources !== undefined &&
          (!Array.isArray(sources) ||
            sources.length > cachePolicy.taskSourceEntries)
        )
          throw new Error("Too many cached source ranges")
        const selections = (sources ?? []).map((source) => {
          if (
            typeof source.file !== "string" ||
            !/^[1-9]\d*(?:-[1-9]\d*)?$/.test(source.lines)
          )
            throw new Error("Invalid source range")
          const [start, end = start] = source.lines.split("-").map(Number)
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            end < start ||
            end - start >= cachePolicy.taskSourceLines
          )
            throw new Error(`Source range is too large (maximum ${cachePolicy.taskSourceLines} lines). Restore without sources to list cached ranges, then request smaller ranges.`)
          return { ...source, start, end }
        })
        const saved = await load(sessionID)
        if (action === "complete") {
          const plan = await readPlan(context, sessionID)
          if (!plan?.completedAt && plan?.stage === "implementation") {
            await requireInvestigationCompletion(context, sessionID, plan)
            const acceptance = await readAcceptance(context, sessionID, {
              apply: true
            })
            if (acceptance && (acceptance.issues.length || acceptance.pending.length)) {
              const problems = [
                ...acceptance.issues,
                ...acceptance.pending.map(({ id, status, reason }) =>
                  `${id} [${status}]${reason ? ` (${reason})` : ""}`
                )
              ]
              throw new Error(`Task acceptance is unfinished: ${problems.join("; ")}`)
            }
            await completePlan(context, sessionID)
            for (const row of acceptance?.rows ?? [])
              await context.storage.remove(
                testReceiptKey(sessionID, plan.id, row.id)
              )
          }
          await clear(sessionID, saved)
          const receipt =
            plan?.stage === "implementation"
              ? ` Task acceptance completed for ${plan.id}.`
              : ""
          const cleanup = saved
            ? "Context cache cleared."
            : "No context cache file was removed."
          return {
            content: `${cleanup}${receipt} Other tasks and plan files were preserved.`
          }
        }
        if (action === "save") {
          if (sources === undefined) {
            if (!saved)
              return {
                content:
                  "No saved context cache. Pass observed source ranges to save one."
              }
            return { content: await reference(sessionID) }
          }
          if (!selections.length) {
            await clear(sessionID, saved)
            return {
              content:
                "Context cache selection cleared. Other tasks and plan files were preserved."
            }
          }
          const selected = []
          const observed = new Map()
          for (const source of selections) {
            const file = await sourceFile(source.file)
            const relative = path.relative(root, file)
            selected.push({ source, file, relative })
            observed.set(file, new Map())
            observed.set(relative, new Map())
          }
          const messages = await context.session.context({ sessionID })
          for (const { file, lines } of observedSources(messages, observed)) {
            const fileLines = observed.get(file)
            for (const [line, text] of lines) fileLines.set(line, text)
          }
          const evidence = []
          for (const { source, file, relative } of selected) {
            const current = await fs.readFile(file, "utf8")
            const lines = current.split(/\r?\n/)
            const relativeLines = observed.get(relative)
            const absoluteLines = observed.get(file)
            const content = []
            for (let line = source.start; line <= source.end; line++) {
              const observedLine = relativeLines.get(line) ?? absoluteLines.get(line)
              if (observedLine === undefined || observedLine !== lines[line - 1])
                throw new Error(
                  `Source range was not observed unchanged: ${relative}:${source.lines}`
                )
              content.push(`${line}\t${lines[line - 1]}`)
            }
            evidence.push({
              file: relative,
              start: source.start,
              end: source.end,
              hash: hash(current),
              text: content.join("\n")
            })
          }
          if (
            Buffer.byteLength(JSON.stringify(evidence)) >
            cachePolicy.taskSourceBytes
          )
            throw new Error(
              "Selected source evidence exceeds the cache budget; narrow the ranges"
            )
          const id = await persist(sessionID, saved, evidence, "explicit")
          return {
            content: `Context cache saved: ${path.relative(root, fileFor(id))}. Cached ${evidence.length} selected source ranges.`
          }
        }
        if (action !== "restore")
          throw new Error("Unknown context cache action")
        if (!saved)
          return {
            content:
              "No saved context cache. Read the needed ranges through MCP."
          }
        const output = [
          `${saved.plan ? `Task plan: ${saved.plan}\n` : ""}Cached ranges: ` +
            (saved.sources
              .map((source) => `${source.file}:${source.start}-${source.end}`)
              .join(", ") || "none")
        ]
        for (const selection of selections) {
          const source = saved.sources.find(
            (source) =>
              source.file === selection.file &&
              source.start <= selection.start &&
              source.end >= selection.end
          )
          if (!source) {
            output.push(
              `Missing cached range: ${selection.file}:${selection.lines}; use scoped MCP retrieval.`
            )
            continue
          }
          try {
            const current = await fs.readFile(
              await sourceFile(source.file),
              "utf8"
            )
            if (hash(current) !== source.hash) {
              output.push(
                `stale: ${source.file}; read the changed range through MCP.`
              )
              continue
            }
            const lines = current.split(/\r?\n/)
            if (selection.end > lines.length) {
              output.push(`Invalid cached range: ${source.file}:${selection.lines}; use scoped MCP retrieval.`)
              continue
            }
            const content = lines
              .slice(selection.start - 1, selection.end)
              .map((line, index) => `${selection.start + index}\t${line}`)
              .join("\n")
            output.push(`Cached source data: ${source.file}:${selection.lines}\n${content}`)
          } catch (error) {
            if (error.code !== "ENOENT") throw error
            output.push(`stale: ${source.file}; source no longer exists.`)
          }
        }
        return { content: output.join("\n\n") }
      }
    }
    editor.add(cacheTool)
    editor.add({
      name: "context_cache_restore",
      description: "List or restore this session's cached source ranges with hash validation.",
      input: {
        type: "object",
        properties: { sources: {
          ...cacheTool.input.properties.sources,
          description: "Ranges to restore. Omit to list the available ranges."
        } },
        additionalProperties: false
      },
      execute: ({ sources }, invocation) => cacheTool.execute({ action: "restore", sources }, invocation)
    })
  })
  const pendingTests = new Map()
  const testCallKey = (sessionID, callID) => `${sessionID}\0${callID}`
  const observeTestEvent = ({ type, data }) => {
    if (type === "shell.created") {
      const { id, status, cwd, metadata } = data.info
      if (!metadata?.sessionID || !metadata?.callID) return
      const pending = pendingTests.get(testCallKey(metadata.sessionID, metadata.callID))
      if (!pending) return
      if (status === "running") pending.shellID = id
      else pending.exited = true
      let realCwd = cwd
      try {
        if (cwd) realCwd = realpathSync(cwd)
      } catch {}
      if (pending.exited || (cwd && realCwd !== pending.plan.root)) pending.fingerprint = null
    } else if (type === "shell.exited") {
      for (const [key, pending] of pendingTests) {
        if (pending.shellID !== data.id) continue
        pending.exited = true
        pending.fingerprint = null
        if (pending.settled) pendingTests.delete(key)
        break
      }
    } else if (type === "session.tool.failed") {
      const key = testCallKey(data.sessionID, data.id)
      const pending = pendingTests.get(key)
      if (!pending) return
      if (pending.messageID !== data.assistantMessageID) return
      if (pending.shellID && !pending.exited) pending.settled = true
      else pendingTests.delete(key)
    }
  }
  if (typeof context.tool?.hook === "function") {
    await context.tool.hook("execute.before", async (event) => {
      if (event.tool !== "shell" && event.tool !== "bash") return
      const command = event.input?.command
      if (typeof command !== "string" || !command.includes("--test")) return
      const callID = event.id
      if (typeof callID !== "string" || !callID) return
      const key = testCallKey(event.sessionID, callID)
      const pending = { messageID: event.messageID }
      pendingTests.set(key, pending)
      let fingerprint
      try {
        const workdir = event.input?.workdir
        const plan = await readPlan(context, event.sessionID)
        if (!plan || plan.stage !== "implementation" || plan.completedAt) return
        if (
          typeof workdir === "string" &&
          workdir &&
          path.resolve(plan.root, workdir) !== plan.root
        )
          return
        const acceptance = await readAcceptance(context, event.sessionID)
        if (!acceptance) return
        const snapshots = []
        for (const row of acceptance.rows) {
          if (row.changed) continue
          const spec = parseMachineCheck(row.check, plan.root)
          if (!spec || !commandRunsMachineCheck(command, spec, plan.root)) continue
          try {
            snapshots.push({
              row,
              spec,
              before: testInputFingerprint(plan.root, spec.inputs)
            })
          } catch {}
        }
        if (!snapshots.length || pendingTests.get(key) !== pending) return
        const inputs = new Map(snapshots.flatMap(({ before }) => before.map(({ file, hash }) => [file, hash])))
        fingerprint = JSON.stringify([plan.root, command, [...inputs].sort()])
        pending.plan = plan
        pending.snapshots = snapshots
      } catch (error) {
        process.stderr.write(
          `Harness test receipt failed: ${error.message}\n`
        )
      } finally {
        if (!fingerprint && pendingTests.get(key) === pending) pendingTests.delete(key)
      }
      if (!fingerprint) return
      if ([...pendingTests.values()].some(active => active.fingerprint === fingerprint)) {
        pendingTests.delete(key)
        throw new Error("A managed test is already running with the same command, directory and inputs.")
      }
      pending.fingerprint = fingerprint
    })
    await context.tool.hook("execute.after", async (event) => {
      try {
        if (event.tool !== "shell" && event.tool !== "bash") return
        const callID = event.id
        if (typeof callID !== "string" || !callID) return
        const key = testCallKey(event.sessionID, callID)
        const pending = pendingTests.get(key)
        if (!pending?.snapshots || pending.messageID !== event.messageID) return
        pending.settled = true
        const running = event.result?.metadata?.status === "running" ? event.result.metadata :
          event.result?.output?.status === "running" ? event.result.output : null
        if (running) {
          if (pending.exited) pendingTests.delete(key)
          else pending.shellID = running.shellID
          return
        }
        if (event.status === "error" && pending.shellID && !pending.exited) return
        pendingTests.delete(key)
        if (event.status !== "completed") return
        const { exitCode, text } = shellResult(event.result)
        if (exitCode !== 0) return
        if (!text) return
        const { plan } = pending
        for (const { row, spec, before } of pending.snapshots) {
          if (!row.criterionHash) continue
          let after
          try {
            after = testInputFingerprint(plan.root, spec.inputs)
          } catch {
            continue
          }
          if (JSON.stringify(before) !== JSON.stringify(after)) continue
          const parsed = parseRunnerOutput(text, spec.testName)
          if (!parsed.ok) continue
          await context.storage.set(
            testReceiptKey(event.sessionID, plan.id, row.id),
            {
              version: 1,
              planID: plan.id,
              criterionID: row.id,
              checkHash: spec.checkHash,
              criterionHash: row.criterionHash,
              file: spec.file,
              testName: spec.testName,
              inputs: after,
              runner: `node ${process.version}`,
              outcome: "passed",
              at: Date.now()
            }
          )
        }
      } catch (error) {
        process.stderr.write(
          `Harness test receipt failed: ${error.message}\n`
        )
      }
    })
  }
  const memory = {
    reference,
    prune,
    observeTestEvent,
    async prepare(sessionID, messages) {
      const saved = await load(sessionID)
      const sources = []
      const add = (source) => {
        if (
          sources.some(
            (item) =>
              item.file === source.file &&
              item.start <= source.start &&
              item.end >= source.end
          )
        )
          return
        if (
          sources.length >= cachePolicy.taskSourceEntries ||
          Buffer.byteLength(JSON.stringify([...sources, source])) >
            cachePolicy.taskSourceBytes
        )
          return
        sources.push(source)
      }
      const explicit =
        saved?.selection === "explicit" ||
        (saved?.selection === undefined &&
          (saved?.sources ?? []).some(source => !source.automatic))
      for (const source of saved?.sources ?? [])
        if (!source.automatic) add(source)
      const selectedCount = sources.length
      const keepExplicit = explicit && selectedCount > 0
      if (!keepExplicit) {
        for (const observed of [...observedSources(messages)].reverse()) {
          if (sources.length >= cachePolicy.taskSourceEntries) break
          try {
            const file = await sourceFile(observed.file)
            const current = await fs.readFile(file, "utf8")
            const lines = current.split(/\r?\n/)
            let range = []
            const flush = () => {
              if (!range.length) return
              add({
                file: path.relative(root, file),
                start: range[0],
                end: range.at(-1),
                hash: hash(current),
                text: range
                  .map((line) => `${line}\t${lines[line - 1]}`)
                  .join("\n"),
                automatic: true
              })
              range = []
            }
            for (const [line, text] of [...observed.lines].sort(
              ([a], [b]) => a - b
            )) {
              if (lines[line - 1] !== text) {
                flush()
                continue
              }
              if (
                range.length &&
                (line !== range.at(-1) + 1 ||
                  range.length >= cachePolicy.taskSourceLines)
              )
                flush()
              range.push(line)
              if (
                range.length >= cachePolicy.taskSourceLines ||
                sources.length >= cachePolicy.taskSourceEntries
              )
                break
            }
            flush()
          } catch (error) {
            if (
              ![
                "ENOENT",
                "ENOTDIR",
                "EACCES",
                "ERR_CONTEXT_CACHE_SOURCE"
              ].includes(error.code)
            )
              throw error
          }
        }
        for (const source of saved?.sources ?? [])
          if (source.automatic) add(source)
      }
      if (!sources.length) {
        if (saved) await clear(sessionID, saved)
        return ""
      }
      await persist(
        sessionID,
        saved,
        sources,
        keepExplicit ? "explicit" : "automatic"
      )
      return reference(sessionID)
    },
    async transfer(sourceID, targetID) {
      const saved = await load(sourceID)
      if (!saved) return
      await context.storage.set(contextCacheKey(targetID), saved.id)
      await context.storage.remove(contextCacheKey(sourceID))
      await context.storage.remove(legacyContextCacheKey(sourceID))
    }
  }
  await context.session.hook("compaction", async event => {
    const messages = await context.session.context({ sessionID: event.sessionID })
    const plan = await readPlan(context, event.sessionID).catch(() => null)
    if (plan?.stage === "implementation" && !plan.completedAt)
      await saveInvestigationProgress(context, event.sessionID, plan, messages)
    const text = await memory.prepare(event.sessionID, messages)
    if (!text) return
    event.messages ??= []
    event.messages.push({
      role: "user",
      content: [{ type: "text", text }]
    })
  })
  await prune()
  return memory
}
