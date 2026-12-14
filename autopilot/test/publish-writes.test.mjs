import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { checkout as jobCheckout } from "../project.mjs"
import {
  PUBLICATION_INTENT_VERSION,
  configurePublisher,
  parseLsRemote,
  parsePushReport,
  publicationIntent,
  publishWrites,
  stageObjectDatabase
} from "../publish-writes.mjs"

const HEAD = "a".repeat(40)
const OLD = "b".repeat(40)
const FOREIGN = "c".repeat(40)
const branch = "feature/STR-1"

function job(overrides = {}) {
  return {
    id: "101",
    key: "STR-1",
    phase: "publishing",
    publicationKind: "create",
    cycle: 2,
    branch,
    task: { name: "Task", desc: "Description", checklist: [], attachments: [] },
    proof: { id: "101", cycle: 2, branch, head: HEAD, noChange: false },
    publicationIntent: {
      version: PUBLICATION_INTENT_VERSION,
      id: "101",
      key: "STR-1",
      cycle: 2,
      branch,
      base: "main",
      head: HEAD,
      project: "group/project",
      remote: "git@gitlab.example.com:group/project.git",
      mr: null
    },
    ...overrides
  }
}

function config(overrides = {}) {
  return {
    base: "main",
    project: "group/project",
    remote: "git@gitlab.example.com:group/project.git",
    root: "/tmp/autopilot-publish-test",
    publisherEnv: { HOME: "/tmp/autopilot-publisher", PATH: "/usr/bin" },
    ...overrides
  }
}

function openMr(overrides = {}) {
  return {
    iid: 12,
    state: "opened",
    draft: false,
    work_in_progress: false,
    source_branch: branch,
    target_branch: "main",
    source_project_id: 1,
    target_project_id: 1,
    project_id: 1,
    sha: HEAD,
    description: "Description",
    author: { id: 7 },
    ...overrides
  }
}

function board(cardOverrides = {}) {
  const card = {
    id: "101",
    taskKey: "STR-1",
    name: "Task",
    desc: "Description",
    columnId: "work",
    assignee: "emp-1",
    commentsEnabled: true,
    ...cardOverrides
  }
  const columns = [
    { id: "work", name: "Work", status: "inprogress" },
    { id: "review", name: "Review", status: "review" }
  ]
  return {
    identity: { id: 7, employeeId: "emp-1" },
    board: { columns, cards: [card] },
    work: columns[0],
    review: columns[1],
    todo: { id: "todo" },
    feedback: new Set(["review"])
  }
}

function state(mode = "auto", current = job()) {
  return {
    mode: () => mode,
    get: () => current,
    meta: () => null,
    ownership: () => null
  }
}

function harness(overrides = {}) {
  const calls = []
  let remoteReads = 0
  const ops = {
    snapshot: () => board(),
    task: (_c, card) => ({
      name: card.name,
      desc: card.desc,
      priority: card.priority,
      checklist: [],
      attachments: []
    }),
    sameRequirements: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    exactCard: (s, j) => {
      const card = s.board.cards.find((c) => c.id === j.id)
      if (!card) throw Error("card missing")
      if (card.assignee !== s.identity.employeeId) throw Error("card is assigned to another employee")
      return card
    },
    stage: () => {
      calls.push(["stage"])
      return { gitDir: "/tmp/autopilot-trusted.git", bytes: 12, cleanup: () => calls.push(["cleanup"]) }
    },
    verifyCommit: (_gitDir, head) => {
      assert.equal(head, HEAD)
      return true
    },
    remoteHead: () => (remoteReads++ === 0 ? null : HEAD),
    ancestor: () => true,
    push: () => ({ flag: "*", summary: "[new branch]" }),
    pages: () => [],
    gitlab: () => {
      throw Error("unexpected GitLab read")
    },
    gitlabWrite: () => {
      throw Error("unexpected GitLab write")
    },
    identity: () => 7,
    comments: () => [],
    comment: () => calls.push(["comment"]),
    qa: () => true,
    move: (_c, _s, card, target) => calls.push(["move", card.id, target.id]),
    ...overrides
  }
  return { calls, ops }
}

function run(overrides = {}, options = {}) {
  const j = options.job ?? job()
  const s = options.state ?? state(options.mode ?? "auto", j)
  const h = harness(overrides)
  return { ...h, job: j, state: s, result: publishWrites(options.c ?? config(), s, j, h.ops) }
}

