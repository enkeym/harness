#!/usr/bin/env node
// Тесты проверяльщика карты неявных связей. Ловится то, ради чего он написан:
// строка, пережившая удалённый модуль, и карта, разъехавшаяся с индексом.
// Гоняется на временном проекте, чтобы не зависеть от рабочих репозиториев.

import './env-isolate.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(ROOT, 'bin', 'check-impact-map.mjs');

let failed = 0;
function check(name, ok, detail = '') {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}\n`);
  if (!ok) failed++;
}

// Проект-песочница: git-корень, исходник и каталог карты.
function project(files, { git = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-map-test-'));
  if (git) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  files = { 'docs/STRATEGY.md': '# Механика\n', ...files };
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return dir;
}

function run(dir, { args = [dir], cwd, timeout = 15000, nodeArgs = [] } = {}) {
  try {
    const out = execFileSync('node', [...nodeArgs, SCRIPT, ...args], {
      encoding: 'utf8',
      cwd: cwd ?? dir,
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out, err: '' };
  } catch (e) {
    return {
      code: e.status ?? 1,
      out: e.stdout || '',
      err: e.stderr?.toString() || String(e.stderr || e.message || ''),
    };
  }
}

const MAP_INDEX = '# Индекс\n\n- домен — `refs.md` — ссылки\n';
const mapProject = (files) => project({ 'docs/links/INDEX.md': MAP_INDEX, ...files });

const SERVICE = 'export function markPaid() {}\n';
// Ссылка на документ проекта в индексе — не имя домена: проверяется как путь.
const INDEX = '# Индекс\n\n- заказы — `orders.md` — оплата и статусы. Механика — `docs/STRATEGY.md`.\n';
const ORDERS = '## События\n\n- `order.paid` — эмит `src/orders.service.ts:markPaid` → слушает `src/mail.ts:onPaid`.\n';
const PATHS = '---\npaths:\n  - "src/orders*"\n  - "src/mail.ts"\n---\n\n';

// Живая карта: обе стороны связи на месте.
{
  const dir = project({
    'src/orders.service.ts': SERVICE,
    'src/mail.ts': 'export function onPaid() {}\n',
    'docs/links/INDEX.md': INDEX,
    'docs/links/orders.md': ORDERS,
  });
  const { code, out } = run(dir);
  check('целая карта проходит', code === 0, out.trim());
}

// Модуль удалён, строка осталась — ровно тот случай, ради которого проверка.
{
  const dir = project({
    'src/orders.service.ts': SERVICE,
    'docs/links/INDEX.md': INDEX,
    'docs/links/orders.md': ORDERS,
  });
  const { code, out } = run(dir);
  check('удалённый файл ловится', code === 1 && out.includes('нет файла src/mail.ts'), out.trim());
}

// Файл на месте, символ переименован.
{
  const dir = project({
    'src/orders.service.ts': 'export function markSettled() {}\n',
    'src/mail.ts': 'export function onPaid() {}\n',
    'docs/links/INDEX.md': INDEX,
    'docs/links/orders.md': ORDERS,
  });
  const { code, out } = run(dir);
  check('пропавший символ ловится', code === 1 && out.includes('нет символа markPaid'), out.trim());
}

// Домен не заведён в индексе и наоборот.
{
  const dir = project({
    'src/orders.service.ts': SERVICE,
    'src/mail.ts': 'export function onPaid() {}\n',
    'docs/links/INDEX.md': '# Индекс\n\n- платежи — `payments.md` — оплата\n',
    'docs/links/orders.md': ORDERS,
  });
  const { code, out } = run(dir);
  check('индекс и файлы сверяются в обе стороны',
    code === 1 && out.includes('orders.md не указан') && out.includes('payments.md, а файла нет'), out.trim());
}

// Разбитый домен: подфайл в индексе как `каталог/файл.md`, сосед ссылается на него так же —
// это имя файла карты, а не путь проекта.
{
  const files = {
    'src/orders.service.ts': SERVICE,
    'src/mail.ts': 'export function onPaid() {}\n',
    'docs/links/INDEX.md': '# Индекс\n\n- заказы, оплата — `orders/paid.md` — события оплаты\n- почта — `mail.md` — письма\n',
    'docs/links/orders/paid.md': ORDERS,
    'docs/links/mail.md': '## События\n\n- `order.paid` — см. `orders/paid.md`.\n',
  };
  const { code, out } = run(project(files));
  check('подкаталог домена проходит', code === 0, out.trim());

  const unlisted = run(project({ ...files, 'docs/links/orders/refund.md': '## События\n' }));
  check('подфайл вне индекса ловится',
    unlisted.code === 1 && unlisted.out.includes('orders/refund.md не указан'), unlisted.out.trim());

  const both = run(project({ ...files, 'docs/links/orders.md': ORDERS }));
  check('родительский файл рядом с каталогом ловится',
    both.code === 1 && both.out.includes('родительский файл удалить'), both.out.trim());
}

// Глобы `paths:`: каждый совпадает хотя бы с одним файлом дерева; переехавший
// каталог оставляет глоб без файлов, и хук больше не подключает домен.
{
  const files = {
    'src/orders.service.ts': SERVICE,
    'src/mail.ts': 'export function onPaid() {}\n',
    'docs/links/INDEX.md': INDEX,
    'docs/links/orders.md': `${PATHS}${ORDERS}`,
  };
  const { code, out } = run(project(files));
  check('глобы paths: с файлами проходят', code === 0, out.trim());

  const moved = run(project({
    ...files,
    'docs/links/orders.md': `---\npaths:\n  - "src/orders*"\n  - "src/billing/**"\n---\n${ORDERS}`,
  }));
  check('глоб без файлов ловится',
    moved.code === 1 && moved.out.includes('глоб src/billing/** не совпал'), moved.out.trim());

  // CRLF из Windows-редактора: frontmatter тот же, глобы проверяются.
  const crlf = run(project({
    ...files,
    'docs/links/orders.md': `---\npaths:\n  - "src/orders*"\n  - "src/billing/**"\n---\n${ORDERS}`.replace(/\n/g, '\r\n'),
  }));
  check('домен с CRLF: глоб без файлов ловится',
    crlf.code === 1 && crlf.out.includes('глоб src/billing/** не совпал'), crlf.out.trim());

  const empty = run(project({ ...files, 'docs/links/orders.md': `---\npaths:\n---\n${ORDERS}` }));
  check('пустой paths: ловится', empty.code === 1 && empty.out.includes('paths: пустой'), empty.out.trim());

  const ignored = run(project({
    ...files,
    'node_modules/pkg/index.js': '',
    'docs/links/orders.md': `---\npaths:\n  - "node_modules/**"\n---\n${ORDERS}`,
  }));
  check('глоб на node_modules не считается совпавшим', ignored.code === 1, ignored.out.trim());
}

// Пороги размера: индекс читается каждый проход, домен — по совпавшему глобу.
{
  const dir = project({
    'src/orders.service.ts': SERVICE,
    'src/mail.ts': 'export function onPaid() {}\n',
    'docs/links/INDEX.md': `${INDEX}${'- строка\n'.repeat(40)}`,
    'docs/links/orders.md': `${ORDERS}${'- строка\n'.repeat(90)}`,
  });
  const { code, out } = run(dir);
  check('пороги строк', code === 1 && out.includes('> 30') && out.includes('> 80'), out.trim());
}

// Плоская карта старого вида: замечание про разбивку, ссылки всё равно проверены.
{
  const dir = project({ 'src/orders.service.ts': SERVICE, 'docs/implicit-links.md': ORDERS });
  const { code, out } = run(dir);
  check('плоская карта размечается на разбивку',
    code === 1 && out.includes('плоская карта') && out.includes('нет файла src/mail.ts'), out.trim());
}

// Плейсхолдеры формата — не ссылки.
{
  const dir = project({
    'docs/links/INDEX.md': '# Индекс\n\n- черновики — `drafts.md` — форма\n',
    'docs/links/drafts.md': '## Ключи\n\n- пишет `src/<feature>/Form.tsx:saveDraft`.\n',
  });
  const { code, out } = run(dir);
  check('плейсхолдер не считается ссылкой', code === 0, out.trim());
}

// Путь за пределы проекта не читается: карту в общем репозитории пишем не только мы.
{
  const dir = project({
    'docs/links/INDEX.md': '# Индекс\n\n- сервис — `svc.md` — конфиг\n',
    'docs/links/svc.md': '## Конфиг\n\n- читает `../../other-project/src/keys.ts:apiKey`.\n',
  });
  const { code, out } = run(dir);
  check('выход за корень проекта отбивается', code === 1 && out.includes('за пределы проекта'), out.trim());
}

// Проект без карты — молча ок: карта нужна только там, где есть граф.
{
  const { code } = run(project({ 'src/orders.service.ts': SERVICE }));
  check('проект без карты не ругается', code === 0);
}

// Формы ссылок: root-файлы, путь без расширения, @, [], пробелы, квалифицированный
// символ, кириллица; команды с пробелами не принимаются за путь с пробелом.
{
  const dir = mapProject({
    'README.md': '# Проект\n',
    'package.json': '{}\n',
    'bin/autopilot': '#!/usr/bin/env node\n',
    'bin/mcp-catalog.mjs': 'export {};\n',
    'src/@scope/lib.ts': 'export function scoped() {}\n',
    'src/app/[id]/page.tsx': 'export function Page() {}\n',
    'src/my file.ts': 'export function spaced() {}\n',
    'src/order.service.ts': 'export class OrderService { markPaid() {} }\n',
    'src/заказы.ts': 'export function создатьСчёт() {}\n',
    'docs/links/refs.md': [
      '## Ссылки',
      '- `README.md` и `package.json`.',
      '- `bin/autopilot` и `bin/mcp-catalog.mjs playwright`.',
      '- `src/@scope/lib.ts:scoped`',
      '- `src/app/[id]/page.tsx:Page`',
      '- `src/my file.ts:spaced`',
      '- `src/order.service.ts:OrderService.markPaid`',
      '- `src/заказы.ts:создатьСчёт`',
      '- `node bin/mcp-catalog.mjs --check`',
    ].join('\n') + '\n',
  });
  const { code, out } = run(dir);
  check('формы ссылок: root/без расширения/@/[]/пробелы/квалифицированные/кириллица', code === 0, out.trim());
}

{
  const dir = mapProject({
    'bin/mcp-catalog.mjs': 'export {};\n',
    'src/order.service.ts': 'export class OrderService { markPaid() {} }\n',
    'src/заказы.ts': 'export function создатьСчёт() {}\n',
    'docs/links/refs.md': [
      '- `mcp-proxy.mjs`',
      '- `missing.json`',
      '- `bin/gone`',
      '- `src/@scope/missing.ts`',
      '- `src/app/[slug]/page.tsx`',
      '- `src/my missing.ts:spaced`',
      '- `src/order.service.ts:OrderService.refund`',
      '- `src/order.service.ts:123`',
      '- `src/заказы.ts:оплатить`',
    ].join('\n') + '\n',
  });
  const { code, out } = run(dir);
  const missing = [
    'нет файла mcp-proxy.mjs (укажите путь от корня проекта)',
    'нет файла missing.json (укажите путь от корня проекта)',
    'нет файла bin/gone',
    'нет файла src/@scope/missing.ts',
    'нет файла src/app/[slug]/page.tsx',
    'нет файла src/my missing.ts',
    'нет символа OrderService.refund',
    'некорректный символ ссылки: src/order.service.ts:123',
    'нет символа оплатить',
  ];
  const missingOk = missing.every((text) => out.includes(text));
  check('битые формы ссылок ловятся, включая bare mcp-proxy.mjs и file:line', code === 1 && missingOk, out.trim());
}

// Frontmatter и paths: любая поломка даёт явное замечание, валидные формы
// не считаются пустым списком.
{
  const validFiles = { 'src/a.ts': 'export function a() {}\n' };
  const bad = [
    ['BOM', '\uFEFF---\npaths:\n  - "src/a.ts"\n---\n', 'BOM перед frontmatter'],
    ['незакрытый frontmatter', '---\npaths:\n  - "src/a.ts"\n', 'незакрытый frontmatter'],
    ['нет открывающего ---', 'paths:\n  - "src/a.ts"\n', 'frontmatter отсутствует'],
    ['frontmatter не с первой строки', '\n---\npaths:\n  - "src/a.ts"\n---\n', 'frontmatter не с первой строки'],
    ['inline-массив', '---\npaths: ["src/a.ts"]\n---\n', 'inline-массив'],
    ['скаляр paths', '---\npaths: "src/a.ts"\n---\n', 'блоком строк'],
    ['вложенный ключ paths', '---\nключ:\n  paths:\n    - "src/a.ts"\n---\n', 'вложенный'],
    ['вложенный элемент paths', '---\npaths:\n  - "src/a.ts"\n    - "src/b.ts"\n---\n', 'вложенный элемент'],
    ['опечатка ключа path', '---\npath:\n  - "src/a.ts"\n---\n', 'неизвестный ключ frontmatter: path'],
  ];
  const results = bad.map(([name, body]) => {
    const res = run(mapProject({
      ...validFiles,
      'docs/links/refs.md': body,
    }));
    return { name, res };
  });
  const failedForms = results.filter(({ name, res }) => !(res.code === 1 && res.out.includes(
    bad.find(([n]) => n === name)[2],
  )));
  check('frontmatter: BOM/нет ---/незакрытый/inline/вложенный/опечатка дают замечания',
    failedForms.length === 0, failedForms.map(({ name, res }) => `${name}: ${res.out.trim()}`).join(' | '));

  const valid = run(mapProject({
    ...validFiles,
    'src/b.ts': 'export function b() {}\n',
    'src/c.ts': 'export function c() {}\n',
    'src/d.ts': 'export function d() {}\n',
    'docs/links/INDEX.md': '# Индекс\n\n- домен — `refs.md` — ссылки\n- ноль — `zero.md` — ссылки\n',
    'docs/links/refs.md': [
      '---',
      'paths: # список',
      '  - "src/a.ts" # комментарий',
      "  - 'src/b.ts'",
      '  # комментарий',
      '  - src/c.ts',
      '---',
      '',
      '- `src/a.ts:a`',
    ].join('\n') + '\n',
    'docs/links/zero.md': '---\npaths:\n- src/d.ts\n---\n',
  }));
  check('валидные формы paths не считаются пустыми', valid.code === 0, valid.out.trim());

  const cr = run(mapProject({
    ...validFiles,
    'docs/links/refs.md': '---\npaths:\n  - "src/a.ts"\n  - "src/billing/**"\n---\n'.replace(/\r?\n/g, '\r'),
  }));
  check('домен с одиночным CR: paths разобран и пустой глоб ловится',
    cr.code === 1 && cr.out.includes('глоб src/billing/** не совпал'), cr.out.trim());
}

// Символы: границы идентификаторов, $ и кириллица; комментарии и строки
// не доказывают существование символа.
{
  const sym = [
    '// markPaid',
    '/* blockMarked */',
    'const text = "stringMarked";',
    'const tpl = `templateMarked`;',
    'const re = /regexMarked/;',
    'const tricky = /"/; export function afterRegex() {}',
    'export function realFunc() {}',
    'export function $dollar() {}',
    'export const unmarkPaid = 1;',
    'export function создатьСчёт() {}',
    'export function пересоздать() {}',
    '',
  ].join('\n');
  const py = [
    '# commentMarked',
    '"""docstringMarked"""',
    's = "pythonStringMarked"',
    'def realPy():',
    '    pass',
    '',
  ].join('\n');
  const ok = run(mapProject({
    'src/sym.js': sym,
    'src/hash.py': py,
    'docs/links/refs.md': [
      '- `src/sym.js:realFunc`',
      '- `src/sym.js:afterRegex`',
      '- `src/sym.js:$dollar`',
      '- `src/sym.js:создатьСчёт`',
      '- `src/hash.py:realPy`',
    ].join('\n') + '\n',
  }));
  check('символы: настоящие объявления с $, кириллицей и после regex находятся', ok.code === 0, ok.out.trim());

  const bad = run(mapProject({
    'src/sym.js': sym,
    'src/hash.py': py,
    'docs/links/refs.md': [
      '- `src/sym.js:markPaid`',
      '- `src/sym.js:blockMarked`',
      '- `src/sym.js:stringMarked`',
      '- `src/sym.js:templateMarked`',
      '- `src/sym.js:regexMarked`',
      '- `src/sym.js:dollar`',
      '- `src/sym.js:создать`',
      '- `src/hash.py:commentMarked`',
      '- `src/hash.py:docstringMarked`',
      '- `src/hash.py:pythonStringMarked`',
    ].join('\n') + '\n',
  }));
  const symbols = ['markPaid', 'blockMarked', 'stringMarked', 'templateMarked', 'regexMarked',
    'dollar', 'создать', 'commentMarked', 'docstringMarked', 'pythonStringMarked'];
  const symbolsOk = symbols.every((name) => bad.out.includes(`нет символа ${name}`));
  check('символы: комментарии/строки/границы/$/кириллица дают false pass только по-настоящему',
    bad.code === 1 && symbolsOk, bad.out.trim());
}

// Обход дерева: вложенный src/build — не артефакт, корневой dist — артефакт;
// глоб-каталог совпадает с каталогом.
{
  const nested = run(mapProject({
    'src/build/out.js': 'export function built() {}\n',
    'src/orders/a.ts': 'export function fn() {}\n',
    'docs/links/refs.md': '---\npaths:\n  - "src/build/**"\n  - "src/orders"\n---\n',
  }));
  check('src/build и глоб-каталог совпадают', nested.code === 0, nested.out.trim());

  const dist = run(mapProject({
    'dist/out.js': 'export function built() {}\n',
    'docs/links/refs.md': '---\npaths:\n  - "dist/**"\n---\n',
  }));
  check('корневой dist не считается совпавшим', dist.code === 1 && dist.out.includes('глоб dist/** не совпал'), dist.out.trim());

  const missingDir = run(mapProject({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/refs.md': '---\npaths:\n  - "src/missing"\n---\n',
  }));
  check('несуществующий каталог-глоб ловится', missingDir.code === 1 && missingDir.out.includes('глоб src/missing не совпал'), missingDir.out.trim());
}

// Симлинк-каталог обходится, цикл не вешает проверку; цель вне проекта отбивается.
{
  const dir = mapProject({
    'src/real/a.ts': 'export function fn() {}\n',
    'docs/links/refs.md': '---\npaths:\n  - "alias/**"\n---\n\n- `src/real/a.ts:fn`\n',
  });
  fs.symlinkSync(path.join(dir, 'src', 'real'), path.join(dir, 'alias'));
  fs.symlinkSync(dir, path.join(dir, 'src', 'real', 'loop'));
  const res = run(dir);
  check('симлинк-каталог обходится, цикл не вешает проверку', res.code === 0, res.out.trim());
}

{
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.ts'), 'export function secret() {}\n');
  const dir = mapProject({
    'src/ok.ts': 'export function ok() {}\n',
    'docs/links/refs.md': '---\npaths:\n  - "escape/**"\n  - "src/ok.ts"\n---\n\n- `src/escape.ts:secret`\n',
  });
  fs.symlinkSync(path.join(outside, 'secret.ts'), path.join(dir, 'src', 'escape.ts'));
  fs.symlinkSync(outside, path.join(dir, 'escape'));
  const res = run(dir);
  fs.rmSync(outside, { recursive: true, force: true });
  check('симлинк за корень проекта отбивается и не матчит глоб',
    res.code === 1 && res.out.includes('за пределы проекта') && res.out.includes('глоб escape/** не совпал'),
    res.out.trim());
}

// Проектный guide/ не путается с каталогом домена карты при разборе индекса.
{
  const dir = mapProject({
    'guide/intro.md': '# Введение\n',
    'docs/links/INDEX.md': '# Индекс\n\n- гайд — `guide/sub.md` — см. `guide/intro.md`\n',
    'docs/links/guide/sub.md': '## Ссылки\n\n- `guide/intro.md`\n',
  });
  const { code, out } = run(dir);
  check('guide/ не путается с каталогом карты при разборе индекса', code === 0, out.trim());
}

{
  const dir = project({ 'docs/links': 'файл\n' });
  const { code, out } = run(dir);
  check('docs/links-файл даёт явную ошибку', code === 1 && out.includes('файл, а не каталог карты'), out.trim());
}

// EISDIR, бинарники и отказ доступа не роняют проверку.
{
  const dir = mapProject({
    'src/dir/child.ts': 'export function x() {}\n',
    'assets/blob.bin': Buffer.from([0x61, 0x00, 0x62]),
    'docs/links/refs.md': '- `src/dir:foo`\n- `assets/blob.bin:secret`\n',
  });
  const { code, out } = run(dir);
  check('EISDIR и бинарник дают явные замечания без падения',
    code === 1 && out.includes('не файл src/dir (это каталог)') && out.includes('бинарный файл'), out.trim());
}

{
  const dir = mapProject({
    'docs/links/bad.md': Buffer.from([0, 1, 2, 3]),
    'docs/links/INDEX.md': '# Индекс\n\n- плохо — `bad.md` — битый\n',
  });
  const { code, out } = run(dir);
  check('бинарный файл домена даёт замечание', code === 1 && out.includes('бинарный файл, а не текст'), out.trim());
}

if (typeof process.getuid === 'function' && process.getuid() !== 0) {
  const dir = mapProject({
    'src/locked.ts': 'export function fn() {}\n',
    'docs/links/refs.md': '- `src/locked.ts:fn`\n',
  });
  const locked = path.join(dir, 'src', 'locked.ts');
  fs.chmodSync(locked, 0o000);
  const res = run(dir);
  fs.chmodSync(locked, 0o644);
  const mapFile = path.join(dir, 'docs', 'links', 'refs.md');
  fs.chmodSync(mapFile, 0o000);
  const mapRes = run(dir);
  fs.chmodSync(mapFile, 0o644);
  check('EACCES ссылки и файла карты даёт явное замечание',
    res.code === 1 && res.out.includes('не читается src/locked.ts: нет доступа')
      && mapRes.code === 1 && mapRes.out.includes('не читается: нет доступа'),
    `${res.out.trim()} | ${mapRes.out.trim()}`);
}

// Корень проекта: из подкаталога, по аргументу-файлу, через симлинк, без git.
{
  const dir = mapProject({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/refs.md': '- `src/a.ts:fn`\n',
  });
  const sub = path.join(dir, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  const fromSub = run(dir, { args: [], cwd: sub });
  check('запуск из подкаталога находит корень проекта', fromSub.code === 0, fromSub.out.trim());

  const fromFile = run(dir, { args: [path.join(dir, 'src', 'a.ts')] });
  check('аргумент-файл берёт его каталог и корень проекта', fromFile.code === 0, fromFile.out.trim());

  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'impact-root-link-')), 'repo');
  fs.symlinkSync(dir, link);
  const fromLink = run(link);
  check('корень через симлинк проверяется по realpath', fromLink.code === 0, fromLink.out.trim());
}

{
  const dir = project({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/INDEX.md': MAP_INDEX,
    'docs/links/refs.md': '- `src/a.ts:fn`\n',
  }, { git: false });
  const res = run(dir);
  check('не-git проект проверяется от указанного каталога', res.code === 0, res.out.trim());
}

// Fence и HTML-комментарии не считаются ссылками и доменами.
{
  const dir = mapProject({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/INDEX.md': [
      '# Индекс',
      '',
      '<!-- - фейк — `fake.md` — комментарий -->',
      '```md',
      '- фейк — `fake.md` — пример',
      '```',
      '- домен — `refs.md` — ссылки',
    ].join('\n') + '\n',
    'docs/links/refs.md': [
      '## Ссылки',
      '- `src/a.ts:fn`',
      '```md',
      '- `src/gone.ts`',
      '```',
      '<!-- - `src/comment-gone.ts` -->',
    ].join('\n') + '\n',
  });
  const { code, out } = run(dir);
  check('fence и HTML-комментарии не считаются ссылками/доменами', code === 0, out.trim());
}

