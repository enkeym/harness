#!/usr/bin/env node
// Подмена tokensave и ragsave для тестов фоновых синков (bin/tokensave-*.sh,
// bin/ragsave-sync.sh): дописывает argv строкой JSON в FAKE_INDEXER_CALLS —
// по этому файлу тест дожидается фонового setsid, — печатает строку в лог
// синка и выходит с кодом FAKE_INDEXER_EXIT (по умолчанию 0). С FAKE_INDEXER_CWD
// ещё дописывает туда свой рабочий каталог — так bin/mcp-serve.sh проверяет,
// в каком корне поднят сервер. С FAKE_INDEXER_ENV — свой RAGSAVE_THREADS (null — не задан).
// С FAKE_INDEXER_REQ — содержимое файла после `-r`: install.sh --venv отдаёт pip
// список через <(…), и прочесть его может только сам процесс. С FAKE_INDEXER_LIST —
// ответ на `pip list`: пакеты старого venv. С FAKE_INDEXER_SILENT=1 — пустой вывод
// при успешном коде: так проверяется, что hook не затирает прошлый sync.log.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === 'channel') {
  process.stderr.write(process.env.FAKE_CHANNEL || 'stable');
  process.exit(0);
}
if (args[0] === 'sync' && process.env.FAKE_GATE) {
  const gate = process.env.FAKE_GATE;
  fs.appendFileSync(`${gate}.seen`, fs.readFileSync(`${args[1]}/source.js`, 'utf8') + '\n');
  const end = Date.now() + 5000;
  while (!fs.existsSync(gate)) {
    if (Date.now() > end) process.exit(9);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
  }
}
if (process.env.FAKE_INDEXER_ENV) fs.appendFileSync(process.env.FAKE_INDEXER_ENV, `${JSON.stringify([process.env.RAGSAVE_THREADS ?? null])}\n`);
fs.appendFileSync(process.env.FAKE_INDEXER_CALLS, `${JSON.stringify(args)}\n`);
if (process.env.FAKE_INDEXER_BARRIER && args[0] === 'sync' && !args.includes('--quiet')) {
  const calls = process.env.FAKE_INDEXER_CALLS;
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(`${calls}.returned`) || !fs.readFileSync(calls, 'utf8').includes('--quiet')) {
    if (Date.now() > deadline) {
      fs.writeFileSync(`${calls}.timeout`, '');
      process.exit(1);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}
const req = args.indexOf('-r');
if (process.env.FAKE_INDEXER_REQ && req >= 0) fs.appendFileSync(process.env.FAKE_INDEXER_REQ, fs.readFileSync(args[req + 1], 'utf8'));
if (process.env.FAKE_INDEXER_CWD) fs.appendFileSync(process.env.FAKE_INDEXER_CWD, `${process.cwd()}\n`);
const list = process.env.FAKE_INDEXER_LIST;
if (process.env.FAKE_INDEXER_SILENT !== '1') {
  process.stdout.write(list !== undefined && args.includes('list') ? list : `fake ${args.join(' ')}\n`);
}
const sentinel = process.env.FAKE_INDEXER_SENTINEL;
if (sentinel) process.stdout.write(`${fs.readFileSync(`${process.cwd()}/${sentinel}`, 'utf8').trimEnd()}\n`);
process.exit(Number(process.env.FAKE_INDEXER_EXIT || 0));
