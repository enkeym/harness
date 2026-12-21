import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {createHash} from "node:crypto"
import {spawn,spawnSync} from "node:child_process"
import {once} from "node:events"
import {setTimeout as sleep} from "node:timers/promises"
import {openState,hash} from "../state.mjs"
import {checkout, git, requirementsFingerprint} from "../project.mjs"
import {cycleDir} from "../sessions.mjs"
import {agent,atomicJSON,jobLock,executionLock,lockBusy,publish,receipt} from "../runtime.mjs"
import { configureDockerRuntime } from "../controller.mjs"
import { writeReadinessConfirmation } from "../readiness-verifier.mjs"
import { dockerOptions, launchServe } from "./docker-controller-fixture.mjs"
import {createEvidenceSnapshot,snapshotFileFor} from "../../opencode/tasker-evidence.mjs"

const controller=new URL("../controller.mjs",import.meta.url).pathname
const dockerTestImage = process.env.TASKER_TEST_CONTROLLER_IMAGE
function fixture(t, profile = {}) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"tasker-cli-session-"))
  const cidDir=fs.mkdtempSync(path.join(home,"containers-"))
  const cleanups=[]
  let state
  t.after(async()=>{
    while(cleanups.length)await cleanups.pop()()
    if(state)await state.close()
    fs.rmSync(home,{recursive:true,force:true})
  })
  const remote="git@gitlab.test:team/project.git", origin="https://gantus.test", team="board"
  const root=path.join(home,".local/state/harness/tasker",hash([origin,team,remote]))
  const c={root}, file=path.join(home,"test.json"), bin=path.join(home,"bin"), marker=path.join(home,"manual.json")
  const locks=path.join(home,"runtime-locks")
  fs.mkdirSync(bin,{recursive:true})
  fs.mkdirSync(locks)
  for(const name of ["board.lock","repository.lock"])fs.writeFileSync(path.join(locks,name),"")
  fs.writeFileSync(file,JSON.stringify({enabled:true,backend:"docker",remote,baseBranch:"main",branchPrefix:"feature",envFile:"test.env",...profile}),{mode:0o600})
  fs.writeFileSync(path.join(home,"test.env"),"GANTUS_BASE_URL="+origin+"\nGANTUS_TEAM_ID="+team+"\nGANTUS_USER_ID=42\nGANTUS_SESSION_COOKIE=session=x\nGANTUS_REVIEW_COLUMN_ID=review\nGANTUS_REVIEW_FROM_COLUMN_IDS=work\nGITLAB_TOKEN=test-token\n",{mode:0o600})
  // A deterministic CLI fixture: native help is separately verified against pinned OpenCode in CI.
  fs.writeFileSync(path.join(bin,"opencode"),"#!/usr/bin/env node\n"+[
    'const fs=require("node:fs"),path=require("node:path")',
    'const args=process.argv.slice(2)',
    'if(args.includes("--help")){console.log("--session --standalone");process.exit(0)}',
    'if(args[0]==="session"&&args[1]==="export"){console.log(JSON.stringify({id:args[2],sanitized:args.includes("--sanitize"),standalone:args.includes("--standalone")}));process.exit(0)}',
    'if(args[0]==="run"){fs.writeFileSync(path.join(process.env.HOME,"leader.pid"),String(process.pid));setInterval(()=>{},1000);return}',
    'const marker=path.join(process.env.HOME,"manual.json")',
    'fs.writeFileSync(marker,JSON.stringify({args,cwd:process.cwd(),scope:process.env.HARNESS_TASKER_SCOPE??null}))',
    'const timer=setInterval(()=>{if(fs.existsSync(path.join(process.env.HOME,"exit-manual"))){clearInterval(timer);process.exit(0)}},25)'
  ].join("\n")+"\n",{mode:0o700})
  const env={...process.env,HOME:home,PATH:bin+":"+process.env.PATH}
  delete env.HARNESS_TASKER_SCOPE
  state=openState(root)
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
  return {c,home,root,file,locks,cidDir,marker,dir,state,job,run,start,status,env,onCleanup:fn=>cleanups.push(fn)}
}
async function waitFor(fn,timeout=5000) {
  const end=Date.now()+timeout
  while(!fn()&&Date.now()<end)await sleep(25)
  assert.ok(fn(),"Expected condition not reached")
}

