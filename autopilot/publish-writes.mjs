import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { isDeepStrictEqual } from "node:util"
import {
  boardSnapshot,
  exactCard,
  workCard,
  taskSnapshot,
  sameRequirements,
  move,
  checkout,
  gitlab,
  gitlabProject,
  pages,
  mrHead,
  checkMR,
  isCommitHash,
  confirmedQA,
  qaPublicationMarker,
  matchesPublicationQA,
  gitlabIdentity,
  harnessRoot
} from "./project.mjs"
import { request } from "../skills/gantus/scripts/http.mjs"
import { fetchComments, taskId } from "../skills/gantus/scripts/api.mjs"

export const PUBLICATION_INTENT_VERSION = 1

const refFor = (branch) => "refs/heads/" + branch
const isPositiveInt = (value) => Number.isSafeInteger(value) && value > 0
const isBranch = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 255 &&
  !/[\s\x00-\x1f\x7f~^:?*[\\]/.test(value) &&
  !value.startsWith("-") &&
  !value.startsWith("/") &&
  !value.endsWith("/") &&
  !value.endsWith(".") &&
  !value.includes("..") &&
  !value.includes("//") &&
  !value.includes("@{")

const PACK_FILE = /^[a-f0-9]{40,64}\.(pack|idx|rev)$/
const LOOSE_DIR = /^[a-f0-9]{2}$/
const LOOSE_FILE = /^[a-f0-9]{38,62}$/
const MERGE_ACCESS_DEVELOPER = 30
const PUBLISH_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "GITLAB_TOKEN",
  "GITLAB_ACCESS_TOKEN",
  "GLAB_TOKEN",
  "GITLAB_USERNAME",
  "GITLAB_USER_ID",
  "SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
  "CURL_CA_BUNDLE",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "ALL_PROXY"
])

function publicationError(message, { write, ambiguous = false, code } = {}) {
  const error = new Error(message)
  if (write !== undefined) error.write = write
  error.ambiguous = ambiguous === true
  if (code !== undefined) error.code = code
  return error
}

function wrapWrite(write, error, message) {
  if (error?.write === write) return error
  return publicationError(message + ": " + String(error?.message ?? error), {
    write,
    ambiguous: error?.ambiguous === true || error?.code === "network",
    code: error?.code
  })
}

function uncertainWrite(write, message, error) {
  if (error?.write === write && error.ambiguous === true) return error
  return publicationError(message + ": " + String(error?.message ?? error), {
    write,
    ambiguous: true,
    code: error?.code
  })
}

/**
 * Parse `git ls-remote --heads <remote> <ref>` output for exactly one ref.
 * Returns the full commit SHA or null when the branch does not exist.
 */
export function parseLsRemote(stdout, ref) {
  const lines = String(stdout ?? "").split(/\r?\n/).filter(Boolean)
  if (lines.length === 0) return null
  if (lines.length > 1) throw publicationError("git ls-remote reported multiple refs")
  const match = /^([0-9a-f]{40}|[0-9a-f]{64})\t(\S+)$/i.exec(lines[0])
  if (!match) throw publicationError("git ls-remote returned an unexpected line")
  if (match[2] !== ref) throw publicationError("git ls-remote returned an unexpected ref")
  return match[1]
}

/**
 * Parse `git push --porcelain` output. Only the exact target ref and exact
 * source SHA are accepted; a forced update or a rejected update is an error.
 */
export function parsePushReport(stdout, { head, branch }) {
  const ref = refFor(branch)
  const lines = String(stdout ?? "").split(/\r?\n/).filter(Boolean)
  if (lines[0]?.startsWith("To ") && lines.at(-1) === "Done") {
    lines.shift()
    lines.pop()
  }
  let update = null
  for (const line of lines) {
    const match = /^([ =*+!-])\t([^:\s]+):([^\s]+)\t(.*)$/.exec(line)
    if (!match) throw publicationError("git push returned an unexpected line")
    const [, flag, from, to, summary] = match
    if (to !== ref) throw publicationError("git push updated an unexpected ref")
    if (from !== head) throw publicationError("git push reported an unexpected source SHA")
    if (flag === "+") throw publicationError("git push attempted a forced update")
    if (flag === "!" || flag === "-") throw publicationError("git push was rejected")
    if (![" ", "=", "*"].includes(flag)) throw publicationError("git push returned an unknown status")
    if (update) throw publicationError("git push reported multiple ref updates")
    update = { flag, summary }
  }
  if (!update) throw publicationError("git push produced no ref report")
  return update
}

