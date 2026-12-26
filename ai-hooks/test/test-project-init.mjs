#!/usr/bin/env node
// Тесты bin/project-init.sh — достройки недостающего индекса проекта.
// Бинари подменяют симлинки tokensave/ragsave на fixtures/fake-init.mjs через
// AI_HOOKS_TOKENSAVE_CMD / AI_HOOKS_RAGSAVE_CMD; HOME, журналы и замки — в
// песочнице. Шаги гоняются на переднем плане (без --detach) — порядок вызовов
// виден сразу; фоновый запуск дожидаемся по файлу вызовов.

import './env-isolate.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-init.mjs');
const SCRIPT = path.join(ROOT, 'bin', 'project-init.sh');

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

function sandbox() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-init-')));
  const root = path.join(home, 'proj');
  fs.mkdirSync(root);
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root });

  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['tokensave', 'ragsave']) fs.symlinkSync(FAKE, path.join(bin, name));

  const calls = path.join(home, 'calls.jsonl');
  const logs = path.join(home, 'logs');
  const state = path.join(home, 'state');
  const env = {
    ...process.env, HOME: home,
    AI_HOOKS_TOKENSAVE_CMD: path.join(bin, 'tokensave'), AI_HOOKS_RAGSAVE_CMD: path.join(bin, 'ragsave'),
    AI_HOOKS_LOG_DIR: logs, AI_HOOKS_STATE_DIR: state, FAKE_INIT_CALLS: calls,
  };
  const run = (extra = {}, args = [root]) => spawnSync('bash', [SCRIPT, ...args], { cwd: home, encoding: 'utf8', env: { ...env, ...extra } });
  const readCalls = () => read(calls).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const errors = () => read(path.join(logs, 'errors.log'));
  const key = createHash('sha256').update(root).digest('hex').slice(0, 16);
  const lock = path.join(state, 'project-init', `${key}.lock`);
  const touch = (...p) => {
    fs.mkdirSync(path.join(root, ...p.slice(0, -1)), { recursive: true });
    fs.writeFileSync(path.join(root, ...p), '');
  };
  return { home, root, logs, run, readCalls, errors, lock, touch };
}

const TS_SYNC = (root) => ['tokensave', 'sync', root];

{
  const sb = sandbox();
  sb.touch('.tokensave', 'tokensave.db');
  sb.touch('.ragsave', 'rag.db');
  const env = { FAKE_CHANNEL: 'v8.0.0-rc.8 (beta)' };
  sb.run(env);
  check('несовместимый канал пропускает граф, RAG продолжает работу', sb.readCalls(), [['ragsave', 'sync', sb.root, '--quiet']]);
  check('writer сообщает о несовместимом канале', sb.run(env, ['--required', sb.root]).status !== 0, true);
}
const RAG_SYNC = (root) => ['ragsave', 'sync', root, '--quiet'];

{
  const sb = sandbox();
  const res = sb.run();
  const detached = sb.run({}, ['--detach', sb.root]);
  check('нет обоих индексов — без запуска', [res.status, detached.status, detached.stderr, sb.readCalls()], [0, 0, '', []]);
  check('успех — errors.log пуст', sb.errors(), '');
  check('после прогона замок снят', fs.existsSync(sb.lock), false);
  check('не создаются каталоги индексов', ['.tokensave', '.ragsave'].some(dir => fs.existsSync(path.join(sb.root, dir))), false);
}

{
  const sb = sandbox();
  sb.touch('.tokensave', 'tokensave.db');
  sb.run();
  check('есть .tokensave — только sync графа', sb.readCalls(), [TS_SYNC(sb.root)]);
}

{
  const sb = sandbox();
  sb.touch('.ragsave', 'rag.db');
  sb.run();
  check('есть только .ragsave — без создания графа', sb.readCalls(), [RAG_SYNC(sb.root)]);
  check('ход в project-init.log', read(path.join(sb.logs, 'project-init.log')).match(/\| (\w+ sync: [\w=]+)/g),
    ['| ragsave sync: start', '| ragsave sync: exit=0']);
}

{
  const sb = sandbox();
  sb.touch('.ragsave', 'rag.db');
  sb.touch('.ragsave-disable');
  sb.run();
  check('.ragsave-disable — ragsave не вызван', sb.readCalls(), []);
}

{
  const sb = sandbox();
  sb.touch('.tokensave', 'tokensave.db');
  sb.touch('.tokensave', 'dirty');
  sb.touch('.ragsave', 'rag.db');
  sb.run();
  check('прерванный tokensave init (dirty) — sync', sb.readCalls(), [TS_SYNC(sb.root), RAG_SYNC(sb.root)]);
}

{
  const sb = sandbox();
  sb.touch('.ragsave', 'rag.db');
  fs.mkdirSync(sb.lock, { recursive: true });
  fs.writeFileSync(path.join(sb.lock, 'pid'), `${process.pid}\n`);
  sb.run();
  check('замок живого прогона — выход без вызовов', sb.readCalls(), []);
  check('чужой замок не снят', fs.existsSync(sb.lock), true);
}

{
  const sb = sandbox();
  sb.touch('.ragsave', 'rag.db');
  const dead = spawnSync('true').pid;
  fs.mkdirSync(sb.lock, { recursive: true });
  fs.writeFileSync(path.join(sb.lock, 'pid'), `${dead}\n`);
  sb.run();
  check('замок мёртвого pid — прогон идёт', sb.readCalls(), [RAG_SYNC(sb.root)]);
}

