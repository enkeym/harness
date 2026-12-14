#!/usr/bin/env node
// Кандидаты в карту неявных связей: строки, за которыми стоит связь, невидимая
// графу вызовов, собранные через `tokensave tool search` по фиксированной
// таблице паттернов. Скрипт карту не пишет — он печатает, где стоит каждая
// сторона; спаривание сторон и последствие остаются за скиллом impact-map.
// Ручной поиск давал карту на треть: `tokensave_search` отдаёт 10 строк, и
// 54 `.emit(` превращались в 7 событий.
// Строки события, ключа и флага сгруппированы по литералу — обе стороны в одной
// группе, литерал с одной строкой помечен. Строки вне кода (доки, конфиги, SQL,
// файлы вне графа), где стоит тот же литерал, — секция «Контракты и доки»: из
// индекса tokensave и, при `.ragsave/rag.db`, из `ragsave search --outside`.
// Использование: seed-impact-map.mjs [cwd] — проект берётся от cwd (git-корень).
// AI_HOOKS_TOKENSAVE_CMD, AI_HOOKS_RAGSAVE_CMD — подмена бинарей в тестах.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { repoRootOr } from '../state-core.mjs';
import { indexesOf, MAP_DIR } from '../links-core.mjs';

const TOKENSAVE = process.env.AI_HOOKS_TOKENSAVE_CMD || 'tokensave';
const LIMIT = 500;
const RAGSAVE = process.env.AI_HOOKS_RAGSAVE_CMD || 'ragsave';
const RAG_LIMIT = 20;
const SEARCH_TIMEOUT_MS = 120_000;
// Каждый вызов ragsave грузит модель эмбеддингов (~4 с) — литералов на прогон
// столько, чтобы фон сессии уложился в несколько минут.
const RAG_LITERALS_MAX = 50;
// Литерал — то, по чему стороны связи находят друг друга, по убыванию
// надёжности: имя переменной окружения, строка в кавычках или шаблоне,
// КОНСТАНТА с точечным хвостом (`EVENTS.PAID`). Порядок, а не позиция в
// строке: в `const HOOKS_LOG = process.env.AI_HOOKS_HOOKS_LOG` литерал — env.
const LITERAL_RES = [
  /\b(?:process|import\.meta)\.env\.([A-Z][A-Z0-9_]+)/g,
  /['"`]([^'"`]+)['"`]/g,
  // `JSON.parse(`, `URL.createObjectURL(` — объект с методом, не имя.
  /\b([A-Z][A-Z0-9_]{2,}(?:\.[A-Z][A-Z0-9_]+)*)\b(?!\.[a-z])/g,
];
// Значение, а не имя: `'1'`, `'[]'`, пробел — стороны не различает и ищется
// по всему дереву. Такое совпадение пропускается, литерал ищется дальше.
const NAME_RE = /\p{L}/u;
// Комментарий цитирует связь, а не образует её.
const COMMENT_RE = /^(?:\/\/|\/\*|\*)/;
// Тесты и моки эмитят те же события, что и код, но связью не являются.
const TEST_FILE_RE = /\.(spec|test|stories)\.[jt]sx?$|(^|\/)(test|tests|__tests__|__mocks__|e2e)\//;
// Карта и документация цитируют те же строки — это не вторая сторона связи.
const PATH_EXCLUDE = ['node_modules', 'dist', 'build', MAP_DIR];
// Имена переменных окружения — из примера, сам `.env` гард читать не даёт.
const ENV_EXAMPLE_RE = /^\.env([.-][\w-]+)*[.-](example|sample|template|dist|tpl)$/i;
const SECRET_FILE_RE = /^(?:\.envrc|\.?(?:npmrc|pypirc|netrc|pgpass)|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:[_-][\w-]+)?|\.?(?:credentials|auth|secrets?|service-account[\w-]*)\.(?:json|ya?ml))$|\.(?:pem|key|p12|pfx|keystore|jks|tfstate(?:\.backup)?|tfvars(?:\.json)?)$/i;
const CLI_SECRET_PATH_RE = /(?:^|\/)(?:\.aws\/credentials|\.docker\/config\.json|\.kube\/config|gh\/hosts\.ya?ml|glab-cli\/config\.ya?ml)$/i;
// Apply the same path policy to native, graph and semantic search results.
function isSecretPath(file) {
  const normalized = file.replaceAll('\\', '/');
  const name = normalized.split('/').at(-1);
  return normalized.split('/').includes('.autopilot') ||
    SECRET_FILE_RE.test(name) || CLI_SECRET_PATH_RE.test(normalized) ||
    (/^\.env(?:[.-]|$)/i.test(name) && !ENV_EXAMPLE_RE.test(name));
}
// Связь живёт в коде; строка из docs/ или .md цитирует её, а не образует.
const CODE_FILE_RE = /\.(m?[jt]sx?|cjs|vue)$/;
// `.on('click')`, `.on('style.load')`, socket.io lifecycle, `process.on(SIG…)`
// — DOM, библиотека карт и рантайм, не связь; событие проекта носит `_`,
// `${`, заглавную букву или имя константы.
const DOM_EVENT_RE = /^\.on\(\s*['"](?:[a-z.]+|connect_error|reconnect_\w+)['"]/;
const RUNTIME_ON_RE = /\bprocess\.on\(/;
// Ключ хранилища — строка или КОНСТАНТА; `.subscribe(res => …)` — RxJS.
const KEY_RE = /['"`]|\b[A-Z][A-Z0-9_]{2,}\b/;
// Флаг — `process.env.X`, `import.meta.env.X` или `'X'` в чтении конфига.
const FLAG_RE = /\b(?:process|import\.meta)\.env\.|['"`][A-Z][A-Z0-9_]+['"`]/;
// Вход извне — декоратор расписания или маршрута, либо webhook-обработчик;
// `logger.error('… handleWebhook')` и summary в @ApiOperation — упоминания.
const ENTRY_RE = /^@(?:Cron|Interval|Timeout|Post|Get|Put|Patch|Delete|All)\(|[Ww]ebhook\w*\s*\(/;

// Вид связи → буквальные строки, которые её выдают. Одна строка — один запрос.
// `grouped` — стороны находят друг друга по литералу; у входа извне второй
// стороны нет, его строки не группируются.
const KINDS = [
  {
    title: 'События и очереди',
    grouped: true,
    queries: ['@OnEvent(', '.emit(', '@Process(', '@Processor(', '@SubscribeMessage(', '.on('],
    keep: (text) => {
      if (RUNTIME_ON_RE.test(text)) return false;
      const at = text.indexOf('.on(');
      return at < 0 || !DOM_EVENT_RE.test(text.slice(at));
    },
  },
  {
    title: 'Ключи хранилищ',
    grouped: true,
    queries: [
      'localStorage.', 'sessionStorage.', 'revalidateTag(', 'cacheTag(', 'queryKey',
      '.publish(', '.subscribe(', '.setex(', '.hset(', '.hget(', '.sadd(', '.expire(',
    ],
    keep: (text) => KEY_RE.test(text),
  },
  {
    title: 'Флаги и переключатели',
    grouped: true,
    // `.get('` без префикса — тысячи Map/headers по всему дереву.
    queries: ['process.env.', 'import.meta.env.', 'configService.get', 'config.get', 'getOrThrow('],
    keep: (text) => FLAG_RE.test(text),
  },
  {
    title: 'Расписание и внешние входы',
    queries: ['@Cron(', '@Interval(', '@Timeout(', 'webhook', 'Webhook'],
    keep: (text) => ENTRY_RE.test(text),
  },
];

const root = repoRootOr(process.argv[2] || process.cwd());
const say = (line) => process.stdout.write(`${line}\n`);

const indexes = indexesOf(root);
const graph = indexes.tokensave;
const grepScope = fs.existsSync(path.join(root, '.git'))
  ? ['--untracked']
  : ['--no-index', '--exclude-standard'];

// Без графа — `git grep` по отслеживаемым и неигнорируемым файлам. Ответ не
// режется, символа у строки нет. Код 1 у git grep — ноль совпадений.
function grep(query) {
  let raw;
  try {
    raw = execFileSync('git', ['grep', '-n', '-z', '-I', '-F', ...grepScope, '-e', query], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: SEARCH_TIMEOUT_MS,
    });
  } catch (e) {
    if (e.status === 1) return { matches: [], truncated: [] };
    throw new Error(`git grep: ${e.code ?? e.signal ?? `exit ${e.status}`}`);
  }
  const matches = [];
  for (const row of raw.split('\n')) {
    const [file, line, text] = row.split('\0');
    if (text === undefined || PATH_EXCLUDE.some((p) => `/${file}`.includes(`/${p}/`))) continue;
    if (isSecretPath(file)) continue;
    matches.push({ file, line: Number(line), text });
  }
  return { matches, truncated: [] };
}

function searchOnce(query, scope) {
  const args = { query, literal: true, format: 'json', limit: LIMIT, path_exclude: PATH_EXCLUDE };
  if (scope) args.path_include = [scope];
  let raw;
  try {
    raw = execFileSync(TOKENSAVE, ['tool', 'search', '--args', JSON.stringify(args), '--json'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: SEARCH_TIMEOUT_MS,
    });
  } catch (e) {
    if (e.code === 'ENOENT') {
      say(`кандидаты: нет ${TOKENSAVE} в PATH — собирать вручную через tokensave_search`);
      process.exit(1);
    }
    throw new Error(`tokensave search failed: ${e.code ?? e.signal ?? `exit ${e.status}`}`);
  }
  // `tool … --json` оборачивает ответ MCP: текст лежит в content[0].text.
  const text = JSON.parse(raw).content[0].text;
  // Бинарь режет текст ответа на 15000 символах (~55 строк) и это не
  // настраивается; обрезанный JSON не разбирается — сужаем область.
  if (/\[\.\.\. truncated at \d+ chars\]\s*$/.test(text)) return null;
  return JSON.parse(text);
}

// Подкаталоги и файлы области — path_include сравнивает подстроку пути, так
// что один файл тоже годится как область.
function children(scope) {
  const dir = path.join(root, scope);
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules' && (e.isDirectory() || e.isFile()))
    .map((e) => (scope ? `${scope}/${e.name}` : e.name))
    .filter((file) => !isSecretPath(file) && !PATH_EXCLUDE.some((p) => file.split('/').includes(p)));
}

// Полный список совпадений: обрезанный ответ пересобирается из ответов по
// подкаталогам; один файл, не влезающий в ответ, попадает в `truncated`.
function search(query, scope = '') {
  if (!graph) return grep(query);
  const one = searchOnce(query, scope);
  if (one) return { matches: one.matches.filter((m) => !isSecretPath(m.file)), truncated: [] };
  const target = path.join(root, scope);
  if (scope && !fs.statSync(target).isDirectory()) return { matches: [], truncated: [scope] };
  const matches = [];
  const truncated = [];
  for (const child of children(scope)) {
    const part = search(query, child);
    matches.push(...part.matches);
    truncated.push(...part.truncated);
  }
  return { matches, truncated };
}

// Символ строки. tokensave для строки-декоратора возвращает имя декоратора —
// метод стоит ниже, его берём из файла; для строки уровня файла символа нет.
function symbolOf(match) {
  const { file, line, text, enclosing } = match;
  if (!enclosing || enclosing === file) return '';
  const decorator = text.trim().match(/^@(\w+)\(/);
  if (!decorator || decorator[1] !== enclosing) return enclosing;
  const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n').slice(line, line + 6);
  for (const l of lines) {
    if (/^\s*@/.test(l)) continue;
    const method = l.match(/^\s*(?:public\s+|private\s+|protected\s+)?(?:async\s+)?(?:\*\s*)?([A-Za-z_$][\w$]*)\s*[(<]/);
    if (method) return method[1];
  }
  return enclosing;
}

function envNames() {
  const names = new Set();
  for (const name of fs.readdirSync(root)) {
    if (!ENV_EXAMPLE_RE.test(name)) continue;
    for (const [, key] of fs.readFileSync(path.join(root, name), 'utf8').matchAll(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]+)\s*=/gm)) {
      names.add(key);
    }
  }
  return [...names];
}

// Порядок миграций граф не видит. Полный список ничего не говорит о
// зависимостях — печатается каталог и последняя миграция, ссылки между
// ними (таблица одной в SQL другой) ищутся по содержимому.
function migrations() {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (!entry.isDirectory()) continue;
      if (entry.name === 'migrations') {
        const files = fs.readdirSync(full).filter((f) => !f.endsWith('.toml')).sort();
        if (files.length) found.push(`- \`${path.relative(root, full)}\` — ${files.length} миграций, последняя \`${files.at(-1)}\``);
      } else {
        walk(full, depth + 1);
      }
    }
  };
  walk(root, 0);
  return found;
}

// В `setItem(INTRO_FLAG, '1')` строка в кавычках — значение, литерал — константа.
function literalOf(text) {
  for (const re of LITERAL_RES) {
    for (const [, literal] of text.matchAll(re)) {
      if (literal.trim().length > 1 && NAME_RE.test(literal)) return literal;
    }
  }
  return '';
}

const byKey = (a, b) => a.key.localeCompare(b.key);
const entry = ({ file, line, text, symbol = '' }) =>
  `- \`${file}${symbol ? `:${symbol}` : ''}\` (стр. ${line}) — \`${text.slice(0, 120)}\``;

// Группы по литералу, литералы по алфавиту; строка без литерала — в хвост.
function renderGroups(lines) {
  const groups = new Map();
  for (const l of lines) groups.set(l.literal, [...(groups.get(l.literal) || []), l]);
  const out = [];
  for (const literal of [...groups.keys()].filter(Boolean).sort()) {
    const g = groups.get(literal).sort(byKey);
    out.push(`### \`${literal}\` — ${g.length === 1 ? 'одна сторона' : g.length}`, ...g.map((l) => l.line));
  }
  const bare = groups.get('');
  if (bare) out.push(`### без литерала — ${bare.length}`, ...bare.sort(byKey).map((l) => l.line));
  return out.join('\n');
}

// Упоминания литерала вне индекса tokensave: doc, yaml, sql, файлы вне графа.
// Гибридный поиск отдаёт и смысловых соседей — строка без литерала не упоминание.
// null — нет бинаря, секция собирается руками.
function ragMentions(literal) {
  let raw;
  try {
    raw = execFileSync(RAGSAVE, ['search', literal, root, '-n', String(RAG_LIMIT), '--outside', '--json'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
      timeout: SEARCH_TIMEOUT_MS,
    });
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (e.code === 'ETIMEDOUT') throw new Error('ragsave search timed out');
    throw new Error(`ragsave search failed: ${e.code ?? e.signal ?? `exit ${e.status}`}`);
  }
  // Пустой ответ и с `--json` — строка «Ничего не найдено.», не `[]`.
  if (!raw.trimStart().startsWith('[')) return [];
  const hits = [];
  for (const hit of JSON.parse(raw)) {
    if (isSecretPath(hit.path) || PATH_EXCLUDE.some((p) => hit.path.includes(p)) || TEST_FILE_RE.test(hit.path)) continue;
    const chunk = hit.text.split('\n');
    const at = chunk.findIndex((l) => l.includes(literal));
    if (at < 0) continue;
    hits.push({ file: hit.path, line: hit.start_line + at, text: chunk[at].trim() });
  }
  return hits;
}

const names = envNames();
let total = 0;
const sections = [];
// Литерал → число строк в коде.
const sides = new Map();

for (const kind of KINDS) {
  const seen = new Set();
  const lines = [];
  const truncated = [];
  for (const query of kind.queries) {
    const found = search(query);
    truncated.push(...found.truncated.map((f) => `${query} в ${f}`));
    for (const m of found.matches) {
      if (!CODE_FILE_RE.test(m.file) || TEST_FILE_RE.test(m.file)) continue;
      const text = m.text.trim();
      if (COMMENT_RE.test(text) || (kind.keep && !kind.keep(text))) continue;
      const key = `${m.file}:${m.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const literal = kind.grouped ? literalOf(text) : '';
      if (literal) sides.set(literal, (sides.get(literal) || 0) + 1);
      lines.push({ key, literal, line: entry({ file: m.file, line: m.line, text, symbol: symbolOf(m) }) });
    }
  }
  if (!lines.length && !truncated.length) continue;
  total += lines.length;
  const inKind = new Map();
  for (const l of lines) if (l.literal) inKind.set(l.literal, (inKind.get(l.literal) || 0) + 1);
  const single = [...inKind.values()].filter((n) => n === 1).length;
  const head = `## ${kind.title} — ${lines.length}${kind.grouped ? ` (с одной стороной: ${single})` : ''}`;
  const body = kind.grouped ? renderGroups(lines) : lines.sort(byKey).map((l) => l.line).join('\n');
  sections.push(`${head}\n${body}`
    + (truncated.length ? `\nне влезло в ответ: ${truncated.join(', ')} — дочитать tokensave_search по файлу` : ''));
}

// Строки вне кода с тем же литералом (доки, json, sql — из индекса tokensave;
// файлы вне графа — из ragsave) стороной не считаются, но при смене контракта
// их править. Литералы с одной стороной первыми: их вторая сторона, если
// есть, вне графа.
const literals = [...sides.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([l]) => l);
const asked = graph && indexes.ragsave ? literals.slice(0, RAG_LITERALS_MAX) : [];
let ragMissing = false;
const notes = [];
const mentions = new Map();
for (const literal of literals) {
  const found = new Map();
  const result = search(literal);
  if (result.truncated.length)
    notes.push(`не влезли контракты ${literal}: ${result.truncated.join(', ')} — дочитать tokensave_search по файлу`);
  for (const m of result.matches) {
    if (CODE_FILE_RE.test(m.file) || TEST_FILE_RE.test(m.file)) continue;
    found.set(`${m.file}:${m.line}`, { file: m.file, line: m.line, text: m.text.trim() });
  }
  if (!ragMissing && asked.includes(literal)) {
    const hits = ragMentions(literal);
    if (hits === null) {
      ragMissing = true;
      notes.push(`нет ${RAGSAVE} в PATH — упоминания вне индекса tokensave собирать через rag_search`);
    } else {
      for (const h of hits) found.set(`${h.file}:${h.line}`, h);
    }
  }
  if (found.size) mentions.set(literal, [...found.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line));
}
if (!ragMissing && asked.length && literals.length > asked.length) {
  notes.push(`ragsave спрошен о ${asked.length} литералах из ${literals.length} — остальные через rag_search: ${literals.slice(asked.length).join(', ')}`);
}
if (mentions.size) {
  const count = [...mentions.values()].reduce((n, m) => n + m.length, 0);
  total += count;
  sections.push(`## Контракты и доки — ${count}\n${[...mentions].map(([literal, m]) =>
    [`### \`${literal}\`${sides.get(literal) === 1 ? ' — в коде одна сторона' : ''}`, ...m.map(entry)].join('\n')).join('\n')}`);
}

const migrationDirs = migrations();
if (migrationDirs.length) {
  total += migrationDirs.length;
  sections.push(`## Порядок миграций — ${migrationDirs.length}\n${migrationDirs.join('\n')}`);
}

say(`кандидаты: ${total} — ${root}${names.length ? ` — флаги из примера env: ${names.join(', ')}` : ''}`);
for (const note of notes) say(`кандидаты: ${note}`);
if (!sections.length) {
  say('связей, которых граф не видит, по таблице не нашлось — контракты через границу ищутся руками');
} else {
  say(sections.join('\n\n'));
  say('\nконтракты через границу без литерала в таблице (ключи ответа, query-параметры, имена полей формы) — поиск по имени поля');
}
