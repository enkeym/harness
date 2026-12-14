import fs from "node:fs"
import path from "node:path"
import { folder, checkout, fail } from "./project.mjs"
import { readJSON, lockBusy, jobLock, executionPending, executionLock, writerDataDirectory } from "./runtime.mjs"
import { handoffStatus } from "./ownership.mjs"
import { sessionStatus } from "./session-policy.mjs"

export const cycleDir = (c, job, cycle=job.cycle) => path.join(folder(c,job),"cycle-"+cycle)
export const manualLock = (c, job) => path.join(folder(c,job),"manual.lock")
export const controlLock = (c, key) => path.join(c.root,"ownership-locks",key+".lock")
function sessionRecord(c, job, cycle, dir, selector) {
  const current = cycle === job.cycle
  try {
    const data = writerDataDirectory(dir)
    const session = readJSON(path.join(data, "session.json"))
    if (!session) return null
    if (selector !== undefined && session.sessionID !== selector) return null
    if (session.cycle !== cycle || session.root !== checkout(c, job) || !/^ses_[A-Za-z0-9_-]+$/.test(session.sessionID ?? ""))
      throw new Error("Session identity mismatch")
    let scope = null, metadataError = null
    try { scope = readJSON(path.join(data, "scope.json")) } catch { metadataError = "invalid_scope_record" }
    let lastTurn = null
    try { lastTurn = readJSON(path.join(dir, "turn.json")) } catch { lastTurn = { outcome: "invalid_turn_record" } }
    return { sessionID: session.sessionID, cycle, current, branch: scope?.branch ?? (current ? job.branch : null), lastTurn, metadataError, logDir: dir,
      ...(data !== dir ? { writerBackend: "docker" } : {}) }
  } catch {
    return { sessionID: null, cycle, current, error: "invalid_session_record", logDir: dir }
  }
}

function currentSession(c, job) {
  const dir = cycleDir(c, job)
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null
  return sessionRecord(c, job, job.cycle, dir)
}

export function sessionHistory(c,job,selector) {
  const root=folder(c,job)
  if (!fs.existsSync(root)) return []
  const rows=[]
  for (const entry of fs.readdirSync(root,{withFileTypes:true})) {
    if (!entry.isDirectory() || !/^cycle-[1-9]\d*$/.test(entry.name)) continue
    const cycle=Number(entry.name.slice(6)), dir=path.join(root,entry.name)
    if (!Number.isSafeInteger(cycle) || cycle>job.cycle) continue
    const session = sessionRecord(c, job, cycle, dir, selector)
    if (session) rows.push(session)
  }
  return rows.sort((a,b)=>b.cycle-a.cycle)
}
export function resolveSession(c,state,selector,{currentOnly=false,allowKeyWithoutSession=false}={}) {
  if(typeof selector!=="string"||!selector) fail("Specify task or OpenCode session ID")
  const job=state.byKey(selector)
  if (job) {
    const current = currentSession(c, job)
    const session = current?.sessionID ? current : null
    if (!session&&!allowKeyWithoutSession) fail("No recorded current OpenCode session")
    return {job,session:session??null}
  }
  if (!/^ses_[A-Za-z0-9_-]+$/.test(selector??"")) fail("Unknown task or OpenCode session ID")
  const matches=[]
  for (const item of state.all()) for (const session of sessionHistory(c,item,selector))
    if (session.sessionID===selector) matches.push({job:item,session})
  if (matches.length!==1) fail("Unknown or ambiguous OpenCode session ID in this profile")
  if (currentOnly&&!matches[0].session.current) fail("Historical session is read-only; select the current task/session")
  return matches[0]
}
export function describeSession(c,state,job,{running,health,now=Date.now(),includeHistory=true}={}) {
  const sessions=includeHistory ? sessionHistory(c,job) : [currentSession(c,job)].filter(Boolean)
  const current=sessions.find(row=>row.current)
  let turn=current?.lastTurn??null
  if(!current) try { turn=readJSON(path.join(cycleDir(c,job),"turn.json")) } catch { turn={outcome:"invalid_turn_record"} }
  const mode=state.mode(job.key,job.id), manualOpen=lockBusy(manualLock(c,job))
  const workerActive=lockBusy(jobLock(c,job)), executionActive=lockBusy(executionLock(c,job))
  const pending=!workerActive&&!executionActive&&executionPending(c,job)
  const active=workerActive||executionActive||pending||manualOpen
  const handoff=handoffStatus(c,state,job.key,{job,mode,active})
  const draining=pending&&!workerActive&&!executionActive
  const status=draining?"draining":sessionStatus({job,mode,manualOpen,workerActive,executionActive,running,health,turn,sessionID:current?.sessionID,now,handoff:handoff.handoff})
  return {sessionID:current?.sessionID??null,sessionStatus:current?.error&&!active?"session_record_invalid":status,
    sessions:sessions.map(row=>({...row,status:row.error?"session_record_invalid":row.current?status:"historical"})),
    mode,active,manualOpen,handoff:manualOpen?"manual_open":draining?"draining":mode==="auto"?null:handoff.handoff,
    checkout:handoff.checkout,lastTurn:turn,retryAt:job.retryAt??null}
}