test("intent requires a durable create record matching the verified proof", () => {
  const c = config()
  const valid = publicationIntent(job(), c)
  assert.equal(valid.head, HEAD)
  assert.throws(() => publicationIntent(job({ phase: "ready" }), c), /publishing/)
  assert.throws(() => publicationIntent(job({ publicationKind: "restore" }), c), /create/)
  assert.throws(() => publicationIntent(job({ publicationIntent: null }), c), /intent/)
  assert.throws(
    () => publicationIntent(job({ publicationIntent: { ...job().publicationIntent, head: OLD } }), c),
    /intent head/
  )
  assert.throws(() => publicationIntent(job({ proof: { ...job().proof, noChange: true } }), c), /noChange/)
  assert.throws(
    () => publicationIntent(job({ publicationIntent: { ...job().publicationIntent, branch: "feature/STR-2" } }), c),
    /branch/
  )
  assert.throws(
    () => publicationIntent(job({ publicationIntent: { ...job().publicationIntent, mr: -1 } }), c),
    /mr/
  )
  assert.throws(
    () => publicationIntent(job({ publicationIntent: { ...job().publicationIntent, project: "other/project" } }), c),
    /project/
  )
})

test("a different durable intent with the same head prevents publication from starting", () => {
  const original = job()
  for (const changes of [{ mr: 12 }, { base: "other" }, { project: "other/project" }, { remote: "other" }, { key: "STR-2" }, { version: 99 }]) {
    const current = job({ publicationIntent: { ...original.publicationIntent, ...changes } })
    const { calls, ops } = harness()
    assert.throws(() => publishWrites(config(), state("auto", current), original, ops), /intent/i)
    assert.deepEqual(calls, [])
  }

  const otherBranch = "feature/other"
  const current = job({ branch: otherBranch, proof: { ...original.proof, branch: otherBranch },
    publicationIntent: { ...original.publicationIntent, branch: otherBranch } })
  const { calls, ops } = harness()
  assert.throws(() => publishWrites(config(), state("auto", current), original, ops), /intent/i)
  assert.deepEqual(calls, [])
})

test("an in-place intent replacement after the remote read prevents push", () => {
  const original = job()
  const { calls, ops } = harness({
    remoteHead: () => {
      original.publicationIntent.mr = 12
      return null
    },
    push: () => calls.push(["push"])
  })

  assert.throws(() => publishWrites(config(), state("auto", original), original, ops), /intent changed before push/i)
  assert.deepEqual(calls, [["stage"], ["cleanup"]])
})

for (const change of ["ownership ABA", "task", "proof", "revision"]) {
  test("publication refuses stale " + change + " after staging", () => {
    const original = job({ revision: 1 })
    let version = 1, writes = 0
    const s = state("auto", original)
    s.ownership = () => ({ updatedAt: version })
    const { ops } = harness({
      remoteHead: () => {
        if (change === "ownership ABA") version += 2
        if (change === "task") original.task.checklist.push({ id: "new", text: "New requirement" })
        if (change === "proof") original.proof.verifiedAt = 123
        if (change === "revision") original.revision++
        return null
      },
      push: () => { writes++; throw Error("unexpected push") }
    })
    assert.throws(() => publishWrites(config(), s, original, ops),
      change === "ownership ABA" ? /ownership changed/i : /intent changed/i)
    assert.equal(writes, 0)
  })
}

test("same-head intent changes stop each remaining publication write", () => {
  const mr = {
    iid: 12, state: "opened", draft: false, work_in_progress: false, source_branch: branch,
    target_branch: "main", source_project_id: 1, target_project_id: 1, project_id: 1,
    sha: HEAD, description: "Description", author: { id: 7 }
  }
  for (const write of ["MR creation", "MR description update", "QA comment", "card move"]) {
    const original = job()
    if (write !== "MR creation") original.publicationIntent.mr = mr.iid
    const replaceIntent = () => { original.publicationIntent = { ...original.publicationIntent, mr: 13 } }
    const { calls, ops } = harness({
      remoteHead: () => HEAD,
      pages: () => {
        replaceIntent()
        return []
      },
      gitlab: () => {
        if (write !== "MR description update") return mr
        replaceIntent()
        return { ...mr, description: "Old description" }
      },
      gitlabWrite: () => calls.push(["gitlabWrite"]),
      comments: () => {
        if (write === "QA comment") replaceIntent()
        return []
      },
      qa: () => {
        replaceIntent()
        return true
      }
    })
    assert.throws(() => publishWrites(config(), state("auto", original), original, ops), new RegExp("intent changed before " + write, "i"))
    assert.deepEqual(calls, write === "card move" ? [["stage"], ["comment"], ["cleanup"]] : [["stage"], ["cleanup"]])
  }
})

test("publication writes use the verified intent even if the caller's job object changes", () => {
  const original = job()
  const writes = []
  const mr = {
    iid: 12, state: "opened", draft: false, work_in_progress: false, source_branch: branch,
    target_branch: "main", source_project_id: 1, target_project_id: 1, project_id: 1,
    sha: HEAD, description: "Description", author: { id: 7 }
  }
  const { ops } = harness({
    remoteHead: () => HEAD,
    pages: () => {
      original.key = "STR-2"
      original.branch = "feature/other"
      original.proof.head = OLD
      return []
    },
    gitlabWrite: (_c, request) => {
      writes.push(request.json)
      return mr
    },
    gitlab: () => mr,
    comment: (_c, _card, body) => writes.push(body)
  })

  assert.equal(publishWrites(config(), state(), original, ops).moved, true)
  assert.equal(writes[0].title, "STR-1: Task")
  assert.equal(writes[0].source_branch, branch)
  assert.ok(writes[1].startsWith(`Проверка MR !12 (${branch})\n`))
  assert.ok(writes[1].endsWith("Autopilot-Commit: " + HEAD))
})