/**
 * Validate the durable publication intent written by the controller before
 * phase "publishing". The intent is a plain object:
 *
 *   {
 *     version: 1,
 *     id, key, cycle,          // exact card identity and work cycle
 *     branch, base, head,      // source branch, target branch, verified SHA
 *     project, remote,         // exact GitLab project and configured remote
 *     mr                       // null for a new MR, or the known feedback MR IID
 *   }
 *
 * It must match phase/publicationKind, the readiness proof and c. It is the
 * only record of what may be written; no write is inferred.
 */
export function publicationIntent(job, c) {
  if (job?.phase !== "publishing") throw publicationError("Publication intent requires phase publishing")
  if (job?.publicationKind !== "create") throw publicationError("Publication intent requires publicationKind create")
  const intent = job.publicationIntent
  if (!intent || typeof intent !== "object") throw publicationError("Missing durable publication intent")
  if (intent.version !== PUBLICATION_INTENT_VERSION) throw publicationError("Unsupported publication intent version")
  if (intent.id !== job.id || intent.key !== job.key || intent.cycle !== job.cycle)
    throw publicationError("Publication intent identity does not match the job")
  if (!isBranch(intent.branch) || intent.branch !== job.branch)
    throw publicationError("Publication intent branch does not match the job")
  if (typeof intent.base !== "string" || intent.base.length === 0)
    throw publicationError("Publication intent base is missing")
  if (!isCommitHash(intent.head)) throw publicationError("Publication intent head is not a commit SHA")
  if (intent.project !== c.project) throw publicationError("Publication intent project does not match the configured project")
  if (intent.remote !== c.remote) throw publicationError("Publication intent remote does not match the configured remote")
  if (intent.mr !== null && !isPositiveInt(intent.mr)) throw publicationError("Publication intent mr must be null or a positive IID")
  const proof = job.proof
  if (!proof || proof.id !== job.id || proof.cycle !== job.cycle || proof.branch !== intent.branch)
    throw publicationError("Publication intent does not match the readiness proof")
  if (proof.head !== intent.head) throw publicationError("Publication intent head does not match the verified head")
  if (proof.noChange !== false) throw publicationError("Publication intent cannot publish a noChange proof")
  if (!job.task || typeof job.task.desc !== "string" || typeof job.task.name !== "string")
    throw publicationError("Publication intent requires the exact task name and description")
  if (intent.base !== c.base) throw publicationError("Publication intent base does not match the configured base branch")
  if (intent.branch === intent.base) throw publicationError("Publication must not update the configured base branch")
  const { version, id, key, cycle, branch, base, head, project, remote, mr } = intent
  return { version, id, key, cycle, branch, base, head, project, remote, mr }
}

export function configurePublisher(c) {
  c.publisherEnv = Object.freeze(Object.fromEntries(Object.entries(c.env).filter(([key]) => PUBLISH_ENV_KEYS.has(key))))
  c.publisherOps = productionOps(c)
}

function publisherEnvironment(c) {
  const env = c.publisherEnv
  if (!env || typeof env !== "object" || Array.isArray(env))
    throw publicationError("Trusted publisher credentials are not configured; Build and publish roles are not separated")
  if (env === c.env) throw publicationError("Trusted publisher must not reuse the Build environment")
  const selected = {}
  for (const [key, value] of Object.entries(env)) {
    if (!PUBLISH_ENV_KEYS.has(key) || typeof value !== "string" || value.includes("\0"))
      throw publicationError("Unsupported trusted publisher environment key: " + key)
    selected[key] = value
  }
  if (!selected.PATH && process.env.PATH) selected.PATH = process.env.PATH
  if (!selected.HOME) throw publicationError("Trusted publisher environment requires HOME")
  const token = selected.GITLAB_TOKEN || selected.GLAB_TOKEN || selected.GITLAB_ACCESS_TOKEN
  if (/^https:\/\//.test(c.remote) && !token)
    throw publicationError("Trusted HTTPS publisher token is not configured")
  return selected
}

function assertDirectory(stat, label) {
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw publicationError(label + " must be a real directory")
}

function copyRegular(source, destination, label) {
  const stat = fs.lstatSync(source)
  if (stat.isSymbolicLink() || !stat.isFile()) throw publicationError(label + " must be a regular file")
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL)
  fs.chmodSync(destination, 0o600)
  return stat.size
}

