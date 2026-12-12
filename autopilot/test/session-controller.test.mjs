import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {spawn,spawnSync} from "node:child_process"
import {once} from "node:events"
import {setTimeout as sleep} from "node:timers/promises"
import {openState,hash} from "../state.mjs"
import {checkout} from "../project.mjs"
import {cycleDir} from "../sessions.mjs"
import {atomicJSON,jobLock,executionLock} from "../runtime.mjs"

const controller=new URL("../controller.mjs",import.meta.url).pathname
function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"autopilot-cli-session-"))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const remote="git@gitlab.test:team/project.git", origin="https://gantus.test", team="board"
  const root=path.join(home,".local/state/harness/autopilot",hash([origin,team,remote]))
  const c={root}, file=path.join(home,"test.json"), bin=path.join(home,"bin"), marker=path.join(home,"manual.json")
  fs.mkdirSync(bin,{recursive:true})
  fs.writeFileSync(file,JSON.stringify({enabled:true,backend:"docker",remote,baseBranch:"main",branchPrefix:"feature",envFile:"test.env"}),{mode:0o600})
  fs.writeFileSync(path.join(home,"test.env"),"GANTUS_BASE_URL="+origin+"\nGANTUS_TEAM_ID="+team+"\nGANTUS_USER_ID=42\nGANTUS_SESSION_COOKIE=session=x\nGANTUS_REVIEW_COLUMN_ID=review\nGANTUS_REVIEW_FROM_COLUMN_IDS=work\nGITLAB_TOKEN=test-token\n",{mode:0o600})
  // A deterministic CLI fixture: native help is separately verified against pinned OpenCode in CI.
  fs.writeFileSync(path.join(bin,"opencode"),"#!/usr/bin/env node\n"+[
    'const fs=require("node:fs"),path=require("node:path")',
    'const args=process.argv.slice(2)',
    'if(args.includes("--help")){console.log("--session --standalone");process.exit(0)}',
    'if(args[0]==="session"&&args[1]==="export"){console.log(JSON.stringify({id:args[2],sanitized:args.includes("--sanitize")}));process.exit(0)}',
    'const marker=path.join(process.env.HOME,"manual.json")',
    'fs.writeFileSync(marker,JSON.stringify({args,cwd:process.cwd(),scope:process.env.HARNESS_AUTOPILOT_SCOPE??null}))',
    'const timer=setInterval(()=>{if(fs.existsSync(path.join(process.env.HOME,"exit-manual"))){clearInterval(timer);process.exit(0)}},25)'
  ].join("\n")+"\n",{mode:0o700})
  const env={...process.env,HOME:home,PATH:bin+":"+process.env.PATH}
  delete env.HARNESS_AUTOPILOT_SCOPE
  const state=openState(root)
  t.after(()=>state.close())
  state.add({id:"one",key:"STR-1",phase:"building",cycle:2,branch:"feature/STR-1"})
  const job=state.get("one"), dir=checkout(c,job)
  fs.mkdirSync(dir,{recursive:true})
  for(const args of [["init","-b",job.branch],["remote","add","origin",remote]])assert.equal(spawnSync("git",args,{cwd:dir,env,encoding:"utf8"}).status,0)
  for(const cycle of [1,2]){
    fs.mkdirSync(cycleDir(c,job,cycle),{recursive:true})
    atomicJSON(path.join(cycleDir(c,job,cycle),"session.json"),{cycle,root:dir,sessionID:"ses_cycle"+cycle})
  }
  const run=(op,...args)=>spawnSync(process.execPath,[controller,op,file,...args],{env,encoding:"utf8",timeout:10000})
  const start=(op,...args)=>spawn(process.execPath,[controller,op,file,...args],{env,stdio:["ignore","pipe","pipe"]})
  const status=()=>{const out=run("status","--json");assert.equal(out.status,0,out.stderr);return JSON.parse(out.stdout).jobs[0]}
  return {c,home,marker,dir,state,job,run,start,status}
}
async function waitFor(fn,timeout=5000) {
  const end=Date.now()+timeout
  while(!fn()&&Date.now()<end)await sleep(25)
  assert.ok(fn(),"Expected condition not reached")
}
test("controller takeover waits for worker; exclusive manual client survives closing without auto-resume",async t=>{
  const {c,home,marker,dir,state,job,run,start,status}=fixture(t)
  assert.notEqual(run("open","ses_cycle2").status,0)
  assert.notEqual(run("manual","ses_cycle1").status,0)
  assert.equal(state.mode(job.key,job.id),"auto")
  const execution=executionLock(c,job)
  const worker=spawn("flock",["-n",jobLock(c,job),"flock","-n",execution,"sh","-c","echo held; sleep 2"],{stdio:["ignore","pipe","ignore"]})
  const workerDone=once(worker,"close")
  await once(worker.stdout,"data")
  const manual=start("takeover","ses_cycle2")
  let stderr=""
  manual.stderr.on("data",chunk=>stderr+=chunk)
  manual.stdout.resume()
  const manualDone=once(manual,"close")
  t.after(()=>{if(manual.exitCode===null){fs.writeFileSync(path.join(home,"exit-manual"),"");manual.kill()}})
  await waitFor(()=>state.mode(job.key,job.id)==="manual")
  assert.equal(status().sessionStatus,"draining")
  await workerDone
  await waitFor(()=>fs.existsSync(marker))
  assert.deepEqual(JSON.parse(fs.readFileSync(marker,"utf8")),{args:["mini","--standalone","--session","ses_cycle2"],cwd:dir,scope:null})
  assert.equal(status().sessionStatus,"manual_open")
  assert.notEqual(run("open","ses_cycle2").status,0)
  assert.notEqual(run("auto","ses_cycle2").status,0)
  assert.notEqual(run("inspect","ses_cycle2").status,0)
  fs.writeFileSync(path.join(home,"exit-manual"),"")
  assert.equal((await manualDone)[0],0,stderr)
  assert.equal(status().sessionStatus,"manual_idle")
  assert.equal(state.mode(job.key,job.id),"manual")
  const old=run("inspect","ses_cycle1")
  assert.equal(old.status,0,old.stderr)
  assert.deepEqual(JSON.parse(old.stdout),{id:"ses_cycle1",sanitized:true})
  assert.equal(state.mode(job.key,job.id),"manual")
  assert.deepEqual(status().sessions.map(s=>s.sessionID),["ses_cycle2","ses_cycle1"])
})
test("controller persists pause by native session ID and resumes the same identity",t=>{
  const {run,status,state,job}=fixture(t)
  assert.equal(run("pause","ses_cycle2").status,0)
  assert.equal(status().sessionStatus,"paused")
  assert.equal(state.mode(job.key,job.id),"paused")
  assert.equal(run("resume","ses_cycle2").status,0)
  assert.equal(status().sessionID,"ses_cycle2")
  assert.equal(state.mode(job.key,job.id),"auto")
  assert.equal(status().sessionStatus,"service_offline")
})
test("interrupted publication requires reconciliation before opening a manual client",t=>{
  const {run,status,state,job}=fixture(t)
  state.save(state.get(job.id),{phase:"publishing"})
  assert.equal(run("manual","ses_cycle2").status,0)
  assert.equal(status().sessionStatus,"reconcile_required")
  assert.notEqual(run("open","ses_cycle2").status,0)
  assert.equal(state.mode(job.key,job.id),"manual")
})