test("ls-remote and push reports accept exactly one expected ref update", () => {
  assert.equal(parseLsRemote("", `refs/heads/${branch}`), null)
  assert.equal(parseLsRemote(`${HEAD}\trefs/heads/${branch}\n`, `refs/heads/${branch}`), HEAD)
  assert.throws(
    () => parseLsRemote(`${HEAD}\trefs/heads/other\n`, `refs/heads/${branch}`),
    /unexpected ref/
  )
  assert.throws(
    () => parseLsRemote(`${HEAD}\trefs/heads/${branch}\n${OLD}\trefs/heads/${branch}\n`, `refs/heads/${branch}`),
    /multiple/
  )
  assert.deepEqual(
    parsePushReport(`*\t${HEAD}:refs/heads/${branch}\t[new branch]\n`, { head: HEAD, branch }),
    { flag: "*", summary: "[new branch]" }
  )
  assert.deepEqual(
    parsePushReport(`=\t${HEAD}:refs/heads/${branch}\t[up to date]\n`, { head: HEAD, branch }),
    { flag: "=", summary: "[up to date]" }
  )
  assert.throws(
    () => parsePushReport(`+\t${HEAD}:refs/heads/${branch}\tforced update\n`, { head: HEAD, branch }),
    /forced/
  )
  assert.throws(
    () => parsePushReport(`!\t${HEAD}:refs/heads/${branch}\t[rejected]\n`, { head: HEAD, branch }),
    /rejected/
  )
  assert.throws(
    () => parsePushReport(`*\t${OLD}:refs/heads/${branch}\t[new branch]\n`, { head: HEAD, branch }),
    /source SHA/
  )
  assert.throws(
    () => parsePushReport(`*\t${HEAD}:refs/heads/other\t[new branch]\n`, { head: HEAD, branch }),
    /unexpected ref/
  )
})

test("new branch pushes the exact SHA, creates one MR, confirms QA and moves the card", () => {
  const created = openMr()
  const recorded = []
  const { result } = run({
    gitlabWrite: (c, request) => {
      recorded.push(["gitlabWrite", request.method, request.endpoint, request.json])
      return created
    },
    gitlab: (_c, endpoint) => {
      assert.equal(endpoint, "merge_requests/12")
      return created
    }
  })
  assert.equal(result.push, "created")
  assert.equal(result.mr, 12)
  assert.equal(result.qa, "posted")
  assert.equal(result.moved, true)
  assert.equal(result.merged, "disabled")
  assert.deepEqual(recorded[0], ["gitlabWrite", "POST", "merge_requests", {
    source_branch: branch,
    target_branch: "main",
    title: "STR-1: Task",
    description: "Description"
  }])
})

// Unlike independent work-column snapshots, the merge fixture observes the
// actual transition to review and permits changes after that transition.
function mergeHarness(overrides = {}, afterMove = {}) {
  let moved = false
  return harness({
    ...overrides,
    snapshot: () => board(moved ? { columnId: "review", ...afterMove } : {}),
    move: (...args) => {
      overrides.move?.(...args)
      moved = true
    }
  })
}
function runMerge(overrides = {}, afterMove = {}) {
  const { ops } = mergeHarness(overrides, afterMove)
  return { result: publishWrites(config({ autoMerge: true }), state(), job(), ops) }
}

test("autoMerge merges the published MR after the card reaches review", () => {
  const created = openMr()
  const events = []
  let merged = false
  const { result } = runMerge({
    mergeAccess: () => 40,
    move: () => events.push("move"),
    gitlabWrite: (_c, request) => {
      if (request.method === "POST") return created
      events.push("merge")
      assert.equal(request.method, "PUT")
      assert.equal(request.endpoint, "merge_requests/12/merge")
      assert.deepEqual(request.json, { sha: HEAD })
      assert.equal(request.write, "merge")
      merged = true
      return { ...created, state: "merged" }
    },
    gitlab: (_c, endpoint) => {
      assert.equal(endpoint, "merge_requests/12")
      return merged ? { ...created, state: "merged" } : created
    }
  })
  assert.equal(result.merged, "merged")
  assert.deepEqual(events, ["move", "merge"])
})

test("autoMerge refuses publication without merge access before any write", () => {
  const { calls, ops } = harness({ mergeAccess: () => 20 })
  assert.throws(
    () => publishWrites(config({ autoMerge: true }), state(), job(), ops),
    /Developer/
  )
  assert.deepEqual(calls, [])
})

