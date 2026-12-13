import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  PUBLICATION_INTENT_VERSION,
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

function board(cardOverrides = {}) {
  const card = {
    id: "101",
    taskKey: "STR-1",
    name: "Task",
    desc: "Description",
    columnId: "work",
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
  const created = {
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
  assert.deepEqual(recorded[0], ["gitlabWrite", "POST", "merge_requests", {
    source_branch: branch,
    target_branch: "main",
    title: "STR-1: Task",
    description: "Description"
  }])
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
