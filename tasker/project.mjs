import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { diagnosticEnvironment, MissingProfileCredentials, profileEnvironment, readProfile } from "./profiles.mjs"
import { loadConfig } from "../skills/gantus/scripts/config.mjs"
import { verifyIdentity, fetchBoard, fetchComments, assertAssignedTo, assertEditAllowed, statusColumn, resolveCard } from "../skills/gantus/scripts/api.mjs"
import { moveCardToColumn, PRIORITIES } from "../skills/gantus/scripts/board.mjs"
import { fetchChecklist } from "../skills/gantus/scripts/checklist.mjs"
import { fetchAttachments } from "../skills/gantus/scripts/attachments.mjs"
import { isStrictTaskKey } from "../skills/gantus/scripts/keys.mjs"
import { hash } from "./state.mjs"
import { runtimeWriterSocket } from "./writer-client.mjs"
import { gitAuthEnvironment, gitNetworkCommands } from "./git-auth.mjs"

export const harnessRoot = fileURLToPath(new URL("../", import.meta.url))
const defaultMemoryPerJobMiB = 6144
export const fail = message => { throw new Error(message) }
export const sshRemote = /^git@([A-Za-z0-9.-]+):([A-Za-z0-9_.\/-]+)$/
export function command(binary, args, options = {}) {
  const result = spawnSync(binary, args, { encoding: "utf8", timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...options })
  if (result.error || result.status !== 0) {
    const error = new Error(binary + " failed (" + (result.error?.code ?? result.status ?? result.signal) + ")")
    const stderr = String(result.stderr ?? "")
    if (binary === "git" && /authentication failed|permission denied|could not read username|host key verification failed/i.test(stderr)) {
      error.code = "auth"
      error.message = "Git authentication or host verification failed"
    } else if (binary === "git" && (result.error?.code === "ETIMEDOUT" || /could not resolve|failed to connect|connection (timed out|reset|closed|refused)|network is unreachable|operation timed out|remote end hung up|early EOF|HTTP (429|5\d\d)/i.test(stderr))) {
      error.code = "network"
      error.message = "Git network unavailable; retry scheduled"
    }
    throw error
  }
  return Buffer.isBuffer(result.stdout) ? result.stdout : result.stdout.trim()
}
export const git = (cwd, ...args) => {
  const auth = gitNetworkCommands.has(args[0]) ? gitAuthEnvironment() : null
  try {
    return command("git", ["-c", "credential.helper=", ...args], {
      cwd,
      env: {
        ...(auth?.env ?? process.env),
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_OPTIONAL_LOCKS: "0"
      }
    })
  } finally {
    auth?.cleanup()
  }
}
export function boardConfig(raw, env) {
  const gantus = loadConfig(env)
  if (raw.remote !== gantus.gitRemote) fail("remote must match GANTUS_GIT_REMOTE exactly")
  if (!gantus.reviewColumnId) fail("Configure Gantus review and allowed source columns")
  const feedbackColumns = raw.feedbackColumnIds ?? []
  if (!Array.isArray(feedbackColumns) || feedbackColumns.some(id => typeof id !== "string")) fail("Invalid feedbackColumnIds")
  return { gantus, feedbackColumns }
}

export function repositoryConfig(raw) {
  const remote = raw.remote
  if (typeof remote !== "string") fail("Use a credential-free HTTPS or git@host:path remote")
  let host, project
  const ssh = sshRemote.exec(remote)
  if (ssh) [, host, project] = ssh
  else {
    let url
    try { url = new URL(remote) } catch { fail("Use a credential-free HTTPS or git@host:path remote") }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) fail("Invalid GitLab HTTPS remote")
    host = url.host
    project = url.pathname.slice(1)
  }
  project = project.replace(/\.git$/, "")
  if (!project || project.split("/").some(part => !part || part === "." || part === "..")) fail("Invalid GitLab project path")
  if (typeof raw.baseBranch !== "string" || typeof raw.branchPrefix !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.branchPrefix)) fail("Set baseBranch and branchPrefix")
  git(harnessRoot, "check-ref-format", "--branch", raw.baseBranch)
  return { remote, host, project, base: raw.baseBranch, prefix: raw.branchPrefix }
}

