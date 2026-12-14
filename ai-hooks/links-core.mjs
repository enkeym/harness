// Карта неявных связей на диске — то, что читают и чекер (bin/check-impact-map.mjs),
// файлы в нём домены, как из файла домена достать глобы `paths:`.
// Контракт формата: skills/shared/impact-map.md.

import fs from 'node:fs';
import path from 'node:path';

// Каталог карты — рядом с остальными доками проекта. Команда против коммита
// карты → каталог уходит в .git/info/exclude, путь тот же.
export const MAP_DIR = 'docs/links';
export const INDEX_NAME = 'INDEX.md';
export const LEGACY_MAP = 'docs/implicit-links.md';

// Каталог карты под корнем проекта; нет → null.
export function mapDirOf(root) {
  const dir = path.join(root, MAP_DIR);
  try {
    return fs.statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

// Индексы ровно в корне проекта, без поиска вверх: индекс родительского
// каталога — чужой граф. dirty — метка оборванного init tokensave (её же смотрит
// bin/project-init.sh:need_ts), ragsaveOff — проект отказался от ragsave.
export function indexesOf(root) {
  const has = (...p) => fs.existsSync(path.join(root, ...p));
  return {
    tokensave: has('.tokensave', 'tokensave.db'),
    ragsave: has('.ragsave', 'rag.db'),
    dirty: has('.tokensave', 'dirty'),
    ragsaveOff: has('.ragsave-disable'),
  };
}

// Файлы доменов относительно каталога карты со слэшами вперёд: `tracking.md`
// или `tracking/rls.md`, когда домен разбит на каталог. Индекс — не домен.
export function domainFiles(mapDir) {
  const files = [];
  const visited = new Set();
  const walk = (dir, rel) => {
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(path.join(dir, entry.name));
          isDirectory = stat.isDirectory();
          isFile = stat.isFile();
        } catch {
          isDirectory = false;
          isFile = false;
        }
      }
      if (isDirectory) walk(path.join(dir, entry.name), child);
      else if (isFile && entry.name.endsWith('.md') && child !== INDEX_NAME) files.push(child);
    }
  };
  walk(mapDir, '');
  return files.sort();
}

// Нет frontmatter или нет `paths:` → null: файл достижим только через индекс.
// Пустой список — отдельный случай, чекер о нём сообщает.
// CRLF (файл правили из Windows-редактора) приводится к LF, иначе frontmatter
// не распознаётся и домен молча не подключается.
const lf = (text) => text.replace(/\r\n?/g, '\n');

