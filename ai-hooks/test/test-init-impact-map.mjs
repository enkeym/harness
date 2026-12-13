#!/usr/bin/env node
// Тесты создания первой карты неявных связей. Ловится то, ради чего скрипт
// написан: карта в проекте без графа, карта не в docs/links, вторая карта
// поверх существующей. Гоняется на временных git-репозиториях.

import './env-isolate.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(ROOT, 'bin', 'init-impact-map.mjs');
const CHECK = path.join(ROOT, 'bin', 'check-impact-map.mjs');
const ME = 'me@example.test';

let failed = 0;
function check(name, ok, detail = '') {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}\n`);
  if (!ok) failed++;
}

function git(dir, args, email = ME) {
  return execFileSync('git', ['-c', `user.name=${email}`, '-c', `user.email=${email}`, ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

// Песочница: git-репозиторий с одним коммитом от каждого из authors и,
// по умолчанию, с БД tokensave — признаком, что граф есть.
function project({ authors = [ME], tokensave = true, rag = false, files = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-impact-map-test-'));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', ME]);
  git(dir, ['config', 'user.name', ME]);
  if (tokensave) {
    fs.mkdirSync(path.join(dir, '.tokensave'));
    fs.writeFileSync(path.join(dir, '.tokensave', 'tokensave.db'), '');
  }
  if (rag) {
    fs.mkdirSync(path.join(dir, '.ragsave'));
    fs.writeFileSync(path.join(dir, '.ragsave', 'rag.db'), '');
  }
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  for (const [i, author] of authors.entries()) {
    fs.writeFileSync(path.join(dir, `f${i}.txt`), `${i}\n`);
    git(dir, ['add', '-A'], author);
    git(dir, ['commit', '-q', '-m', `c${i}`], author);
  }
  return dir;
}

function run(script, dir) {
  try {
    return { code: 0, out: execFileSync('node', [script, dir], { encoding: 'utf8' }) };
  } catch (e) {
    return { code: e.status, out: e.stdout || '' };
  }
}

{
  const dir = project({ tokensave: false });
  const { code, out } = run(SCRIPT, dir);
  check('без индекса карта создаётся', code === 0 && out.includes('создана docs/links/INDEX.md'), out.trim());
  check('без индекса скелет проходит проверку', run(CHECK, dir).out.includes('все ссылки разрешились'));
}

{
  const parent = project({ authors: [] });
  const dir = path.join(parent, 'child');
  fs.mkdirSync(dir);
  git(dir, ['init', '-q']);
  const { code, out } = run(SCRIPT, dir);
  check('у вложенного проекта свой каталог карты',
    code === 0 && fs.existsSync(path.join(dir, 'docs/links/INDEX.md')) && !fs.existsSync(path.join(parent, 'docs/links')), out.trim());
}

{
  const dir = project({ tokensave: false });
  const out = execFileSync('node', [SCRIPT, dir, '--reseed'], { encoding: 'utf8' });
  check('--reseed без карты не создаёт каталог', out.includes('карты нет') && !fs.existsSync(path.join(dir, 'docs/links')), out.trim());
}

{
  const dir = project({ tokensave: false });
  const missing = path.join(dir, 'nonexistent-project');
  const result = run(SCRIPT, missing);
  check('опечатка в пути не создаёт карту в родительском проекте',
    result.code === 1 && !fs.existsSync(path.join(dir, 'docs/links')) && !fs.existsSync(missing), result.out.trim());
}

// Только ragsave — карта заводится, кандидатов seed соберёт через git grep.
{
  const dir = project({ tokensave: false, rag: true });
  const { code, out } = run(SCRIPT, dir);
  check('только ragsave — карта создана', code === 0 && fs.existsSync(path.join(dir, 'docs/links/INDEX.md')), out.trim());
}

// Свой репозиторий — карта коммитится в docs/links.
{
  const dir = project();
  const { code, out } = run(SCRIPT, dir);
  const index = path.join(dir, 'docs/links/INDEX.md');
  check('свой репозиторий → docs/links', code === 0 && out.includes('создана docs/links/INDEX.md'), out.trim());
  check('INDEX.md с заголовком', fs.existsSync(index) && fs.readFileSync(index, 'utf8').startsWith('# Карта скрытых связей'));
  const checked = run(CHECK, dir);
  check('скелет проходит check-impact-map', checked.code === 0 && checked.out.includes('все ссылки разрешились'), checked.out.trim());
  const again = run(SCRIPT, dir);
  check('второй запуск не трогает карту', again.code === 0 && again.out.includes('уже есть'), again.out.trim());
  fs.appendFileSync(index, 'ручная запись\n');
  const before = fs.readFileSync(index, 'utf8');
  const reseed = execFileSync('node', [SCRIPT, '--reseed', dir], { encoding: 'utf8' });
  check('--reseed сохраняет существующую карту', reseed.includes('уже есть') && fs.readFileSync(index, 'utf8') === before, reseed.trim());
}

// Чужой автор в истории — карта всё равно в docs/links, рядом с доками;
// не коммитить её — решение .git/info/exclude, не скрипта.
{
  const dir = project({ authors: [ME, 'other@example.test'] });
  const { code, out } = run(SCRIPT, dir);
  check('чужой автор → docs/links', code === 0 && out.includes('создана docs/links/INDEX.md'), out.trim());
}

// Плоская карта старого формата — не наращивать вторую, а разбить.
{
  const dir = project({ files: { 'docs/implicit-links.md': '# Связи\n' } });
  const { code, out } = run(SCRIPT, dir);
  check('плоская карта → отказ', code === 1 && out.includes('плоская'), out.trim());
  check('рядом с плоской ничего не создано', !fs.existsSync(path.join(dir, 'docs/links')));
}

process.stdout.write(failed ? `\n${failed} FAIL\n` : '\nвсе тесты init-impact-map зелёные\n');
process.exit(failed ? 1 : 0);