test("controller can report current sessions without including historical metadata", t => {
  const { c, job, run, status } = fixture(t)
  assert.deepEqual(status().sessions.map(row => row.sessionID), ["ses_cycle2", "ses_cycle1"])
  fs.writeFileSync(path.join(cycleDir(c, job, 1), "scope.json"), "{invalid")
  const result = run("status", "--json", "--current")

  assert.equal(result.status, 0, result.stderr)
  const [current] = JSON.parse(result.stdout).jobs
  assert.equal(current.sessionID, "ses_cycle2")
  assert.deepEqual(current.sessions.map(row => row.sessionID), ["ses_cycle2"])
  assert.equal(status().sessions[1].metadataError, "invalid_scope_record")
})

test("a scoped profile cannot retry a saved task outside its configured keys", t => {
  const { job, run, state } = fixture(t, { taskKeys: ["STR-2"] })
  state.save(job, { phase: "blocked", blockedFrom: "building" })
  state.add({ id: "two", key: "STR-2", phase: "blocked", cycle: 1, blockedFrom: "building" })

  const excluded = run("retry", "STR-1")
  const included = run("retry", "STR-2")

  assert.notEqual(excluded.status, 0)
  assert.match(excluded.stderr, /outside the profile taskKeys/)
  assert.equal(state.get("one").phase, "blocked")
  assert.equal(included.status, 0, included.stderr)
  assert.equal(state.get("two").phase, "building")
})

test("retry after a card loss discards any receipt left by the stopped turn", t => {
  const { c, job, run, state } = fixture(t)
  state.save(job, { phase: "blocked", blockedFrom: "building", cardError: "Card no longer in work" })
  const ready = path.join(cycleDir(c, job, job.cycle), "ready.json")
  atomicJSON(ready, { verifiedAt: Date.now() })

  const result = run("retry", job.key)

  assert.equal(result.status, 0, result.stderr)
  assert.equal(state.get(job.id).phase, "building")
  assert.equal(fs.existsSync(ready), false)
})

test("an invalid task scope fails configuration instead of admitting other cards", t => {
  const { run } = fixture(t, { taskKeys: ["STR-*"] })
  const result = run("status", "--json")

  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /taskKeys/)
})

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
  assert.deepEqual(JSON.parse(old.stdout),{id:"ses_cycle1",sanitized:true,standalone:true})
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

test("new publication requires a stopped Build and a trusted publisher before reading the board", async t => {
  const { c, dir, state, job } = fixture(t)
  git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-m", "verified implementation")
  const head = git(dir, "rev-parse", "HEAD")
  const proof = { version: 1, id: job.id, cycle: job.cycle, sessionID: "ses_cycle2", root: dir, branch: job.branch, head, noChange: false, verifiedAt: 2 }
  const ready = state.save(job, { phase: "ready", proof })
  const cycle = cycleDir(c, ready)
  atomicJSON(path.join(cycle, "ready.json"), proof)
  const offline = { ...c, remote: git(dir, "remote", "get-url", "origin"), get gantus() { assert.fail("Publication accessed the board") } }

  await assert.rejects(publish(offline, state, ready), /Build turn is not confirmed/)
  atomicJSON(path.join(cycle, "turn.json"), { version: 2, phase: "build", stopConfirmed: true, outcome: "returned", code: 0, startedAt: 1, endedAt: 3 })
  await assert.rejects(publish(offline, state, ready), /Trusted GitLab\/Gantus publisher is unavailable/)
  assert.equal(state.get(job.id).phase, "ready")
})