function unquote(value) {
  const first = value[0];
  if (first === '"' || first === "'") {
    let out = '';
    for (let i = 1; i < value.length; i++) {
      const ch = value[i];
      if (ch === '\\' && first === '"' && i + 1 < value.length) {
        out += value[++i];
        continue;
      }
      if (ch === first) {
        const rest = value.slice(i + 1).trim();
        if (rest && !rest.startsWith('#')) return { error: 'лишний текст после строки' };
        return { value: out };
      }
      out += ch;
    }
    return { error: 'незакрытая кавычка' };
  }
  const unquoted = value.replace(/\s+#.*$/, '').trim();
  if (!unquoted) return { error: 'пустая строка' };
  return { value: unquoted };
}

export function pathsInfo(text) {
  const problems = [];
  let source = text;
  if (source.startsWith('\uFEFF')) {
    problems.push('BOM перед frontmatter');
    source = source.slice(1);
  }
  source = lf(source);
  const lines = source.split('\n');
  const firstNonEmpty = lines.find((line) => line.trim()) ?? '';
  if (!/^---\s*$/.test(lines[0] ?? '')) {
    const laterOpen = lines.findIndex((line, idx) => idx > 0 && /^---\s*$/.test(line));
    if (laterOpen > 0 && lines.slice(0, laterOpen).every((line) => !line.trim())) {
      problems.push(`frontmatter не с первой строки — --- на строке ${laterOpen + 1}`);
    } else if (laterOpen > 0) {
      problems.push('frontmatter не с первой строки — перед --- есть текст');
    } else if (/^(?:paths?|pathes|path|пути)\s*:/i.test(firstNonEmpty.trim())) {
      problems.push('frontmatter отсутствует — нет открывающего ---');
    }
    return { paths: null, problems };
  }
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i])) {
      close = i;
      break;
    }
  }
  if (close < 0) {
    problems.push('незакрытый frontmatter — нет закрывающего ---');
    return { paths: null, problems };
  }
  const fm = lines.slice(1, close);
  let paths = null;
  let i = 0;
  while (i < fm.length) {
    const line = fm[i];
    if (!line.trim() || /^\s*#/.test(line)) {
      i++;
      continue;
    }
    if (/^\s+/.test(line)) {
      problems.push(`paths: вложенный элемент или некорректная строка frontmatter: ${line.trim()}`);
      i++;
      continue;
    }
    const top = /^([^:\s][^:]*?)\s*:(.*)$/.exec(line);
    if (!top) {
      problems.push(`некорректная строка frontmatter: ${line.trim()}`);
      i++;
      continue;
    }
    const key = top[1].trim();
    const rest = top[2].trim();
    if (key !== 'paths') {
      problems.push(`неизвестный ключ frontmatter: ${key} (ожидается paths)`);
      i++;
      let nestedPaths = false;
      while (i < fm.length && /^\s+/.test(fm[i]) && !/^\s*#/.test(fm[i])) {
        if (/^\s+paths\s*:/i.test(fm[i])) nestedPaths = true;
        i++;
      }
      if (nestedPaths) problems.push('paths: вложенный в другой ключ frontmatter');
      continue;
    }
    if (paths !== null) problems.push('paths: указан несколько раз');
    if (rest && !rest.startsWith('#')) {
      if (rest.startsWith('[')) {
        problems.push('paths: inline-массив не поддерживается — оформить блоком строк');
      } else {
        problems.push('paths: должен быть блоком строк, а не скалярным значением');
      }
      i++;
      while (i < fm.length && /^\s+/.test(fm[i]) && !/^\s*#/.test(fm[i])) i++;
      continue;
    }
    if (paths === null) paths = [];
    i++;
    let itemIndent = null;
    while (i < fm.length) {
      const itemLine = fm[i];
      if (!itemLine.trim() || /^\s*#/.test(itemLine)) {
        i++;
        continue;
      }
      const item = /^(\s*)-(?:\s+(.*)|\s*)$/.exec(itemLine);
      if (!item) {
        if (/^\s+/.test(itemLine)) {
          problems.push(`paths: вложенный элемент или не список строк: ${itemLine.trim()}`);
          i++;
          while (i < fm.length && /^\s+/.test(fm[i]) && !/^\s*#/.test(fm[i])) i++;
          break;
        }
        break;
      }
      const indent = item[1].length;
      if (itemIndent === null) itemIndent = indent;
      if (indent > itemIndent) {
        problems.push(`paths: вложенный элемент или не список строк: ${itemLine.trim()}`);
        i++;
        continue;
      }
      if (indent < itemIndent) {
        problems.push(`paths: несогласованный отступ: ${itemLine.trim()}`);
        i++;
        continue;
      }
      const value = item[2] ?? '';
      if (value.trim().startsWith('#')) {
        i++;
        continue;
      }
      if (/^\s*(?:\[|\{)/.test(value)) {
        problems.push('paths: элемент должен быть строкой');
      } else {
        const parsed = unquote(value.trim());
        if (parsed.error) problems.push(`paths: ${parsed.error} в элементе ${itemLine.trim()}`);
        else paths.push(parsed.value);
      }
      i++;
    }
  }
  return { paths, problems };
}

export function pathsOf(text) {
  return pathsInfo(text).paths;
}