// Дубли, кириллические домены и bare-ссылки в индексе.
{
  const dir = mapProject({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/INDEX.md': '# Индекс\n\n- домен — `refs.md` — раз\n- домен — `refs.md` — два\n',
    'docs/links/refs.md': '---\npaths:\n  - "src/a.ts"\n  - "src/a.ts"\n---\n\n- `src/a.ts:fn`\n',
  });
  const { code, out } = run(dir);
  check('дубли домена и глоба ловятся',
    code === 1 && out.includes('домен refs.md указан в индексе повторно')
      && out.includes('глоб src/a.ts указан повторно'), out.trim());
}

{
  const ok = run(mapProject({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/INDEX.md': '# Индекс\n\n- заказы — `заказы.md` — оплата\n',
    'docs/links/заказы.md': '## Ссылки\n\n- `src/a.ts:fn`\n',
  }));
  check('кириллический домен проходит', ok.code === 0, ok.out.trim());

  const extra = run(mapProject({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/INDEX.md': '# Индекс\n\n- заказы — `заказы.md` — оплата\n',
    'docs/links/заказы.md': '## Ссылки\n\n- `src/a.ts:fn`\n',
    'docs/links/возвраты.md': '## Ссылки\n',
  }));
  check('незаявленный кириллический домен ловится',
    extra.code === 1 && extra.out.includes('возвраты.md не указан'), extra.out.trim());
}