test("autoMerge keeps a definite merge rejection distinct from an ambiguous write", () => {
  const denied = Object.assign(new Error("GitLab rejected the mutation"), { code: "http", ambiguous: false })
  const { ops } = mergeHarness({
    mergeAccess: () => 40,
    gitlab: () => openMr(),
    gitlabWrite: (_c, request) => {
      if (request.method === "POST") return openMr()
      throw denied
    }
  })
  assert.throws(
    () => publishWrites(config({ autoMerge: true }), state(), job(), ops),
    error =>
      error.write === "merge" &&
      error.ambiguous === false &&
      error.code === "http" &&
      /merge it manually or disable autoMerge/.test(error.message)
  )
})

test("autoMerge does not block publication when GitLab withholds the access level", () => {
  const created = openMr()
  let merged = false
  const { result } = runMerge({
    mergeAccess: () => null,
    move: () => {},
    gitlabWrite: (_c, request) => {
      if (request.method === "POST") return created
      merged = true
      return { ...created, state: "merged" }
    },
    gitlab: () => merged ? { ...created, state: "merged" } : created
  })
  assert.equal(result.merged, "merged")
})

test("autoMerge accepts a merge only at the verified published SHA", () => {
  const created = openMr()
  let merged = false
  const { ops } = mergeHarness({
    mergeAccess: () => 40,
    gitlabWrite: (_c, request) => {
      if (request.method === "POST") return created
      merged = true
      return { ...created, state: "merged" }
    },
    gitlab: () => merged ? { ...created, state: "merged", sha: OLD } : created
  })
  assert.throws(
    () => publishWrites(config({ autoMerge: true }), state(), job(), ops),
    error => error.write === "merge" && error.ambiguous === true
  )
})

for (const [label, change, reason] of [
  ["changed assignee", { assignee: "emp-2" }, /assigned/],
  ["changed column", { columnId: "work" }, /review/],
  ["changed requirements", { desc: "New requirements" }, /requirements/],
  ["comments disabled", { commentsEnabled: false }, /comments/]
]) {
  test("autoMerge refuses " + label + " after card move", () => {
    let writes = 0
    const { ops } = mergeHarness({
      mergeAccess: () => 40,
      gitlab: () => openMr(),
      gitlabWrite: (_c, request) => {
        if (request.method === "POST") return openMr()
        writes++
        throw Error("unexpected merge")
      }
    }, change)
    assert.throws(() => publishWrites(config({ autoMerge: true }), state(), job(), ops), reason)
    assert.equal(writes, 0)
  })
}

for (const [label, change] of [
  ["IID", { iid: 13 }],
  ["source branch", { source_branch: "feature/other" }],
  ["target branch", { target_branch: "develop" }],
  ["author", { author: { id: 8 } }],
  ["SHA", { sha: OLD }],
  ["draft", { draft: true }]
]) {
  test("autoMerge rejects changed MR " + label + " before mutation", () => {
    let moved = false, writes = 0
    const { ops } = mergeHarness({
      mergeAccess: () => 40,
      move: () => { moved = true },
      gitlab: () => openMr(moved ? change : {}),
      gitlabWrite: (_c, request) => {
        if (request.method === "POST") return openMr()
        writes++
        throw Error("unexpected merge")
      }
    })
    assert.throws(() => publishWrites(config({ autoMerge: true }), state(), job(), ops))
    assert.equal(writes, 0)
  })
}

test("autoMerge classifies a lost confirmation as ambiguous", () => {
  let merged = false
  const { ops } = mergeHarness({
    mergeAccess: () => 40,
    gitlabWrite: (_c, request) => {
      if (request.method === "POST") return openMr()
      merged = true
      return openMr({ state: "merged" })
    },
    gitlab: () => {
      if (merged) throw Object.assign(Error("confirmation lost"), { code: "network" })
      return openMr()
    }
  })
  assert.throws(() => publishWrites(config({ autoMerge: true }), state(), job(), ops),
    error => error.write === "merge" && error.ambiguous === true && error.code === "network")
  assert.equal(merged, true)
})

test("an ancestor remote head is fast-forwarded with a lease on the observed SHA", () => {
  let lease
  let reads = 0
  const { result } = run({
    remoteHead: () => (reads++ === 0 ? OLD : HEAD),
    ancestor: (_gitDir, older, newer) => {
      assert.equal(older, OLD)
      assert.equal(newer, HEAD)
      return true
    },
    push: (_gitDir, input) => {
      lease = input
      return { flag: " ", summary: `${OLD}..${HEAD}` }
    },
    pages: () => [{ iid: 12, state: "opened", target_branch: "main" }],
    gitlab: () => ({
      iid: 12,
      state: "opened",
      draft: false,
      work_in_progress: false,
      source_branch: branch,
      target_branch: "main",
      source_project_id: 1,
      target_project_id: 1,
      project_id: 1,
      sha: HEAD,
      description: "Description",
      author: { id: 7 }
    })
  })
  assert.equal(result.push, "fast-forwarded")
  assert.equal(lease.expected, OLD)
  assert.equal(lease.head, HEAD)
  assert.equal(lease.branch, branch)
})