test("an isolated build receipt rejects a replaced snapshot and a different Docker turn", async t => {
  const { c, dir, state, job } = fixture(t)
  const remote = git(dir, "remote", "get-url", "origin")
  git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-m", "verified")
  const head = git(dir, "rev-parse", "HEAD")
  const cycle = cycleDir(c, job)
  const data = path.join(cycle, "writer-output")
  fs.mkdirSync(data)
  const sessionID = "ses_cycle2"
  atomicJSON(path.join(data, "session.json"), { sessionID, root: dir, cycle: job.cycle })
  const writerTurn = "cc951950-4665-491a-980a-152acab5be2b"
  const readyFile = path.join(data, "ready.json")
  const evidenceFile = snapshotFileFor(readyFile)
  const proof = { version: 1, id: job.id, key: job.key, cycle: job.cycle, sessionID, root: dir, branch: job.branch, head, noChange: false, verifiedAt: 2, writerTurn }
  const input = "local-output.txt"
  const expected = "12 m\n"
  const task = { name: "", desc: "", checklist: [], attachments: [] }
  fs.appendFileSync(path.join(dir, ".git/info/exclude"), `\n/${input}\n`)
  fs.writeFileSync(path.join(dir, input), expected)
  const check = { sessionID, toolID: "measurement", kind: "command", outcome: "passed", claim: "Reports 12 m" }
  const evidence = {
    ...proof,
    startHead: head,
    turn: { writerTurn, messageID: "message", toolID: "tool" },
    acceptanceTask: { id: job.id, key: job.key, cycle: job.cycle, taskRevision: 0, requirements: hash([requirementsFingerprint(task), []]) },
    statuses: [{ id: "EV-01", text: check.claim, status: "VERIFIED", evidence: check }],
    receipts: { "EV-01": { ...check, text: check.claim, inputs: [[input, createHash("sha256").update(expected).digest("hex")]] } },
    review: { acceptance: "a".repeat(64) }
  }
  const snapshot = createEvidenceSnapshot(evidence)
  proof.evidence = { version: 1, file: path.basename(evidenceFile), digest: snapshot.digest }
  atomicJSON(readyFile, proof)
  atomicJSON(evidenceFile, snapshot)
  const turn = {
    version: 2, backend: "docker", containerId: "e".repeat(64), root: c.root, id: job.id, cycle: job.cycle,
    phase: "build", turn: writerTurn, stopConfirmed: true, outcome: "returned", code: 0, startedAt: 1, endedAt: 3
  }
  const turnFile = path.join(cycle, "turn.json")
  atomicJSON(turnFile, turn)
  const config = { ...c, remote, writerSocket: "/unused", get gantus() { assert.fail("Publication accessed the board") } }
  const ready = state.save(job, { phase: "ready", proof, startHead: head, task })

  await assert.rejects(publish(config, state, ready), /Independent readiness confirmation is missing or stale/)
  assert.deepEqual(receipt(config, ready), proof)
  assert.equal(receipt(config, { ...ready, taskRevision: 1 }), null)
  for (const invalid of [
    { ...evidence, acceptanceTask: undefined },
    { ...evidence, statuses: [] },
    { ...evidence, plan: { trackAcceptance: true, acceptance: { criteria: [
      { id: "AC-01", text: check.claim },
      { id: "AC-02", text: "The label fits at 375 px" }
    ] } } },
    { ...evidence, statuses: [{ ...evidence.statuses[0], evidence: { ...check, kind: "inspection" } }] }
  ]) {
    const invalidSnapshot = createEvidenceSnapshot(invalid)
    atomicJSON(evidenceFile, invalidSnapshot)
    atomicJSON(readyFile, { ...proof, evidence: { ...proof.evidence, digest: invalidSnapshot.digest } })
    assert.equal(receipt(config, ready), null)
  }
  atomicJSON(evidenceFile, snapshot)
  atomicJSON(readyFile, proof)
  const approvalDirectory = path.join(c.root, "readiness-confirmations")
  fs.mkdirSync(approvalDirectory, { mode: 0o700 })
  const trustedFile = path.join(approvalDirectory, writerTurn + ".json")
  const trusted = {
    ...c, remote, base: "main", writerSocket: config.writerSocket,
    env: { HOME: c.root, GITLAB_TOKEN: "publisher-fixture", GANTUS_SESSION_COOKIE: "session=publisher-fixture", MCP_SECRET: "not-for-publisher" }
  }
  configureDockerRuntime(trusted)
  const unconfiguredPublisher = { ...trusted, publisherEnv: null, get gantus() { assert.fail("Publication accessed the board") } }
  assert.equal(fs.readFileSync(path.join(dir, input), "utf8"), expected)
  const approval = { version: 1, requestDigest: hash({ controllerRoot: c.root, remote, base: "main", turn, snapshot }) }
  atomicJSON(path.join(data, writerTurn + ".json"), approval)
  await assert.rejects(publish(unconfiguredPublisher, state, ready), /Independent readiness confirmation is missing or stale/)
  fs.symlinkSync(path.join(data, writerTurn + ".json"), trustedFile)
  await assert.rejects(publish(unconfiguredPublisher, state, ready), /Independent readiness confirmation is missing or stale/)
  fs.unlinkSync(trustedFile)
  fs.writeFileSync(trustedFile, '{"version":1,', { mode: 0o600 })
  await assert.rejects(publish(unconfiguredPublisher, state, ready), /Independent readiness confirmation is missing or stale/)
  atomicJSON(trustedFile, approval)
  fs.chmodSync(trustedFile, 0o644)
  await assert.rejects(publish(unconfiguredPublisher, state, ready), /Independent readiness confirmation is missing or stale/)
  fs.chmodSync(trustedFile, 0o600)
  await assert.rejects(publish(unconfiguredPublisher, state, ready), /Trusted GitLab\/Gantus publisher is unavailable/)
  assert.deepEqual(trusted.publisherEnv, { HOME: c.root, GITLAB_TOKEN: "publisher-fixture" })
  assert.equal(typeof trusted.publisherOps.stage, "function")
  atomicJSON(turnFile, { ...turn, containerId: "f".repeat(64) })
  await assert.rejects(publish(unconfiguredPublisher, state, ready), /Independent readiness confirmation is missing or stale/)
  atomicJSON(turnFile, turn)

  const replacement = createEvidenceSnapshot({ ...evidence, changedFiles: ["replaced"] })
  const replacementProof = { ...proof, evidence: { ...proof.evidence, digest: replacement.digest } }
  atomicJSON(evidenceFile, replacement)
  atomicJSON(readyFile, replacementProof)
  await assert.rejects(publish(unconfiguredPublisher, state, ready), /Readiness receipt is missing or stale/)
  await assert.rejects(publish(unconfiguredPublisher, state, { ...ready, proof: replacementProof }), /Independent readiness confirmation is missing or stale/)
  atomicJSON(evidenceFile, snapshot)
  atomicJSON(readyFile, proof)
  fs.writeFileSync(path.join(dir, input), "12 cm\n")
  assert.equal(git(dir, "status", "--porcelain"), "")
  await assert.rejects(publish(unconfiguredPublisher, state, ready), /Readiness receipt is missing or stale/)
  fs.writeFileSync(path.join(dir, input), expected)
  for (const file of [readyFile, evidenceFile]) {
    fs.chmodSync(file, 0o644)
    await assert.rejects(publish(config, state, ready), /private runtime record/)
    fs.chmodSync(file, 0o600)
  }
  atomicJSON(evidenceFile, { ...snapshot, changedFiles: ["replaced"] })
  assert.equal(receipt(config, ready), null)
  await assert.rejects(publish(config, state, ready), /Readiness receipt is missing or stale/)

  atomicJSON(evidenceFile, snapshot)
  atomicJSON(turnFile, { ...turn, turn: "aa951950-4665-491a-980a-152acab5be2b" })
  assert.equal(receipt(config, ready), null)

  atomicJSON(turnFile, turn)
  const columns = [{ id: "work", status: "inprogress" }, { id: "review", status: "review" }]
  const card = { ...task, id: job.id, taskKey: job.key, columnId: "work", commentsEnabled: true }
  const events = [], comments = []
  let remoteHead = null, mr = null, failRemoteRead = true
  const publisher = {
    ...c, remote, writerSocket: trusted.writerSocket, confirmReadiness: trusted.confirmReadiness,
    get gantus() { assert.fail("Publication accessed the live board") },
    base: trusted.base, project: "team/project", publisherEnv: { HOME: c.root },
    publisherOps: {
      snapshot: () => ({ identity: { id: 7 }, work: columns[0], review: columns[1], board: { columns }, feedback: new Set(["review"]) }),
      exactCard: () => card,
      task: () => task,
      sameRequirements: (a, b) => requirementsFingerprint(a) === requirementsFingerprint(b),
      identity: () => 7,
      stage: () => ({ gitDir: dir, cleanup() {} }),
      verifyCommit: (_dir, sha) => assert.equal(sha, head),
      remoteHead() {
        if (failRemoteRead) {
          failRemoteRead = false
          throw Object.assign(Error("Remote read failed"), { code: "network", ambiguous: true })
        }
        return remoteHead
      },
      push(_dir, { head: sha, branch, expected }) {
        assert.deepEqual(state.get(job.id).publicationIntent, {
          version: 1, id: job.id, key: job.key, cycle: job.cycle, head, branch: job.branch,
          base: "main", project: "team/project", remote, mr: null
        })
        assert.deepEqual([sha, branch, expected], [head, job.branch, null])
        events.push("push")
        remoteHead = sha
        return { flag: "*" }
      },
      pages: () => mr ? [mr] : [],
      gitlab: (_c, endpoint) => endpoint.startsWith("repository/branches/")
        ? { name: job.branch, commit: { id: remoteHead } }
        : mr,
      gitlabWrite(_c, request) {
        assert.equal(request.method, "POST")
        events.push("MR")
        mr = {
          iid: 3, source_branch: job.branch, target_branch: "main", state: "opened",
          source_project_id: 1, target_project_id: 1, sha: head, description: task.desc, author: { id: 7 }
        }
        return mr
      },
      comments: () => comments,
      comment(_c, _card, body) {
        events.push("QA")
        comments.push({ body, authorId: 7 })
      },
      qa: () => comments.some(item => item.body.includes(head)),
      move(_c, _s, _card, target) {
        events.push("move")
        card.columnId = target.id
        throw Object.assign(Error("Lost response to move"), { code: "network" })
      }
    }
  }
  const publishable = state.save(ready, { task })
  await assert.rejects(publish(publisher, state, publishable), { message: "Remote read failed", code: "network", ambiguous: false })
  const retry = state.get(job.id)
  assert.equal(retry.phase, "ready")
  assert.equal(retry.publicationIntent, null)
  assert.deepEqual(events, [])
  await assert.rejects(publish(publisher, state, retry), { ambiguous: true, write: "move" })
  assert.deepEqual(events, ["push", "MR", "QA", "move"])
  const pending = state.get(job.id)
  assert.equal(pending.phase, "publishing")
  mr.sha = "a".repeat(head.length)
  await assert.rejects(publish(publisher, state, pending), /verified SHA/)
  assert.deepEqual(events, ["push", "MR", "QA", "move"])
  mr.sha = head
  remoteHead = "a".repeat(head.length)
  await assert.rejects(publish(publisher, state, pending), /Remote branch changed/)
  assert.deepEqual(events, ["push", "MR", "QA", "move"])
  remoteHead = head
  fs.unlinkSync(readyFile)
  publisher.confirmReadiness = () => assert.fail("Reconciliation requested new readiness confirmation")
  assert.equal((await publish(publisher, state, pending)).phase, "awaiting_review")
  assert.deepEqual(events, ["push", "MR", "QA", "move"])

  const feedback = [{ source: "gantus", id: "thread", body: "Recheck existing behavior" }]
  const feedbackSnapshot = createEvidenceSnapshot({
    ...evidence, noChange: true,
    acceptanceTask: { ...evidence.acceptanceTask, requirements: hash([requirementsFingerprint(task), feedback]) }
  })
  const feedbackProof = { ...proof, noChange: true, evidence: { ...proof.evidence, digest: feedbackSnapshot.digest } }
  atomicJSON(readyFile, feedbackProof)
  atomicJSON(evidenceFile, feedbackSnapshot)
  atomicJSON(trustedFile, {
    ...approval, requestDigest: hash({ controllerRoot: c.root, remote, base: trusted.base, turn, snapshot: feedbackSnapshot })
  })
  publisher.confirmReadiness = trusted.confirmReadiness
  card.columnId = "work"
  const previousPublication = { branch: job.branch, mr: mr.iid, publishedHead: head }
  const feedbackReady = state.save(state.get(job.id), { phase: "ready", proof: feedbackProof, previousPublication, feedback, returnColumn: "review" })
  await assert.rejects(publish(publisher, state, feedbackReady), { ambiguous: true, write: "move" })
  assert.deepEqual(events, ["push", "MR", "QA", "move", "move"])
  const restoring = state.get(job.id)
  assert.equal(restoring.publicationKind, "restore")
  fs.unlinkSync(readyFile)
  fs.unlinkSync(trustedFile)
  assert.equal((await publish(publisher, state, restoring)).phase, "awaiting_review")
  assert.deepEqual(events, ["push", "MR", "QA", "move", "move"])
})

