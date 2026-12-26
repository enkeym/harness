#!/usr/bin/env node
// Тесты bin/ragsave-sync.sh — фонового `ragsave sync` и SessionStart/Stop плагина.
// Бинарь подменяет fixtures/fake-indexer.mjs через AI_HOOKS_RAGSAVE_CMD либо
// симлинком $HOME/.local/bin/ragsave; HOME — песочница с симлинком на настоящий
// log-error.sh, который скрипт зовёт по пути под $HOME/.ai-hooks. Фоновый синк
// дожидаемся по файлу вызовов фейка; отсутствие вызова проверяем после общей паузы.

import './env-isolate.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-indexer.mjs');
const SCRIPT = path.join(ROOT, 'bin', 'ragsave-sync.sh');

let failed = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name} (got=${JSON.stringify(got)}, want=${JSON.stringify(want)})\n`);
  if (!ok) failed++;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function waitFor(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !pred()) sleep(50);
  return pred();
}
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });

function sandbox({ db = true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ragsave-sync-')));
  const root = path.join(home, 'proj');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  const dir = path.join(root, '.ragsave');
  fs.mkdirSync(dir);
  if (db) fs.writeFileSync(path.join(dir, 'rag.db'), '');

  const bin = path.join(home, '.ai-hooks', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'bin', 'log-error.sh'), path.join(bin, 'log-error.sh'));
  fs.symlinkSync(SCRIPT, path.join(bin, 'ragsave-sync.sh'));
  fs.symlinkSync(path.join(ROOT, 'bin', 'background.sh'), path.join(bin, 'background.sh'));

  const calls = path.join(home, 'calls.jsonl');
  const env = {
    ...process.env, HOME: home, AI_HOOKS_RAGSAVE_CMD: FAKE,
    AI_HOOKS_LOG_DIR: path.join(home, 'logs'), FAKE_INDEXER_CALLS: calls,
  };

  // cwd по умолчанию — HOME: так запасной PWD никогда не попадает в проект случайно.
  const run = (extra = {}, args = [root], cwd = home) => {
    const e = { ...env, ...extra };
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
    return spawnSync('bash', [SCRIPT, ...args], { cwd, encoding: 'utf8', env: e });
  };
  const readCalls = () => read(calls).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const waitCalls = (n) => (waitFor(() => readCalls().length >= n), readCalls());
  const errors = () => read(path.join(home, 'logs', 'errors.log'));
  return { home, root, dir, run, readCalls, waitCalls, errors };
}

// Монорепо: индекс подкаталога — тот, что обслуживает MCP (ближайший вверх от
// каталога сессии); подкаталог без своего индекса синкает корень.
{
  const sb = sandbox();
  const pkg = path.join(sb.root, 'packages', 'api');
  fs.mkdirSync(path.join(pkg, '.ragsave'), { recursive: true });
  fs.mkdirSync(path.join(pkg, 'src'));
  fs.writeFileSync(path.join(pkg, '.ragsave', 'rag.db'), '');
  sb.run({}, [path.join(pkg, 'src')]);
  check('сессия в подкаталоге с .ragsave/rag.db → sync <подкаталог>', sb.waitCalls(1), [['sync', pkg, '--quiet']]);
  const web = path.join(sb.root, 'packages', 'web');
  fs.mkdirSync(web);
  sb.run({}, [web]);
  check('подкаталог без своего индекса → sync <корень>', sb.waitCalls(2).slice(1), [['sync', sb.root, '--quiet']]);
}

// Сценарии, где вызова быть не должно: копятся и проверяются после одной паузы —
// сломанная проверка запустила бы бинарь в фоне, уже после выхода скрипта.
const silent = [];
function expectSilent(name, sb, res, { got = () => [], want = [] } = {}) {
  silent.push({ name, got: () => [res.status, sb.readCalls(), ...got()], want: [0, [], ...want] });
}

{
  const sb = sandbox();
  const res = sb.run();
  check('код 0', res.status, 0);
  check('вызван `sync <root> --quiet`', sb.waitCalls(1), [['sync', sb.root, '--quiet']]);
  check('вывод бинаря в .ragsave/sync.log',
    waitFor(() => read(path.join(sb.dir, 'sync.log')).includes(`fake sync ${sb.root} --quiet`)), true);
  check('успех — errors.log пуст', sb.errors(), '');
}

const tmpLogs = (sb) => fs.readdirSync(sb.dir).filter((f) => f.startsWith('sync.log.'));

{
  const sb = sandbox();
  sb.run();
  check('успех — временного лога не остаётся',
    waitFor(() => read(path.join(sb.dir, 'sync.log')) !== '' && tmpLogs(sb).length === 0), true);
}

{
  const sb = sandbox();
  const log = path.join(sb.dir, 'sync.log');
  fs.writeFileSync(log, 'итог прошлого синка\n');
  sb.run({ FAKE_INDEXER_SILENT: '1' });
  sb.waitCalls(1);
  check('пустой успешный отчёт не затирает прошлый sync.log',
    waitFor(() => tmpLogs(sb).length === 0) && read(log) === 'итог прошлого синка\n', true);
}

{
  const sb = sandbox();
  const old = path.join(sb.dir, 'sync.log.111');
  const fresh = path.join(sb.dir, 'sync.log.222');
  fs.writeFileSync(old, '');
  fs.writeFileSync(fresh, '');
  const day = new Date(Date.now() - 25 * 3600 * 1000);
  fs.utimesSync(old, day, day);
  sb.run();
  check('сирота sync.log.<pid> старше суток удалён, свежий нет',
    waitFor(() => !fs.existsSync(old)) && fs.existsSync(fresh), true);
}

{
  const sb = sandbox();
  const log = path.join(sb.dir, 'sync.log');
  fs.writeFileSync(log, 'итог прошлого синка\n');
  sb.run({ FAKE_INDEXER_EXIT: '3' });
  sb.waitCalls(1);
  check('занятый замок — временный лог удалён', waitFor(() => tmpLogs(sb).length === 0), true);
  check('занятый замок — sync.log идущего синка не тронут', read(log), 'итог прошлого синка\n');
  check('занятый замок — errors.log пуст', sb.errors(), '');
}

{
  const sb = sandbox();
  sb.run({ FAKE_INDEXER_EXIT: '1' });
  // Заголовок записи попадает в файл раньше хвоста лога — ждём её конец `---`.
  check('отказ бинаря — запись в errors.log',
    waitFor(() => sb.errors().includes(`] ragsave sync | ${sb.root} | exit=1`)
      && sb.errors().endsWith('---\n')), true);
  check('отказ бинаря — хвост sync.log в записи', sb.errors().includes(`    fake sync ${sb.root} --quiet`), true);
  check('отказ бинаря — лог остаётся в sync.log для last_sync',
    waitFor(() => read(path.join(sb.dir, 'sync.log')).includes('fake sync')), true);
}

{
  const sb = sandbox();
  const local = path.join(sb.home, '.local', 'bin');
  fs.mkdirSync(local, { recursive: true });
  fs.symlinkSync(FAKE, path.join(local, 'ragsave'));
  sb.run({ AI_HOOKS_RAGSAVE_CMD: undefined });
  check('без AI_HOOKS_RAGSAVE_CMD — $HOME/.local/bin/ragsave', sb.waitCalls(1), [['sync', sb.root, '--quiet']]);
}

{
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.root, 'sub'));
  sb.run({}, [path.join(sb.root, 'sub')]);
  check('подкаталог — sync от корня репозитория', sb.waitCalls(1), [['sync', sb.root, '--quiet']]);
}

{
  const sb = sandbox();
  sb.run({}, [], sb.root);
  check('без аргумента — PWD', sb.waitCalls(1), [['sync', sb.root, '--quiet']]);
}

{
  const sb = sandbox();
  sb.run({}, ['--warm', sb.root]);
  check('--warm — сначала `warm`, потом sync', sb.waitCalls(2), [['warm'], ['sync', sb.root, '--quiet']]);
}

{
  const sb = sandbox();
  const env = path.join(sb.home, 'env.jsonl');
  sb.run({ FAKE_INDEXER_ENV: env, RAGSAVE_THREADS: undefined }, ['--warm', sb.root]);
  sb.waitCalls(2);
  check('--warm — лимит потоков только у синка, демону нет',
    read(env).split('\n').filter(Boolean).map((l) => JSON.parse(l)), [[null], ['6']]);
}

{
  const sb = sandbox();
  sb.run({ FAKE_INDEXER_EXIT: '1' }, ['--warm', sb.root]);
  check('отказ warm — запись в errors.log, sync всё равно идёт',
    waitFor(() => sb.errors().includes(`] ragsave warm | ${sb.root} | exit=1`)
      && sb.readCalls().length === 2), true);
}

// macOS: ни setsid, ни ionice — PATH только из нужных скрипту утилит.
// taskpolicy — фейк: пишет свои аргументы и запускает остальное.
function macRun(sb, { taskpolicy = false } = {}) {
  const bin = path.join(sb.home, 'path');
  fs.mkdirSync(bin);
  for (const t of ['bash', 'git', 'find', 'nice', 'mv', 'rm', 'node']) {
    fs.symlinkSync(spawnSync('bash', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim(), path.join(bin, t));
  }
  const policy = path.join(sb.home, 'taskpolicy.args');
  if (taskpolicy) {
    fs.writeFileSync(path.join(bin, 'taskpolicy'), `#!/bin/sh\necho "$1" >"${policy}"\nshift\nexec "$@"\n`, { mode: 0o755 });
  }
  const res = spawnSync(path.join(bin, 'bash'), [SCRIPT, sb.root], {
    cwd: sb.home, encoding: 'utf8',
    env: { HOME: sb.home, PATH: bin, AI_HOOKS_RAGSAVE_CMD: FAKE, FAKE_INDEXER_CALLS: path.join(sb.home, 'calls.jsonl') },
  });
  return { status: res.status, policy: () => read(policy) };
}

