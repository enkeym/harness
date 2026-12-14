import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { lockFiles, lockIdentity, runtimeLocks } from "../locks.mjs"
import { lockBusy } from "../runtime.mjs"

test("different profiles sharing one board or canonical repository share the same kernel lock",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"autopilot-shared-"))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const config=(team,project,host="GITLAB.TEST")=>({gantus:{origin:"https://gantus.test",teamId:team},host,project})
  const a=lockFiles(root,config("a","team/project"))
  const b=lockFiles(root,config("a","team/other"))
  const c=lockFiles(root,config("b","team/project","gitlab.test"))
  assert.equal(a.boardFile,b.boardFile)
  assert.equal(a.repositoryFile,c.repositoryFile)
  assert.notEqual(a.boardFile,c.boardFile)
  assert.notEqual(a.repositoryFile,b.repositoryFile)
  const holder=spawn("flock",["-x",a.boardFile,"sh","-c","echo held; sleep 1"],{stdio:["ignore","pipe","ignore"]})
  const closed=once(holder,"close")
  await once(holder.stdout,"data")
  assert.equal(lockBusy(b.boardFile),true)
  assert.equal(lockBusy(c.boardFile),false)
  await closed
  assert.equal(lockBusy(a.boardFile),false)
  assert.throws(()=>runtimeLocks(config("a","team/project"),{}),/identity changed/)
})
