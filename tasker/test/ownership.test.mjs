import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { openState } from "../state.mjs"
import { changeOwnership, handoffStatus } from "../ownership.mjs"
import { claimWindowElapsed } from "../session-policy.mjs"
import { executionLock } from "../runtime.mjs"
import { nextCrashState } from "../docker/supervisor.mjs"
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"tasker-owner-")), c={root}, state=openState(root)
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
test("priority hold persists firstSeenAt with the card binding across polls, ownership changes and restart",t=>{
  const {state,root}=fixture(t)
  const firstSeenAt=1_000_000
  assert.equal(state.holdAutomatic("STR-1","one",undefined,null,firstSeenAt),true)
  assert.equal(state.get("one"),undefined)
  assert.deepEqual({mode:state.ownership("STR-1").mode,cardId:state.ownership("STR-1").cardId,firstSeenAt:state.ownership("STR-1").firstSeenAt},
    {mode:"manual",cardId:"one",firstSeenAt})
  assert.equal(state.holdAutomatic("STR-1","one",undefined,null,firstSeenAt+500),false)
  assert.equal(state.ownership("STR-1").firstSeenAt,firstSeenAt)
  const restarted=openState(root)
  try { assert.equal(restarted.ownership("STR-1").firstSeenAt,firstSeenAt) } finally { restarted.close() }
  state.setMode("STR-1","auto","one","manual")
  assert.equal(state.ownership("STR-1").firstSeenAt,firstSeenAt)
  state.setMode("STR-1","manual","one","auto")
  assert.equal(state.ownership("STR-1").firstSeenAt,firstSeenAt)
  state.setMode("STR-1","paused","one","manual")
  assert.equal(state.ownership("STR-1").firstSeenAt,firstSeenAt)
  state.setMode("STR-1","auto","one","paused")
  assert.equal(state.ownership("STR-1").firstSeenAt,firstSeenAt)
  assert.throws(()=>state.setMode("STR-1","auto","replacement","auto"),/Task ID changed/)
  assert.equal(state.ownership("STR-1").firstSeenAt,firstSeenAt)
})

test("claim window expires 600000 ms after firstSeenAt and never inherits it across card IDs or review cycles",t=>{
  const {state}=fixture(t)
  const firstSeenAt=2_000_000
  state.holdAutomatic("STR-1","one",undefined,null,firstSeenAt)
  state.setMode("STR-1","auto","one","manual")
  const job={id:"one",key:"STR-1",phase:"queued",cycle:1,createdAt:firstSeenAt+1_000}
  const ownership=state.ownership("STR-1")
  assert.equal(claimWindowElapsed(job,firstSeenAt+599_999,ownership),false)
  assert.equal(claimWindowElapsed(job,firstSeenAt+600_000,ownership),true)
  assert.equal(claimWindowElapsed({...job,id:"replacement"},firstSeenAt+600_000,ownership),false)
  assert.equal(claimWindowElapsed({...job,id:"replacement"},firstSeenAt+1_000+600_000,ownership),true)
  assert.equal(claimWindowElapsed({...job,cycle:2},firstSeenAt,ownership),true)
  assert.equal(claimWindowElapsed({...job,phase:"claiming"},firstSeenAt,ownership),true)
  assert.equal(claimWindowElapsed(job,firstSeenAt+600_000,{cardId:"one",firstSeenAt:null}),false)
  assert.equal(claimWindowElapsed(job,firstSeenAt+1_000+600_000,{cardId:"one",firstSeenAt:null}),true)
})

test("priority hold keeps the earliest valid observation for the same card",t=>{
  const {state}=fixture(t)
  const createdAt=3_000_000
  state.add({id:"one",key:"STR-1",phase:"queued",cycle:1,sourceColumn:"todo",createdAt})
  const job=state.get("one")
  assert.equal(state.holdAutomatic(job.key,job.id,job,null,createdAt+540_000),true)
  assert.equal(state.ownership(job.key).firstSeenAt,createdAt)
  state.setMode(job.key,"auto",job.id,"manual")
  const ownership=state.ownership(job.key)
  assert.equal(claimWindowElapsed(job,createdAt+599_999,ownership),false)
  assert.equal(claimWindowElapsed(job,createdAt+600_000,ownership),true)
})

test("claim window accepts missing ownership and missing job id without throwing",t=>{
  const {state}=fixture(t)
  const createdAt=4_000_000
  assert.equal(claimWindowElapsed({phase:"queued",cycle:1,createdAt},createdAt+1),false)
  state.holdAutomatic("STR-1","one",undefined,null,createdAt)
  const ownership=state.ownership("STR-1")
  assert.equal(claimWindowElapsed({phase:"queued",cycle:1,id:undefined,createdAt},createdAt+1,ownership),false)
  assert.equal(claimWindowElapsed({phase:"queued",cycle:1,id:"one",createdAt},createdAt+600_000,null),true)
})

test("legacy manual ownership without a card binds the first P0 card once",t=>{
  const {state}=fixture(t)
  state.setMode("STR-1","manual")
  const legacy=state.ownership("STR-1")
  assert.equal(legacy.cardId,null)
  assert.equal(legacy.firstSeenAt,null)
  const firstAt=5_000_000
  assert.equal(state.holdAutomatic("STR-1","one",undefined,legacy.updatedAt,firstAt),false)
  assert.equal(state.ownership("STR-1").mode,"manual")
  assert.equal(state.ownership("STR-1").cardId,"one")
  assert.equal(state.ownership("STR-1").firstSeenAt,firstAt)

  assert.equal(state.holdAutomatic("STR-1","two",undefined,state.ownership("STR-1").updatedAt,firstAt+1_000),false)
  assert.equal(state.ownership("STR-1").cardId,"one")
  assert.equal(state.ownership("STR-1").firstSeenAt,firstAt)

  state.setMode("STR-1","auto","one","manual")
  assert.equal(state.ownership("STR-1").firstSeenAt,firstAt)
  assert.equal(state.holdAutomatic("STR-1","one",undefined,state.ownership("STR-1").updatedAt,firstAt+2_000),true)
  assert.equal(state.ownership("STR-1").mode,"manual")
  assert.equal(state.ownership("STR-1").firstSeenAt,firstAt)
})

test("supervisor bounds repeated startup failures and resets on new container",()=>{
  let state=nextCrashState(null,"a",1000)
  for(let i=1;i<=3;i++)state=nextCrashState(state,"a",1000+i*10000)
  assert.equal(state.state,"circuit_open")
  assert.equal(nextCrashState(state,"b",31001).failures,0)
  assert.equal(nextCrashState(state,"a",400000).failures,0)
})