test("a foreign or divergent remote head is refused before any write", () => {
  assert.throws(
    () =>
      run({
        remoteHead: () => FOREIGN,
        ancestor: () => false
      }),
    (error) => error.write === undefined && /foreign|divergent/i.test(error.message)
  )
  const { calls } = harness()
  assert.equal(calls.length, 0)
})

test("an identical remote head skips push and adopts the one exact MR", () => {
  const mr = {
    iid: 12,
    state: "opened",
    draft: false,
    work_in_progress: false,
    source_branch: branch,
    target_branch: "main",
    source_project_id: 1,
    target_project_id: 1,
    project_id: 1,
    sha: HEAD,
    description: "Description",
    author: { id: 7 }
  }
  let pushes = 0
  const { result } = run({
    remoteHead: () => HEAD,
    push: () => {
      pushes++
      throw Error("push must not run")
    },
    pages: () => [{ iid: 12, state: "opened", target_branch: "main" }],
    gitlab: () => mr
  })
  assert.equal(pushes, 0)
  assert.equal(result.push, "unchanged")
  assert.equal(result.mr, 12)
})

test("a known feedback MR is reused and its description updated without creating another", () => {
  const existing = {
    iid: 12,
    state: "opened",
    draft: false,
    work_in_progress: false,
    source_branch: branch,
    target_branch: "main",
    source_project_id: 1,
    target_project_id: 1,
    project_id: 1,
    sha: HEAD,
    description: "Old description",
    author: { id: 7 }
  }
  const j = job()
  j.publicationIntent = { ...j.publicationIntent, mr: 12 }
  let current = existing
  const updates = []
  const { calls, result } = run(
    {
      pages: () => assert.fail("feedback MR must not be looked up by branch"),
      gitlab: () => current,
      gitlabWrite: (c, request) => {
        updates.push(request)
        current = { ...current, description: "Description" }
        return current
      }
    },
    { job: j }
  )
  assert.equal(result.mr, 12)
  assert.equal(updates.length, 1)
  assert.equal(updates[0].method, "PUT")
  assert.equal(updates[0].endpoint, "merge_requests/12")
  assert.deepEqual(updates[0].json, { description: "Description" })
  assert.ok(calls.some((call) => call[0] === "move" && call[1] === "101"))
})

test("an ambiguous push stops before MR, QA and move", () => {
  let mrWrites = 0
  let comments = 0
  let moves = 0
  assert.throws(
    () =>
      run({
        push: () => {
          const error = Error("Git network unavailable; retry scheduled")
          error.code = "network"
          error.ambiguous = true
          throw error
        },
        gitlabWrite: () => {
          mrWrites++
        },
        comment: () => {
          comments++
        },
        move: () => {
          moves++
        }
      }),
    (error) => {
      assert.equal(error.ambiguous, true)
      assert.equal(error.write, "push")
      return true
    }
  )
  assert.equal(mrWrites + comments + moves, 0)
})

test("an ambiguous MR POST stops before QA and move and is not retried", () => {
  let writes = 0
  assert.throws(
    () =>
      run({
        gitlabWrite: () => {
          writes++
          const error = Error("GitLab did not confirm the request")
          error.ambiguous = true
          throw error
        }
      }),
    (error) => error.ambiguous === true && error.write === "mr"
  )
  assert.equal(writes, 1)
})

test("ownership or phase changes before QA block the remaining writes", () => {
  let modes = 0
  const s = state("auto", job())
  s.mode = () => (modes++ < 1 ? "auto" : "manual")
  const { calls, ops } = harness({
    remoteHead: () => HEAD,
    pages: () => [{ iid: 12, state: "opened", target_branch: "main" }],
    gitlab: () => ({
      iid: 12,
      state: "opened",
      draft: false,
      work_in_progress: false,
      source_branch: branch,
      target_branch: "main",
      source_project_id: 1,
      target_project_id: 1,
      project_id: 1,
      sha: HEAD,
      description: "Description",
      author: { id: 7 }
    })
  })
  assert.throws(() => publishWrites(config(), s, job(), ops), /[Oo]wnership/)
  assert.equal(calls.some((call) => ["comment", "move"].includes(call[0])), false)
})

