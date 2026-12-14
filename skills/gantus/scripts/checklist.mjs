import { assertEditAllowed, confirmCardWrite, confirmNewCardItem, readCardContext, taskId } from './api.mjs';
import { idFlag, requiredValue } from './inputs.mjs';
import { GantusError, isId } from './config.mjs';
import { request } from './http.mjs';

function checklistRoute(card) {
  return `/api/data/tasks/${encodeURIComponent(taskId(card))}/checklist`;
}

function checklistItem(item, id) {
  if (!isId(item?.id) || item.taskId !== id || typeof item.text !== 'string' ||
      typeof item.done !== 'boolean' || !Number.isSafeInteger(item.position) || item.position < 0) {
    throw new GantusError('сервер вернул некорректный пункт чек-листа', 'protocol');
  }
  return { id: item.id, text: item.text, done: item.done, position: item.position };
}

export function fetchChecklist(config, card) {
  const list = request(config, { method: 'GET', path: checklistRoute(card) });
  if (!Array.isArray(list)) throw new GantusError('сервер не вернул чек-лист', 'protocol');
  const items = list.map((item) => checklistItem(item, card.id));
  if (new Set(items.map(({ id }) => id)).size !== items.length) {
    throw new GantusError('сервер вернул повторяющиеся пункты чек-листа', 'protocol');
  }
  return items;
}

export function listChecklist(config, flags) {
  const key = requiredValue(flags, 'key');
  const { card } = readCardContext(config, key);
  return { taskKey: key, items: fetchChecklist(config, card) };
}

export function addChecklistItem(config, flags) {
  const key = requiredValue(flags, 'key');
  const text = requiredValue(flags, 'text').trim();
  const { card, identity } = readCardContext(config, key);
  assertEditAllowed(identity, card);
  const before = fetchChecklist(config, card);
  request(config, {
    method: 'POST', path: checklistRoute(card), json: { text }, mutation: true
  });
  const item = confirmNewCardItem(before, () => fetchChecklist(config, card),
    (added) => added.text === text, 'не удалось подтвердить добавление пункта чек-листа');
  return { taskKey: key, item };
}

export function updateChecklistItem(config, flags) {
  const key = requiredValue(flags, 'key');
  const id = idFlag(flags);
  const changes = {};
  if (flags.text !== undefined) changes.text = requiredValue(flags, 'text').trim();
  if (flags.done !== undefined) {
    if (flags.done !== 'true' && flags.done !== 'false') {
      throw new GantusError('--done: допустимы true или false', 'usage');
    }
    changes.done = flags.done === 'true';
  }
  const fields = Object.keys(changes);
  if (fields.length === 0) {
    throw new GantusError('checklist-update требует --text или --done', 'usage');
  }
  const { card, identity } = readCardContext(config, key);
  assertEditAllowed(identity, card);
  const current = fetchChecklist(config, card).find((item) => item.id === id);
  if (!current) throw new GantusError('пункт чек-листа не найден в указанной карточке', 'not-found');
  if (fields.every((field) => current[field] === changes[field])) {
    return { taskKey: key, item: current, updated: false };
  }

  request(config, {
    method: 'PATCH', path: `/api/data/checklist/${encodeURIComponent(id)}`, json: changes, mutation: true
  });
  const item = confirmCardWrite(() => {
    const updated = fetchChecklist(config, card).find((entry) => entry.id === id);
    return updated && fields.every((field) => updated[field] === changes[field]) ? updated : null;
  }, 'не удалось подтвердить изменение пункта чек-листа');
  return { taskKey: key, item, updated: true };
}
