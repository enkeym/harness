import './env-isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { sourceVersion, syncState } from '../bin/sync-state.mjs';

const hooksRoot = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(hooksRoot, 'bin/tokensave-sync.sh');

function sandbox(t, { db = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tokensave-sync-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'project space $(literal)');
  fs.mkdirSync(root);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
  fs.mkdirSync(path.join(root, '.tokensave'));
  if (db) fs.writeFileSync(path.join(root, '.tokensave/tokensave.db'), '');
  const bin = path.join(home, '.ai-hooks/bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['tokensave-sync.sh', 'background.sh', 'log-error.sh']) {
    fs.symlinkSync(path.join(hooksRoot, 'bin', name), path.join(bin, name));
  }
  const calls = path.join(home, 'calls');
  const env = { ...process.env, HOME: home,
    AI_HOOKS_TOKENSAVE_CMD: path.join(hooksRoot, 'test/fixtures/fake-indexer.mjs'),
    FAKE_INDEXER_CALLS: calls, AI_HOOKS_LOG_DIR: path.join(home, 'logs') };
  const run = (cwd = root, extra = {}) => {
    const result = spawnSync('bash', [script, cwd],
      { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 10000 });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
  };
  return { home, root, run, calls, log: path.join(root, '.tokensave/sync.log') };
}

async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await setTimeout(25);
  assert.ok(predicate(), 'фоновая задача завершилась');
}

for (const kind of ['tokensave', 'ragsave']) {
  test(`${kind}: окна объединяют прогрев и подхватывают позднюю правку`, async t => {
    const sb = sandbox(t);
    const dir = path.join(sb.root, `.${kind}`);
    if (kind === 'ragsave') {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'rag.db'), '');
    }
    const source = path.join(sb.root, 'source.js');
    const gate = path.join(sb.home, 'gate');
    const seen = () => fs.readFileSync(`${gate}.seen`, 'utf8').trim().split('\n');
    const run = () => {
      const bin = path.join(hooksRoot, 'test/fixtures/fake-indexer.mjs');
      const args = [path.join(hooksRoot, `bin/${kind}-sync.sh`)];
      if (kind === 'ragsave') args.push('--warm');
      const result = spawnSync('bash', [...args, sb.root], { env: { ...process.env, HOME: sb.home,
        AI_HOOKS_TOKENSAVE_CMD: bin, AI_HOOKS_RAGSAVE_CMD: bin, FAKE_INDEXER_CALLS: sb.calls, FAKE_GATE: gate } });
      assert.equal(result.status, 0);
    };
    fs.writeFileSync(source, 'old');
    run();
    await waitFor(() => fs.existsSync(`${gate}.seen`));
    run();
    fs.writeFileSync(source, 'new');
    run();
    run();
    fs.writeFileSync(gate, '');
    await waitFor(() => seen().length >= 2 && fs.existsSync(path.join(dir, 'sync.log')));
    await waitFor(() => fs.readFileSync(sb.calls, 'utf8').match(/"sync"/g)?.length >= 2);
    assert.deepEqual(seen(), ['old', 'new']);
    assert.equal(fs.readFileSync(sb.calls, 'utf8').match(/"warm"/g)?.length ?? 0, kind === 'ragsave' ? 1 : 0);
  });
}

test('несовместимый канал не синхронизирует чужую базу', async t => {
  const sb = sandbox(t);
  sb.run(sb.root, { FAKE_CHANNEL: 'v8.0.0-rc.8 (beta)' });
  const state = path.join(sb.root, '.tokensave/.harness-sync.json');
  await waitFor(() => fs.existsSync(sb.calls) || (fs.existsSync(state) && JSON.parse(fs.readFileSync(state)).status === 'incompatible'));
  assert.equal(fs.existsSync(sb.calls), false);
  assert.equal(fs.existsSync(path.join(sb.root, '.tokensave/beta')), false);
});

test('проверка свежести не вызывает внешний монитор Git из проекта', async t => {
  const { root, home } = sandbox(t);
  const monitor = path.join(home, 'monitor');
  const calls = path.join(home, 'monitor-called');
  fs.writeFileSync(monitor, `#!/bin/sh\ntouch "${calls}"\n`, { mode: 0o755 });
  assert.equal(spawnSync('git', ['config', 'core.fsmonitor', monitor], { cwd: root }).status, 0);
  assert.ok(await sourceVersion(root));
  assert.equal(fs.existsSync(calls), false);
});