for (const [change, reason] of [
  [{ assignee: "emp-2" }, /assigned/],
  [{ columnId: "review" }, /work/],
  [{ id: "replacement" }, /card missing/],
  [{ desc: "Updated requirements" }, /requirements/],
  [{ commentsEnabled: false }, /comments/]
]) {
  test("a stale card prevents the first remote push: " + JSON.stringify(change), () => {
    let pushes = 0
    let remoteRead = false
    const { ops, calls } = harness({
      remoteHead: () => { remoteRead = true; return null },
      snapshot: () => board(remoteRead ? change : {}),
      push: () => { pushes++; throw Error("unexpected push") }
    })
    assert.throws(() => publishWrites(config(), state(), job(), ops), reason)
    assert.equal(pushes, 0)
    assert.deepEqual(calls, [["stage"], ["cleanup"]])
  })
}

test("an existing MR is not updated if the card changed during its lookup", () => {
  let lookedUp = false
  let writes = 0
  const j = job()
  j.publicationIntent = { ...j.publicationIntent, mr: 12 }
  const { ops } = harness({
    remoteHead: () => HEAD,
    snapshot: () => board(lookedUp ? { assignee: "emp-2" } : {}),
    gitlab: () => {
      lookedUp = true
      return {
        iid: 12, state: "opened", source_branch: branch, target_branch: "main",
        source_project_id: 1, target_project_id: 1, sha: HEAD,
        description: "Old description", author: { id: 7 }
      }
    },
    gitlabWrite: () => { writes++; throw Error("unexpected PUT") }
  })
  assert.throws(() => publishWrites(config(), state("auto", j), j, ops), /assigned/)
  assert.equal(writes, 0)
})

test("the card must still be the exact ID in the work column", () => {
  assert.throws(
    () => run({ snapshot: () => board({ id: "999" }) }),
    /card|unexpected/i
  )
  assert.throws(
    () => run({ snapshot: () => board({ columnId: "review" }) }),
    /work/
  )
})

for (const [change, reason] of [
  [{ assignee: "emp-2" }, /assigned/],
  [{ columnId: "review" }, /work/],
  [{ id: "replacement" }, /card missing/],
  [{ desc: "Updated requirements" }, /requirements/],
  [null, /board unavailable/]
]) {
  test("MR creation rechecks the card after lookup: " + JSON.stringify(change), () => {
    let lookupFinished = false
    let writes = 0
    const { ops } = harness({
      remoteHead: () => HEAD,
      snapshot: () => {
        if (lookupFinished && change === null) throw Error("board unavailable")
        return board(lookupFinished ? change : {})
      },
      pages: () => { lookupFinished = true; return [] },
      gitlabWrite: () => { writes++; throw Error("unexpected POST") }
    })

    assert.throws(() => publishWrites(config(), state(), job(), ops), error => {
      assert.match(error.message, reason)
      assert.notEqual(error.ambiguous, true)
      return true
    })
    assert.equal(writes, 0)
  })
}

test("MR creation checks local ownership after the final board read", () => {
  let lookupFinished = false
  let mode = "auto"
  const { ops } = harness({
    remoteHead: () => HEAD,
    pages: () => { lookupFinished = true; return [] },
    snapshot: () => {
      if (lookupFinished) mode = "manual"
      return board()
    }
  })

  assert.throws(() => publishWrites(config(), { ...state(), mode: () => mode }, job(), ops), /ownership changed before MR creation/i)
})

test("card requirements changing before the move stop publication without moving", () => {
  let snapshotCalls = 0
  const { calls, ops } = harness({
    snapshot: () => {
      snapshotCalls++
      return snapshotCalls === 1 ? board() : board({ desc: "Changed" })
    },
    remoteHead: () => HEAD,
    pages: () => [{ iid: 12, state: "opened", target_branch: "main" }],
    gitlab: () => ({
      iid: 12,
      state: "opened",
      draft: false,
      work_in_progress: false,
      source_branch: branch,
      target_branch: "main",
      source_project_id: 1,
      target_project_id: 1,
      project_id: 1,
      sha: HEAD,
      description: "Description",
      author: { id: 7 }
    })
  })
  assert.throws(() => publishWrites(config(), state(), job(), ops), /requirements/)
  assert.equal(calls.some((call) => ["comment", "move"].includes(call[0])), false)
})

test("an existing matching QA comment is not duplicated", () => {
  const comment = `Проверка MR !12 (${branch})\n\nAutopilot-Commit: ${HEAD}`
  let comments = 0
  const { result } = run({
    pages: () => [
      {
        iid: 12,
        state: "opened",
        target_branch: "main",
        sha: HEAD,
        description: "Description"
      }
    ],
    gitlab: () => ({
      iid: 12,
      state: "opened",
      draft: false,
      work_in_progress: false,
      source_branch: branch,
      target_branch: "main",
      source_project_id: 1,
      target_project_id: 1,
      project_id: 1,
      sha: HEAD,
      description: "Description",
      author: { id: 7 }
    }),
    comments: () => [{ authorId: 7, body: comment }],
    comment: () => {
      comments++
    },
    qa: () => true
  })
  assert.equal(comments, 0)
  assert.equal(result.qa, "existing")
})

