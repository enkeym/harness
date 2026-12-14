import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createServer } from "node:net"
import { createServer as createHttpServer } from "node:http"
import { execFile, execFileSync } from "node:child_process"
import { once } from "node:events"
import { promisify } from "node:util"
import {setTimeout as sleep} from "node:timers/promises"
import {openState} from "../state.mjs"
import {checkout, folder, git} from "../project.mjs"
import {agent,buildTaskPatch,executionBusy,recoverDockerWriter} from "../runtime.mjs"
import { observeBuildProgress } from "../build-observations.mjs"
import { loadConfig } from "../../skills/gantus/scripts/config.mjs"

function live(pid) {
  try {
    // A zombie has already stopped executing; init may reap it later in CI.
    return !/^\d+ \(.*\) Z /.test(fs.readFileSync("/proc/"+pid+"/stat","utf8"))
  } catch (error) {
    if (error.code==="ENOENT"||error.code==="ESRCH") return false
    throw error
  }
}
async function waitFor(predicate) {
  const end=Date.now()+5000
  while(!predicate()&&Date.now()<end)await sleep(25)
  assert.ok(predicate(),"Expected process condition was not reached")
}
function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"autopilot-agent-group-"))
  const bin=path.join(home,"bin"),root=path.join(home,"state"),marker=path.join(home,"child.pid")
  const c={root,remote:"git@gitlab.test:team/project.git",base:"main",taskKeyPrefix:"STR",timeout:15000,
    env:{...process.env,HOME:home,PATH:bin+":"+process.env.PATH}}
  const state=openState(root)
  state.add({id:"one",key:"STR-1",phase:"building",cycle:1,branch:"feature/STR-1",startHead:"fixture"})
  const job=state.get("one")
  fs.mkdirSync(checkout(c,job),{recursive:true})
  fs.mkdirSync(bin,{recursive:true})
  fs.writeFileSync(path.join(bin,"opencode"),"#!/usr/bin/env node\n"+[
    'const {spawn}=require("node:child_process");const path=require("node:path"),fs=require("node:fs")',
    'const marker=path.join(process.env.HOME,"child.pid")',
    'const script="process.on(\'SIGTERM\',()=>{}); require(\'node:fs\').writeFileSync(process.argv[1],String(process.pid)); setInterval(()=>{},1000)"',
    'const child=spawn(process.execPath,["-e",script,marker],{stdio:"ignore",detached:process.env.FIXTURE_DETACHED==="1"})',
    'child.unref()',
    'const timer=setInterval(()=>{if(fs.existsSync(marker)&&(process.env.FIXTURE_EXIT==="1"||process.env.FIXTURE_DETACHED==="1")){clearInterval(timer);process.exit(0)}},25)'
  ].join("\n")+"\n",{mode:0o700})
  t.after(()=>{
    if(fs.existsSync(marker)){
      const pid=Number(fs.readFileSync(marker,"utf8"))
      if(live(pid))try{process.kill(pid,"SIGKILL")}catch(error){if(error.code!=="ESRCH")throw error}
    }
    state.close();fs.rmSync(home,{recursive:true,force:true})
  })
  return {c,state,job,marker}
}
test("native worker handoff confirms its process group and releases the execution fence",async t=>{
  const {c,state,job,marker}=fixture(t)
  const turn=agent(c,state,job,"fixture","build")
  await waitFor(()=>fs.existsSync(marker))
  const pid=Number(fs.readFileSync(marker,"utf8"))
  assert.equal(state.get(job.id).turnStarted,true)
  assert.equal(executionBusy(c,job),true)
  assert.equal(live(pid),true)
  state.setMode(job.key,"manual",job.id)
  const result=await turn
  assert.equal(result.held,true)
  await waitFor(()=>!live(pid))
  assert.equal(result.stopUnconfirmed,false)
  assert.equal(executionBusy(c,job),false)
  assert.equal(state.mode(job.key,job.id),"manual")
})
test("native turn returning normally confirms the whole writer and releases the fence",async t=>{
  const {c,state,job,marker}=fixture(t)
  c.env.FIXTURE_EXIT="1"
  const result=await agent(c,state,job,"fixture","build")
  assert.equal(result.code,0)
  assert.equal(result.held,false)
  const pid=Number(fs.readFileSync(marker,"utf8"))
  await waitFor(()=>!live(pid))
  assert.equal(result.stopUnconfirmed,false)
  assert.equal(executionBusy(c,job),false)
})