test('смена ветки на том же коммите меняет версию исходников', async t => {
  const { root } = sandbox(t);
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'one');
  const version = await sourceVersion(root);
  assert.ok(version);
  git('switch', '-qc', 'other');
  assert.notEqual(await sourceVersion(root), version);
});

test('после падения владельца окна восстанавливают sync и не дублируют ошибку', async t => {
  const sb = sandbox(t);
  const lock = path.join(sb.root, '.tokensave/.harness-sync.json.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, '2147483647'), '');
  const failed = { FAKE_INDEXER_EXIT: '7' };
  sb.run(sb.root, failed);
  await waitFor(() => syncState(sb.root, 'tokensave').status === 'failed' && !fs.existsSync(lock));
  for (let i = 0; i < 2; i++) {
    const last = syncState(sb.root, 'tokensave').checked;
    sb.run(sb.root, failed);
    await waitFor(() => syncState(sb.root, 'tokensave').checked !== last && !fs.existsSync(lock));
  }
  fs.writeFileSync(path.join(sb.root, 'new.js'), 'updated');
  sb.run();
  await waitFor(() => syncState(sb.root, 'tokensave').status === 'ok' && !fs.existsSync(lock));
  assert.equal(fs.readFileSync(path.join(sb.home, 'logs/errors.log'), 'utf8').match(/exit=7/g)?.length, 1);
  assert.equal(fs.readFileSync(sb.calls, 'utf8').trim().split('\n').length, 2);
});

test('sync ближайшего индекса относительно каталога сессии', async (t) => {
  const sb = sandbox(t);
  const nested = path.join(sb.root, 'nested');
  fs.mkdirSync(nested);
  sb.run(nested);
  await waitFor(() => fs.existsSync(sb.log));
  assert.deepEqual(JSON.parse(fs.readFileSync(sb.calls, 'utf8')), ['sync', sb.root]);
});

test('подкаталог со своим индексом выбирается раньше корня', async (t) => {
  const sb = sandbox(t);
  const nested = path.join(sb.root, 'package');
  fs.mkdirSync(path.join(nested, '.tokensave'), { recursive: true });
  fs.writeFileSync(path.join(nested, '.tokensave/tokensave.db'), '');
  sb.run(nested);
  await waitFor(() => fs.existsSync(path.join(nested, '.tokensave/sync.log')));
  assert.deepEqual(JSON.parse(fs.readFileSync(sb.calls, 'utf8')), ['sync', nested]);
});

for (const mode of ['no index', 'disabled', 'outside git']) {
  test(`${mode}: sync и init не запускаются`, async (t) => {
    const sb = sandbox(t, { db: mode !== 'no index' });
    if (mode === 'disabled') fs.writeFileSync(path.join(sb.root, '.tokensave-disable'), '');
    sb.run(mode === 'outside git' ? sb.home : sb.root);
    await setTimeout(150);
    assert.equal(fs.existsSync(sb.calls), false);
    assert.equal(fs.existsSync(sb.log), false);
  });
}

test('вложенный Git без индекса — отказ, не родитель', async (t) => {
  const sb = sandbox(t);
  const inner = path.join(sb.root, 'inner');
  fs.mkdirSync(path.join(inner, 'deep'), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: inner }).status, 0);
  sb.run(path.join(inner, 'deep'));
  await setTimeout(150);
  assert.equal(fs.existsSync(sb.calls), false);
  assert.equal(fs.existsSync(sb.log), false);
});

test('не-Git проект: явный индекс обслуживается', async (t) => {
  const sb = sandbox(t);
  const plain = path.join(sb.home, 'plain');
  fs.mkdirSync(path.join(plain, '.tokensave'), { recursive: true });
  fs.writeFileSync(path.join(plain, '.tokensave/tokensave.db'), '');
  sb.run(plain);
  await waitFor(() => fs.existsSync(path.join(plain, '.tokensave/sync.log')));
  assert.deepEqual(JSON.parse(fs.readFileSync(sb.calls, 'utf8')), ['sync', plain]);
});

