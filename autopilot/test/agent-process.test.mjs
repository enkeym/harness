import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createServer } from "node:net"
import { once } from "node:events"
import {setTimeout as sleep} from "node:timers/promises"
import {openState} from "../state.mjs"
import {checkout, folder} from "../project.mjs"
import {agent,executionBusy,recoverDockerWriter} from "../runtime.mjs"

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
