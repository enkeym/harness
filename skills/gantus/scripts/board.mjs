import { requiredValue } from "./inputs.mjs"
import { attachFile, downloadAttachment, listAttachments, removeAttachment } from "./attachments.mjs"
import { addChecklistItem, listChecklist, updateChecklistItem } from "./checklist.mjs"
import { GantusError } from "./config.mjs"
import { request } from "./http.mjs"
import {
  assertCommentAllowed,
  assertEditAllowed,
  fetchBoard,
  fetchComments,
  isOwned,
  readCardContext,
  resolveCard,
  statusColumn,
  taskId,
  verifyIdentity
} from "./api.mjs"
import { isTaskKey } from "./keys.mjs"

const EDITABLE = new Set(["name", "desc", "priority"])
const FORBIDDEN_EDIT = new Set([
  "status",
  "assignee",
  "start",
  "end",
  "category",
  "planned"
])
export const PRIORITIES = Object.freeze(["P0", "P1", "P2", "P3"])
const CATEGORIES = Object.freeze(["task", "bug"])

function checkPriority(value) {
  if (value !== undefined && !PRIORITIES.includes(value)) {
    throw new GantusError("--priority: допустимы P0, P1, P2, P3", "usage")
  }
}

function checkDate(name, value) {
  if (value === undefined) return
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new GantusError(`--${name}: ожидается дата YYYY-MM-DD`, "usage")
  }
  const date = new Date(`${value}T00:00:00Z`)
  if (
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  ) {
    throw new GantusError(`--${name}: некорректная дата`, "usage")
  }
}

function checkDates(flags) {
  checkDate("start", flags.start)
  checkDate("end", flags.end)
  if (
    flags.start !== undefined &&
    flags.end !== undefined &&
    flags.start > flags.end
  ) {
    throw new GantusError("--start не может быть позже --end", "usage")
  }
}

function cardView(board, card, identity) {
  const column = board.columns.find((item) => item.id === card.columnId)
  return {
    taskKey: card.taskKey,
    name: card.name,
    desc: card.desc,
    status: card.status,
    priority: card.priority,
    columnId: card.columnId,
    column: column?.name ?? null,
    own: isOwned(identity, card)
  }
}

function getTask(config, flags) {
  const key = requiredValue(flags, "key")
  const { identity, board, card } = readCardContext(config, key)
  return cardView(board, card, identity)
}

function listColumns(config) {
  verifyIdentity(config)
  const board = fetchBoard(config)
  return { columns: board.columns.map(({ id, name, status }) => ({ id, name, status })) }
}

function listCards(config, flags) {
  const column = flags.column === undefined ? null : requiredValue(flags, "column")
  verifyIdentity(config)
  const board = fetchBoard(config)
  if (column !== null) columnById(board, column, "колонка")
  const cards = board.cards
    .filter((card) => card.taskKey !== null && (column === null || card.columnId === column))
    .map(({ taskKey, name, columnId, priority }) => ({ taskKey, name, columnId, priority }))
  return { cards }
}

function listComments(config, flags) {
  const key = requiredValue(flags, "key")
  const { card } = readCardContext(config, key)
  assertCommentAllowed(card)
  const comments = fetchComments(config, card).map(({ body }) => ({ body }))
  return { taskKey: key, comments }
}

function listActivity(config, flags) {
  const key = requiredValue(flags, "key")
  const { card } = readCardContext(config, key)
  const data = request(config, {
    method: "GET", path: `/api/data/tasks/${encodeURIComponent(taskId(card))}/activity`
  })
  if (!Array.isArray(data)) {
    throw new GantusError("сервер не вернул историю активности карточки", "protocol")
  }
  const activity = data.map((item) => {
    if (typeof item?.action !== "string" || typeof item.at !== "string") {
      throw new GantusError("сервер вернул некорректную запись истории", "protocol")
    }
    return { action: item.action, at: item.at }
  })
  return { taskKey: key, activity }
}

