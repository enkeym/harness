import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { openState } from "../state.mjs"
import { changeOwnership, handoffStatus } from "../ownership.mjs"
import { executionLock } from "../runtime.mjs"
import { nextCrashState } from "../docker/supervisor.mjs"
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"autopilot-owner-")), c={root}, state=openState(root)
  t.after(()=>{state.close();fs.rmSync(root,{recursive:true,force:true})})
  return {c,state,root}
}
test("manual exclusions before discovery persist and pin replacement identity", t=>{
  const {c,state,root}=fixture(t)
  assert.equal(changeOwnership(c,state,"manual","STR-1").mode,"manual")
  const reader=openState(root)
  try {
    assert.equal(reader.mode("STR-1","1"),"manual")
    reader.add({id:"1",key:"STR-1",phase:"queued",cycle:1})
    assert.equal(changeOwnership(c,state,"auto","STR-1").mode,"auto")
    assert.equal(reader.mode("STR-1","replacement"),"manual")
    assert.equal(reader.mode("STR-2","2"),"auto")
  } finally {reader.close()}
})
test("manual and pause are distinct; manual cannot be silently resumed",t=>{
  const {c,state}=fixture(t)
  state.add({id:"2",key:"STR-2",phase:"building",cycle:1})
  changeOwnership(c,state,"manual","STR-2")
  assert.throws(()=>changeOwnership(c,state,"pause","STR-2"),/Manual ownership/)
  assert.throws(()=>changeOwnership(c,state,"resume","STR-2"),/paused task/)
  assert.throws(()=>changeOwnership(c,state,"auto","STR-2",()=>{throw Error("changed remote")}),/changed remote/)
  assert.equal(state.mode("STR-2"),"manual")
  let verified=0
  changeOwnership(c,state,"auto","STR-2",()=>verified++)
  assert.equal(verified,1)
  changeOwnership(c,state,"pause","STR-2")
  changeOwnership(c,state,"resume","STR-2",()=>assert.fail("Pause does not require manual reconciliation"))
  assert.equal(state.mode("STR-2"),"auto")
})
test("manual handoff reports draining until real kernel lock is released",async t=>{
  const {c,state}=fixture(t)
  state.add({id:"3",key:"STR-3",phase:"publishing",cycle:1})
  const file=executionLock(c,state.get("3"))
  const child=spawn("flock",["-x",file,"sh","-c","echo locked; sleep 1"],{stdio:["ignore","pipe","ignore"]})
  const done=once(child,"close")
  await once(child.stdout,"data")
  assert.equal(changeOwnership(c,state,"manual","STR-3").handoff,"draining")
  assert.throws(()=>changeOwnership(c,state,"auto","STR-3"),/draining/)
  await done
  assert.equal(handoffStatus(c,state,"STR-3").handoff,"reconcile_required")
  state.save(state.get("3"),{phase:"awaiting_review"})
  assert.equal(handoffStatus(c,state,"STR-3").handoff,"idle")
})
test("handoff reuses the caller's active observation without another lock read", t=>{
  const {c}=fixture(t)
  const job={id:"5",key:"STR-5",phase:"building",cycle:1}
  const unqueried={byKey(){throw Error("job was queried again")},mode(){throw Error("mode was queried again")}}
  const result=handoffStatus(c,unqueried,"STR-5",{job,mode:"manual",active:true})
  assert.equal(result.handoff,"draining")
  assert.equal(result.checkout,null)
})
test("explicit auto from pause verifies handback before releasing ownership", t=>{
  const {c,state}=fixture(t)
  state.add({id:"4",key:"STR-4",phase:"ready",cycle:1})
  changeOwnership(c,state,"pause","STR-4")

  assert.throws(()=>changeOwnership(c,state,"auto","STR-4",()=>{
    throw Error("changed remote")
  }),/changed remote/)
  assert.equal(state.mode("STR-4"),"paused")

  let verified
  const status=changeOwnership(c,state,"auto","STR-4",(_config,_state,job)=>{
    verified=job.id
  })
  assert.equal(verified,"4")
  assert.equal(status.mode,"auto")
})
test("supervisor bounds repeated startup failures and resets on new container",()=>{
  let state=nextCrashState(null,"a",1000)
  for(let i=1;i<=3;i++)state=nextCrashState(state,"a",1000+i*10000)
  assert.equal(state.state,"circuit_open")
  assert.equal(nextCrashState(state,"b",31001).failures,0)
  assert.equal(nextCrashState(state,"a",400000).failures,0)
})
