import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ASSIGNMENT = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

export const harnessRoot = () => path.resolve(import.meta.dirname, '..');

export const harnessEnvFile = (root = harnessRoot()) =>
  process.env.HARNESS_ENV_FILE || path.join(root, '.env.local');

export const legacyEnvFiles = (home = os.homedir()) => [
  path.join(home, '.config/harness/env'),
  path.join(home, '.config/opencode/.env'),
  path.join(home, '.config/opencode/env')
];

function openQuote(raw) {
  let quote = null;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (quote === "'") {
      if (char === "'") quote = null;
    } else if (quote === '"') {
      if (char === '\\') index++;
      else if (char === '"') quote = null;
    } else if (char === "'" || char === '"') {
      quote = char;
    }
  }
  return quote;
}

function uncommented(raw) {
  let quote = null;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === '\\') index++;
      else if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '#' && (index === 0 || /\s/.test(raw[index - 1]))) {
      return raw.slice(0, index).trimEnd();
    }
  }
  return raw;
}

export function envValue(raw) {
  const text = uncommented(raw).trim();
  let value = '';
  let quote = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      else value += char;
    } else if (quote === '"') {
      if (char === '\\' && index + 1 < text.length && '"\\$`'.includes(text[index + 1])) {
        value += text[++index];
      } else if (char === '"') {
        quote = null;
      } else {
        value += char;
      }
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '\\' && index + 1 < text.length) {
      value += text[++index];
    } else {
      value += char;
    }
  }
  return value;
}

export function parseEnv(text, file = '<env>') {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const entries = [];
  for (let line = 0; line < lines.length; line++) {
    const trimmed = lines[line].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = ASSIGNMENT.exec(trimmed);
    if (!match) throw new Error(`${file}:${line + 1} — ожидается NAME=VALUE`);
    let raw = match[2].trim();
    let end = line;
    while (openQuote(raw) !== null && end + 1 < lines.length) {
      raw += `\n${lines[++end]}`;
    }
    entries.push({ name: match[1], raw, value: envValue(raw), line, end });
    line = end;
  }
  return entries;
}

export function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    parseEnv(fs.readFileSync(file, 'utf8'), file).map(({ name, value }) => [name, value])
  );
}

export function loadEnv({ harnessRoot: root = harnessRoot(), env = process.env } = {}) {
  if (env.HARNESS_AUTOPILOT_ISOLATED_ENV === "1") return Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === "string"));
  const merged = readEnvFile(harnessEnvFile(root));
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') merged[key] = value;
  }
  return merged;
}

export function resolveEnv(name, options) {
  return loadEnv(options)[name] || undefined;
}