function createTask(config, flags) {
  const name = requiredValue(flags, "name")
  const desc = requiredValue(flags, "desc")
  const start = requiredValue(flags, "start")
  const end = requiredValue(flags, "end")
  const priority = requiredValue(flags, "priority")
  const category = flags.category ?? "task"
  if (!CATEGORIES.includes(category)) {
    throw new GantusError("--category: ожидается task или bug", "usage")
  }
  for (const unsupported of ["status", "assignee", "planned"]) {
    if (flags[unsupported] !== undefined) {
      throw new GantusError(
        `--${unsupported} не принимается при создании`,
        "usage"
      )
    }
  }
  checkPriority(priority)
  checkDates({ start, end })

  const identity = verifyIdentity(config)
  if (identity.employeeId === null) {
    throw new GantusError(
      "у учётной записи нет employeeId в /api/auth/me; исполнителя назначить нельзя",
      "auth"
    )
  }
  const board = fetchBoard(config)
  const response = request(config, {
    method: "POST",
    path: "/api/data/tasks",
    json: {
      name,
      desc,
      dept: board.deptId,
      team: board.teamName,
      planned: true,
      status: "todo",
      priority,
      start,
      end,
      category,
      assignee: identity.employeeId
    },
    mutation: true
  })

  const data =
    response?.task ?? response?.data?.task ?? response?.data ?? response ?? {}
  const id = typeof data.id === "string" ? data.id : null
  const taskKey = typeof data.taskKey === "string" ? data.taskKey : null
  if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || !isTaskKey(taskKey)) {
    throw new GantusError(
      "создание выполнено, но ответ не содержит безопасные taskKey и id; проверь вручную и не повторяй POST",
      "ambiguous"
    )
  }
  return { created: true, id, taskKey }
}

function editTask(config, flags) {
  const key = requiredValue(flags, "key")
  for (const forbidden of FORBIDDEN_EDIT) {
    if (flags[forbidden] !== undefined) {
      throw new GantusError(`--${forbidden} нельзя менять через edit`, "usage")
    }
  }
  const payload = {}
  for (const field of EDITABLE) {
    if (flags[field] !== undefined) payload[field] = flags[field]
  }
  if (Object.keys(payload).length === 0) {
    throw new GantusError(
      "edit требует хотя бы одно из полей --name, --desc, --priority",
      "usage"
    )
  }
  checkPriority(flags.priority)

  const identity = verifyIdentity(config)
  const board = fetchBoard(config)
  const card = resolveCard(board, key)
  assertEditAllowed(identity, card)
  const id = taskId(card)
  request(config, {
    method: "PATCH",
    path: `/api/data/tasks/${encodeURIComponent(id)}`,
    json: payload,
    mutation: true
  })
  return { updated: true, taskKey: key }
}

function commentTask(config, flags) {
  const key = requiredValue(flags, "key")
  const body = requiredValue(flags, "body")
  const identity = verifyIdentity(config)
  const board = fetchBoard(config)
  const card = resolveCard(board, key)
  assertEditAllowed(identity, card)
  assertCommentAllowed(card)
  const id = taskId(card)
  request(config, {
    method: "POST",
    path: `/api/data/tasks/${encodeURIComponent(id)}/comments`,
    json: { body },
    mutation: true
  })
  return { commented: true, taskKey: key }
}

