import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  envValue,
  harnessEnvFile,
  harnessRoot,
  legacyEnvFiles,
  parseEnv
} from './env.mjs';
import { loadConfig, writeConfig } from '../opencode/config.mjs';

const ENV_REFERENCE = /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;

function quoteShellValue(value) {
  if (!value.startsWith('~') && /^[A-Za-z0-9_./:@%+=,~-]*$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function entriesOf(text, file) {
  // Match readEnvFile and shell assignment semantics: the last value wins
  // within one file; the existing precedence between files is unchanged.
  return [...new Map(parseEnv(text, file).map(({ line, end, ...entry }) => [entry.name, entry])).values()];
}

function merge(text, incoming) {
  const lines = text ? text.replace(/\r\n/g, '\n').split('\n') : [];
  if (lines.at(-1) === '') lines.pop();
  const parse = () => new Map(
    parseEnv(lines.join('\n'), '<env>').map((entry) => [entry.name, entry])
  );
  let index = parse();
  const added = [];
  const conflicts = [];
  for (const { name, raw } of incoming) {
    const existing = index.get(name);
    if (!existing) {
      lines.push(`${name}=${raw}`);
      index = parse();
      added.push(name);
    } else if (existing.value === '') {
      lines.splice(existing.line, existing.end - existing.line + 1, `${name}=${raw}`);
      index = parse();
      added.push(name);
    } else if (existing.value !== envValue(raw)) {
      conflicts.push(name);
    }
  }
  return { text: lines.length ? `${lines.join('\n')}\n` : '', added, conflicts };
}

function readRegular(file, followLink = false) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK |
      (followLink ? 0 : fs.constants.O_NOFOLLOW));
  } catch (error) {
    if (error.code === 'ENOENT' && !fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    throw error;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Env path must be a regular file: ${file}`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function sameFile(file, expected, followLink = false) {
  const current = readRegular(file, followLink);
  if (expected === null ? current !== null : !current?.equals(expected))
    throw new Error(`Env changed during migration; retry without removing sources: ${file}`);
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function backupAndRemove(file, original) {
  sameFile(file, original, true);
  const backup = `${file}.bak-${Date.now()}-${randomUUID()}`;
  fs.writeFileSync(backup, original, { flag: 'wx', mode: 0o600, flush: true });
  syncDirectory(path.dirname(file));
  sameFile(file, original, true);
  fs.unlinkSync(file);
  syncDirectory(path.dirname(file));
  return backup;
}

function writeEnv(file, text, original) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Reuse the repository's existing *.bak-* ignore rule even if killed
  // before the temporary file can be removed.
  const temporary = `${file}.bak-migrate-${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600, flush: true });
    sameFile(file, original);
    if (original === null) fs.linkSync(temporary, file);
    else fs.renameSync(temporary, file);
    syncDirectory(directory);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function legacyFile(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  }
  return stat.isFile() ? true : false;
}

function collect(files, skip) {
  const incoming = new Map();
  const existing = new Map();
  const invalid = [];
  for (const file of files) {
    if (path.resolve(file) === path.resolve(skip)) continue;
    const regular = legacyFile(file);
    if (regular === null) continue;
    if (!regular) {
      console.error(`✗ ${file} — пропущен: ожидается обычный файл`);
      invalid.push(file);
      continue;
    }
    const contents = readRegular(file, true);
    if (contents === null) throw new Error(`Legacy env disappeared during migration: ${file}`);
    existing.set(file, contents);
    for (const item of entriesOf(contents.toString('utf8'), file)) {
      if (!incoming.has(item.name)) incoming.set(item.name, item);
    }
  }
  return { incoming: [...incoming.values()], existing, invalid };
}