export function config(file, { allowDisabled = false, host: hostValidation = false, raw = readProfile(file) } = {}) {
  if ((raw.backend ?? "docker") !== "docker") fail("Legacy native profile; Docker migration required")
  if (!allowDisabled && raw.enabled !== true) fail("Tasker is not explicitly enabled")
  const { env, isolated } = profileEnvironment(raw, path.resolve(file), harnessRoot)
  const manualPriorities = env.TASKER_MANUAL_PRIORITIES?.trim()
  const legacyPriorities = env.AUTOPILOT_MANUAL_PRIORITIES?.trim()
  if (manualPriorities && legacyPriorities && manualPriorities !== legacyPriorities)
    fail("TASKER_MANUAL_PRIORITIES conflicts with legacy AUTOPILOT_MANUAL_PRIORITIES; reconcile the profile before start")
  const prioritySource = manualPriorities || legacyPriorities || ""
  const selectedPriorities = new Set(prioritySource ? prioritySource.split(",").map(value => value.trim()) : [])
  if ([...selectedPriorities].some(value => !PRIORITIES.includes(value)))
    fail("TASKER_MANUAL_PRIORITIES must be a comma-separated list of " + PRIORITIES.join(", "))
  if (hostValidation && !env.GANTUS_SESSION_COOKIE?.trim())
    throw new MissingProfileCredentials("An isolated profile requires its own Gantus session cookie")
  const { gantus, feedbackColumns } = boardConfig(raw, env)
  const repository = repositoryConfig(raw)
  const positive = (value, fallback) => {
    const n = value ?? fallback
    if (!Number.isSafeInteger(n) || n <= 0) fail("Expected a positive integer configuration value")
    return n
  }
  const stateRoot = path.join(os.homedir(), ".local", "state", "harness", "tasker", hash([gantus.origin, gantus.teamId, repository.remote]))
  const taskKeyPrefix = env.GANTUS_TASK_KEY_PREFIX
  if (raw.taskKeys !== undefined && (!Array.isArray(raw.taskKeys) || raw.taskKeys.some(key => !isStrictTaskKey(key, taskKeyPrefix))))
    fail("taskKeys must be an array of exact task keys matching taskKeyPrefix")
  if (raw.autoMerge !== undefined && typeof raw.autoMerge !== "boolean") fail("autoMerge must be true or false")
  if (raw.setupScript !== undefined && (!path.isAbsolute(raw.setupScript) || (!hostValidation && !fs.statSync(raw.setupScript).isFile()))) fail("setupScript must be an absolute trusted executable")
  return { file: path.resolve(file), enabled: raw.enabled === true, autoMerge: raw.autoMerge === true, env, isolated, gantus, ...repository, taskKeyPrefix,
    taskKeys: raw.taskKeys === undefined ? null : new Set(raw.taskKeys), manualPriorities: selectedPriorities,
    root: stateRoot, feedbackColumns, setupScript: raw.setupScript, model: raw.model,
    writerSocket: !hostValidation && env.HARNESS_TASKER_DOCKER_BOARD ? runtimeWriterSocket : null,
    interval: positive(raw.pollSeconds, 600) * 1000, memory: positive(raw.memoryPerJobMiB, defaultMemoryPerJobMiB) * 1048576,
    disk: positive(raw.diskPerJobMiB, 4096) * 1048576, timeout: positive(raw.turnTimeoutSeconds, 21600) * 1000,
    attempts: positive(raw.maxNoProgressAttempts, 3) }
}

export function hostDoctor({ file, raw }) {
  const { gantusEnv, gitlabEnv } = diagnosticEnvironment(raw, file, harnessRoot)
  return {
    Gantus: () => boardSnapshot(boardConfig(raw, gantusEnv)),
    GitLab: () => {
      const repository = repositoryConfig(raw)
      verifyGitlabAccess({ ...repository, env: gitlabEnv(repository.host) })
    }
  }
}