for (const authorId of [42, 7]) {
  test("QA deduplication uses Gantus identity, not GitLab identity: " + authorId, () => {
    const body = "Проверка MR !12 (" + branch + ")\n\nAutopilot-Commit: " + HEAD
    let comments = 0
    const { ops } = harness({
      snapshot: () => ({ ...board(), identity: { id: 42, employeeId: "emp-1" } }),
      remoteHead: () => HEAD,
      pages: () => [openMr()],
      gitlab: () => openMr(),
      comments: () => [{ authorId, body }],
      comment: () => { comments++ }
    })
    if (authorId === 42) {
      assert.equal(publishWrites(config(), state(), job(), ops).qa, "existing")
    } else {
      assert.throws(() => publishWrites(config(), state(), job(), ops), /another author/)
    }
    assert.equal(comments, 0)
  })
}

test("staging copies only the object database into a trusted bare repo", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-stage-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const checkout = path.join(root, "repo")
  const git = path.join(checkout, ".git")
  const objects = path.join(git, "objects")
  fs.mkdirSync(path.join(objects, "pack"), { recursive: true })
  fs.mkdirSync(path.join(objects, "info"), { recursive: true })
  fs.mkdirSync(path.join(objects, "ab"), { recursive: true })
  fs.mkdirSync(path.join(git, "hooks"), { recursive: true })
  const pack = "a".repeat(40)
  const loose = "b".repeat(38)
  fs.writeFileSync(path.join(objects, "pack", pack + ".pack"), "pack-data")
  fs.writeFileSync(path.join(objects, "pack", pack + ".idx"), "idx-data")
  fs.writeFileSync(path.join(objects, "ab", loose), "loose-data")
  fs.writeFileSync(path.join(git, "config"), "[core]\n\thooksPath = /evil\n")
  fs.writeFileSync(path.join(git, "hooks", "pre-push"), "#!/bin/sh\ntouch /tmp/owned\n")
  const staged = stageObjectDatabase(checkout, { root })
  t.after(staged.cleanup)
  assert.equal(fs.readFileSync(path.join(staged.gitDir, "objects", "pack", pack + ".pack"), "utf8"), "pack-data")
  assert.equal(fs.readFileSync(path.join(staged.gitDir, "objects", "pack", pack + ".idx"), "utf8"), "idx-data")
  assert.equal(fs.readFileSync(path.join(staged.gitDir, "objects", "ab", loose), "utf8"), "loose-data")
  assert.equal(fs.existsSync(path.join(staged.gitDir, "objects", "info", "alternates")), false)
  assert.equal(fs.existsSync(path.join(staged.gitDir, "hooks")), false)
  assert.doesNotMatch(fs.readFileSync(path.join(staged.gitDir, "config"), "utf8"), /evil/)
})

test("the publisher accepts a real git porcelain report and pushes only the verified SHA", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-push-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const remote = path.join(root, "target.git")
  const subject = job()
  const c = { root, remote, env: { HOME: root, PATH: process.env.PATH } }
  const checkout = jobCheckout(c, subject)
  fs.mkdirSync(checkout, { recursive: true })
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" })
  for (const args of [
    ["init", "--quiet", checkout],
    ["init", "--bare", "--quiet", remote],
    ["-C", checkout, "-c", "user.name=Publisher fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "--allow-empty", "-m", "Verified"]
  ]) {
    const result = git(...args)
    assert.equal(result.status, 0, result.stderr)
  }
  const head = git("-C", checkout, "rev-parse", "HEAD").stdout.trim()
  const ref = "refs/heads/" + branch
  configurePublisher(c)
  const staged = c.publisherOps.stage(subject)
  t.after(staged.cleanup)

  assert.equal(c.publisherOps.verifyCommit(staged.gitDir, head), true)
  assert.equal(c.publisherOps.remoteHead(staged.gitDir, branch), null)
  assert.deepEqual(c.publisherOps.push(staged.gitDir, { head, branch, expected: null }), { flag: "*", summary: "[new branch]" })
  assert.equal(c.publisherOps.remoteHead(staged.gitDir, branch), head)
  assert.equal(git("ls-remote", remote).stdout.trim(), `${head}\t${ref}`)
})