function apply({ envFile, incoming, check, existing, invalid = [] }) {
  if (!existing.size && !incoming.length)
    return { drift: invalid.length ? 1 : 0, added: [], conflicts: [], removed: [], backups: [] };
  const original = readRegular(envFile);
  const merged = merge(original?.toString('utf8') ?? '', incoming);
  const changed = merged.added.length > 0 || existing.size > 0 || invalid.length > 0;
  if (check) {
    if (changed) {
      for (const file of existing.keys()) console.error(`✗ ${file} — переменные должны находиться в ${envFile}`);
      if (merged.added.length) console.error(`✗ ${envFile} — требуется объединение переменных: ${merged.added.join(', ')}`);
      if (merged.conflicts.length) console.error(`⚠ ${envFile} — сохранены текущие значения: ${merged.conflicts.join(', ')}`);
    }
    return { drift: changed ? 1 : 0, added: merged.added, conflicts: merged.conflicts, removed: [], backups: [] };
  }
  if (merged.added.length) writeEnv(envFile, merged.text, original);
  else sameFile(envFile, original);
  const backups = [];
  for (const [file, contents] of existing) backups.push(backupAndRemove(file, contents));
  if (merged.added.length) console.log(`✓ ${envFile} — перенесены переменные: ${merged.added.join(', ')}`);
  for (const file of existing.keys()) console.log(`✓ ${file} — удалён после переноса в ${envFile}`);
  if (merged.conflicts.length) console.error(`⚠ ${envFile} — сохранены текущие значения: ${merged.conflicts.join(', ')}`);
  return { drift: invalid.length ? 1 : 0, added: merged.added, conflicts: merged.conflicts, removed: [...existing.keys()], backups };
}

export function migrateEnvironment({
  root = harnessRoot(),
  home = os.homedir(),
  check = false,
  envFile = harnessEnvFile(root)
} = {}) {
  const { incoming, existing, invalid } = collect(legacyEnvFiles(home), envFile);
  return apply({ envFile, incoming, check, existing, invalid });
}

export function migrateOpencodeEnv({
  root = harnessRoot(),
  directory,
  check = false,
  envFile = harnessEnvFile(root)
} = {}) {
  if (!directory || !fs.existsSync(path.join(directory, 'opencode.jsonc')) && !fs.existsSync(path.join(directory, 'opencode.json'))) {
    return { drift: 0, added: [], conflicts: [], removed: [], backups: [] };
  }
  const managed = new Set(Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'mcp/servers.json'), 'utf8'))));
  managed.add('gantus');
  const { settings, current } = loadConfig(directory);
  const incoming = new Map();
  let changed = false;
  for (const [name, server] of Object.entries(current.mcp?.servers ?? {})) {
    if (!managed.has(name) || !server || typeof server !== 'object' || !server.environment || typeof server.environment !== 'object') continue;
    for (const [key, value] of Object.entries(server.environment)) {
      if (typeof value !== 'string') continue;
      if (ENV_REFERENCE.test(value)) {
        delete server.environment[key];
        changed = true;
        continue;
      }
      if (!incoming.has(key)) incoming.set(key, { name: key, raw: quoteShellValue(value) });
      delete server.environment[key];
      changed = true;
    }
    if (Object.keys(server.environment).length === 0) {
      delete server.environment;
      changed = true;
    }
  }
  if (!changed) return { drift: 0, added: [], conflicts: [], removed: [], backups: [] };
  const original = readRegular(envFile);
  const merged = merge(original?.toString('utf8') ?? '', [...incoming.values()]);
  if (check) {
    if (changed || merged.added.length) {
      console.error(`✗ ${settings} — переменные MCP должны находиться в ${envFile}`);
      if (merged.added.length) console.error(`✗ ${envFile} — требуется объединение MCP-переменных: ${merged.added.join(', ')}`);
      if (merged.conflicts.length) console.error(`⚠ ${envFile} — сохранены текущие значения: ${merged.conflicts.join(', ')}`);
    }
    return { drift: changed || merged.added.length ? 1 : 0, added: merged.added, conflicts: merged.conflicts, removed: [], backups: [] };
  }
  let backups = [];
  if (merged.added.length) {
    writeEnv(envFile, merged.text, original);
    console.log(`✓ ${envFile} — перенесены MCP-переменные: ${merged.added.join(', ')}`);
  }
  if (changed) {
    backups = writeConfig(settings, current);
    console.log(`✓ ${settings} — переменные MCP перенесены в ${envFile}`);
  }
  if (merged.conflicts.length) console.error(`⚠ ${envFile} — сохранены текущие значения: ${merged.conflicts.join(', ')}`);
  return { drift: 0, added: merged.added, conflicts: merged.conflicts, removed: [], backups };
}
