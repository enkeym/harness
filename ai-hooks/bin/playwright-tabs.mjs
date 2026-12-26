import fs from "node:fs"
import path from "node:path"
import { atomicJson, contextOutputDir, hash } from "./context-state.mjs"

const tabPattern = /^ses_[a-zA-Z0-9_-]{1,128}:[a-zA-Z0-9_-]{1,64}$/
const bindingFile = id => path.join(contextOutputDir(), "../playwright-tabs", `${hash(id)}.json`)
const result = text => ({ content: [{ type: "text", text }] })
const missing = id => result(`${id}: no binding. Use new with this tabId and an HTTP(S) URL.`)

export function prepareTab(message) {
  const { name, arguments: input } = message.params
  const { tabId, action, url } = input
  if (tabId === undefined) return
  if (typeof tabId !== "string" || !tabPattern.test(tabId))
    throw new Error("Use tabId sessionID + ':main' or a separate named slot.")
  if (name !== "browser_tabs") return
  if (input.index !== undefined) throw new Error("Use tabId without index.")
  if (action === "new") {
    if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol))
      throw new Error("Managed tabs require an HTTP(S) URL.")
  }
  if (action === "list" && !fs.existsSync(bindingFile(tabId))) return missing(tabId)
}

function targetId(tab) {
  const page = tab.page
  const id = page._connection.toImpl(page).delegate._targetId
  if (!id || typeof id !== "string") throw new Error("Cannot identify Chromium target.")
  return id
}

function readBinding(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (error) {
    if (error.code === "ENOENT") return
    throw error
  }
}

async function openTab(context, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, '{"pending":true}', { flag: "wx", mode: 0o600 })
  const tab = await context.newTab()
  atomicJson(file, { targetId: targetId(tab) })
  return tab
}

export function installTabRouting(BrowserBackend) {
  const original = BrowserBackend.prototype.callTool
  const queues = new Map()
  BrowserBackend.prototype.callTool = function(name, args, signal) {
    const { tabId, ...input } = args
    if (tabId === undefined) return original.call(this, name, args, signal)
    const previous = queues.get(tabId) ?? Promise.resolve()
    const run = previous.then(async () => {
      signal?.throwIfAborted()
      const context = this._context
      await context.ensureBrowserContext()
      const file = bindingFile(tabId)
      const binding = readBinding(file)
      const action = name === "browser_tabs" ? input.action : undefined
      let tab
      if (binding) {
        tab = context.tabs().find(item => targetId(item) === binding.targetId)
        if (!tab)
          throw new Error(`${tabId}: target unavailable or creation uncertain. Restore the original Chrome group and check this ID. Do not retry with a new ID.`)
      } else {
        if (action === "list") return missing(tabId)
        if (action !== "new") throw new Error(`${tabId}: missing tab. Use new with this ID.`)
        signal?.throwIfAborted()
        tab = await openTab(context, file)
        name = "browser_navigate"
        input.action = undefined
      }
      signal?.throwIfAborted()
      if (action === "close" || name === "browser_close") {
        await tab.page.close()
        fs.unlinkSync(file)
        return result(`${tabId}: closed`)
      }
      if (name === "browser_tabs") {
        if (action === "list") return result(`${tabId}: ${tab.page.url()}`)
        if (action === "select") await tab.page.bringToFront()
        else if (action !== "new") throw new Error("Invalid tab action.")
        name = "browser_snapshot"
        delete input.url
        delete input.action
      }
      const scoped = Object.create(context)
      scoped._currentTab = tab
      scoped._tabs = [tab]
      scoped.ensureTab = async () => {
        if (tab.crashed || tab.page.isClosed()) throw new Error(`${tabId}: unavailable`)
        await tab.waitForInitialized()
        return tab
      }
      const backend = Object.create(this)
      backend._context = scoped
      const response = await original.call(backend, name, input, signal)
      response.content.unshift({ type: "text", text: `${tabId}: ${tab.page.url()}` })
      return response
    })
    const done = run.catch(() => {}).finally(() => {
      if (queues.get(tabId) === done) queues.delete(tabId)
    })
    queues.set(tabId, done)
    return run
  }
}
