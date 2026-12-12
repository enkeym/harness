import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {setTimeout as sleep} from "node:timers/promises"
import {openState} from "../state.mjs"
import {checkout} from "../project.mjs"
import {agent,executionBusy} from "../runtime.mjs"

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
    'const child=spawn(process.execPath,["-e",script,marker],{stdio:"ignore"})',
    'child.unref()',
    'const timer=setInterval(()=>{if(fs.existsSync(marker)&&process.env.FIXTURE_EXIT==="1"){clearInterval(timer);process.exit(0)}},25)'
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
test("native worker handoff kills its process group but keeps unconfirmed execution fenced",async t=>{
  const {c,state,job,marker}=fixture(t)
  const turn=agent(c,state,job,"fixture","build")
  await waitFor(()=>fs.existsSync(marker))
  const pid=Number(fs.readFileSync(marker,"utf8"))
  assert.equal(executionBusy(c,job),true)
  assert.equal(live(pid),true)
  state.setMode(job.key,"manual",job.id)
  const result=await turn
  assert.equal(result.held,true)
  await waitFor(()=>!live(pid))
  assert.equal(result.stopUnconfirmed,true)
  assert.equal(executionBusy(c,job),true)
  assert.equal(state.mode(job.key,job.id),"manual")
})
test("native turn returning normally only confirms its leader's exit",async t=>{
  const {c,state,job,marker}=fixture(t)
  c.env.FIXTURE_EXIT="1"
  const result=await agent(c,state,job,"fixture","build")
  assert.equal(result.code,0)
  assert.equal(result.held,false)
  const pid=Number(fs.readFileSync(marker,"utf8"))
  await waitFor(()=>!live(pid))
  assert.equal(result.stopUnconfirmed,true)
  assert.equal(executionBusy(c,job),true)
})

test("a rejected spawn does not keep an unstarted writer fenced",async t=>{
  const {c,state,job}=fixture(t)
  fs.rmdirSync(checkout(c,job))

  await assert.rejects(agent(c,state,job,"fixture","build"),{code:"ENOENT"})
  assert.equal(executionBusy(c,job),false)
})
