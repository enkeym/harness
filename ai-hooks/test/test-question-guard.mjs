import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { registerTasker } from "../../opencode/tasker.mjs"
import { lastTurn, pendingQuestion, registerQuestionGuard } from "../../opencode/question-guard.mjs"

const user = (id, text) => ({ id, type: "user", text })
const say = (...texts) => ({ type: "assistant", content: texts.map((text) => ({ type: "text", text })) })
const tool = (name) => ({ type: "assistant", content: [{ type: "tool", id: `t-${name}`, name, state: { status: "completed" } }] })

function turn(text) {
  return [user("msg_1", "x"), say(text)]
}

function fixture(messages) {
  const notices = []
  const context = {
    session: {
      context: async () => messages,
      synthetic: async ({ sessionID, text }) => notices.push({ sessionID, text })
    }
  }
  return { context, notices }
}

test("a reply ending with a question is reported", () => {
  for (const text of [
    "Починил.\n\nКоммитить сейчас?",
    "Итог.\n\n**Какой вариант берём?**",
    "Итог:\n\n- хук поправлен\n- пушить?",
    "Причина в авторизации.\n\nКакой метод показывает `/status`? По нему можно сузить причину."
  ])
    assert.ok(pendingQuestion(text), text)
})

test("an open question stated without a question mark is reported", () => {
  for (const text of [
    "Проверки прошли.\n\nОткрытыми остаются три вопроса из ревью.\n\nКоммит делайте через `/commit`.",
    "Вопрос открыт: таймер или проверка в фильтре.\n\nПосле ответа доделаю.",
    "Разобрался.\n\nВарианты:\n\n1) блокировать\n2) подсказка",
    "Тест падает из-за кэша.\n\nМожно сбрасывать кэш или убрать его совсем.",
    "Как скажете „ок“ по каждой, прогоню ревью и закоммичу.",
    "Жду вашего «ок».",
    "Напишите, когда проверите.",
    "Дайте знать, если нужен другой текст.",
    "Подтвердите, и я запушу.",
    "Если согласны — сделаю так же в остальных хуках.",
    "Могу также покрыть тестами адаптер, если хотите.",
    "Если нужно — могу разнести на два коммита.",
    "Let me know if the wording works.",
    "Should I push it now.",
    "Want me to add the adapter test as well."
  ])
    assert.ok(pendingQuestion(text), text)
})

test("reports, code, quotes and headings are not questions", () => {
  for (const text of [
    "Готово.",
    "Сделано:\n\n- хук\n- тест",
    "Почему падало? Кэш не сбрасывался.\n\nПочинил.",
    "Условие x ? y : z осталось.",
    "Регэксп готов:\n\n```js\nconst re = /a?/;\n```",
    "Добавил `a?.b ?? c?`",
    "Пользователь спросил:\n\n> а тесты зелёные?",
    "Вы спросили: «Почему падает тест?» Причина — кэш.",
    "Поле стало необязательным: `foo?: string`",
    "Деплой тут: https://x/y?z=1",
    "## Что сломалось?\nКэш не сбрасывался.\n\n## Итог\nПочинил, тесты зелёные.",
    "Текст ошибки обновлён.\n\nЕсли бэкенд ответит иначе, поправим текст.",
    "Установка идёт; если появится запрос UAC — подтвердите его.",
    "Открытых вопросов нет.",
    "Открытый вопрос из плана закрылся: файл читается.",
    "Остался вопрос к Dockerfile: он не менялся.",
    "Открытый вопрос: кэш.\n\nРазобрался: кэш не сбрасывался.\n\nПочинил.",
    "Можно было сбрасывать кэш или убрать его, убрал.",
    "Хук теперь ловит «Дайте знать» и «Жду вашего ок»."
  ])
    assert.equal(pendingQuestion(text), null, text)
})

test("the last turn stops at the last user message", () => {
  const { human, text, menu, tools } = lastTurn([
    user("msg_1", "a"),
    say("Старый вопрос?"),
    user("msg_2", "b"),
    say("Готово."),
    tool("read")
  ])
  assert.equal(human, "msg_2")
  assert.equal(text, "Готово.")
  assert.equal(menu, false)
  assert.equal(tools, true)
})

test("a menu from the previous user turn does not resolve the current question", () => {
  const turn = lastTurn([
    user("first", "x"),
    tool("question"),
    user("second", "y"),
    say("Какую схему сохранить?")
  ])

  assert.equal(turn.human, "second")
  assert.equal(turn.menu, false)
  assert.equal(turn.text, "Какую схему сохранить?")
})

