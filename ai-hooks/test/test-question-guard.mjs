import "./env-isolate.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { registerAutopilot } from "../../opencode/autopilot.mjs"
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

test("Autopilot records explicit blockers without inferring one from final text", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-question-"))
  const directory = path.join(root, "workers", "one", "publish")
  fs.mkdirSync(directory, { recursive: true })
  const remote = path.join(root, "origin.git")
  execFileSync("git", ["init", "-q", "-b", "fixture", root])
  execFileSync("git", ["-C", root, "remote", "add", "origin", remote])
  const file = path.join(directory, "scope.json")
  const blockFile = path.join(directory, "blocked.json")
  fs.writeFileSync(file, JSON.stringify({
    version: 1, phase: "publish", root, remote, branch: "fixture", cycle: 1,
    key: "STR-1", taskKeyPrefix: "STR", blockFile,
    sessionFile: path.join(directory, "session.json"),
    readyFile: path.join(directory, "ready.json")
  }), { mode: 0o600 })
  const restore = { ...process.env }
  const workerEnv = {
    HARNESS_AUTOPILOT_SCOPE: file,
    HARNESS_AUTOPILOT_ISOLATED_ENV: "1",
    GANTUS_TASK_KEY_PREFIX: "STR"
  }
  Object.assign(process.env, workerEnv)
  t.after(() => {
    for (const key of Object.keys(workerEnv)) {
      if (restore[key] === undefined) delete process.env[key]
      else process.env[key] = restore[key]
    }
  })
  const lock = spawn("flock", [path.join(root, "service.lock"), "flock", path.join(directory, "execution.lock"),
    process.execPath, "-e", "console.log('locked'); process.stdin.resume()"])
  const exited = once(lock, "exit")
  t.after(async () => { lock.stdin.end(); await exited })
  assert.equal(String((await once(lock.stdout, "data"))[0]).trim(), "locked")
  const { context } = fixture(turn("Все проверки прошли.\n\nНужен ещё отчёт?"))
  const tools = new Map()
  Object.assign(context.session, { get: async () => ({ location: { directory: root } }), hook: async () => {} })
  Object.assign(context, {
    location: { directory: root },
    tool: { transform: async transform => transform({ add: tool => tools.set(tool.name, tool) }), hook: async () => {} }
  })

  const autopilot = await registerAutopilot(context)
  assert.equal(autopilot?.onQuestion, undefined)
  const guard = await registerQuestionGuard(context)
  assert.equal(await guard.check("ses_auto"), "Нужен ещё отчёт?")
  assert.equal(fs.existsSync(blockFile), false)
  await tools.get("autopilot_block").execute({ reason: "Не задан контракт выгрузки" }, { sessionID: "ses_auto" })
  assert.equal(JSON.parse(fs.readFileSync(blockFile, "utf8")).reason, "Не задан контракт выгрузки")
})