function compareCards(left, right) {
  const leftOrder = left.order === null ? Number.POSITIVE_INFINITY : left.order
  const rightOrder =
    right.order === null ? Number.POSITIVE_INFINITY : right.order
  if (leftOrder !== rightOrder) return leftOrder - rightOrder
  const leftId = Number(left.id)
  const rightId = Number(right.id)
  if (
    Number.isFinite(leftId) &&
    Number.isFinite(rightId) &&
    leftId !== rightId
  ) {
    return leftId - rightId
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

function targetSelector(flags) {
  if (flags.column !== undefined && flags.to !== undefined) {
    throw new GantusError("укажите либо --column, либо --to review", "usage")
  }
  if (flags.to !== undefined) {
    if (flags.to !== "review") {
      throw new GantusError("--to поддерживает только review", "usage")
    }
    return { kind: "review" }
  }
  if (flags.column !== undefined) {
    if (typeof flags.column !== "string" || flags.column === "") {
      throw new GantusError(
        "--column: ожидается идентификатор колонки",
        "usage"
      )
    }
    return { kind: "column", id: flags.column }
  }
  throw new GantusError("укажите --column <id> или --to review", "usage")
}

function resolveTarget(board, selector) {
  if (selector.kind === "review") return statusColumn(board, "review", "review")
  const column = board.columns.find((item) => item.id === selector.id)
  if (!column || column.boardId !== board.id) {
    throw new GantusError(
      "колонка не найдена на настроенной доске",
      "not-found"
    )
  }
  return column
}

export function moveCardToColumn(config, board, card, target) {
  const ordered = board.cards
    .filter((item) => item.columnId === target.id && item.id !== card.id)
    .sort(compareCards)
    .map((item) => item.id)
  ordered.push(card.id)
  request(config, {
    method: "PATCH",
    path: `/api/kanban/cards/${encodeURIComponent(card.id)}`,
    json: { columnId: target.id, orderedIds: ordered },
    mutation: true
  })
}

export function performMove(config, identity, key, selector) {
  const board = fetchBoard(config)
  const card = resolveCard(board, key)
  assertEditAllowed(identity, card)
  const target = resolveTarget(board, selector)
  if (card.columnId === target.id) {
    return {
      moved: false,
      taskKey: key,
      columnId: target.id,
      reason: "already"
    }
  }
  moveCardToColumn(config, board, card, target)
  return { moved: true, taskKey: key, columnId: target.id }
}

function moveTask(config, flags) {
  const key = requiredValue(flags, "key")
  const selector = targetSelector(flags)
  const identity = verifyIdentity(config)
  return performMove(config, identity, key, selector)
}

function startTask(config, flags) {
  const key = requiredValue(flags, "key")
  const identity = verifyIdentity(config)
  const board = fetchBoard(config)
  const card = resolveCard(board, key)
  assertEditAllowed(identity, card)
  const source = statusColumn(board, "todo", "todo")
  const target = statusColumn(board, "inprogress", "inprogress")
  if (card.columnId === target.id) {
    return {
      moved: false,
      taskKey: key,
      columnId: target.id,
      reason: "already"
    }
  }
  if (card.columnId !== source.id) {
    return {
      moved: false,
      taskKey: key,
      columnId: card.columnId,
      reason: "source-not-allowed"
    }
  }
  moveCardToColumn(config, board, card, target)
  return {
    moved: true,
    taskKey: key,
    fromColumnId: source.id,
    columnId: target.id
  }
}

export function columnById(board, id, label) {
  const matches = board.columns.filter((item) => item.id === id)
  if (matches.length === 0) {
    throw new GantusError(
      `${label} не найдена на настроенной доске`,
      "not-found"
    )
  }
  if (matches.length > 1) {
    throw new GantusError(
      `${label}: на доске несколько колонок с одним id`,
      "protocol"
    )
  }
  return matches[0]
}

export const boardOperations = new Map([
  ["get", getTask],
  ["create", createTask],
  ["start", startTask],
  ["edit", editTask],
  ["comment", commentTask],
  ["comments", listComments],
  ["activity", listActivity],
  ["attachments", listAttachments],
  ["attach", attachFile],
  ["download-attachment", downloadAttachment],
  ["remove-attachment", removeAttachment],
  ["checklist", listChecklist],
  ["checklist-add", addChecklistItem],
  ["checklist-update", updateChecklistItem],
  ["columns", listColumns],
  ["list-cards", listCards],
  ["move", moveTask]
])