test("a text question remains pending without restarting the model", async () => {
  const { context, notices } = fixture(turn("Починил.\n\nКоммитить сейчас?"))
  const guard = await registerQuestionGuard(context)

  assert.equal(await guard.check("ses_1", { parentID: undefined }), "Коммитить сейчас?")
  assert.equal(notices.length, 0)
})

test("repeated settlement preserves a pending question without model work", async () => {
  const messages = turn("Починил.\n\nКоммитить сейчас?")
  const { context, notices } = fixture(messages)
  const guard = await registerQuestionGuard(context)

  assert.ok(await guard.check("ses_1"))
  messages.push(say("Всё ещё жду ответа — коммитить?"))
  assert.equal(await guard.check("ses_1"), "Всё ещё жду ответа — коммитить?")

  assert.equal(notices.length, 0)
})

test("a new user turn is guarded again", async () => {
  const messages = turn("Починил.\n\nКоммитить сейчас?")
  const { context, notices } = fixture(messages)
  const guard = await registerQuestionGuard(context)

  assert.ok(await guard.check("ses_1"))
  messages.push(user("msg_2", "коммить"), say("Закоммитил.\n\nПушить?"))
  assert.ok(await guard.check("ses_1"))

  assert.equal(notices.length, 0)
})

test("a turn that asked through the menu is not reported", async () => {
  const { context, notices } = fixture([
    user("msg_1", "x"),
    tool("question"),
    say("Беру первый. Всё верно?")
  ])
  const guard = await registerQuestionGuard(context)

  assert.equal(await guard.check("ses_1"), null)
  assert.equal(notices.length, 0)
})

test("a child session is not reported", async () => {
  const { context, notices } = fixture(turn("Сделал.\n\nПродолжать?"))
  const guard = await registerQuestionGuard(context)

  assert.equal(await guard.check("ses_1", { id: "ses_1", parentID: "ses_parent" }), null)
  assert.equal(notices.length, 0)
})

test("a one-line greeting on the first turn is not reported", async () => {
  for (const reply of [say("Привет! Чем могу помочь в web_groza?"), say("Привет!", "Чем могу помочь?")]) {
    const { context, notices } = fixture([user("msg_1", "x"), reply])
    const guard = await registerQuestionGuard(context)
    assert.equal(await guard.check("ses_1"), null)
    assert.equal(notices.length, 0)
  }
})

test("a one-line question after a tool in the first turn is reported", async () => {
  const { context, notices } = fixture([
    user("msg_1", "x"),
    tool("shell"),
    say("Ветка чистая. Что делаем?")
  ])
  const guard = await registerQuestionGuard(context)

  assert.ok(await guard.check("ses_1"))
  assert.equal(notices.length, 0)
})

test("Tasker records explicit blockers without inferring one from final text", async t => {
  const messages = turn("Все проверки прошли.\n\nНужен ещё отчёт?")
  const { scope, tools, context, tasker } = await taskerWorkspace(t, "publish", context => {
    context.session.context = async () => messages
  })

  assert.equal(tasker?.onQuestion, undefined)
  const guard = await registerQuestionGuard(context)
  assert.equal(await guard.check("ses_auto"), "Нужен ещё отчёт?")
  assert.equal(fs.existsSync(scope.blockFile), false)
  await tools.get("tasker_block").execute({ reason: "Не задан контракт выгрузки" }, { sessionID: "ses_auto" })
  assert.equal(JSON.parse(fs.readFileSync(scope.blockFile, "utf8")).reason, "Не задан контракт выгрузки")
})