{
  const sb = sandbox();
  const res = macRun(sb);
  check('без setsid и ionice — код 0 и sync всё равно вызван', [res.status, sb.waitCalls(1)], [0, [['sync', sb.root, '--quiet']]]);
  check('без setsid и ionice — итог в sync.log',
    waitFor(() => read(path.join(sb.dir, 'sync.log')).includes('fake sync')), true);
}

{
  const sb = sandbox();
  const res = macRun(sb, { taskpolicy: true });
  check('без ionice, есть taskpolicy — sync под `taskpolicy -b`',
    [sb.waitCalls(1), res.policy()], [[['sync', sb.root, '--quiet']], '-b\n']);
}

{
  const sb = sandbox({ db: false });
  expectSilent('--warm без .ragsave/rag.db — ни прогрева, ни синка', sb, sb.run({}, ['--warm', sb.root]));
}

{
  const sb = sandbox({ db: false });
  expectSilent('без .ragsave/rag.db — ни вызова, ни sync.log', sb, sb.run(),
    { got: () => [fs.existsSync(path.join(sb.dir, 'sync.log'))], want: [false] });
}

{
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.root, '.ragsave-disable'), '');
  expectSilent('.ragsave-disable', sb, sb.run());
}

{
  const sb = sandbox();
  git(sb.home, 'init', '-q');
  fs.mkdirSync(path.join(sb.home, '.ragsave'));
  fs.writeFileSync(path.join(sb.home, '.ragsave', 'rag.db'), '');
  fs.mkdirSync(path.join(sb.home, 'sub'));
  expectSilent('каталог проекта — сам $HOME', sb, sb.run({}, [sb.home]));
  expectSilent('git-корень — $HOME', sb, sb.run({}, [path.join(sb.home, 'sub')]));
}

