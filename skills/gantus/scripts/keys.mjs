import { GantusError } from './config.mjs';

export function taskKeyPrefix() {
  const value = process.env.HARNESS_AUTOPILOT_ISOLATED_ENV === "1" ? process.env.GANTUS_TASK_KEY_PREFIX ?? "STR" : "STR"
  if (!/^[A-Z][A-Z0-9]{0,15}$/.test(value)) throw new GantusError("Invalid task key prefix", "config")
  return value
}
export function isStrictTaskKey(value, prefix = taskKeyPrefix()) {
  if (!/^[A-Z][A-Z0-9]{0,15}$/.test(prefix)) return false
  return typeof value === "string" && new RegExp("^" + prefix + "-\\d+$").test(value)
}
const TASK_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isTaskKey(value) {
  return typeof value === 'string' && TASK_KEY.test(value);
}

export function branchKeys(branch) {
  const keys = new Set();
  const strict = new RegExp("(^|[^A-Za-z0-9])(" + taskKeyPrefix() + "-\\d+)(?![0-9A-Za-z])", "g");
  for (const match of branch.matchAll(strict)) keys.add(match[2]);
  return [...keys];
}

export function singleTaskKey(branch, expected) {
  const keys = branchKeys(branch);
  if (keys.length === 0) {
    throw new GantusError(`в ветке ${branch} нет ключа ${taskKeyPrefix()}`, 'ambiguous');
  }
  if (keys.length > 1) {
    throw new GantusError(`в ветке ${branch} несколько ключей ${taskKeyPrefix()}; действие отменено`, 'ambiguous');
  }
  if (keys[0] !== expected) {
    throw new GantusError(`ключ ветки ${keys[0]} не совпадает с задачей ${expected}`, 'ambiguous');
  }
  return keys[0];
}