test("staging refuses symlinked objects, alternates, shallow and linked worktrees", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-stage-bad-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const make = (name) => {
    const checkout = path.join(root, name)
    fs.mkdirSync(path.join(checkout, ".git", "objects", "pack"), { recursive: true })
    return checkout
  }
  const linked = make("linked")
  fs.writeFileSync(path.join(linked, ".git", "commondir"), "../other")
  assert.throws(() => stageObjectDatabase(linked, { root }), /Linked worktrees/)

  const shallow = make("shallow")
  fs.writeFileSync(path.join(shallow, ".git", "shallow"), HEAD)
  assert.throws(() => stageObjectDatabase(shallow, { root }), /Shallow/)

  const alternate = make("alternate")
  fs.mkdirSync(path.join(alternate, ".git", "objects", "info"), { recursive: true })
  fs.writeFileSync(path.join(alternate, ".git", "objects", "info", "alternates"), "/outside")
  assert.throws(() => stageObjectDatabase(alternate, { root }), /Alternate/)

  const symlink = make("symlink")
  fs.mkdirSync(path.join(symlink, ".git", "objects", "ab"), { recursive: true })
  fs.writeFileSync(path.join(root, "outside-object"), "x")
  fs.symlinkSync(path.join(root, "outside-object"), path.join(symlink, ".git", "objects", "ab", "c".repeat(38)))
  assert.throws(() => stageObjectDatabase(symlink, { root }), /regular file/)

  const linkedPack = make("linked-pack")
  const packDir = path.join(linkedPack, ".git", "objects", "pack")
  fs.rmdirSync(packDir)
  fs.symlinkSync(path.join(symlink, ".git", "objects", "pack"), packDir)
  assert.throws(() => stageObjectDatabase(linkedPack, { root }), /Pack object directory/)
})

test("publication fails closed without a separate trusted credential environment", () => {
  let staged = 0
  const { ops } = harness({
    stage: () => {
      staged++
      return { gitDir: "/tmp/trusted", cleanup() {} }
    }
  })
  assert.throws(() => publishWrites(config({ publisherEnv: undefined }), state(), job(), ops), /credentials/)
  assert.equal(staged, 0)
  const buildEnv = { HOME: "/tmp/build", PATH: "/usr/bin" }
  assert.throws(
    () => publishWrites(config({ env: buildEnv, publisherEnv: buildEnv }), state(), job(), ops),
    /must not reuse/
  )
  assert.equal(staged, 0)
  assert.throws(
    () =>
      publishWrites(
        config({ remote: "https://gitlab.example.com/group/project.git", publisherEnv: { HOME: "/tmp/publisher" } }),
        state(),
        job(),
        ops
      ),
    /HTTPS publisher token/
  )
  assert.equal(staged, 0)
})

test("an MR created without confirmed identity stops before QA and move", () => {
  let comments = 0
  let moves = 0
  assert.throws(
    () =>
      run({
        gitlabWrite: () => ({ iid: 12 }),
        gitlab: () => {
          throw Error("GitLab read failed after create")
        },
        comment: () => {
          comments++
        },
        move: () => {
          moves++
        }
      }),
    (error) => error.ambiguous === true && error.write === "mr"
  )
  assert.equal(comments + moves, 0)
})

for (const write of ["push", "mr-create", "mr-update", "qa"]) {
  test("lost confirmation after " + write + " is ambiguous and stops remaining writes", () => {
    const mr = { iid: 12, state: "opened", source_branch: branch, target_branch: "main",
      source_project_id: 1, target_project_id: 1, sha: HEAD,
      description: "Description", author: { id: 7 } }
    let writes = 0, remoteReads = 0, moves = 0, comments = 0
    const j = job()
    if (write === "mr-update") j.publicationIntent = { ...j.publicationIntent, mr: 12 }
    const network = () => Object.assign(Error("confirmation read failed"), { code: "network" })
    const { ops } = harness({
      remoteHead: () => {
        if (write !== "push") return HEAD
        if (remoteReads++ === 0) return null
        throw network()
      },
      push: () => { writes++; return { flag: "*" } },
      pages: () => write === "mr-create" ? [] : [mr],
      gitlab: () => {
        if (write === "mr-update" && !writes) return { ...mr, description: "Old" }
        if (write === "mr-update") throw network()
        if (write === "mr-create") return { ...mr, sha: OLD }
        return mr
      },
      gitlabWrite: () => { writes++; return mr },
      comment: () => { comments++ },
      qa: () => { throw network() },
      move: () => { moves++ }
    })
    const expected = write.startsWith("mr") ? "mr" : write
    assert.throws(() => publishWrites(config(), state("auto", j), j, ops),
      error => error.ambiguous === true && error.write === expected)
    assert.equal(writes, write === "qa" ? 0 : 1)
    assert.equal(comments, write === "qa" ? 1 : 0)
    assert.equal(moves, 0)
  })
}

test("an unconfirmed card move is reported as an ambiguous move", () => {
  assert.throws(
    () =>
      run({
        remoteHead: () => HEAD,
        pages: () => [{ iid: 12, state: "opened", target_branch: "main" }],
        gitlab: () => ({
          iid: 12,
          state: "opened",
          draft: false,
          work_in_progress: false,
          source_branch: branch,
          target_branch: "main",
          source_project_id: 1,
          target_project_id: 1,
          project_id: 1,
          sha: HEAD,
          description: "Description",
          author: { id: 7 }
        }),
        move: () => {
          throw Error("Card move was not confirmed")
        }
      }),
    (error) => error.ambiguous === true && error.write === "move"
  )
})