{
  const sb = sandbox();
  const plain = path.join(sb.home, 'plain');
  fs.mkdirSync(path.join(plain, '.ragsave'), { recursive: true });
  fs.writeFileSync(path.join(plain, '.ragsave', 'rag.db'), '');
  const res = sb.run({}, [plain]);
  check('не git-репозиторий: явный индекс обслуживается',
    [res.status, sb.waitCalls(1)], [0, [['sync', plain, '--quiet']]]);
}

{
  const sb = sandbox();
  const inner = path.join(sb.root, 'inner');
  fs.mkdirSync(path.join(inner, 'deep'), { recursive: true });
  git(inner, 'init', '-q');
  expectSilent('вложенный Git без индекса — не родитель', sb, sb.run({}, [path.join(inner, 'deep')]));
}

{
  const sb = sandbox();
  const res = sb.run({ AI_HOOKS_RAGSAVE_CMD: '/nonexistent/ragsave' });
  expectSilent('бинаря нет — ни лога, ни записи в errors.log', sb, res,
    { got: () => [fs.existsSync(path.join(sb.dir, 'sync.log')), sb.errors()], want: [false, ''] });
}

// --- счётчики фонового sync: события и тайминги в logs/sync-counters ---
{
  const sb = sandbox();
  const slug = sb.root.replace(/[^A-Za-z0-9]/g, '-').replace(/^-/, '');
  const file = path.join(sb.home, 'logs', 'sync-counters', `${slug}.log`);
  const events = () => read(file).split('\n').filter(Boolean).map((l) => l.split(' ')[1]);
  const count = (e) => events().filter((x) => x === e).length;
  const idle = () => !fs.existsSync(path.join(sb.dir, '.harness-sync.json.lock'));

  fs.writeFileSync(path.join(sb.home, 'sentinel.json'), '{"added": 2, "updated": 0, "removed": 0}\n');
  sb.run({ FAKE_INDEXER_SENTINEL: 'sentinel.json' });
  check('счётчики: changed после непустого sync', waitFor(() => count('changed') >= 1 && idle()), true);
  check('счётчики: started, shell-ms и sync-ms записаны',
    [count('started') >= 1, count('shell-ms') >= 1, count('sync-ms') >= 1], [true, true, true]);

  fs.writeFileSync(path.join(sb.home, 'sentinel.json'), '{"added": 0, "updated": 0, "removed": 0}\n');
  sb.run({ FAKE_INDEXER_SENTINEL: 'sentinel.json' }, ['--warm', sb.root]);
  check('счётчики: no-change и warm-ms', waitFor(() => count('no-change') >= 1 && count('warm-ms') >= 1 && idle()), true);

  sb.run({ FAKE_INDEXER_EXIT: '3' });
  check('счётчики: lock-busy при занятом замке', waitFor(() => count('lock-busy') >= 1 && idle()), true);

  sb.run({ FAKE_INDEXER_EXIT: '7' });
  check('счётчики: failure при ошибке sync', waitFor(() => count('failure') >= 1), true);
}

{
  const sb = sandbox({ db: false });
  const slug = sb.root.replace(/[^A-Za-z0-9]/g, '-').replace(/^-/, '');
  const file = path.join(sb.home, 'logs', 'sync-counters', `${slug}.log`);
  sb.run();
  check('счётчики: skip-no-index синхронно, backend не вызывается',
    [read(file).trim().split('\n').map((l) => l.split(' ')[1]), sb.readCalls()], [['skip-no-index'], []]);
}

// --- сценарии без вызова: одна пауза на всех ---
sleep(1000);
for (const { name, got, want } of silent) check(name, got(), want);

process.stdout.write(failed ? `\n=== ${failed} проверок упало ===\n` : '\n=== все проверки прошли ===\n');
process.exit(failed ? 1 : 0);