async function taskerWorkspace(t, phase = "build", configure = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-hooks-"))
  const directory = path.join(root, "workers", "one", phase)
  const file = path.join(directory, "scope.json")
  const restore = { ...process.env }
  const workerEnv = {
    HARNESS_TASKER_SCOPE: file,
    HARNESS_TASKER_ISOLATED_ENV: "1",
    GANTUS_TASK_KEY_PREFIX: "STR"
  }
  let lock
  let exited
  t.after(async () => {
    if (lock) {
      lock.stdin.end()
      await exited
    }
    for (const key of Object.keys(workerEnv)) {
      if (restore[key] === undefined) delete process.env[key]
      else process.env[key] = restore[key]
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  fs.mkdirSync(directory, { recursive: true })
  const remote = path.join(root, "origin.git")
  execFileSync("git", ["init", "-q", "-b", "fixture", root])
  execFileSync("git", ["-C", root, "remote", "add", "origin", remote])
  const scope = {
    version: 1, phase, root, remote, branch: "fixture", cycle: 1,
    key: "STR-1", taskKeyPrefix: "STR",
    blockFile: path.join(directory, "blocked.json"),
    sessionFile: path.join(directory, "session.json"),
    readyFile: path.join(directory, "ready.json")
  }
  fs.writeFileSync(file, JSON.stringify(scope), { mode: 0o600 })
  Object.assign(process.env, workerEnv)
  lock = spawn("flock", [path.join(root, "service.lock"), "flock", path.join(directory, "execution.lock"),
    process.execPath, "-e", "console.log('locked'); process.stdin.resume()"])
  exited = once(lock, "exit")
  assert.equal(String((await once(lock.stdout, "data"))[0]).trim(), "locked")
  const sessions = new Map()
  const hooks = new Map()
  const toolHooks = new Map()
  const tools = new Map()
  const notices = []
  const context = {
    location: { directory: root },
    session: {
      context: async () => [],
      synthetic: async ({ sessionID, text }) => notices.push({ sessionID, text }),
      hook: async (name, handler) => { hooks.set(name, handler) },
      get: async ({ sessionID }) => sessions.get(sessionID) ?? { id: sessionID, location: { directory: root } }
    },
    tool: {
      transform: async transform => transform({ add: item => tools.set(item.name, item) }),
      hook: async (name, handler) => { toolHooks.set(name, handler) }
    }
  }
  configure(context)
  const tasker = await registerTasker(context)
  return { root, directory, file, scope, context, hooks, toolHooks, tools, sessions, notices, tasker }
}

test("Tasker hides the question menu and converts a coordinator question into a blocker", async t => {
  const { scope, hooks, toolHooks, sessions } = await taskerWorkspace(t)
  sessions.set("ses_coord", { id: "ses_coord", location: { directory: scope.root } })
  const event = { sessionID: "ses_coord", tools: { question: {}, bash: {} }, system: [] }
  await hooks.get("context")(event)

  assert.equal("question" in event.tools, false)
  assert.ok("bash" in event.tools)
  assert.match(event.system.map(part => part.text).join("\n"), /Tasker scope: STR-1/)
  await assert.rejects(
    () => toolHooks.get("execute.before")({ tool: "question", sessionID: "ses_coord" }),
    /Tasker is non-interactive/
  )
  assert.deepEqual(JSON.parse(fs.readFileSync(scope.sessionFile, "utf8")),
    { sessionID: "ses_coord", cycle: 1, root: scope.root })
  const blocked = JSON.parse(fs.readFileSync(scope.blockFile, "utf8"))
  assert.equal(blocked.reason, "Interactive question requested; inspect the session")
  assert.equal(blocked.sessionID, "ses_coord")
  assert.equal(blocked.cycle, 1)
  assert.equal(fs.existsSync(scope.readyFile), false)
})

test("Tasker preserves the first blocker and refuses readiness", async t => {
  const { scope, tools, toolHooks } = await taskerWorkspace(t)
  const blockTool = tools.get("tasker_block")
  const readyTool = tools.get("tasker_ready")
  assert.ok(blockTool)
  assert.ok(readyTool)

  await blockTool.execute({ reason: "Не задан контракт выгрузки" }, { sessionID: "ses_coord" })
  const first = JSON.parse(fs.readFileSync(scope.blockFile, "utf8"))
  await assert.rejects(
    () => toolHooks.get("execute.before")({ tool: "question", sessionID: "ses_coord" }),
    /Tasker is non-interactive/
  )
  await blockTool.execute({ reason: "Вторая причина" }, { sessionID: "ses_coord" })
  assert.deepEqual(JSON.parse(fs.readFileSync(scope.blockFile, "utf8")), first)
  await assert.rejects(
    () => readyTool.execute({}, { sessionID: "ses_coord" }),
    /unresolved blocker/
  )
  assert.equal(fs.existsSync(scope.readyFile), false)
})

test("Tasker rejects child question and blocker without overwriting parent state", async t => {
  const { scope, hooks, toolHooks, tools, sessions } = await taskerWorkspace(t)
  sessions.set("ses_parent", { id: "ses_parent", location: { directory: scope.root } })
  sessions.set("ses_child", { id: "ses_child", parentID: "ses_parent", location: { directory: scope.root } })
  await tools.get("tasker_block").execute({ reason: "Причина координатора" }, { sessionID: "ses_parent" })
  const blockedBefore = fs.readFileSync(scope.blockFile, "utf8")
  const sessionBefore = fs.readFileSync(scope.sessionFile, "utf8")

  const childEvent = { sessionID: "ses_child", tools: { question: {}, bash: {} }, system: [] }
  await hooks.get("context")(childEvent)
  assert.equal("question" in childEvent.tools, false)
  assert.deepEqual(childEvent.system, [])
  await assert.rejects(
    () => toolHooks.get("execute.before")({ tool: "question", sessionID: "ses_child" }),
    /Tasker is non-interactive/
  )
  await assert.rejects(
    () => tools.get("tasker_block").execute({ reason: "Причина ребёнка" }, { sessionID: "ses_child" }),
    /Only the coordinator can block/
  )
  assert.equal(fs.readFileSync(scope.blockFile, "utf8"), blockedBefore)
  assert.equal(fs.readFileSync(scope.sessionFile, "utf8"), sessionBefore)
})

const repoRoot = path.resolve(import.meta.dirname, "../..")
const taskerModuleURL = pathToFileURL(path.join(repoRoot, "opencode", "tasker.mjs")).href

function sendModelResponse(response, action, args) {
  const delta = action
    ? {
        role: "assistant",
        tool_calls: [{
          index: 0, id: "call_1", type: "function",
          function: { name: action, arguments: JSON.stringify(args) }
        }]
      }
    : { role: "assistant", content: "END" }
  response.writeHead(200, { "Content-Type": "text/event-stream" })
  for (const [chunk, finish] of [[delta, null], [{}, action ? "tool_calls" : "stop"]]) {
    response.write(`data: ${JSON.stringify({
      id: "chatcmpl-fixture",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "fixture",
      choices: [{ index: 0, delta: chunk, finish_reason: finish }]
    })}\n\n`)
  }
  response.end("data: [DONE]\n\n")
}

function findExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue
    const candidate = path.join(directory, name)
    try {
      if (!fs.statSync(candidate).isFile()) continue
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {}
  }
  return null
}

async function openCodeCliFixture(t, { opencodePath, effect = "ask", handle }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-cli-"))
  let server
  t.after(async () => {
    if (server) {
      server.closeAllConnections?.()
      if (server.listening) await new Promise(resolve => server.close(resolve))
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  const directory = path.join(root, "workers", "one", "build")
  fs.mkdirSync(directory, { recursive: true })
  const scopeFile = path.join(directory, "scope.json")
  const scope = {
    version: 1, phase: "build", root,
    remote: path.join(root, "origin.git"), branch: "fixture", cycle: 1,
    key: "STR-1", taskKeyPrefix: "STR",
    blockFile: path.join(directory, "blocked.json"),
    sessionFile: path.join(directory, "session.json"),
    readyFile: path.join(directory, "ready.json")
  }
  fs.writeFileSync(scopeFile, JSON.stringify(scope), { mode: 0o600 })
  execFileSync("git", ["init", "-q", "-b", "fixture", root])
  execFileSync("git", ["-C", root, "remote", "add", "origin", scope.remote])

  const plugin = path.join(root, "plugin")
  fs.mkdirSync(plugin)
  fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify({
    name: "tasker-question-guard-fixture", version: "1.0.0", type: "module",
    exports: { "./server": "./plugin.mjs", ".": "./plugin.mjs" }
  }))
  fs.writeFileSync(path.join(plugin, "plugin.mjs"), [
    `import { registerTasker } from ${JSON.stringify(taskerModuleURL)}`,
    "export default { id: \"tasker-question-guard-fixture\", setup: async context => { await registerTasker(context) } }",
    ""
  ].join("\n"))

  const requests = []
  const serverErrors = []
  server = createServer((request, response) => {
    const fail = (status, code, message) => {
      serverErrors.push({ status, code, message, method: request.method, path: request.url })
      if (response.writableEnded || response.destroyed) return
      try {
        if (!response.headersSent) response.writeHead(status, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ error: { type: code, message } }))
      } catch {}
    }
    void (async () => {
      const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
      if (pathname !== "/v1/chat/completions") {
        request.resume()
        fail(404, "unexpected_path", `Unexpected path ${request.url}`)
        return
      }
      if (request.method !== "POST") {
        request.resume()
        fail(405, "unexpected_method", `Unexpected method ${request.method}`)
        return
      }
      let raw = ""
      for await (const chunk of request) raw += chunk
      let body
      try {
        body = JSON.parse(raw)
      } catch (error) {
        fail(400, "invalid_json", error.message)
        return
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        fail(400, "invalid_json", "JSON body must be an object")
        return
      }
      const requestMessages = body.messages ?? []
      const last = requestMessages.at(-1)
      const tools = (body.tools ?? []).map(item => item.function?.name ?? item.name)
      const entry = { path: request.url, role: last?.role, content: last?.content, tools, body }
      requests.push(entry)
      await handle({ response, entry, requests })
    })().catch(error => {
      fail(500, "handler_error", error instanceof Error ? error.stack ?? error.message : String(error))
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")

  const bin = path.join(root, "bin")
  fs.mkdirSync(bin)
  const launchLog = path.join(root, "launches.log")
  fs.writeFileSync(path.join(bin, "opencode"), [
    "#!/usr/bin/env node",
    "import { appendFileSync } from \"node:fs\"",
    "import { spawnSync } from \"node:child_process\"",
    "appendFileSync(process.env.TASKER_OPENCODE_LAUNCH_LOG, process.argv.slice(2).join(\" \") + \"\\n\")",
    "const result = spawnSync(process.env.TASKER_OPENCODE_REAL_BIN, process.argv.slice(2), { stdio: \"inherit\" })",
    "if (result.error) throw result.error",
    "process.exit(result.status ?? (result.signal ? 1 : 0))",
    ""
  ].join("\n"), { mode: 0o700 })

  const config = {
    providers: {
      audit: {
        name: "audit",
        package: "@opencode/ai/providers/openai-compatible",
        env: ["AUDIT_KEY"],
        settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1` },
        models: { fixture: { name: "fixture" } }
      }
    },
    plugins: [pathToFileURL(plugin).href],
    permissions: [{ action: "shell", resource: "*", effect }]
  }
  fs.writeFileSync(path.join(root, "opencode.json"), JSON.stringify(config))
  const env = {
    HOME: root,
    PATH: bin + path.delimiter + (process.env.PATH ?? ""),
    AUDIT_KEY: "fixture",
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    HARNESS_TASKER_SCOPE: scopeFile,
    HARNESS_TASKER_ISOLATED_ENV: "1",
    GANTUS_TASK_KEY_PREFIX: "STR",
    GIT_TERMINAL_PROMPT: "0",
    TASKER_OPENCODE_REAL_BIN: opencodePath,
    TASKER_OPENCODE_LAUNCH_LOG: launchLog
  }
  return {
    root, directory, scope, requests, serverErrors, launchLog, env,
    baseURL: `http://127.0.0.1:${server.address().port}`
  }
}

function runOpenCodeCli(fixture, prompt) {
  return new Promise((resolve, reject) => {
    const child = spawn("flock", [
      path.join(fixture.root, "service.lock"),
      "flock", path.join(fixture.directory, "execution.lock"),
      "opencode", "run", "--standalone", "--auto", "--format", "json",
      "--agent", "build", "--model", "audit/fixture", prompt
    ], {
      cwd: fixture.root,
      env: fixture.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    const timer = setTimeout(() => {
      timedOut = true
      try { process.kill(-child.pid, "SIGKILL") } catch {}
    }, 20000)
    child.on("error", error => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, timedOut, stdout, stderr })
    })
  })
}

function cliLaunches(fixture) {
  if (!fs.existsSync(fixture.launchLog)) return []
  return fs.readFileSync(fixture.launchLog, "utf8").trim().split("\n").filter(Boolean)
}

function assertCliFinished(result) {
  assert.equal(result.timedOut, false, result.stderr || result.stdout)
  assert.equal(result.signal, null, result.stderr || result.stdout)
}

function boundSession(fixture) {
  const session = JSON.parse(fs.readFileSync(fixture.scope.sessionFile, "utf8"))
  assert.equal(session.root, fixture.root)
  assert.equal(session.cycle, 1)
  assert.match(session.sessionID, /^ses_[A-Za-z0-9_-]+$/)
  return session
}

function openCodeCommand(opencodePath, args) {
  try {
    return {
      ok: true,
      output: execFileSync(opencodePath, args, {
        encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"]
      })
    }
  } catch (error) {
    return {
      ok: false,
      output: [error.stdout, error.stderr, error.message].filter(Boolean).join("\n")
    }
  }
}

function requireOpenCodeV2Contract(opencodePath) {
  const version = openCodeCommand(opencodePath, ["--version"])
  const versionText = String(version.output ?? "").trim()
  if (!version.ok)
    assert.fail(`OpenCode V2 contract check failed: ${opencodePath} --version: ${versionText || "no output"}`)
  const match = /(?:^|[^\d])(\d+)\.(\d+)\.(\d+)(?!\d)/.exec(versionText)
  if (!match || match[1] !== "2")
    assert.fail(`Tasker CLI requires OpenCode V2; ${opencodePath} --version returned ${JSON.stringify(versionText)}`)
  const help = openCodeCommand(opencodePath, ["run", "--help"])
  const helpText = String(help.output ?? "")
  if (!help.ok)
    assert.fail(`OpenCode V2 contract check failed: ${opencodePath} run --help: ${helpText.slice(0, 4000) || "no output"}`)
  const missing = ["--standalone", "--auto", "--session", "--format", "--agent", "--model", "json"]
    .filter(token => !helpText.includes(token))
  if (missing.length)
    assert.fail(`OpenCode V2 at ${opencodePath} lacks Tasker CLI contract; missing: ${missing.join(", ")}. Help output:\n${helpText.slice(0, 4000)}`)
  return { version: versionText, help: helpText }
}

test("CLI provider fixture handles unexpected HTTP requests and handler errors", async t => {
  const fixture = await openCodeCliFixture(t, {
    opencodePath: findExecutable("opencode") ?? process.execPath,
    handle: ({ response, entry }) => {
      if (entry.body.trigger === "handler") throw new Error("fixture handler failed")
      sendModelResponse(response, null)
    }
  })
  const unhandled = []
  const onUnhandled = error => unhandled.push(error)
  process.on("unhandledRejection", onUnhandled)
  t.after(() => process.off("unhandledRejection", onUnhandled))

  const pathResponse = await fetch(`${fixture.baseURL}/wrong`, { method: "POST", body: "{}" })
  assert.equal(pathResponse.status, 404)
  await pathResponse.text()
  const methodResponse = await fetch(`${fixture.baseURL}/v1/chat/completions`, { method: "GET" })
  assert.equal(methodResponse.status, 405)
  await methodResponse.text()
  const invalidJson = await fetch(`${fixture.baseURL}/v1/chat/completions`, { method: "POST", body: "{" })
  assert.equal(invalidJson.status, 400)
  await invalidJson.text()
  const handlerError = await fetch(`${fixture.baseURL}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [], tools: [], trigger: "handler" })
  })
  assert.equal(handlerError.status, 500)
  await handlerError.text()
  await new Promise(resolve => setTimeout(resolve, 20))

  assert.deepEqual(unhandled, [])
  assert.deepEqual(fixture.serverErrors.map(entry => [entry.status, entry.code]), [
    [404, "unexpected_path"],
    [405, "unexpected_method"],
    [400, "invalid_json"],
    [500, "handler_error"]
  ])
})

test("OpenCode CLI honors ask, deny, menu guard and an explicit blocker", async t => {
  const opencodePath = findExecutable("opencode")
  if (!opencodePath) {
    t.skip("opencode CLI is not installed")
    return
  }
  requireOpenCodeV2Contract(opencodePath)
  await t.test("ask executes the shell command once under --auto", async t => {
    const fixture = await openCodeCliFixture(t, {
      opencodePath,
      effect: "ask",
      handle: ({ response, entry }) => {
        if (!entry.tools.length || entry.role === "tool")
          return sendModelResponse(response, null)
        return sendModelResponse(response, "shell", {
          command: "echo TASKER_OK >> marker.txt",
          description: "Write marker"
        })
      }
    })
    const result = await runOpenCodeCli(fixture, "ASK")
    assertCliFinished(result)
    assert.equal(result.code, 0)
    assert.equal(fs.readFileSync(path.join(fixture.root, "marker.txt"), "utf8"), "TASKER_OK\n")
    assert.equal(fs.existsSync(fixture.scope.blockFile), false)
    assert.equal(fs.existsSync(fixture.scope.readyFile), false)
    assert.ok(boundSession(fixture))
    assert.equal(cliLaunches(fixture).length, 1)
    assert.ok(fixture.requests.some(entry => entry.tools.includes("shell")))
  })

  await t.test("deny prevents the shell command from running", async t => {
    const fixture = await openCodeCliFixture(t, {
      opencodePath,
      effect: "deny",
      handle: ({ response, entry }) => {
        if (!entry.tools.length || entry.role === "tool")
          return sendModelResponse(response, null)
        return sendModelResponse(response, "shell", {
          command: "echo TASKER_OK >> marker.txt",
          description: "Write marker"
        })
      }
    })
    const result = await runOpenCodeCli(fixture, "DENY")
    assertCliFinished(result)
    assert.equal(result.code, 0)
    assert.equal(fs.existsSync(path.join(fixture.root, "marker.txt")), false)
    assert.equal(fs.existsSync(fixture.scope.blockFile), false)
    assert.equal(fs.existsSync(fixture.scope.readyFile), false)
    assert.ok(boundSession(fixture))
    assert.equal(cliLaunches(fixture).length, 1)
    const mainRequests = fixture.requests.filter(entry => entry.role === "user" && entry.tools.length)
    assert.ok(mainRequests.length > 0)
    assert.equal(mainRequests.some(entry => entry.tools.includes("shell")), false)
    const shellRefusals = fixture.requests.filter(entry => {
      const content = String(entry.content)
      return entry.role === "tool" && content.includes("shell") && /error|not available|denied|permission/i.test(content)
    })
    assert.ok(shellRefusals.length > 0, JSON.stringify(fixture.requests.map(({ role, tools, content }) => ({ role, tools, content }))))
  })

  await t.test("question menu is hidden and converted into a blocker", async t => {
    const fixture = await openCodeCliFixture(t, {
      opencodePath,
      effect: "ask",
      handle: ({ response, entry }) => {
        if (!entry.tools.length || entry.role === "tool")
          return sendModelResponse(response, null)
        return sendModelResponse(response, "question", {
          questions: [{
            header: "Test",
            question: "Which?",
            options: [
              { label: "A", description: "First" },
              { label: "B", description: "Second" }
            ]
          }]
        })
      }
    })
    const result = await runOpenCodeCli(fixture, "MENU")
    assertCliFinished(result)
    assert.equal(result.code, 0)
    assert.equal(fixture.requests.some(entry => entry.tools.includes("question")), false)
    assert.equal(JSON.parse(fs.readFileSync(fixture.scope.blockFile, "utf8")).reason,
      "Interactive question requested; inspect the session")
    assert.ok(boundSession(fixture))
    assert.equal(fs.existsSync(fixture.scope.readyFile), false)
    assert.equal(cliLaunches(fixture).length, 1)
    assert.match(result.stdout + result.stderr, /Tasker is non-interactive/)
  })

  await t.test("explicit blocker persists and readiness is refused", async t => {
    let readyTried = false
    let readyAvailable = false
    const fixture = await openCodeCliFixture(t, {
      opencodePath,
      effect: "ask",
      handle: ({ response, entry }) => {
        if (!entry.tools.length) return sendModelResponse(response, null)
        if (entry.role === "user") {
          readyAvailable = entry.tools.includes("tasker_ready")
          return sendModelResponse(response, "execute", {
            code: "return await tools.tasker_block({reason:\"Missing target column\"})"
          })
        }
        if (entry.role === "tool" && !readyTried && String(entry.content).includes("Blocker recorded")) {
          readyTried = true
          readyAvailable = readyAvailable && entry.tools.includes("tasker_ready")
          return sendModelResponse(response, "tasker_ready", {})
        }
        return sendModelResponse(response, null)
      }
    })
    const result = await runOpenCodeCli(fixture, "BLOCK")
    assertCliFinished(result)
    assert.equal(result.code, 0)
    const blocked = JSON.parse(fs.readFileSync(fixture.scope.blockFile, "utf8"))
    assert.equal(blocked.reason, "Missing target column")
    assert.ok(boundSession(fixture))
    assert.equal(fs.existsSync(fixture.scope.readyFile), false)
    assert.equal(cliLaunches(fixture).length, 1)
    assert.ok(readyTried)
    assert.ok(readyAvailable, "tasker_ready must be available as a top-level tool")
    assert.ok(fixture.requests.some(entry =>
      entry.role === "tool" && String(entry.content).includes("unresolved blocker")))
    assert.match(result.stdout + result.stderr, /unresolved blocker/)
  })
})