test('ошибка sync сохраняется в отчёте и общем журнале', async (t) => {
  const sb = sandbox(t);
  sb.run(sb.root, { FAKE_INDEXER_EXIT: '7' });
  await waitFor(() => fs.existsSync(sb.log));
  assert.match(fs.readFileSync(path.join(sb.home, 'logs/errors.log'), 'utf8'), /tokensave sync.*exit=7/);
});

test('занятый lock не затирает предыдущий отчёт и не пишет ошибку', async (t) => {
  const sb = sandbox(t);
  fs.writeFileSync(sb.log, 'previous');
  const busy = path.join(sb.home, 'busy');
  fs.writeFileSync(busy, '#!/usr/bin/env bash\nprintf "[]\\n" >>"$FAKE_INDEXER_CALLS"\necho "another sync is already in progress"\nexit 1\n', { mode: 0o755 });
  sb.run(sb.root, { AI_HOOKS_TOKENSAVE_CMD: busy });
  await waitFor(() => fs.existsSync(sb.calls));
  await waitFor(() => fs.readdirSync(path.dirname(sb.log)).every(name => !name.startsWith('sync.log.')));
  assert.equal(fs.readFileSync(sb.log, 'utf8'), 'previous');
  assert.equal(fs.existsSync(path.join(sb.home, 'logs/errors.log')), false);
});

test('старые остатки sync удаляются, свежие файлы и основной отчёт сохраняются', async t => {
  const sb = sandbox(t);
  const old = `${sb.log}.100`; const recent = `${sb.log}.101`;
  fs.writeFileSync(old, 'interrupted'); fs.writeFileSync(recent, 'active');
  fs.utimesSync(old, 0, 0);
  sb.run();
  await waitFor(() => fs.existsSync(sb.log));
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.readFileSync(recent, 'utf8'), 'active');
});

function counterFile(sb) {
  const slug = sb.root.replace(/[^A-Za-z0-9]/g, '-').replace(/^-/, '');
  return path.join(sb.home, 'logs', 'sync-counters', `${slug}.log`);
}

test('счётчики фонового sync: события и тайминги', async (t) => {
  const sb = sandbox(t);
  const file = counterFile(sb);
  const events = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').split('\n').filter(Boolean).map((l) => l.split(' ')[1]);
  const count = (e) => events().filter((x) => x === e).length;
  const idle = () => !fs.existsSync(path.join(sb.root, '.tokensave/.harness-sync.json.lock'));

  const sentinel = path.join(sb.root, 'sentinel.txt');
  fs.writeFileSync(sentinel, '✔ sync done — 1 added, 0 modified, 0 removed in 5ms');
  sb.run(sb.root, { FAKE_INDEXER_SENTINEL: 'sentinel.txt' });
  await waitFor(() => count('changed') >= 1 && idle());
  assert.ok(count('started') >= 1 && count('shell-ms') >= 1 && count('sync-ms') >= 1, 'started, shell-ms и sync-ms записаны');

  fs.writeFileSync(sentinel, 'sync done — 0 added, 0 modified, 0 removed in 5ms');
  sb.run(sb.root, { FAKE_INDEXER_SENTINEL: 'sentinel.txt' });
  await waitFor(() => count('no-change') >= 1 && idle());

  sb.run(sb.root, { FAKE_INDEXER_EXIT: '7' });
  await waitFor(() => count('failure') >= 1 && idle());

  const busy = path.join(sb.home, 'busy');
  fs.writeFileSync(busy, '#!/usr/bin/env bash\necho "another sync is already in progress"\nexit 1\n', { mode: 0o755 });
  sb.run(sb.root, { AI_HOOKS_TOKENSAVE_CMD: busy });
  await waitFor(() => count('lock-busy') >= 1);
});

test('счётчики: skip-no-index синхронно, backend не вызывается', async (t) => {
  const sb = sandbox(t, { db: false });
  sb.run(sb.root);
  const lines = fs.readFileSync(counterFile(sb), 'utf8').trim().split('\n').map((l) => l.split(' ')[1]);
  assert.deepEqual(lines, ['skip-no-index']);
  assert.equal(fs.existsSync(sb.calls), false);
});
