#!/usr/bin/env node
// Проверка карты неявных связей против рабочего дерева: каждая ссылка
// `путь:символ` разрешается в существующий файл и существующий символ, каждый
// глоб `paths:` во frontmatter файла домена совпадает хотя бы с одним файлом,
// индекс и файлы доменов сходятся, размеры в пределах контракта impact-map.md.
// Битая ссылка — это обычно удалённый модуль, строка которого его пережила;
// пустой глоб — переехавший каталог.
//
// Использование: check-impact-map.mjs [cwd] — проект берётся от cwd (git-корень).

import fs from 'node:fs';
import path from 'node:path';
import { repoRootOr } from '../state-core.mjs';
import { INDEX_NAME, LEGACY_MAP, MAP_DIR, domainFiles, mapDirOf, pathsInfo } from '../links-core.mjs';

if (!nodeSupported(process.versions.node) || typeof path.matchesGlob !== 'function') {
  process.stderr.write(
    `check-impact-map: нужен Node 22.13+, 23.4+ или 24+ с path.matchesGlob (сейчас ${process.versions.node})\n`,
  );
  process.exit(1);
}

function nodeSupported(version) {
  const [major, minor] = String(version).split('.').map(Number);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  if (major < 22) return false;
  if (major === 22) return minor >= 13;
  if (major === 23) return minor >= 4;
  return true;
}

const INDEX_MAX = 30;
const ENTITY_MAX = 80;
// Что не обходить, сверяя глобы с деревом: глоб на артефакт сборки — не связь.
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const ROOT_SKIP_DIRS = new Set(['dist', 'build', '.next', 'coverage']);
const EXTENSIONS = new Set([
  '.md', '.mjs', '.cjs', '.js', '.jsx', '.ts', '.tsx', '.json', '.jsonc',
  '.py', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.css', '.scss',
  '.html', '.htm', '.sql', '.svg', '.xml', '.txt', '.lock', '.example', '.env',
  '.go', '.rs', '.java', '.kt', '.rb', '.php', '.c', '.h', '.cpp', '.cs', '.vue',
  '.ini', '.conf', '.cfg', '.proto', '.graphql', '.gql', '.tf', '.dockerfile',
]);
const COMMANDS = /^(?:node|npm|npx|pnpm|yarn|bun|deno|git|bash|sh|zsh|python\d*|make|cargo|go|docker|docker-compose|rg|grep|sed|awk|curl|tar|chmod|chown|env|sudo)$/;
const IDENT = String.raw`[\p{ID_Start}_$][\p{ID_Continue}$]*`;
const SYMBOL = new RegExp(`^${IDENT}(?:(?:\\.|#|::)${IDENT})*$`, 'u');
const SYMBOL_PARTS = /\.|#|::/u;

function resolveRoot(arg) {
  const input = arg || process.cwd();
  let target = path.resolve(input);
  try {
    if (fs.statSync(target).isFile()) target = path.dirname(target);
  } catch {}
  return repoRootOr(target);
}

const root = resolveRoot(process.argv[2]);
let canonicalRoot;
try {
  canonicalRoot = fs.realpathSync(root);
} catch {
  canonicalRoot = path.resolve(root);
}
const lineCount = (text) => {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized) return 0;
  return normalized.split('\n').length - (normalized.endsWith('\n') ? 1 : 0);
};

const problems = [];
const report = (file, detail) => problems.push(`${path.relative(root, file) || '.'} — ${detail}`);

const readCache = new Map();
function readResult(file) {
  if (readCache.has(file)) return readCache.get(file);
  let result;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) {
      result = { error: stat.isDirectory() ? 'это каталог, а не файл' : 'это не обычный файл' };
    } else {
      const buffer = fs.readFileSync(file);
      result = buffer.includes(0) ? { binary: true } : { text: buffer.toString('utf8') };
    }
  } catch (error) {
    if (error.code === 'ENOENT') result = { missing: true };
    else if (error.code === 'EACCES' || error.code === 'EPERM') result = { error: 'нет доступа на чтение' };
    else if (error.code === 'EISDIR') result = { error: 'это каталог, а не файл' };
    else result = { error: error.message };
  }
  readCache.set(file, result);
  return result;
}

