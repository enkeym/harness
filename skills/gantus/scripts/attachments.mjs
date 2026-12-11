import fs from 'node:fs';
import path from 'node:path';
import { assertEditAllowed, confirmCardWrite, confirmNewCardItem, readCardContext, taskId } from './api.mjs';
import { idFlag, requiredValue } from './inputs.mjs';
import { GantusError, isId } from './config.mjs';
import { request } from './http.mjs';

const MAX_FILE_BYTES = 150 * 1024 * 1024;
const FILE_TYPES = new Map([
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp'],
  ['.mp4', 'video/mp4'], ['.webm', 'video/webm'], ['.mov', 'video/quicktime'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ...['.mbtiles', '.kmz', '.kml', '.sqtiledb', '.ldk', '.pgd', '.grzl']
    .map((extension) => [extension, 'application/octet-stream'])
]);

function openAttachment(file) {
  const name = path.basename(file);
  const mime = FILE_TYPES.get(path.extname(name).toLowerCase());
  if (!mime || /\p{Cc}/u.test(name)) {
    throw new GantusError('--file: формат или имя вложения не поддерживается', 'usage');
  }

  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      throw new GantusError('--file: нужен обычный файл размером до 150 МиБ', 'usage');
    }
    return { fd, name, mime, size: stat.size };
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (error instanceof GantusError) throw error;
    throw new GantusError('--file: файл недоступен', 'usage');
  }
}

function attachmentRoute(id) {
  return `/api/attachments/${encodeURIComponent(id)}`;
}

export function fetchAttachments(config, card) {
  const id = taskId(card);
  const list = request(config, { method: 'GET', path: attachmentRoute(id) });
  if (!Array.isArray(list)) throw new GantusError('сервер не вернул список вложений', 'protocol');
  const ids = new Set();
  for (const item of list) {
    if (!isId(item?.id) || ids.has(item.id) || item.taskId !== id ||
        typeof item.name !== 'string' || !Number.isSafeInteger(item.size) || item.size < 0 ||
        typeof item.kind !== 'string' || typeof item.expiresAt !== 'string') {
      throw new GantusError('сервер вернул некорректное вложение', 'protocol');
    }
    ids.add(item.id);
  }
  return list;
}

function findAttachment(list, id) {
  const item = list.find((entry) => entry.id === id);
  if (!item) throw new GantusError('вложение не найдено в указанной карточке', 'not-found');
  return item;
}

function attachmentDownloadPath(url) {
  const encodedName = typeof url === 'string' && /^\/uploads\/([^/?#\\]+)$/.exec(url)?.[1];
  try {
    const name = decodeURIComponent(encodedName || '');
    if (name && name !== '.' && name !== '..' && !/[/\\\p{Cc}]/u.test(name)) {
      return `/uploads/${encodeURIComponent(name)}`;
    }
  } catch {}
  throw new GantusError('сервер вернул некорректный адрес вложения', 'protocol');
}

export function listAttachments(config, flags) {
  const key = requiredValue(flags, 'key');
  const { card } = readCardContext(config, key);
  const attachments = fetchAttachments(config, card).map(({ id, name, size, kind, expiresAt }) => ({
    id, name, size, kind, expiresAt
  }));
  return { taskKey: key, attachments };
}

export function attachFile(config, flags) {
  const key = requiredValue(flags, 'key');
  const file = openAttachment(requiredValue(flags, 'file'));
  try {
    const { card, identity } = readCardContext(config, key);
    assertEditAllowed(identity, card);
    const before = fetchAttachments(config, card);
    request(config, {
      method: 'POST', path: attachmentRoute(taskId(card)), formFile: file, mutation: true
    });
    const acceptedNames = new Set([file.name, file.name.replaceAll('"', '%22')]);
    const item = confirmNewCardItem(before, () => fetchAttachments(config, card),
      ({ name, size }) => acceptedNames.has(name) && size === file.size,
      'не удалось подтвердить загрузку вложения');
    return { taskKey: key, attachmentId: item.id, name: item.name, size: item.size };
  } finally {
    fs.closeSync(file.fd);
  }
}

export function downloadAttachment(config, flags) {
  const key = requiredValue(flags, 'key');
  const id = idFlag(flags);
  const out = path.resolve(requiredValue(flags, 'out'));
  let existing;
  try {
    existing = fs.lstatSync(out, { throwIfNoEntry: false });
  } catch {
    throw new GantusError('--out: путь недоступен', 'usage');
  }
  if (existing) {
    throw new GantusError('--out: файл уже существует', 'usage');
  }
  const { card } = readCardContext(config, key);
  const item = findAttachment(fetchAttachments(config, card), id);
  const downloadPath = attachmentDownloadPath(item.url);
  if (item.size > MAX_FILE_BYTES) throw new GantusError('сервер вернул недопустимый размер вложения', 'protocol');

  let directory;
  try {
    directory = fs.mkdtempSync(path.join(path.dirname(out), '.gantus-'));
    const temporary = path.join(directory, 'download');
    fs.writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 });
    request(config, { method: 'GET', path: downloadPath, output: temporary, maxBytes: Math.max(1, item.size) });
    if (fs.statSync(temporary).size !== item.size) {
      throw new GantusError('размер скачанного файла не совпадает с размером вложения', 'protocol');
    }
    fs.linkSync(temporary, out);
    return { taskKey: key, attachmentId: id, path: out, size: item.size };
  } catch (error) {
    if (error instanceof GantusError) throw error;
    if (error.code === 'EEXIST') throw new GantusError('--out: файл уже существует', 'usage');
    throw new GantusError('--out: не удалось сохранить файл', 'usage');
  } finally {
    if (directory !== undefined) fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function removeAttachment(config, flags) {
  const key = requiredValue(flags, 'key');
  const id = idFlag(flags);
  if (flags.confirm !== 'yes') throw new GantusError('удаление требует --confirm yes', 'usage');
  const { card, identity } = readCardContext(config, key);
  assertEditAllowed(identity, card);
  findAttachment(fetchAttachments(config, card), id);
  request(config, { method: 'DELETE', path: attachmentRoute(id), mutation: true });
  confirmCardWrite(() => fetchAttachments(config, card).every((item) => item.id !== id),
    'не удалось подтвердить удаление вложения');
  return { taskKey: key, attachmentId: id, removed: true };
}