/**
 * Copy only the Git object database into a fresh controller-owned bare repo.
 * Source config, hooks, refs, alternates, grafts and shallow state are never
 * copied or read by Git; Git runs only against the trusted destination.
 */
export function stageObjectDatabase(sourceCheckout, { root = os.tmpdir(), keep = false } = {}) {
  const gitSource = path.join(sourceCheckout, ".git")
  let gitStat
  try {
    gitStat = fs.lstatSync(gitSource)
  } catch {
    throw publicationError("Build checkout has no .git directory")
  }
  assertDirectory(gitStat, "Build .git")
  if (fs.existsSync(path.join(gitSource, "commondir")))
    throw publicationError("Linked worktrees are not accepted by the trusted publisher")
  if (fs.existsSync(path.join(gitSource, "shallow")))
    throw publicationError("Shallow checkouts are not accepted by the trusted publisher")
  const objects = path.join(gitSource, "objects")
  assertDirectory(fs.lstatSync(objects), "Build object database")
  if (fs.existsSync(path.join(objects, "info", "alternates")))
    throw publicationError("Alternate object databases are not accepted by the trusted publisher")
  if (fs.existsSync(path.join(objects, "info", "grafts")))
    throw publicationError("Grafted histories are not accepted by the trusted publisher")

  const directory = fs.mkdtempSync(path.join(root, "autopilot-publish-"))
  fs.chmodSync(directory, 0o700)
  const gitDir = path.join(directory, "repo.git")
  const hooks = path.join(directory, "no-hooks")
  fs.mkdirSync(path.join(gitDir, "objects", "pack"), { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.join(gitDir, "objects", "info"), { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true, mode: 0o700 })
  fs.mkdirSync(hooks, { mode: 0o700 })
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/autopilot\n", { mode: 0o600 })
  fs.writeFileSync(
    path.join(gitDir, "config"),
    [
      "[core]",
      "  repositoryformatversion = 0",
      "  filemode = false",
      "  bare = true",
      '  hooksPath = "' + hooks.replace(/"/g, '\\"') + '"',
      "[protocol]",
      "  ext = never",
      "[credential]",
      "  helper =",
      ""
    ].join("\n"),
    { mode: 0o600 }
  )
  let bytes = 0
  try {
    const packDir = path.join(objects, "pack")
    const pack = fs.lstatSync(packDir, { throwIfNoEntry: false })
    if (pack) {
      assertDirectory(pack, "Pack object directory")
      for (const entry of fs.readdirSync(packDir, { withFileTypes: true })) {
        if (!PACK_FILE.test(entry.name)) continue
        bytes += copyRegular(path.join(packDir, entry.name), path.join(gitDir, "objects", "pack", entry.name), "Pack file")
      }
    }
    for (const entry of fs.readdirSync(objects, { withFileTypes: true })) {
      if (!LOOSE_DIR.test(entry.name)) continue
      const sourceDir = path.join(objects, entry.name)
      assertDirectory(fs.lstatSync(sourceDir), "Loose object directory")
      fs.mkdirSync(path.join(gitDir, "objects", entry.name), { mode: 0o700 })
      for (const file of fs.readdirSync(sourceDir)) {
        if (!LOOSE_FILE.test(file)) continue
        bytes += copyRegular(path.join(sourceDir, file), path.join(gitDir, "objects", entry.name, file), "Loose object")
      }
    }
  } catch (error) {
    if (!keep) fs.rmSync(directory, { recursive: true, force: true })
    throw error
  }
  return {
    directory,
    gitDir,
    bytes,
    cleanup() {
      if (!keep) fs.rmSync(directory, { recursive: true, force: true })
    }
  }
}
function askpassFile(env) {
  const token = env.GITLAB_TOKEN || env.GLAB_TOKEN || env.GITLAB_ACCESS_TOKEN
  if (!token) return null
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-auth-"))
  fs.chmodSync(directory, 0o700)
  const file = path.join(directory, "askpass.sh")
  fs.writeFileSync(
    file,
    [
      "#!/bin/sh",
      'case "$1" in',
      '  *Username*) printf "%s\\n" "$AUTOPILOT_GIT_USERNAME" ;;',
      '  *Password*) printf "%s\\n" "$AUTOPILOT_GIT_TOKEN" ;;',
      "  *) exit 1 ;;",
      "esac",
      ""
    ].join("\n"),
    { mode: 0o700 }
  )
  return { directory, file, token, username: env.GITLAB_USERNAME ?? "oauth2" }
}

function trustedGit(c, gitDir, args, { quiet = false, timeout = 100000 } = {}) {
  const env = publisherEnvironment(c)
  const auth = askpassFile(env)
  try {
    const childEnv = {
      ...env,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_ASKPASS: auth?.file ?? "/bin/false",
      SSH_ASKPASS: "/bin/false"
    }
    if (auth) {
      childEnv.AUTOPILOT_GIT_USERNAME = auth.username
      childEnv.AUTOPILOT_GIT_TOKEN = auth.token
    }
    if (!childEnv.GIT_SSH_COMMAND && /^git@/.test(c.remote))
      childEnv.GIT_SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=2"
    const result = spawnSync(
      "git",
      [
        "--git-dir=" + gitDir,
        "--no-replace-objects",
        "-c",
        "credential.helper=",
        "-c",
        "protocol.ext.allow=never",
        ...args
      ],
      {
        cwd: gitDir,
        env: childEnv,
        encoding: "utf8",
        timeout,
        maxBuffer: 512 * 1024 * 1024,
        stdio: quiet ? ["ignore", "ignore", "pipe"] : undefined
      }
    )
    if (result.error || result.status !== 0) {
      const error = publicationError("Trusted git command failed")
      error.code = "network"
      error.ambiguous = true
      const stderr = String(result.stderr ?? "")
      if (/authentication failed|permission denied|could not read username|host key verification failed/i.test(stderr)) {
        error.code = "auth"
        error.ambiguous = false
        error.message = "Git authentication or host verification failed"
      } else if (/non-fast-forward|\[rejected\]|stale info/i.test(stderr)) {
        error.code = "conflict"
        error.ambiguous = false
        error.message = "Git rejected the ref update"
      }
      throw error
    }
    return quiet ? null : String(result.stdout ?? "").trim()
  } finally {
    if (auth) fs.rmSync(auth.directory, { recursive: true, force: true })
  }
}

function productionOps(c) {
  return {
    stage: (job) => stageObjectDatabase(checkout(c, job)),
    verifyCommit: (gitDir, head) => {
      if (trustedGit(c, gitDir, ["rev-parse", "--verify", head + "^{commit}"]) !== head)
        throw publicationError("Staged repository does not contain the exact verified SHA")
      trustedGit(c, gitDir, ["rev-list", "--objects", head], { quiet: true })
      return true
    },
    remoteHead: (gitDir, branch) =>
      parseLsRemote(trustedGit(c, gitDir, ["ls-remote", "--heads", c.remote, refFor(branch)]), refFor(branch)),
    ancestor: (gitDir, older, newer) => {
      try {
        return trustedGit(c, gitDir, ["merge-base", older, newer]) === older
      } catch (error) {
        if (/rejected|failed/.test(String(error?.message)) && error.code !== "auth") return false
        throw error
      }
    },
    push: (gitDir, { head, branch, expected }) => {
      const ref = refFor(branch)
      const output = trustedGit(c, gitDir, [
        "push",
        "--porcelain",
        "--no-verify",
        "--force-with-lease=" + ref + ":" + (expected ?? ""),
        c.remote,
        head + ":" + ref
      ])
      return parsePushReport(output, { head, branch })
    },
    snapshot: (c) => boardSnapshot(c),
    task: (c, card) => taskSnapshot(c, card),
    sameRequirements,
    exactCard,
    pages: (c, endpoint) => pages({ ...c, env: publisherEnvironment(c) }, endpoint),
    gitlab: (c, endpoint) => gitlab({ ...c, env: publisherEnvironment(c) }, endpoint),
    mergeAccess: (c) => {
      const project = gitlabProject({ ...c, env: publisherEnvironment(c) })
      const levels = [project?.permissions?.project_access?.access_level, project?.permissions?.group_access?.access_level]
        .filter(level => Number.isSafeInteger(level) && level > 0)
      return levels.length ? Math.max(...levels) : null
    },
    gitlabWrite: (c, mutation) => gitlabMutation(c, mutation),
    identity: (c) => gitlabIdentity({ ...c, env: publisherEnvironment(c) }),
    comments: (c, card) => fetchComments(c.gantus, card),
    comment: (c, card, body) =>
      request(c.gantus, {
        method: "POST",
        path: "/api/data/tasks/" + encodeURIComponent(taskId(card)) + "/comments",
        json: { body },
        mutation: true
      }),
    qa: (c, s, card, mr, job) => confirmedQA(c, s, card, mr, job),
    move: (c, s, card, target) => move(c, s, card, target)
  }
}
function gitlabMutation(c, { method, endpoint, json, write = "mr" }) {
  if (!["POST", "PUT"].includes(method)) throw publicationError("Unsupported GitLab mutation method")
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-gitlab-"))
  const file = path.join(directory, "body")
  try {
    fs.writeFileSync(file, JSON.stringify(json), { mode: 0o600, flag: "wx" })
    const absolute = "projects/" + encodeURIComponent(c.project) + "/" + endpoint
    const result = spawnSync(
      process.execPath,
      [path.join(harnessRoot, "bin/gitlab-api.mjs"), "--hostname", c.host, "--method", method, "--input", file, "--single-attempt", absolute],
      { env: publisherEnvironment(c), encoding: "utf8", timeout: 100000, maxBuffer: 16 * 1024 * 1024 }
    )
    if (result.error || result.status !== 0) {
      const stderr = String(result.stderr ?? "")
      const error = publicationError("GitLab " + method + " failed; inspect the response", {
        write,
        ambiguous: true
      })
      if (/HTTP (400|401|403|404|405|409|422)\b/.test(stderr)) {
        error.ambiguous = false
        error.code = /HTTP (401|403)\b/.test(stderr) ? "auth" : "http"
        error.message = /HTTP (401|403)\b/.test(stderr)
          ? "GitLab authorization rejected (401/403)"
          : "GitLab rejected the mutation"
      } else if (/HTTP (429|5\d\d)\b/.test(stderr) || result.error?.code === "ETIMEDOUT") {
        error.code = "network"
      }
      throw error
    }
    try {
      return JSON.parse(result.stdout)
    } catch {
      throw publicationError("GitLab " + method + " returned an invalid JSON body", {
        write,
        ambiguous: true
      })
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

function publicationGuard(c, state, intent, subject, ownershipVersion) {
  return (beforeWrite) => {
    if (state.mode(intent.key, intent.id) !== "auto" ||
        (state.ownership(intent.key)?.updatedAt ?? null) !== ownershipVersion)
      throw publicationError(beforeWrite ? "Task ownership changed before " + beforeWrite : "Task ownership is not auto; publication cancelled")
    const current = state.get(intent.id)
    const changed = beforeWrite ? "Publication intent changed before " + beforeWrite : "Publication intent changed or is no longer current"
    let actual
    try {
      actual = publicationIntent(current, c)
    } catch {
      throw publicationError(changed)
    }
    if (!isDeepStrictEqual(intent, actual) || current.revision !== subject.revision ||
        !isDeepStrictEqual(current.task, subject.task) || !isDeepStrictEqual(current.proof, subject.proof))
      throw publicationError(changed)
  }
}

function assertWorkCard(job, s, ops) {
  if (!s || s.identity == null) throw publicationError("Cannot verify the Gantus identity")
  const card = workCard(s, job, ops.exactCard)
  if (!card.commentsEnabled) throw publicationError("Gantus comments are required for publication")
  return card
}

function assertCard(c, job, s, ops) {
  const card = assertWorkCard(job, s, ops)
  if (!ops.sameRequirements(ops.task(c, card), job.task))
    throw publicationError("Task requirements changed before publication")
  return card
}

function verifyGitlabUser(c, state, ops) {
  const user = ops.identity(c)
  if (!isPositiveInt(user)) throw publicationError("Cannot verify the GitLab identity")
  const pinned = state.meta("gitlabOwner")
  if (pinned !== null && pinned !== user) throw publicationError("GitLab identity changed; refusing to publish")
  return user
}

function assertMr(c, mr, job, intent, author, expectedState) {
  checkMR(c, mr, job)
  if (intent.mr !== null && mr.iid !== intent.mr) throw publicationError("GitLab returned a different MR IID")
  if (mr.state !== expectedState) throw publicationError("MR is not " + expectedState + "; publication cancelled")
  if (mr.draft === true || mr.work_in_progress === true) throw publicationError("MR is a draft; publication cancelled")
  if (mrHead(mr) !== intent.head) {
    const error = publicationError("MR head has not reached the verified SHA", { write: "mr", code: "network" })
    error.retryable = true
    throw error
  }
  if (String(mr.author?.id) !== String(author)) throw publicationError("MR author is not the verified GitLab user")
}

function findPublicationMr(c, intent, ops) {
  const candidates = ops
    .pages(c, "merge_requests?scope=all&source_branch=" + encodeURIComponent(intent.branch))
    .filter((mr) => mr && ["opened", "merged"].includes(mr.state))
  if (candidates.some((mr) => mr.target_branch !== c.base)) throw publicationError("Branch has an MR for a different target branch")
  const matches = []
  for (const candidate of candidates) {
    const mr = ops.gitlab(c, "merge_requests/" + candidate.iid)
    if (mrHead(mr) === intent.head) matches.push(mr)
  }
  if (matches.length > 1) throw publicationError("Cannot uniquely identify the publication MR")
  if (matches.length === 1) return matches[0]
  if (candidates.length > 0) throw publicationError("Branch already has an MR at another head; refusing to rewrite it")
  return null
}

function updateDescription(c, guard, job, intent, card, mr, author, ops) {
  if ((mr.description ?? "") === card.desc) return mr
  assertCard(c, job, ops.snapshot(c), ops)
  guard("MR description update")
  try {
    ops.gitlabWrite(c, {
      method: "PUT",
      endpoint: "merge_requests/" + mr.iid,
      json: { description: card.desc }
    })
  } catch (error) {
    throw wrapWrite("mr", error, "MR description update failed")
  }
  try {
    const after = ops.gitlab(c, "merge_requests/" + mr.iid)
    assertMr(c, after, job, { ...intent, mr: mr.iid }, author, "opened")
    if ((after.description ?? "") !== card.desc)
      throw publicationError("MR description was not confirmed after update")
    return after
  } catch (error) {
    throw uncertainWrite("mr", "MR description update could not be verified", error)
  }
}

function ensureMr(c, guard, job, intent, card, author, ops) {
  if (intent.mr !== null) {
    const mr = ops.gitlab(c, "merge_requests/" + intent.mr)
    assertMr(c, mr, job, intent, author, "opened")
    return updateDescription(c, guard, job, intent, card, mr, author, ops)
  }
  const existing = findPublicationMr(c, intent, ops)
  if (existing) {
    if (existing.state !== "opened") throw publicationError("MR is already merged at the verified SHA")
    assertMr(c, existing, job, intent, author, "opened")
    return updateDescription(c, guard, job, intent, card, existing, author, ops)
  }
  const task = ops.task(c, card)
  const latest = assertWorkCard(job, ops.snapshot(c), ops)
  if (!ops.sameRequirements({ ...task, name: latest.name, desc: latest.desc, priority: latest.priority }, job.task))
    throw publicationError("Task requirements changed before publication")
  guard("MR creation")
  let created
  try {
    created = ops.gitlabWrite(c, {
      method: "POST",
      endpoint: "merge_requests",
      json: {
        source_branch: intent.branch,
        target_branch: intent.base,
        title: job.key + ": " + latest.name,
        description: latest.desc
      }
    })
  } catch (error) {
    throw wrapWrite("mr", error, "MR creation failed")
  }
  if (!created || !isPositiveInt(created.iid))
    throw publicationError("GitLab did not return a usable MR IID", { write: "mr", ambiguous: true })
  try {
    const mr = ops.gitlab(c, "merge_requests/" + created.iid)
    assertMr(c, mr, job, { ...intent, mr: created.iid }, author, "opened")
    return updateDescription(c, guard, job, intent, latest, mr, author, ops)
  } catch (error) {
    throw uncertainWrite("mr", "MR creation could not be verified", error)
  }
}

function ensureQa(c, guard, job, intent, mr, ops) {
  const marker = qaPublicationMarker(job)
  const header = "Проверка MR !" + mr.iid + " (" + job.branch + ")\n"
  const initial = ops.snapshot(c)
  let card = assertCard(c, job, initial, ops)
  const comments = ops.comments(c, card)
  if (comments.some((comment) => matchesPublicationQA(comment, initial.identity.id, mr, job))) return "existing"
  const foreign = comments.some(
    (comment) =>
      typeof comment?.body === "string" &&
      comment.body.replace(/\r\n/g, "\n").startsWith(header) &&
      comment.body.replace(/\r\n/g, "\n").split("\n").includes(marker)
  )
  if (foreign) throw publicationError("QA marker is already present with another author")
  const fresh = ops.snapshot(c)
  card = assertCard(c, job, fresh, ops)
  guard("QA comment")
  const body = header + "\nAutopilot publication confirmed.\n" + marker
  try {
    ops.comment(c, card, body)
  } catch (error) {
    throw wrapWrite("qa", error, "Gantus QA comment failed")
  }
  try {
    if (!ops.qa(c, fresh, card, mr, job))
      throw publicationError("Gantus QA comment was not confirmed", { write: "qa", ambiguous: true })
  } catch (error) {
    throw uncertainWrite("qa", "Gantus QA comment could not be verified", error)
  }
  return "posted"
}

export function publisherMove(c, snapshot, card, target, ops) {
  try {
    ops.move(c, snapshot, card, target)
  } catch (error) {
    throw uncertainWrite("move", "Gantus card move could not be verified", error)
  }
}

function ensureMove(c, guard, job, intent, ops) {
  const fresh = ops.snapshot(c)
  const card = assertCard(c, job, fresh, ops)
  guard("card move")
  publisherMove(c, fresh, card, fresh.review, ops)
  return fresh.review.id
}

function assertMergeAccess(c, ops) {
  if (c.autoMerge !== true) return
  const access = ops.mergeAccess(c)
  if (access !== null && access < MERGE_ACCESS_DEVELOPER)
    throw publicationError(
      "autoMerge requires Developer access or higher on the GitLab project; " +
        "disable autoMerge or grant merge rights"
    )
}

function ensureMerge(c, guard, job, intent, mr, author, ops) {
  if (c.autoMerge !== true) return "disabled"
  const bound = { ...intent, mr: mr.iid }
  const current = ops.gitlab(c, "merge_requests/" + mr.iid)
  if (current?.state === "merged") {
    assertMr(c, current, job, bound, author, "merged")
    return "existing"
  }
  assertMr(c, current, job, bound, author, "opened")
  const fresh = ops.snapshot(c)
  const card = ops.exactCard(fresh, job)
  if (card.id !== job.id || card.taskKey !== job.key || card.columnId !== fresh.review.id)
    throw publicationError("Card is no longer in review; autoMerge cancelled")
  if (!card.commentsEnabled) throw publicationError("Gantus comments are required for publication")
  if (!ops.sameRequirements(ops.task(c, card), job.task) || current.description !== card.desc)
    throw publicationError("Task or MR requirements changed before merge")
  if (!ops.qa(c, fresh, card, current, job))
    throw publicationError("Gantus QA comment is no longer confirmed; autoMerge cancelled")
  guard("MR merge")
  try {
    ops.gitlabWrite(c, {
      method: "PUT",
      endpoint: "merge_requests/" + mr.iid + "/merge",
      json: { sha: intent.head },
      write: "merge"
    })
  } catch (error) {
    const wrapped = wrapWrite("merge", error, "MR merge failed")
    if (!wrapped.ambiguous && wrapped.code === "http")
      wrapped.message =
        "MR is not mergeable yet (protected branch, pipeline, approvals, discussions or conflicts); " +
        "merge it manually or disable autoMerge in the profile"
    throw wrapped
  }
  try {
    const after = ops.gitlab(c, "merge_requests/" + mr.iid)
    assertMr(c, after, job, bound, author, "merged")
    return "merged"
  } catch (error) {
    throw uncertainWrite("merge", "MR merge could not be verified; reconcile before retrying", error)
  }
}

/**
 * Perform the trusted writes for exactly one durable publication intent.
 *
 * Trusted boundary: no Git command runs in the Build checkout. `stage` copies
 * the object database (never config, hooks, refs, alternates or shallow state)
 * into a controller-owned bare repo; only that repo is queried and pushed.
 * `c.publisherEnv` must be a dedicated trusted credential environment and must
 * not be the Build environment. Without it the function fails closed before any
 * write, because Build/publish role separation is not established.
 *
 * Caller contract, immediately before the call:
 *  - state.mode(job.key, job.id) === "auto";
 *  - receipt(c, job) returned a fresh proof at job.proof.head; the runtime owns
 *    the checkout/worktree validation;
 *  - exactCard(s, job) is the card in the work column;
 *  - job.phase === "publishing" and job.publicationKind === "create";
 *  - job.publicationIntent is the object described by publicationIntent().
 *
 * The function re-checks the guard, ownership and exact intent before every
 * side effect. It performs at most one push, at most one MR create, at most one
 * MR description update, at most one QA comment, at most one card move and, when
 * `c.autoMerge` is true, at most one MR merge. It
 * never retries. On an outcome that may have reached an external system it
 * throws an error with `ambiguous === true` and `write` set to
 * "push" | "mr" | "qa" | "move" | "merge"; the caller must not write again and must
 * reconcile read-only. Returns { head, branch, base, push, mr, qa, moved,
 * columnId, merged, stagedBytes }.
 */
export function publishWrites(c, state, job, ops = productionOps(c), ownershipVersion = state.ownership(job.key)?.updatedAt ?? null, beforeMutation) {
  publisherEnvironment(c)
  const intent = Object.freeze(publicationIntent(job, c))
  const subject = Object.freeze({ ...structuredClone(job), publicationIntent: intent })
  const assertCurrent = publicationGuard(c, state, intent, subject, ownershipVersion)
  const guard = operation => {
    assertCurrent(operation)
    if (operation) beforeMutation?.()
  }
  guard()
  const author = verifyGitlabUser(c, state, ops)
  assertMergeAccess(c, ops)
  const trust = ops.stage(subject, intent)
  try {
    if (!trust || typeof trust.gitDir !== "string" || typeof trust.cleanup !== "function")
      throw publicationError("Trusted staging repository is unavailable")
    ops.verifyCommit(trust.gitDir, intent.head)

    const observed = ops.remoteHead(trust.gitDir, intent.branch)
    let push = "unchanged"
    if (observed !== null && !isCommitHash(observed))
      throw publicationError("Remote branch head is not a commit SHA")
    if (observed !== intent.head) {
      if (observed !== null && !ops.ancestor(trust.gitDir, observed, intent.head))
        throw publicationError("Remote branch has a foreign or divergent head; refusing to rewrite it")
      // Remote/staging reads can outlive a card reassignment or requirement edit.
      assertCard(c, subject, ops.snapshot(c), ops)
      guard("push")
      let report
      try {
        report = ops.push(trust.gitDir, { head: intent.head, branch: intent.branch, expected: observed })
      } catch (error) {
        const wrapped = wrapWrite("push", error, "git push failed")
        if (wrapped.code !== "auth" && wrapped.code !== "conflict") wrapped.ambiguous = true
        throw wrapped
      }
      try {
        const after = ops.remoteHead(trust.gitDir, intent.branch)
        if (after !== intent.head)
          throw publicationError("Remote head does not match the pushed SHA; do not repeat the push", {
            write: "push",
            ambiguous: true
          })
      } catch (error) {
        throw uncertainWrite("push", "Push could not be verified", error)
      }
      push = report.flag === "*" ? "created" : report.flag === " " ? "fast-forwarded" : "unchanged"
    }

    const card = assertCard(c, subject, ops.snapshot(c), ops)
    const mr = ensureMr(c, guard, subject, intent, card, author, ops)
    const qa = ensureQa(c, guard, subject, intent, mr, ops)
    const columnId = ensureMove(c, guard, subject, intent, ops)
    const merged = ensureMerge(c, guard, subject, intent, mr, author, ops)
    return { head: intent.head, branch: intent.branch, base: intent.base, push, mr: mr.iid, qa, moved: true, columnId, merged, stagedBytes: trust.bytes ?? null }
  } finally {
    trust.cleanup()
  }
}