export function verifyGitlabAccess(c) {
  gitlabIdentity(c)
  const branch = gitlab(c, "repository/branches/" + encodeURIComponent(c.base))
  if (branch?.name !== c.base || !isCommitHash(branch.commit?.id)) fail("Configured base branch is unavailable")
}
export const folder = (c, job) => path.join(c.root, "jobs", hash(job.id))
export const checkout = (c, job) => path.join(folder(c, job), "repo")
export const branchName = (c, job) => c.prefix + "/" + job.key + (job.generation > 1 ? "-fix-" + job.generation : "")
export function boardSnapshot(c) {
  const identity = verifyIdentity(c.gantus), board = fetchBoard(c.gantus)
  const todo = statusColumn(board, "todo", "todo"), work = statusColumn(board, "inprogress", "inprogress")
  const review = board.columns.find(col => col.id === c.gantus.reviewColumnId)
  if (!identity.employeeId || !review || !c.gantus.reviewFromColumnIds.includes(work.id)) fail("Invalid assigned-user / review workflow configuration")
  const feedback = new Set([review.id, ...(c.gantus.testingColumnId ? [c.gantus.testingColumnId] : board.columns.filter(col => col.status === "testing").map(col => col.id)), ...c.feedbackColumns])
  if ([...feedback].some(id => !board.columns.some(col => col.id === id)) || feedback.has(todo.id) || feedback.has(work.id)) fail("Invalid feedback columns")
  return { identity, board, todo, work, review, feedback }
}
export function exactCard(s, job) {
  const card = resolveCard(s.board, job.key)
  if (card.id !== job.id) fail("Card ID changed for key; refusing to work on replacement")
  assertAssignedTo(s.identity, card)
  assertEditAllowed(s.identity, card)
  return card
}
export function workCard(s, job, resolve = exactCard) {
  const card = resolve(s, job)
  if (card.id !== job.id || card.taskKey !== job.key) fail("Card identity changed")
  if (card.columnId !== s.work.id) fail("Card no longer in work")
  return card
}
export function taskSnapshot(c, card) {
  const checklist = fetchChecklist(c.gantus, card).map(({ id, text, position }) => ({ id, text, position })).sort((a,b) => a.position - b.position || a.id.localeCompare(b.id))
  const attachments = fetchAttachments(c.gantus, card).map(({ id, name, size, kind }) => ({ id, name, size, kind })).sort((a,b) => a.id.localeCompare(b.id))
  return { name: card.name, desc: card.desc, priority: card.priority, checklist, attachments }
}
export const requirementsFingerprint = task => hash([task.name, task.desc, task.checklist, task.attachments])
export const cardHeaderFingerprint = task => hash([task.name, task.desc])
export function sameRequirements(a, b) {
  return requirementsFingerprint(a) === requirementsFingerprint(b)
}