{
  const sb = sandbox();
  sb.touch('.ragsave', 'rag.db');
  fs.mkdirSync(sb.lock, { recursive: true });
  fs.writeFileSync(path.join(sb.lock, 'pid'), `${process.pid}\n`);
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  fs.utimesSync(sb.lock, old, old);
  sb.run();
  check('замок старше суток — прогон идёт', sb.readCalls(), [RAG_SYNC(sb.root)]);
}

{
  const sb = sandbox();
  sb.touch('.tokensave', 'tokensave.db');
  sb.touch('.tokensave', 'dirty');
  sb.touch('.ragsave', 'rag.db');
  sb.run({ FAKE_INIT_FAIL: 'tokensave' });
  check('сбой tokensave — ragsave всё равно идёт', sb.readCalls(), [TS_SYNC(sb.root), RAG_SYNC(sb.root)]);
  check('сбой tokensave — запись в errors.log', sb.errors().includes(`] tokensave sync | ${sb.root} | exit=1`), true);
  check('сбой tokensave — хвост вывода в записи', sb.errors().includes(`    fake tokensave sync ${sb.root}`), true);
  check('сбой tokensave — временного файла не остаётся',
    fs.readdirSync(sb.logs).filter((f) => f.endsWith('.out')), []);
}

{
  const sb = sandbox();
  sb.touch('.tokensave', 'tokensave.db');
  sb.touch('.tokensave', 'dirty');
  sb.touch('.ragsave', 'rag.db');
  const res = sb.run({}, ['--detach', sb.root]);
  check('--detach — код 0 и строка про оба индекса',
    [res.status, res.stderr.includes('индекс tokensave и ragsave строится в фоне')], [0, true]);
  check('--detach — шаги идут в фоне', waitFor(() => sb.readCalls().length === 2) && sb.readCalls(),
    [TS_SYNC(sb.root), RAG_SYNC(sb.root)]);
  check('--detach — фон снял замок', waitFor(() => !fs.existsSync(sb.lock)), true);
}

{
  const sb = sandbox();
  sb.touch('.tokensave', 'tokensave.db');
  sb.touch('.ragsave', 'rag.db');
  sb.touch('.tokensave-disable');
  sb.touch('.ragsave-disable');
  const res = sb.run({}, ['--detach', sb.root]);
  check('--detach, оба индекса отключены — молчит', [res.status, res.stderr], [0, '']);
}

{
  const sb = sandbox();
  sb.touch('.ragsave', 'rag.db');
  fs.mkdirSync(path.join(sb.root, 'sub'));
  sb.run({}, [path.join(sb.root, 'sub')]);
  check('подкаталог — шаги от корня репозитория', sb.readCalls(), [RAG_SYNC(sb.root)]);
}

{
  const sb = sandbox();
  const plain = path.join(sb.home, 'plain');
  fs.mkdirSync(plain);
  sb.run({}, [plain]);
  sb.run({}, [sb.home]);
  check('не git-каталог и $HOME — без вызовов', sb.readCalls(), []);
}

{
  const sb = sandbox();
  const res = sb.run({ AI_HOOKS_TOKENSAVE_CMD: '/nonexistent/tokensave', AI_HOOKS_RAGSAVE_CMD: '/nonexistent/ragsave' }, ['--detach', sb.root]);
  check('бинарей нет — молчит, errors.log пуст', [res.status, res.stderr, sb.errors()], [0, '', '']);
}

{
  const sb = sandbox();
  sb.touch('.ragsave', 'rag.db');
  const state = path.join(sb.home, 'custom-state');
  const res = sb.run({ AI_HOOKS_STATE_DIR: undefined, XDG_STATE_HOME: state });
  check('общий init использует XDG_STATE_HOME',
    [res.status, fs.existsSync(path.join(state, 'harness/project-init'))],
    [0, true]);
}

{
  const sb = sandbox();
  const args = ['--required', sb.root];
  for (const mode of ['none', 'tokensave', 'ragsave']) {
    const project = sandbox();
    if (mode === 'tokensave') project.touch('.tokensave', 'tokensave.db');
    if (mode === 'ragsave') project.touch('.ragsave', 'rag.db');
    const result = project.run({}, ['--required', project.root]);
    const calls = mode === 'none' ? [] : mode === 'tokensave'
      ? [TS_SYNC(project.root)] : [RAG_SYNC(project.root)];
    check(`writer: ${mode} — только существующий индекс`, [result.status, project.readCalls()], [0, calls]);
  }
  sb.touch('.ragsave', 'rag.db');
  const ragSync = RAG_SYNC(sb.root);
  const failure = sb.run({ FAKE_INIT_FAIL: 'ragsave' }, args);
  check('writer reports a failed index before starting OpenCode',
    [failure.status, failure.stdout, sb.readCalls()], [1, '', [ragSync]]);

  sb.touch('.tokensave', 'tokensave.db');
  const resumed = sb.run({}, args);
  check('writer resumes with both existing indexes',
    [resumed.status, sb.readCalls().slice(1)], [0, [TS_SYNC(sb.root), ragSync]]);

  sb.touch('.ragsave-disable');
  sb.run({}, args);
  check('writer respects project opt-out of RAGSave', sb.readCalls().slice(3), [TS_SYNC(sb.root)]);
}

process.stdout.write(failed ? `\n=== ${failed} проверок упало ===\n` : '\n=== все проверки прошли ===\n');
process.exit(failed ? 1 : 0);