test("a fresh Docker controller publishes and reconciles through the production clients", {
  skip: dockerTestImage ? false : "set TASKER_TEST_CONTROLLER_IMAGE to a built tasker/docker/Dockerfile image"
}, async t => {
  const f = fixture(t, { pollSeconds: 1 })
  const { c, home, dir, state, job, locks } = f
  const bin = path.join(home, "bin")
  const remote = git(dir, "remote", "get-url", "origin")
  const bare = path.join(home, "remote.git")
  git(home, "init", "--bare", bare)
  git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "verified")
  const head = git(dir, "rev-parse", "HEAD")
  fs.writeFileSync(path.join(bin, "fixture-ssh"), "#!/bin/sh\n" + `
case "$*" in
  *git-upload-pack*) exec git-upload-pack "$HOME/remote.git";;
  *git-receive-pack*) exec git-receive-pack "$HOME/remote.git";;
  *) exit 99;;
esac
`, { mode: 0o700 })
  fs.appendFileSync(path.join(home, "test.env"), `GIT_SSH_COMMAND=${path.join(bin, "fixture-ssh")}\n`)
  const task = { name: "Verified task", desc: "A verified change", priority: null, checklist: [], attachments: [] }
  const acceptance = { id: job.id, key: job.key, cycle: job.cycle, taskRevision: 0, requirements: hash([requirementsFingerprint(task), []]) }
  const turnId = "cc951950-4665-491a-980a-152acab5be2b"
  const cycle = cycleDir(c, job)
  const data = path.join(cycle, "writer-output")
  fs.mkdirSync(data)
  const sessionID = "ses_cycle2"
  const ready = {
    version: 1, id: job.id, key: job.key, cycle: job.cycle, sessionID, root: dir, branch: job.branch,
    head, noChange: false, verifiedAt: 2, writerTurn: turnId
  }
  const turn = {
    version: 2, backend: "docker", containerId: "e".repeat(64), root: c.root, id: job.id, cycle: job.cycle,
    phase: "build", turn: turnId, stopConfirmed: true, outcome: "returned", code: 0, startedAt: 1, endedAt: 3
  }
  const input = "verified.txt"
  fs.appendFileSync(path.join(dir, ".git/info/exclude"), `\n/${input}\n`)
  fs.writeFileSync(path.join(dir, input), "confirmed")
  const evidence = { sessionID, toolID: "check", kind: "command", outcome: "passed", claim: "Verified fixture input" }
  const snapshot = createEvidenceSnapshot({
    ...ready, startHead: head, turn: { writerTurn: turnId, messageID: "message", toolID: "ready" }, acceptanceTask: acceptance,
    statuses: [{ id: "EV-01", text: evidence.claim, status: "VERIFIED", evidence }],
    receipts: { "EV-01": { ...evidence, text: evidence.claim, inputs: [[input, createHash("sha256").update("confirmed").digest("hex")]] } },
    review: { acceptance: "a".repeat(64) }
  })
  const readyFile = path.join(data, "ready.json")
  const evidenceFile = snapshotFileFor(readyFile)
  ready.evidence = { version: 1, file: path.basename(evidenceFile), digest: snapshot.digest }
  atomicJSON(readyFile, ready)
  atomicJSON(evidenceFile, snapshot)
  atomicJSON(path.join(cycle, "turn.json"), turn)
  atomicJSON(path.join(data, "session.json"), { sessionID, root: dir, cycle: job.cycle })
  state.save(job, {
    phase: "building", sourceColumn: "todo", startHead: head, task, workerAttempt: "fixture",
    previousPublication: { branch: job.branch + "-previous", mr: 2, publishedHead: head }
  })

  fs.writeFileSync(path.join(bin, "curl"), "#!/usr/bin/env node\n" + `
const assert = require("node:assert/strict"), fs = require("node:fs")
const { execFileSync } = require("node:child_process")
const args = process.argv.slice(2), url = new URL(args.at(-1))
const route = decodeURIComponent(url.pathname), method = args[args.indexOf("--request") + 1]
const headers = fs.readFileSync(0, "utf8"), fixture = process.env.HOME + "/services.json"
const data = JSON.parse(fs.readFileSync(fixture, "utf8"))
const id = ${JSON.stringify(job.id)}, branch = ${JSON.stringify(job.branch)}
const sha = () => execFileSync("git", ["--git-dir=" + process.env.HOME + "/remote.git", "rev-parse", "refs/heads/" + branch], { encoding: "utf8" }).trim()
const body = () => JSON.parse(fs.readFileSync(args[args.indexOf("--data-binary") + 1].slice(1), "utf8"))
let result
if (url.host === "gitlab.test") {
  assert.equal(headers, "PRIVATE-TOKEN: test-token\\n")
  const project = "/api/v4/projects/team/project"
  if (route === "/api/v4/user" && method === "GET") result = { id: 7 }
  else if (route === project + "/repository/branches/" + branch && method === "GET") result = { name: branch, commit: { id: sha() } }
  else if (route === project + "/merge_requests" && method === "GET") result = data.mr ? [data.mr] : []
  else if (route === project + "/merge_requests" && method === "POST") {
    assert.equal(data.mr, null)
    const input = body()
    assert.equal(input.source_branch, branch)
    assert.equal(input.target_branch, "main")
    data.events.push("MR")
    result = data.mr = { iid: 3, source_branch: branch, target_branch: "main", state: "opened", source_project_id: 1, target_project_id: 1, sha: sha(), description: input.description, author: { id: 7 } }
  } else if (route === project + "/merge_requests/3" && method === "GET") result = data.mr
} else {
  assert.equal(url.host, "gantus.test")
  assert.match(headers, /^Cookie: session=x\\n/)
  if (route === "/api/auth/me" && method === "GET") result = { id: 42, employeeId: "fixture" }
  else if (route === "/api/data/bootstrap" && method === "GET") result = {
    departments: [{ id: "dep", teamComments: { Team: true } }],
    tasks: [{ ...${JSON.stringify(task)}, id, taskKey: ${JSON.stringify(job.key)}, dept: "dep", team: "Team", assignee: "fixture" }]
  }
  else if (route === "/api/kanban/boards/board" && method === "GET") result = {
    board: { id: "board", deptId: "dep", teamId: "board", teamName: "Team" },
    columns: [["todo", "todo"], ["work", "inprogress"], ["review", "review"]].map(([id, status]) => ({ id, status, boardId: "board" })),
    cards: [{ id, columnId: data.column }]
  }
  else if (method === "GET" && ["/api/data/tasks/" + id + "/checklist", "/api/attachments/" + id].includes(route)) result = []
  else if (route === "/api/data/tasks/" + id + "/comments" && method === "GET") result = data.comments
  else if (route === "/api/data/tasks/" + id + "/comments" && method === "POST") {
    data.events.push("QA")
    data.comments.push({ ...body(), authorId: 42 })
    result = {}
  } else if (route === "/api/kanban/cards/" + id && method === "PATCH") {
    assert.equal(data.column, "work")
    assert.equal(body().columnId, "review")
    data.events.push("move")
    data.column = "review"
    fs.writeFileSync(fixture, JSON.stringify(data))
    process.exit(7)
  }
}
assert.notEqual(result, undefined, method + " " + route)
if (method !== "GET") fs.writeFileSync(fixture, JSON.stringify(data))
process.stdout.write(JSON.stringify(result) + "\\n200")
`, { mode: 0o700 })
  const services = path.join(home, "services.json")
  atomicJSON(services, { events: [], column: "work", comments: [], mr: null })
  const run = (operation, ...args) => spawnSync("docker", [
    "run", "--rm", ...dockerOptions(home, locks), "--entrypoint", "flock",
    dockerTestImage, "/run/tasker/locks/repository.lock", "flock", "/run/tasker/locks/board.lock",
    "flock", path.join(c.root, "service.lock"),
    "node", "/opt/harness/tasker/controller.mjs", operation, path.join(home, "test.json"), ...args
  ], { encoding: "utf8", timeout: 30000 })
  const readServices = () => JSON.parse(fs.readFileSync(services, "utf8"))

  const blocked = run("worker", job.id, "fixture")
  assert.equal(blocked.status, 1, blocked.stderr)
  assert.equal(state.get(job.id).blockedFrom, "building")
  assert.equal(state.get(job.id).blockedKind, "readiness-confirmation")
  assert.equal(state.get(job.id).proof.writerTurn, turnId)
  assert.match(state.get(job.id).reason, /Independent readiness confirmation/)
  assert.deepEqual(readServices().events, [])
  assert.equal(git(home, "--git-dir=" + bare, "for-each-ref", "refs/heads"), "")
  const request = { controllerRoot: c.root, remote, base: "main", turn, snapshot }
  const approval = writeReadinessConfirmation({ root: c.root, request, trusted: structuredClone(request) })
  assert.equal(approval.ok, true, approval.reason)
  const serving = await launchServe(f, "serve")
  await waitFor(() => ["publishing", "awaiting_review"].includes(state.get(job.id).phase) &&
    readServices().events.length >= 3, 25000)
  await serving.stop()
  assert.ok(["publishing", "awaiting_review"].includes(state.get(job.id).phase), state.get(job.id).reason + " " + serving.stderr())
  assert.equal(state.get(job.id).blockedKind ?? null, null)
  assert.equal(state.get(job.id).proof.writerTurn, turnId)
  assert.deepEqual(readServices().events, ["MR", "QA", "move"])
  assert.equal(readServices().mr.sha, head)
  assert.match(readServices().comments[0].body, new RegExp("Tasker-Commit: " + head))
  assert.equal(git(home, "--git-dir=" + bare, "show-ref", "--heads"), `${head} refs/heads/${job.branch}`)
  fs.unlinkSync(readyFile)
  fs.unlinkSync(evidenceFile)

  for (let attempt = 0; attempt < 2; attempt++) {
    const reconciled = run("internal", "publish", job.id)
    assert.equal(reconciled.status, 0, reconciled.stderr)
    assert.equal(state.get(job.id).phase, "awaiting_review", state.get(job.id).reason)
    assert.equal(readServices().column, "review")
    assert.deepEqual(readServices().events, ["MR", "QA", "move"])
  }
})