{
  const ok = run(mapProject({
    'README.md': '# Проект\n',
    'docs/links/INDEX.md': '# Индекс\n\n- домен — `refs.md` — см. `README.md` и `docs/STRATEGY.md`\n',
    'docs/links/refs.md': '## Ссылки\n',
  }));
  check('bare-ссылка в описании индекса проверяется как файл', ok.code === 0, ok.out.trim());

  const miss = run(mapProject({
    'docs/links/INDEX.md': '# Индекс\n\n- домен — `refs.md` — см. `MISSING.md`\n',
    'docs/links/refs.md': '## Ссылки\n',
  }));
  check('отсутствующая bare-ссылка в индексе ловится',
    miss.code === 1 && miss.out.includes('нет файла MISSING.md (укажите путь от корня проекта)'), miss.out.trim());
}

// Точные границы лимитов строк: пустой файл не считается одной строкой.
{
  const index30 = ['# Индекс', '', '- домен — `refs.md` — ссылки'];
  while (index30.length < 30) index30.push('');
  const domain80 = ['## Ссылки', '- `src/a.ts:fn`'];
  while (domain80.length < 80) domain80.push('');
  const ok = run(mapProject({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/INDEX.md': `${index30.join('\n')}\n`,
    'docs/links/refs.md': `${domain80.join('\n')}\n`,
  }));
  check('пороги строк: ровно 30/80 проходят', ok.code === 0, ok.out.trim());

  const index31 = [...index30, ''];
  const domain81 = [...domain80, ''];
  const over = run(mapProject({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/INDEX.md': `${index31.join('\n')}\n`,
    'docs/links/refs.md': `${domain81.join('\n')}\n`,
  }));
  check('пороги строк: 31/81 ловятся', over.code === 1 && over.out.includes('31 строк > 30') && over.out.includes('81 строк > 80'), over.out.trim());

  const empty = run(mapProject({
    'docs/links/refs.md': '',
  }));
  check('пустой домен не падает и не превышает лимит', empty.code === 0, empty.out.trim());
}