function readMapText(file) {
  const result = readResult(file);
  if (result.text !== undefined) return result.text;
  if (result.missing) report(file, 'нет файла');
  else if (result.binary) report(file, 'бинарный файл, а не текст');
  else report(file, `не читается: ${result.error}`);
  return null;
}

function inside(target) {
  return target === canonicalRoot || target.startsWith(canonicalRoot + path.sep);
}

function unsafePath(rel) {
  if (!rel || rel.includes('\0')) return 'некорректный путь';
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.startsWith('\\\\') || rel.startsWith('\\')) return 'за пределы проекта';
  if (rel.includes('\\')) {
    const normalized = path.posix.normalize(rel.replace(/\\/g, '/'));
    if (normalized === '..' || normalized.startsWith('../')) return 'за пределы проекта';
    return 'обратный слэш в пути';
  }
  const normalized = path.posix.normalize(rel);
  if (normalized === '..' || normalized.startsWith('../')) return 'за пределы проекта';
  return null;
}

// Ссылка на файл карты (`tracking/rls.md` из индекса или соседнего домена) —
// не ссылка на код: проверяется сверкой с индексом, а не как путь проекта.
const cleanCache = new Map();
function cleanCode(file, text) {
  if (cleanCache.has(file)) return cleanCache.get(file);
  const ext = path.extname(file).toLowerCase();
  let mode = 'js';
  if (['.py', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.rb', '.pl', '.r', '.conf', '.ini', '.env'].includes(ext)) mode = 'hash';
  else if (['.html', '.htm', '.xml', '.vue', '.svg', '.md'].includes(ext)) mode = 'html';
  else if (['.json', '.jsonc', '.txt', '.sql', '.lock'].includes(ext)) mode = 'plain';
  else if (!ext && /^#!.*\b(?:python|sh|bash|zsh)\b/.test(text)) mode = 'hash';
  const chars = text.split('');
  const n = chars.length;
  const mask = (from, to) => {
    for (let k = from; k < to; k++) if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const ch = chars[i];
    const next = chars[i + 1];
    if (mode === 'html' && chars[i] === '<' && text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      const stop = end < 0 ? n : end + 3;
      mask(i, stop);
      i = stop;
      continue;
    }
    if (mode !== 'plain' && mode !== 'html' && ((mode === 'js' && ch === '/' && next === '/') || (mode === 'hash' && ch === '#'))) {
      let end = text.indexOf('\n', i);
      if (end < 0) end = n;
      mask(i, end);
      i = end;
      continue;
    }
    if (mode === 'js' && ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      mask(i, stop);
      i = stop;
      continue;
    }
    if (mode === 'js' && ch === '/') {
      let k = i - 1;
      while (k >= 0 && /\s/.test(chars[k])) k--;
      let regex = k < 0 || '([{,;:=!?&|+-*%^~<>'.includes(chars[k]);
      if (!regex && /[\w$]/.test(chars[k] ?? '')) {
        let start = k;
        while (start >= 0 && /[\w$]/.test(chars[start])) start--;
        const word = chars.slice(start + 1, k + 1).join('');
        regex = ['return', 'case', 'throw', 'typeof', 'instanceof', 'in', 'of', 'delete', 'void', 'new', 'await', 'yield', 'else', 'do'].includes(word);
      }
      if (regex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n && chars[j] !== '\n') {
          if (chars[j] === '\\') {
            j += 2;
            continue;
          }
          if (chars[j] === '[') inClass = true;
          else if (chars[j] === ']') inClass = false;
          else if (chars[j] === '/' && !inClass) {
            j++;
            closed = true;
            break;
          }
          j++;
        }
        if (closed) {
          mask(i, j);
          i = j;
          continue;
        }
      }
    }
    if (mode !== 'plain' && mode !== 'html' && (ch === "'" || ch === '"' || (mode === 'js' && ch === '`'))) {
      const triple = mode === 'hash' && text.startsWith(ch.repeat(3), i);
      const quote = triple ? ch.repeat(3) : ch;
      let j = i + quote.length;
      while (j < n) {
        if (chars[j] === '\\' && !triple) {
          j += 2;
          continue;
        }
        if (text.startsWith(quote, j)) {
          j += quote.length;
          break;
        }
        if (!triple && chars[j] === '\n' && (mode !== 'js' || quote !== '`')) break;
        j++;
      }
      mask(i, Math.min(j, n));
      i = Math.min(j, n);
      continue;
    }
    i++;
  }
  const cleaned = chars.join('');
  cleanCache.set(file, cleaned);
  return cleaned;
}

function tokenPattern(token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{ID_Continue}$])${escaped}(?![\\p{ID_Continue}$])`, 'u');
}

function symbolPresent(text, file, symbol) {
  const cleaned = cleanCode(file, text);
  return symbol.split(SYMBOL_PARTS).every((part) => tokenPattern(part).test(cleaned));
}
function markdownText(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let fence = null;
  const visible = lines.map((line) => {
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!fence && open) {
      fence = { char: open[1][0], length: open[1].length };
      return '';
    }
    if (fence) {
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      return '';
    }
    return line;
  }).join('\n');
  return visible.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}

function tokensOf(text) {
  const tokens = [];
  for (const line of markdownText(text).split('\n')) {
    let i = 0;
    while (i < line.length) {
      if (line[i] !== '`') {
        i++;
        continue;
      }
      let run = 1;
      while (line[i + run] === '`') run++;
      let j = i + run;
      let close = -1;
      while (j < line.length) {
        if (line[j] === '`') {
          let other = 1;
          while (line[j + other] === '`') other++;
          if (other === run) {
            close = j;
            break;
          }
          j += other;
        } else j++;
      }
      if (close < 0) {
        i += run;
        continue;
      }
      const token = line.slice(i + run, close);
      if (token) tokens.push(token);
      i = close + run;
    }
  }
  return tokens;
}