test("a legacy turn in an earlier cycle still fences the current checkout",t=>{
  const {c,marker,job,run,status}=fixture(t)
  const previous=path.join(cycleDir(c,job,1),"turn.json")
  const outcomes=["running","returned"]

  assert.equal(run("pause","ses_cycle2").status,0)
  assert.equal(lockBusy(jobLock(c,job)),false)
  assert.equal(lockBusy(executionLock(c,job)),false)
  for(const outcome of outcomes){
    const turn={phase:"build",outcome}
    atomicJSON(previous,turn)
    assert.equal(status().sessionStatus,"draining")
    assert.notEqual(run("resume","ses_cycle2").status,0)
    assert.deepEqual(JSON.parse(fs.readFileSync(previous,"utf8")),turn)
  }
  fs.writeFileSync(previous,"{incomplete")
  assert.equal(status().sessionStatus,"draining")
  assert.notEqual(run("inspect","ses_cycle1").status,0)
  assert.equal(status().sessionID,"ses_cycle2")
  assert.equal(fs.existsSync(marker),false)
})

test("worker crash leaves the checkout draining after both process locks disappear",async t=>{
  const {c,home,marker,state,job,run,status,env}=fixture(t)
  const runtime=new URL("../runtime.mjs",import.meta.url).href
  const stateURL=new URL("../state.mjs",import.meta.url).href
  const program=`
    import {agent} from ${JSON.stringify(runtime)}
    import {openState} from ${JSON.stringify(stateURL)}
    const state=openState(${JSON.stringify(c.root)})
    await agent({root:${JSON.stringify(c.root)},timeout:30000,env:process.env},state,state.get("one"),"fixture","build")
  `
  const file=jobLock(c,job), execution=executionLock(c,job)
  const worker=spawn("flock",["-n","--no-fork",file,process.execPath,"--input-type=module","-e",program],{env,stdio:"ignore"})
  const done=once(worker,"close")
  t.after(async()=>{worker.kill("SIGKILL");await done})
  const leaderFile=path.join(home,"leader.pid")
  await waitFor(()=>fs.existsSync(leaderFile))
  const leader=Number(fs.readFileSync(leaderFile,"utf8"))
  try {
    assert.equal(run("pause",job.key).status,0)
    worker.kill("SIGKILL")
    await done
  } finally {
    try { process.kill(leader,"SIGKILL") } catch (error) { if (error.code!=="ESRCH") throw error }
  }
  await waitFor(()=>!lockBusy(file)&&!lockBusy(execution))

  assert.equal(status().sessionStatus,"draining")
  assert.notEqual(run("resume",job.key).status,0)
  assert.equal(run("manual",job.key).status,0)
  assert.notEqual(run("open",job.key).status,0)
  assert.notEqual(run("inspect","ses_cycle2").status,0)
  assert.equal(fs.existsSync(marker),false)
  state.save(state.get(job.id),{phase:"blocked",blockedFrom:"building",cycle:job.cycle+1})
  assert.equal(status().sessionStatus,"draining")
  state.setMode(job.key,"auto",job.id)
  const retry=run("retry",job.key)
  assert.notEqual(retry.status,0)
  assert.match(retry.stderr,/Job is still active/)
  assert.equal(state.get(job.id).phase,"blocked")
  const ready=state.save(state.get(job.id),{phase:"ready"})
  assert.throws(()=>agent(c,state,ready,"fixture","build"),/Previous OpenCode process/)
  const offline={...c,get gantus(){assert.fail("Publication attempted a board read while the checkout was fenced")}}
  assert.equal(await publish(offline,state,ready),ready)
})
