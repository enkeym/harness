import { GantusError, isId } from './config.mjs';

export function requiredValue(flags, name) {
  const value = flags[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GantusError(`не указан --${name}`, 'usage');
  }
  return value;
}

export function idFlag(flags) {
  const id = requiredValue(flags, 'id');
  if (!isId(id)) throw new GantusError('некорректный --id', 'usage');
  return id;
}