function targetOf(rel) {
  const unsafe = unsafePath(rel);
  if (unsafe) return { unsafe };
  const normalized = path.posix.normalize(rel);
  const target = path.resolve(canonicalRoot, ...normalized.split('/'));
  if (!inside(target)) return { unsafe: 'за пределы проекта' };
  return { target };
}

function skipToken(token) {
  if (!token) return true;
  if (/[<>{}*=`"]/u.test(token)) return true;
  if (token.startsWith('~') || token.startsWith('$')) return true;
  if (token.includes('://')) return true;
  if (token.startsWith('--') || token.startsWith('-')) return true;
  return false;
}

function splitSymbol(raw) {
  const colon = raw.indexOf(':');
  if (colon < 0) return { rel: raw, symbol: null };
  const rel = raw.slice(0, colon);
  const symbol = raw.slice(colon + 1);
  if (SYMBOL.test(symbol)) return { rel, symbol };
  return { rel, symbol: null, badSymbol: symbol };
}

function planSpaced(raw) {
  const first = raw.split(/\s+/)[0];
  if (COMMANDS.test(first)) return null;
  if (raw.startsWith('/') && !EXTENSIONS.has(path.extname(raw.split(/\s+/).at(-1)).toLowerCase())) return null;
  const full = splitSymbol(raw);
  if (full.rel && !full.badSymbol) {
    const resolved = targetOf(full.rel);
    if (resolved.target) {
      try {
        fs.statSync(resolved.target);
        return { rel: full.rel, symbol: full.symbol };
      } catch {}
    }
    const looksPath = full.rel.includes('/') || /\.(?:[A-Za-z0-9]+)$/.test(full.rel);
    if (full.symbol && looksPath) {
      return { rel: full.rel, symbol: full.symbol };
    }
  }
  const parts = raw.split(/\s+/);
  const ext = path.extname(first).toLowerCase();
  const firstIsPath = first.includes('/') || EXTENSIONS.has(ext) || /\.(?:[A-Za-z0-9]+)$/.test(first);
  const flags = parts.slice(1).some((part) => part.startsWith('-'));
  const restCommands = parts.slice(1).every((part) => !part.includes('/') && !EXTENSIONS.has(path.extname(part).toLowerCase()));
  if (firstIsPath && (flags || restCommands)) {
    const parsed = splitSymbol(first);
    return parsed.rel ? { rel: parsed.rel, symbol: null } : null;
  }
  const lastExt = path.extname(parts.at(-1)).toLowerCase();
  const hasPath = raw.includes('/') || EXTENSIONS.has(lastExt) || /\.(?:[A-Za-z0-9]+)$/.test(parts.at(-1));
  if (hasPath && !flags) {
    return { rel: full.rel, symbol: full.symbol, ...(full.badSymbol !== undefined ? { badSymbol: full.badSymbol } : {}) };
  }
  return null;
}

function planToken(raw) {
  if (skipToken(raw)) return null;
  if (/\s/.test(raw)) return planSpaced(raw);
  if (raw.endsWith('/')) return null;
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\')) return { rel: raw, symbol: null };
  if (raw.startsWith('/')) {
    if (raw.slice(1).includes('/') || /\.[A-Za-z0-9]+$/.test(raw)) return { rel: raw, symbol: null };
    return null;
  }
  const parsed = splitSymbol(raw);
  const rel = parsed.rel;
  if (rel.includes('\\')) {
    return { rel, symbol: parsed.symbol, ...(parsed.badSymbol !== undefined ? { badSymbol: parsed.badSymbol } : {}) };
  }
  const hasSlash = rel.includes('/');
  const ext = path.extname(rel).toLowerCase();
  const knownExt = EXTENSIONS.has(ext);
  const resolved = targetOf(rel);
  let stat = null;
  if (resolved.target) {
    try {
      stat = fs.statSync(resolved.target);
    } catch {}
  }
  if (resolved.unsafe) {
    if (hasSlash || knownExt || rel.includes('\\') || /^[A-Za-z]:/.test(rel)) {
      return { rel, symbol: parsed.symbol, ...(parsed.badSymbol !== undefined ? { badSymbol: parsed.badSymbol } : {}) };
    }
    return null;
  }
  if (hasSlash) {
    const genericExt = /\.(?:[A-Za-z0-9]+)$/.test(rel);
    const firstSegment = rel.split('/')[0];
    let topExists = false;
    if (!firstSegment.includes('.')) {
      try {
        topExists = fs.existsSync(path.join(canonicalRoot, firstSegment));
      } catch {}
    }
    if (knownExt || genericExt || stat || topExists || rel.startsWith('./') || rel.startsWith('../')) {
      return { rel, symbol: parsed.symbol, ...(parsed.badSymbol !== undefined ? { badSymbol: parsed.badSymbol } : {}) };
    }
    return null;
  }
  if (knownExt) return { rel, symbol: parsed.symbol, ...(parsed.badSymbol !== undefined ? { badSymbol: parsed.badSymbol } : {}) };
  if (stat && stat.isFile()) return { rel, symbol: parsed.symbol, ...(parsed.badSymbol !== undefined ? { badSymbol: parsed.badSymbol } : {}) };
  return null;
}

function checkRefs(file, mapFiles = new Set(), text = readMapText(file), skipTokens = null) {
  if (text === null) return '';
  for (const token of tokensOf(text)) {
    if (mapFiles.has(token)) continue;
    if (skipTokens && skipTokens.has(token)) continue;
    const ref = planToken(token);
    if (!ref) continue;
    if (ref.badSymbol !== undefined) {
      report(file, `некорректный символ ссылки: ${token}`);
      continue;
    }
    const { rel, symbol } = ref;
    const unsafe = unsafePath(rel);
    if (unsafe) {
      report(file, unsafe === 'за пределы проекта' ? `ссылка за пределы проекта: ${rel}` : `недопустимый путь ${rel}: ${unsafe}`);
      continue;
    }
    const normalized = path.posix.normalize(rel);
    const target = path.resolve(canonicalRoot, ...normalized.split('/'));
    if (!inside(target)) {
      report(file, `ссылка за пределы проекта: ${rel}`);
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(target);
    } catch (error) {
      if (error.code === 'ENOENT') {
        report(file, !rel.includes('/') ? `нет файла ${rel} (укажите путь от корня проекта)` : `нет файла ${rel}`);
      } else if (error.code === 'EACCES' || error.code === 'EPERM') {
        report(file, `не читается ${rel}: нет доступа`);
      } else {
        report(file, `не читается ${rel}: ${error.message}`);
      }
      continue;
    }
    if (!stat.isFile()) {
      report(file, `не файл ${rel}${stat.isDirectory() ? ' (это каталог)' : ''}`);
      continue;
    }
    let real;
    try {
      real = fs.realpathSync(target);
    } catch (error) {
      report(file, `не читается ${rel}: ${error.message}`);
      continue;
    }
    if (!inside(real)) {
      report(file, `ссылка за пределы проекта: ${rel}`);
      continue;
    }
    if (!symbol) continue;
    const content = readResult(target);
    if (content.missing) {
      report(file, `нет файла ${rel}`);
      continue;
    }
    if (content.error) {
      report(file, `не читается ${rel}: ${content.error}`);
      continue;
    }
    if (content.binary) {
      report(file, `не читается ${rel}: бинарный файл, символ не проверить`);
      continue;
    }
    if (!symbolPresent(content.text ?? '', target, symbol)) {
      report(file, `в ${rel} нет символа ${symbol}`);
    }
  }
  return text;
}
// Файлы и каталоги рабочего дерева относительно корня, со слэшами вперёд —
// как в глобах. Каталог нужен для глоба, указывающего на сам каталог.
let treeCache;
function tree() {
  if (treeCache) return treeCache;
  const files = [];
  const dirs = [];
  const walk = (dir, rel, ancestors) => {
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (ancestors.has(real)) return;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(real);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      const entryPath = path.join(dir, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(entryPath);
          isDirectory = stat.isDirectory();
          isFile = stat.isFile();
          const targetReal = fs.realpathSync(entryPath);
          if (!inside(targetReal)) {
            isDirectory = false;
            isFile = false;
          }
        } catch {
          isDirectory = false;
          isFile = false;
        }
      }
      if (isDirectory) {
        if (SKIP_DIRS.has(entry.name) || (!rel && ROOT_SKIP_DIRS.has(entry.name))) continue;
        dirs.push(child);
        walk(entryPath, child, nextAncestors);
      } else if (isFile) {
        files.push(child);
      }
    }
  };
  walk(canonicalRoot, '', new Set());
  treeCache = { files, dirs };
  return treeCache;
}

function checkPaths(file, text) {
  const info = pathsInfo(text);
  for (const problem of info.problems) report(file, problem);
  const globs = info.paths;
  if (globs === null) return;
  if (!globs.length) {
    report(file, 'paths: пустой — убрать frontmatter или назвать каталоги');
    return;
  }
  const seen = new Set();
  for (const glob of globs) {
    if (seen.has(glob)) {
      report(file, `paths: глоб ${glob} указан повторно`);
      continue;
    }
    seen.add(glob);
    const unsafe = unsafePath(glob);
    if (unsafe) {
      report(file, `paths: недопустимый глоб ${glob}: ${unsafe}`);
      continue;
    }
    let matched = false;
    try {
      const { files, dirs } = tree();
      matched = [...files, ...dirs].some((f) => path.matchesGlob(f, glob));
    } catch (error) {
      report(file, `paths: некорректный глоб ${glob}: ${error.message}`);
      continue;
    }
    if (!matched) report(file, `paths: глоб ${glob} не совпал ни с одним файлом`);
  }
}

function indexDomains(file, text) {
  const listed = [];
  const domainTokens = new Set();
  const seen = new Set();
  for (const line of markdownText(text).split('\n')) {
    if (!/^\s*[-*]\s+/.test(line)) continue;
    const parts = line.split(/\s+—\s+/);
    if (parts.length < 2) continue;
    for (const token of tokensOf(parts[1])) {
      if (!token.endsWith('.md')) continue;
      domainTokens.add(token);
      if (seen.has(token)) {
        report(file, `домен ${token} указан в индексе повторно`);
        continue;
      }
      seen.add(token);
      listed.push(token);
    }
  }
  return { listed, domainTokens };
}
const mapPath = path.join(root, MAP_DIR);
const mapDir = mapDirOf(root);
let mapPathExists = false;
let mapPathError = null;
try {
  mapPathExists = true;
  fs.statSync(mapPath);
} catch (error) {
  mapPathExists = error.code !== 'ENOENT';
  if (mapPathExists) mapPathError = error;
}

if (!mapDir) {
  if (mapPathExists && mapPathError) report(mapPath, `не читается: ${mapPathError.message}`);
  else if (mapPathExists) report(mapPath, 'это файл, а не каталог карты');
  const legacy = path.join(root, LEGACY_MAP);
  if (fs.existsSync(legacy)) {
    const legacyText = readMapText(legacy);
    if (legacyText !== null) {
      checkRefs(legacy, new Set(), legacyText);
      checkPaths(legacy, legacyText);
      const lines = lineCount(legacyText);
      report(legacy, `плоская карта на ${lines} строк — разбить на INDEX.md и файлы сущностей`);
    }
  } else if (!mapPathExists) {
    process.stdout.write(`карта: в ${root} её нет — проверять нечего\n`);
    process.exit(0);
  }
} else {
  const indexFile = path.join(mapDir, INDEX_NAME);
  let indexText = null;
  if (!fs.existsSync(indexFile)) {
    report(mapDir, `нет ${INDEX_NAME}`);
  } else {
    indexText = readMapText(indexFile);
  }

  const domains = domainFiles(mapDir);
  const domainSet = new Set(domains);
  // Разбитый домен — каталог вместо файла, а не рядом с ним.
  const reportedParents = new Set();
  for (const name of domains) {
    const parent = `${name.split('/')[0]}.md`;
    if (name.includes('/') && domainSet.has(parent) && !reportedParents.has(parent)) {
      reportedParents.add(parent);
      report(path.join(mapDir, parent), `домен разбит на каталог ${name.split('/')[0]}/ — родительский файл удалить`);
    }
  }

  if (indexText !== null) {
    const { listed, domainTokens } = indexDomains(indexFile, indexText);
    checkRefs(indexFile, domainSet, indexText, domainTokens);
    const indexLines = lineCount(indexText);
    if (indexLines > INDEX_MAX) report(indexFile, `${indexLines} строк > ${INDEX_MAX}`);
    for (const name of domains) {
      if (!listed.includes(name)) report(indexFile, `домен ${name} не указан в индексе`);
    }
    for (const name of listed) {
      if (!domainSet.has(name)) report(indexFile, `в индексе ${name}, а файла нет`);
    }
  }

  for (const name of domains) {
    const file = path.join(mapDir, name);
    const text = readMapText(file);
    if (text === null) continue;
    checkRefs(file, domainSet, text);
    checkPaths(file, text);
    const lines = lineCount(text);
    if (lines > ENTITY_MAX) report(file, `${lines} строк > ${ENTITY_MAX} — разбить домен на каталог`);
  }
}

if (!problems.length) {
  process.stdout.write(`карта: ${path.relative(root, mapDir || root)} — все ссылки разрешились\n`);
  process.exit(0);
}
process.stdout.write(`карта: ${problems.length} замечаний\n${problems.map((p) => `  ${p}`).join('\n')}\n`);
process.exit(1);