// Windows/absolute пути и глобы отбиваются явно, без чтения вне проекта.
{
  const dir = mapProject({
    'src/orders.ts': 'export function fn() {}\n',
    'docs/links/INDEX.md': '# Индекс\n\n- домен — `refs.md` — ссылки\n- глобы — `globs.md` — пути\n',
    'docs/links/refs.md': [
      '- `C:\\Users\\dev\\file.ts`',
      '- `/etc/passwd`',
      '- `..\\outside\\file.ts`',
      '- `src\\orders.ts:fn`',
    ].join('\n') + '\n',
    'docs/links/globs.md': [
      '---',
      'paths:',
      '  - "C:\\\\bad\\\\**"',
      '  - "/abs/**"',
      '  - "src\\\\bad.ts"',
      '---',
    ].join('\n') + '\n',
  });
  const { code, out } = run(dir);
  const expected = [
    'C:\\Users\\dev\\file.ts',
    '/etc/passwd',
    '..\\outside\\file.ts',
    'src\\orders.ts',
    'C:\\bad\\**',
    '/abs/**',
    'src\\bad.ts',
  ];
  check('Windows/absolute пути и глобы отбиваются явно',
    code === 1 && expected.every((part) => out.includes(part))
      && out.includes('за пределы проекта') && out.includes('обратный слэш'), out.trim());
}