// Use the existing board read, but only return a compact observation for
// this job. Details are read on header change or a caller-requested refresh.
export function buildCardObservation(c, job, known = null, ops = { snapshot: boardSnapshot, task: taskSnapshot }) {
  const snapshot = ops.snapshot(c)
  let card
  try {
    card = workCard(snapshot, job)
  } catch (error) {
    return { eligible: false, reason: error.message }
  }
  const header = cardHeaderFingerprint(card)
  const result = { eligible: true, priority: card.priority, header, detailsChecked: false }
  if (known && (known.refreshDetails || header !== known.header)) {
    const task = ops.task(c, card)
    result.detailsChecked = true
    if (requirementsFingerprint(task) !== known.requirements) result.task = task
  }
  return result
}
export function move(c, s, card, target) {
  moveCardToColumn(c.gantus, s.board, card, target)
  const after = boardSnapshot(c)
  if (exactCard(after, { id: card.id, key: card.taskKey }).columnId !== target.id) fail("Card move was not confirmed")
}
function gitlabRead(c, endpoint) {
  const result = spawnSync(process.execPath, [path.join(harnessRoot, "bin/gitlab-api.mjs"), "--hostname", c.host, "--single-attempt", endpoint],
    { env: c.env, encoding: "utf8", timeout: 100000, maxBuffer: 16 * 1024 * 1024 })
  if (result.error || result.status !== 0) {
    const stderr = String(result.stderr ?? "")
    const error = new Error("GitLab GET failed; inspect credentials or API access")
    if (/HTTP (401|403)\b|авторизация отклонена|недостаточно прав/i.test(stderr)) {
      error.code = "auth"
      error.message = "GitLab authorization rejected (401/403)"
    } else if (result.error?.code === "ETIMEDOUT" || /HTTP (429|5\d\d)\b|ошибка сети|таймаут|сетевая ошибка/i.test(stderr)) {
      error.code = "network"
      error.message = "GitLab temporarily unavailable (GET); retry scheduled"
    }
    throw error
  }
  return JSON.parse(result.stdout)
}
export function gitlab(c, endpoint) {
  return gitlabRead(c, "projects/" + encodeURIComponent(c.project) + "/" + endpoint)
}
export function gitlabProject(c) {
  return gitlabRead(c, "projects/" + encodeURIComponent(c.project))
}
export function pages(c, endpoint) {
  const list = [], visited = new Set()
  for (let page = 1; ; page++) {
    const data = gitlab(c, endpoint + (endpoint.includes("?") ? "&" : "?") + "per_page=100&page=" + page)
    if (!Array.isArray(data)) fail("Unexpected GitLab list response")
    const fingerprint = hash(data)
    if (visited.has(fingerprint)) fail("GitLab pagination repeated a page")
    visited.add(fingerprint)
    list.push(...data)
    if (data.length < 100) return list
  }
}
export function mrHead(mr) { return mr?.sha ?? mr?.diff_refs?.head_sha }
export function isCommitHash(sha) { return typeof sha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) }
export function publicationMR(c, job, reads = { pages, gitlab }) {
  const candidates = reads.pages(c, "merge_requests?scope=all&source_branch=" + encodeURIComponent(job.branch))
    .filter(mr => ["opened", "merged"].includes(mr.state) && mr.target_branch === c.base && (job.mr == null || mr.iid === job.mr))
  const matches = []
  for (const candidate of candidates) {
    const mr = reads.gitlab(c, "merge_requests/" + candidate.iid)
    if (mrHead(mr) === job.proof.head) matches.push(mr)
  }
  if (matches.length !== 1) fail("Cannot uniquely reconcile published MR at verified SHA")
  return matches[0]
}
export function qaPublicationMarker(job) {
  const sha = job.proof?.head
  if (!isCommitHash(sha)) fail("Missing verified publication SHA")
  return "Tasker-Commit: " + sha
}
export function matchesPublicationQA(comment, authorId, mr, job) {
  const header = "Проверка MR !" + mr.iid + " (" + job.branch + ")\n"
  if (String(comment.authorId) !== String(authorId) || typeof comment.body !== "string") return false
  const body = comment.body.replace(/\r\n/g, "\n")
  return body.startsWith(header) && body.split("\n").includes(qaPublicationMarker(job))
}
export function confirmedQA(c, s, card, mr, job) {
  return fetchComments(c.gantus, card).some(comment => matchesPublicationQA(comment, s.identity.id, mr, job))
}
export function checkMR(c, mr, job) {
  if (!mr || mr.source_branch !== job.branch || mr.target_branch !== c.base || !Number.isSafeInteger(mr.source_project_id) || mr.source_project_id !== mr.target_project_id || !Number.isSafeInteger(mr.iid)) fail("Unexpected MR identity or target")
  return mr
}
export function collectFeedback(c, s, card, mr, gitlabUser) {
  const list = []
  if (card.commentsEnabled) for (const comment of fetchComments(c.gantus, card, { includeIds: true }))
    if (comment.authorId != null && String(comment.authorId) !== String(s.identity.id))
      list.push({ source: "gantus", id: comment.id, author: String(comment.authorId), body: comment.body })
  if (mr) {
    for (const discussion of pages(c, "merge_requests/" + mr.iid + "/discussions")) {
      if (!Array.isArray(discussion.notes)) fail("Invalid GitLab discussion")
      for (const note of discussion.notes)
        if (!note.system && !note.resolved && note.author?.id != null && String(note.author.id) !== String(gitlabUser) && typeof note.body === "string")
          list.push({ source: "gitlab", id: note.id, author: String(note.author.id), body: note.body })
    }
    const pipeline = mr.head_pipeline
    if (pipeline?.status === "failed" && pipeline.sha === mrHead(mr))
      list.push({ source: "ci", id: pipeline.id, version: pipeline.sha, body: "GitLab pipeline failed; inspect failed jobs and their logs for this SHA." })
    if (mr.state === "opened" && (mr.has_conflicts === true || mr.detailed_merge_status === "conflict"))
      list.push({ source: "conflict", id: mr.iid, version: mrHead(mr), body: "GitLab reports a merge conflict. Resolve without force-push or rewriting other work; otherwise stop." })
  }
  return list
}
export function gitlabIdentity(c) {
  const user = gitlabRead(c, "user")
  if (!Number.isSafeInteger(user?.id)) fail("Cannot verify GitLab identity")
  if (c.env.GITLAB_USER_ID && String(user.id) !== c.env.GITLAB_USER_ID) {
    const error = new Error("GitLab user does not match the configured profile")
    error.code = "identity"
    throw error
  }
  return user.id
}