async function serveBuildBoard(t, c, respond) {
  const server = createHttpServer(async (request, response) => {
    const card = await respond(request.url)
    const payloads = {
      "/api/auth/me": { id: 42, employeeId: "employee" },
      "/api/data/bootstrap": {
        departments: [{ id: "dept", tag: "STR" }],
        tasks: [{ id: "one", taskKey: "STR-1", dept: "dept", team: "Team", assignee: card.assignee,
          name: card.name, desc: card.desc, priority: card.priority }]
      },
      "/api/data/tasks/one/checklist": card.checklist ?? [],
      "/api/attachments/one": card.attachments ?? [],
      "/api/kanban/boards/team": {
        board: { id: "board", deptId: "dept", teamId: "team", teamName: "Team" },
        columns: [["todo", "todo"], ["work", "inprogress"], ["review", "review"]]
          .map(([id, status]) => ({ id, boardId: "board", status })),
        cards: [{ id: "one", columnId: card.columnId }]
      }
    }
    response.setHeader("content-type", "application/json")
    response.statusCode = card.status ?? 200
    response.end(JSON.stringify(payloads[request.url]))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  c.gantus = loadConfig({
    GANTUS_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    GANTUS_TEAM_ID: "team", GANTUS_USER_ID: "42", GANTUS_SESSION_COOKIE: "session=fixture",
    GANTUS_REVIEW_COLUMN_ID: "review", GANTUS_REVIEW_FROM_COLUMN_IDS: "work"
  })
  c.feedbackColumns = []
}

for (const [backend, scenario] of ["native", "docker"].flatMap(backend =>
  ["research", "untracked"].map(scenario => [backend, scenario]))) {
  test(`${backend} build recognizes ${scenario} progress without accepting replay`, async t => {
    const { c, state, job } = fixture(t)
    const task = { name: "Pay", desc: "Check the payment contract", priority: "P3", checklist: [], attachments: [] }
    await serveBuildBoard(t, c, () => ({ ...task, assignee: "employee", columnId: "work" }))
    const repo = checkout(c, job)
    git(repo, "init", "-b", job.branch)
    git(repo, "remote", "add", "origin", c.remote)
    for (let i = 0; i < 7; i++) fs.writeFileSync(path.join(repo, `source-${i}.mjs`), `export const page = ${i}\n`)
    fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.txt\n")
    git(repo, "add", ".")
    git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-m", "baseline")
    state.save(job, { task, startHead: git(repo, "rev-parse", "HEAD") })
    c.attempts = scenario === "research" ? 2 : 3
    c.interval = 1000
    c.env = { HOME: c.env.HOME, PATH: c.env.PATH, NO_PROXY: "127.0.0.1" }
    const cycle = path.join(folder(c, job), "cycle-1")
    const sessionID = "ses_progress"
    const output = backend === "docker" ? path.join(cycle, "writer-output") : cycle
    fs.mkdirSync(output, { recursive: true })
    const sessionFile = path.join(output, "session.json")
    const log = path.join(c.env.HOME, "turn.log")
    const edits = path.join(c.env.HOME, "edits.json")
    const executable = path.join(c.env.HOME, "bin", "opencode")
    fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require("node:fs")
const { changes, stage } = JSON.parse(fs.readFileSync(${JSON.stringify(edits)}))
for (const [file, text] of Object.entries(changes)) {
  fs.mkdirSync(require("node:path").dirname(file), { recursive: true })
  if (text === null) fs.rmSync(file)
  else fs.writeFileSync(file, text)
}
if (stage?.length) require("node:child_process").execFileSync("git", ["add", "--", ...stage])
const sessionFile = ${JSON.stringify(sessionFile)}
if (!fs.existsSync(sessionFile)) fs.writeFileSync(sessionFile, ${JSON.stringify(JSON.stringify({ sessionID, cycle: job.cycle, root: repo }))})
process.stdout.write(fs.readFileSync(${JSON.stringify(log)}))
`)
    if (backend === "docker") {
      c.writerSocket = path.join(c.env.HOME, "writer.sock")
      const server = createServer(socket => socket.once("data", async data => {
        assert.equal(JSON.parse(data).operation, "launch")
        const fullLog = execFileSync(process.execPath, [executable], { cwd: repo })
        const progress = await observeBuildProgress([fullLog], sessionID, repo)
        socket.end(JSON.stringify({ ok: true, value: {
          containerId: "a".repeat(64), stopped: true, started: true, code: 0, progress,
          log: fullLog.subarray(-131072).toString("utf8")
        } }) + "\n")
      }))
      server.listen(c.writerSocket)
      await once(server, "listening")
      t.after(() => new Promise(resolve => server.close(resolve)))
    }

    const runtime = new URL("../runtime.mjs", import.meta.url).href
    const database = new URL("../state.mjs", import.meta.url).href
    const run = promisify(execFile)
    const next = async (events, changes = {}, stage = []) => {
      fs.writeFileSync(log, events.map(event => JSON.stringify(event)).join("\n") + "\n")
      fs.writeFileSync(edits, JSON.stringify({ changes, stage }))
      const { env, ...config } = c
      await run(process.execPath, ["--input-type=module", "-e", `
        import { build } from ${JSON.stringify(runtime)}
        import { openState } from ${JSON.stringify(database)}
        const c = { ...${JSON.stringify(config)}, env: process.env }
        const state = openState(c.root)
        try { await build(c, state, state.get("one")) } finally { state.close() }
      `], { env })
      assert.equal(state.get(job.id).phase, "building")
      assert.equal(state.get(job.id).proof, undefined)
    }
    const tool = (id, name, input, output, metadata = {}, session = sessionID) => ({
      type: "tool_use", sessionID: session, timestamp: Date.now(),
      part: { type: "tool", id, sessionID: session, tool: name, state: {
        status: "completed", input, output, metadata: { metadata }
      } }
    })
    const read = (file, id, session) => {
      const source = path.join(repo, `source-${file}.mjs`)
      const output = `Read file ${source}, lines 1-1\n1: export const page = ${file}`
      const event = tool(id, "read", { path: source, offset: 1, limit: 1 }, output, { truncated: false }, session)
      event.part.state.metadata.content = [{ type: "text", text: output }]
      return event
    }

    if (scenario === "untracked") {
      const file = "src/new\tfile\n.mjs "
      await next([], { [file]: "first" })
      assert.equal(state.get(job.id).noProgress, 0)
      await next([], { [file]: "second" })
      assert.equal(state.get(job.id).noProgress, 0)
      await next([], { "ignored.txt": "noise", ".opencode/plans/plan.md": "noise" }, [file])
      assert.equal(state.get(job.id).noProgress, 1)
      await next([], { [file]: null }, [file])
      assert.equal(state.get(job.id).noProgress, 2)
      await assert.rejects(next([], { [file]: "first" }), /No verified progress/)
      return
    }

    const noisyTail = Array.from({ length: 250 }, () => "x".repeat(1024))
    for (let i = 0; i < 4; i++) {
      await next([null, read(i, `read-${i}`), ...noisyTail])
      assert.equal(state.get(job.id).noProgress, 0)
    }
    const check = tool("check", "shell", { command: "node --test" }, "1 passing test", { exit: 0 })
    const criterion = "AC-01"
    const verification = { action: "verify", criterion, toolID: "check" }
    const verified = JSON.stringify([{ id: criterion, text: "The contract passes.", status: "VERIFIED", evidence: {
      sessionID, toolID: "check", receiptID: "EV-11111111111111111111", kind: "command", outcome: "passed"
    } }])
    const wrapper = tool("wrapper", "execute", {}, verified, {
      toolCalls: [{ tool: "context_cache", status: "completed", input: verification }]
    })
    await next([read(4, "read-4"), check, wrapper])
    assert.equal(state.get(job.id).buildTurns, 5)
    await next([tool("verify", "context_cache", verification, verified), ...noisyTail])
    assert.equal(state.get(job.id).buildTurns, 0)
    await next([read(5, "new-research")])
    await next([read(5, "same-result-new-call"), read(6, "foreign-session", "ses_other"),
      tool("verify-again", "context_cache", verification, verified), { type: "text", text: "Progress!" }])
    await assert.rejects(next([read(5, "same-result-new-call-again")]), /No verified progress/)
    assert.equal(state.get(job.id).proof, undefined)
  })
}

for (const [card, reason] of [
  [{ assignee: "other", columnId: "work" }, /назначена/],
  [{ assignee: "employee", columnId: "review" }, /no longer in work/i]
]) {
  test("a native Build stops and blocks on board changes: " + reason, async t => {
    const { c, state, job, marker } = fixture(t)
    await serveBuildBoard(t, c, async () => {
      await waitFor(() => fs.existsSync(marker))
      return card
    })
    const turn = agent(c, state, job, "fixture", "build")
    await waitFor(() => fs.existsSync(marker))
    const pid = Number(fs.readFileSync(marker, "utf8"))
    const result = await Promise.race([turn, sleep(2500, null, { ref: false })])
    if (!result) {
      state.setMode(job.key, "manual", job.id)
      await turn
    }

    assert.ok(result, "Build was not stopped by the board check")
    assert.equal(result.stopUnconfirmed, false)
    assert.equal(live(pid), false)
    assert.equal(executionBusy(c, job), false)
    assert.equal(state.get(job.id).phase, "blocked")
    assert.match(state.get(job.id).reason, reason)
    assert.equal(state.mode(job.key, job.id), "auto")
    const record = JSON.parse(fs.readFileSync(path.join(folder(c, job), "cycle-1", "turn.json")))
    assert.equal(record.outcome, "card_ineligible")
    assert.equal(record.stopConfirmed, true)
  })
}

test("a failed board read does not block or stop a native Build", async t => {
  const { c, state, job, marker } = fixture(t)
  const messages = t.mock.method(console, "error", () => {})
  await serveBuildBoard(t, c, () => ({ status: 503 }))
  const turn = agent(c, state, job, "fixture", "build")
  try {
    await waitFor(() => fs.existsSync(marker) && messages.mock.callCount() > 0)
    assert.match(messages.mock.calls[0].arguments[0], /HTTP 503/)
    assert.equal(state.get(job.id).phase, "building")
    assert.equal(executionBusy(c, job), true)
  } finally {
    state.setMode(job.key, "manual", job.id)
    await turn
  }
})

test("local manual stops a Build even while its board request is pending", async t => {
  const { c, state, job, marker } = fixture(t)
  let finishRead
  const response = new Promise(resolve => { finishRead = resolve })
  t.after(() => finishRead({ assignee: "other", columnId: "review" }))
  let firstRequest
  const requested = new Promise(resolve => { firstRequest = resolve })
  await serveBuildBoard(t, c, () => { firstRequest(); return response })
  const turn = agent(c, state, job, "fixture", "build")
  await Promise.race([requested, sleep(2500, undefined, { ref: false }).then(() => assert.fail("No board request"))])
  await waitFor(() => fs.existsSync(marker))

  state.setMode(job.key, "manual", job.id)
  const result = await turn
  finishRead({ assignee: "other", columnId: "review" })

  assert.equal(result.held, true)
  assert.equal(result.stopUnconfirmed, false)
  assert.equal(state.get(job.id).phase, "building")
  assert.equal(executionBusy(c, job), false)
})

test("Docker stops the same fenced writer after the card leaves work", async t => {
  const { c, state, job } = fixture(t)
  c.writerSocket = path.join(path.dirname(c.root), "writer.sock")
  const containerId = "b".repeat(64)
  const requests = []
  let launch
  const launched = new Promise(resolve => { launch = resolve })
  await serveBuildBoard(t, c, async () => {
    await launched
    return { assignee: "employee", columnId: "review" }
  })
  const broker = createServer(socket => socket.once("data", data => {
    const request = JSON.parse(data)
    requests.push(request)
    if (request.operation === "launch") launch()
    const stopped = request.operation === "stop"
    if (stopped) {
      assert.equal(state.get(job.id).phase, "blocked")
      assert.equal(executionBusy(c, job), true)
    }
    const finished = stopped || requests.length > 4
    socket.end(JSON.stringify({ ok: true, value: { containerId, stopped: finished, started: true, code: finished ? 143 : null } }) + "\n")
  }))
  broker.listen(c.writerSocket)
  await once(broker, "listening")
  t.after(() => new Promise(resolve => broker.close(resolve)))

  const result = await agent(c, state, job, "fixture", "build")

  assert.equal(requests.at(-1).operation, "stop")
  assert.ok(requests.every(request => request.turn === requests[0].turn))
  assert.match(result.cardError, /no longer in work/i)
  assert.equal(result.stopUnconfirmed, false)
  assert.equal(executionBusy(c, job), false)
  assert.equal(state.get(job.id).phase, "blocked")
})

test("a Docker build is fenced until the broker confirms the exact writer has stopped", async t => {
  const { c, state, job, marker } = fixture(t)
  c.env.FIXTURE_EXIT = "1"
  c.writerSocket = path.join(path.dirname(c.root), "writer.sock")
  const containerId = "b".repeat(64)
  const calls = []
  const cycle = path.join(folder(c, job), "cycle-1")
  const server = createServer(socket => {
    socket.once("data", data => {
      const request = JSON.parse(data)
      calls.push(request)
      const execution = JSON.parse(fs.readFileSync(path.join(folder(c, job), "execution.json")))
      assert.equal(execution.turn, request.turn)
      assert.equal(execution.backend, "docker")
      assert.equal(request.id, job.id)
      assert.equal(request.cycle, job.cycle)
      if (request.operation === "launch") {
        const intent = JSON.parse(fs.readFileSync(path.join(cycle, "writer-request.json")))
        assert.equal(intent.turn, request.turn)
        assert.deepEqual(intent.args.slice(0, 3), ["run", "--standalone", "--auto"])
      }
      assert.equal(executionBusy(c, job), true)
      const stopped = request.operation === "observe"
      socket.end(JSON.stringify({ ok: true, value: { containerId, stopped, started: true, code: stopped ? 0 : null } }) + "\n")
    })
  })
  server.listen(c.writerSocket)
  await once(server, "listening")
  t.after(() => new Promise(resolve => server.close(resolve)))

  const result = await agent(c, state, job, "fixture", "build")

  assert.deepEqual(calls.map(({ operation }) => operation), ["launch", "observe"])
  assert.equal(result.code, 0)
  assert.equal(fs.existsSync(marker), false)
  assert.equal(executionBusy(c, job), false)
  const turn = JSON.parse(fs.readFileSync(path.join(cycle, "turn.json")))
  assert.equal(turn.containerId, containerId)
  assert.equal(turn.turn, calls[0].turn)
})

test("a stale job revision before Docker launch releases the unstarted execution fence", async t => {
  const { c, state, job } = fixture(t)
  c.writerSocket = path.join(path.dirname(c.root), "never-launched.sock")
  state.save(job, { reason: "concurrent revision" })

  await assert.rejects(agent(c, state, job, "fixture", "build"),
    error => error.notStarted === true && /Concurrent job update/.test(error.message))

  assert.equal(executionBusy(c, job), false)
  assert.ok(!state.get(job.id).turnStarted)
  assert.equal(state.get(job.id).reason, "concurrent revision")
  assert.equal(fs.existsSync(path.join(folder(c, job), "execution.json")), false)
})

test("a lost Docker observation stays fenced until recovery confirms the original ID", async t => {
  const { c, state, job } = fixture(t)
  c.writerSocket = path.join(path.dirname(c.root), "writer.sock")
  const containerId = "b".repeat(64)
  const calls = []
  const server = createServer(socket => {
    socket.once("data", data => {
      const request = JSON.parse(data)
      calls.push(request)
      if (request.operation === "observe") {
        socket.destroy()
        return
      }
      const stopped = request.operation === "stop"
      const id = calls.length === 3 ? "c".repeat(64) : containerId
      socket.end(JSON.stringify({ ok: true, value: { containerId: id, stopped, started: true, code: stopped ? 137 : null } }) + "\n")
    })
  })
  server.listen(c.writerSocket)
  await once(server, "listening")
  t.after(() => new Promise(resolve => server.close(resolve)))

  await assert.rejects(agent(c, state, job, "fixture", "build"), /closed without a response/)
  assert.equal(executionBusy(c, job), true)
  await assert.rejects(recoverDockerWriter(c, job), /did not confirm/)
  assert.equal(executionBusy(c, job), true)
  await recoverDockerWriter(c, job)

  assert.equal(executionBusy(c, job), false)
  assert.throws(() => agent(c, state, state.get(job.id), "fixture", "build"), /do not create a duplicate/)
  assert.deepEqual(calls.map(({ operation }) => operation), ["launch", "observe", "stop", "stop"])
  assert.equal(new Set(calls.map(({ turn }) => turn)).size, 1)
})

test("a lost Docker launch cannot be retried until the broker confirms the turn never started", async t => {
  const { c, state, job } = fixture(t)
  c.writerSocket = path.join(path.dirname(c.root), "writer.sock")
  const calls = []
  const server = createServer(socket => {
    socket.once("data", data => {
      const request = JSON.parse(data)
      calls.push(request)
      if (calls.length === 1) return socket.destroy()
      if (calls.length === 5) {
        const requestFile = path.join(folder(c, job), "cycle-1", "writer-request.json")
        const { args } = JSON.parse(fs.readFileSync(requestFile))
        assert.deepEqual(args.slice(5, 7), ["--session", "ses_existing"])
      }
      const value = request.operation === "stop"
        ? { containerId: null, stopped: true, started: false, code: null }
        : { containerId: "b".repeat(64), stopped: request.operation === "observe",
          started: true, code: request.operation === "observe" ? 0 : null }
      socket.end(JSON.stringify({ ok: true, value }) + "\n")
    })
  })
  server.listen(c.writerSocket)
  await once(server, "listening")
  t.after(() => new Promise(resolve => server.close(resolve)))

  await assert.rejects(agent(c, state, job, "fixture", "build"), /closed without a response/)
  assert.throws(() => agent(c, state, state.get(job.id), "fixture", "build"), /still active/)
  await recoverDockerWriter(c, state.get(job.id))

  assert.equal(executionBusy(c, job), false)
  const cycle = path.join(folder(c, job), "cycle-1")
  const turnFile = path.join(cycle, "turn.json")
  const original = fs.readFileSync(turnFile, "utf8")
  fs.writeFileSync(turnFile, JSON.stringify({ ...JSON.parse(original), backend: "native" }))
  assert.throws(() => agent(c, state, state.get(job.id), "fixture", "build"), /do not create a duplicate/)
  fs.writeFileSync(turnFile, original)
  assert.equal((await agent(c, state, state.get(job.id), "fixture", "build")).code, 0)
  fs.writeFileSync(path.join(cycle, "writer-output", "session.json"), JSON.stringify({ cycle: job.cycle, root: checkout(c, job), sessionID: "ses_existing" }))
  assert.equal((await agent(c, state, state.get(job.id), "fixture", "build")).code, 0)
  assert.deepEqual(calls.map(({ operation }) => operation), ["launch", "stop", "launch", "observe", "launch", "observe"])
  assert.equal(calls[0].turn, calls[1].turn)
  assert.notEqual(calls[0].turn, calls[2].turn)
})

test("a Docker timeout allows a fresh session only with confirmed no-start history", async t => {
  const { c, state, job } = fixture(t)
  c.writerSocket = path.join(path.dirname(c.root), "writer.sock")
  c.timeout = 0
  let started = null
  const calls = []
  const server = createServer(socket => {
    socket.once("data", data => {
      const { operation } = JSON.parse(data)
      calls.push(operation)
      socket.end(JSON.stringify({ ok: true, value: {
        containerId: "b".repeat(64),
        stopped: operation === "stop",
        started: operation === "stop" ? started : true,
        code: null
      } }) + "\n")
    })
  })
  server.listen(c.writerSocket)
  await once(server, "listening")
  t.after(() => new Promise(resolve => server.close(resolve)))

  assert.equal((await agent(c, state, job, "fixture", "build")).timedOut, true)
  assert.equal(executionBusy(c, job), false)
  assert.throws(() => agent(c, state, state.get(job.id), "fixture", "build"), /do not create a duplicate/)

  const next = state.save(state.get(job.id), { cycle: 2, turnStarted: false })
  started = false
  assert.equal((await agent(c, state, next, "fixture", "build")).timedOut, true)
  assert.equal(executionBusy(c, next), false)
  assert.equal((await agent(c, state, state.get(next.id), "fixture", "build")).timedOut, true)

  const session = path.join(folder(c, next), "cycle-2", "writer-output", "session.json")
  fs.writeFileSync(session, JSON.stringify({ cycle: next.cycle, root: checkout(c, next), sessionID: "ses_existing" }))
  assert.equal((await agent(c, state, state.get(next.id), "fixture", "build")).timedOut, true)
  fs.unlinkSync(session)
  assert.throws(() => agent(c, state, state.get(next.id), "fixture", "build"), /do not create a duplicate/)
  assert.deepEqual(calls, ["launch", "stop", "launch", "stop", "launch", "stop", "launch", "stop"])
})

test("a detached descendant outside the leader process group is still stopped",async t=>{
  const {c,state,job,marker}=fixture(t)
  c.env.FIXTURE_DETACHED="1"
  const result=await agent(c,state,job,"fixture","build")
  const pid=Number(fs.readFileSync(marker,"utf8"))
  await waitFor(()=>!live(pid))
  assert.equal(result.stopUnconfirmed,false)
  assert.equal(executionBusy(c,job),false)
})

test("a rejected spawn does not keep an unstarted writer fenced",async t=>{
  const {c,state,job}=fixture(t)
  fs.rmdirSync(checkout(c,job))

  await assert.rejects(agent(c,state,job,"fixture","build"),error=>error.code==="ENOENT"&&error.notStarted===true)
  assert.equal(executionBusy(c,job),false)
  assert.equal(state.get(job.id).turnStarted,false)
})

test("a log preparation failure leaves the job eligible for a first launch", async t => {
  const { c, state, job } = fixture(t)
  const log = path.join(folder(c, job), "cycle-1", "build.log")
  fs.mkdirSync(log, { recursive: true })

  await assert.rejects(agent(c, state, job, "fixture", "build"), { code: "EISDIR" })
  assert.ok(!state.get(job.id).turnStarted)
  assert.equal(executionBusy(c, job), false)

  fs.rmdirSync(log)
  c.env.FIXTURE_EXIT = "1"
  assert.equal((await agent(c, state, state.get(job.id), "fixture", "build")).code, 0)
  assert.equal(state.get(job.id).turnStarted, true)
})

test("priority-only change keeps the active writer and does not request details", async t => {
  const { c, state, job, marker } = fixture(t)
  const task = { name: "Pay", desc: "old", priority: "P3", checklist: [], attachments: [] }
  const current = state.save(job, { task })
  const requests = []
  await serveBuildBoard(t, c, async route => {
    requests.push(route)
    await waitFor(() => fs.existsSync(marker))
    return { ...task, priority: "P0", assignee: "employee", columnId: "work" }
  })
  const turn = agent(c, state, current, "fixture", "build")
  try {
    await waitFor(() => state.get(job.id).task.priority === "P0")
    assert.equal(state.get(job.id).taskRevision ?? 0, 0)
    assert.equal(executionBusy(c, job), true)
    assert.equal(state.mode(job.key, job.id), "auto")
    assert.ok(!requests.some(route => /checklist|attachments/.test(route)))
  } finally {
    state.setMode(job.key, "manual", job.id)
    await turn
  }
})

test("expanded requirements stop only the old turn and preserve session and local edits", async t => {
  const { c, state, job, marker } = fixture(t)
  const task = { name: "Pay", desc: "old", priority: "P3", checklist: [], attachments: [] }
  const current = state.save(job, { task, proof: { head: "old" } })
  const dir = checkout(c, job)
  const cycle = path.join(folder(c, job), "cycle-1")
  fs.mkdirSync(cycle, { recursive: true })
  fs.writeFileSync(path.join(cycle, "session.json"), JSON.stringify({ sessionID: "ses_fixture", root: dir, cycle: 1 }))
  fs.writeFileSync(path.join(dir, "partial.ts"), "preserve this")
  await serveBuildBoard(t, c, async () => {
    await waitFor(() => fs.existsSync(marker))
    return { ...task, desc: "new", priority: "P0", assignee: "employee", columnId: "work" }
  })
  const result = await agent(c, state, current, "fixture", "build")
  assert.equal(result.requirementsChanged, true)
  assert.equal(result.stopUnconfirmed, false)
  const next = state.get(job.id)
  assert.equal(next.phase, "building")
  assert.equal(next.taskRevision, 1)
  assert.equal(next.task.desc, "new")
  assert.equal(next.task.priority, "P0")
  assert.equal(next.proof, null)
  assert.equal(next.cycle, job.cycle)
  assert.equal(next.branch, job.branch)
  assert.equal(state.mode(job.key, job.id), "auto")
  assert.equal(executionBusy(c, job), false)
  assert.equal(fs.readFileSync(path.join(dir, "partial.ts"), "utf8"), "preserve this")
  assert.equal(JSON.parse(fs.readFileSync(path.join(cycle, "session.json"))).sessionID, "ses_fixture")
  assert.equal(JSON.parse(fs.readFileSync(path.join(cycle, "turn.json"))).outcome, "requirements_changed")
})

test("unchanged scope is a no-op; priority does not reset acceptance", () => {
  const task = { name: "Pay", desc: "old", priority: "P3", checklist: [], attachments: [] }
  const job = { task, taskRevision: 2, proof: { head: "old" } }
  assert.equal(buildTaskPatch(job, { ...task }), null)
  assert.deepEqual(buildTaskPatch(job, { ...task, priority: "P0" }), { task: { ...task, priority: "P0" } })
  const patch = buildTaskPatch(job, { ...task, desc: "new" })
  assert.equal(patch.taskRevision, 3)
  assert.equal(patch.proof, null)
})