// Legacy-карта тоже проверяет paths и ссылки.
{
  const dir = project({
    'docs/implicit-links.md': '---\npaths:\n  - "src/missing/**"\n---\n\n- `src/gone.ts`\n',
  });
  const { code, out } = run(dir);
  check('legacy-карта проверяет paths и ссылки',
    code === 1 && out.includes('плоская карта') && out.includes('глоб src/missing/** не совпал')
      && out.includes('нет файла src/gone.ts'), out.trim());
}

// Старый Node без path.matchesGlob получает понятную ошибку, а не TypeError.
{
  const dir = mapProject({
    'src/a.ts': 'export function fn() {}\n',
    'docs/links/refs.md': '- `src/a.ts:fn`\n',
  });
  const preloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-node-'));
  const preload = path.join(preloadDir, 'no-glob.cjs');
  fs.writeFileSync(preload, "require('node:path').matchesGlob = undefined;\n");
  const res = run(dir, { nodeArgs: ['-r', preload] });
  const output = `${res.out}\n${res.err}`;
  check('проверка версии Node/path.matchesGlob даёт явную ошибку',
    res.code !== 0 && output.includes('Node 22.13+'), output.trim());
}

process.stdout.write(failed ? `\n=== ${failed} проверок упало ===\n` : '\n=== все проверки прошли ===\n');
process.exit(failed ? 1 : 0);
