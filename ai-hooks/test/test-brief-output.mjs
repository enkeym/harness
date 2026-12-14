import './env-isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../bin/brief-output.sh', import.meta.url));
for (const status of [0, 7]) {
  const result = spawnSync('bash', [script, process.execPath, '-e',
    'for(let i=0;i<200;i++) console.log(`row-${i}`); console.error(process.argv[1]); process.exit(Number(process.argv[2]));',
    'literal $(echo unsafe); space', String(status)], { encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr);
  const log = result.stdout.match(/full_log=(.+)/)?.[1];
  assert.ok(log);
  const full = fs.readFileSync(log, 'utf8');
  assert.ok(full.includes('row-100\n'));
  assert.ok(full.includes('literal $(echo unsafe); space'));
  assert.ok(!result.stdout.includes('row-100\n'));
  assert.ok(result.stdout.includes('row-199\n'));
  assert.equal(result.stdout.includes('row-0\n'), status !== 0);
}
assert.equal(spawnSync('bash', [script]).status, 2);
for (const status of [0, 7]) {
  const result = spawnSync('bash', [script, process.execPath, '-e',
    'for(let i=0;i<1000;i++) process.stdout.write(`progress-${i}\\r`); process.exit(Number(process.argv[1]));',
    String(status)], { encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr);
  const log = result.stdout.match(/full_log=(.+)/)?.[1];
  assert.ok(log);
  const full = fs.readFileSync(log, 'utf8');
  assert.equal(full, Array.from({ length: 1000 }, (_, i) => `progress-${i}\r`).join(''));
  assert.ok(result.stdout.length < 5000, 'carriage-return progress must be bounded');
  assert.ok(!result.stdout.includes('progress-500'));
  assert.ok(result.stdout.includes('progress-999'));
}
for (const status of [0, 7]) {
  const result = spawnSync("bash", [script, process.execPath, "-e",
    "process.stdout.write(String.fromCharCode(120).repeat(200000)); process.exit(Number(process.argv[1]));",
    String(status)], { encoding: "utf8" });
  assert.equal(result.status, status, result.stderr);
  const log = result.stdout.match(/full_log=(.+)/)?.[1];
  assert.ok(log);
  assert.equal(fs.statSync(log).size, 200000);
  assert.ok(result.stdout.includes("вывод ограничен по размеру"));
  assert.ok(Buffer.byteLength(result.stdout, "utf8") <= 13000, "single-line output must be byte-bounded");
}
console.log('brief-output: exit status, full log, excerpts and literal argv passed');
for (const status of [0, 7]) {
  const result = spawnSync('bash', [script, process.execPath, '-e',
    'process.stdout.write("😀я".repeat(40000)); process.exit(Number(process.argv[1]));', String(status)], { encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stdout.includes('�'), false, 'byte limit must preserve valid UTF-8');
  assert.ok(Buffer.byteLength(result.stdout) <= 13000);
}
const retentionDir = fs.mkdtempSync(path.join(process.env.TMPDIR, 'brief-output-retention-'));
const staleLog = path.join(retentionDir, 'harness-output.stale0');
const freshLog = path.join(retentionDir, 'harness-output.fresh0');
const foreignFile = path.join(retentionDir, 'harness-view.foreign');
fs.writeFileSync(staleLog, 'stale', { mode: 0o600 });
fs.writeFileSync(freshLog, 'fresh', { mode: 0o600 });
fs.writeFileSync(foreignFile, 'foreign');
const staleTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
fs.utimesSync(staleLog, staleTime, staleTime);
const retentionResult = spawnSync('bash', [script, process.execPath, '-e', 'process.stdout.write("ok")'], {
  encoding: 'utf8', env: { ...process.env, TMPDIR: retentionDir },
});
assert.equal(retentionResult.status, 0, retentionResult.stderr);
const retainedLog = retentionResult.stdout.match(/full_log=(.+)/)?.[1];
assert.ok(retainedLog);
assert.ok(fs.existsSync(retainedLog));
assert.equal(fs.existsSync(staleLog), false, 'expired harness logs must be rotated');
assert.ok(fs.existsSync(freshLog), 'fresh harness logs must be kept');
assert.ok(fs.existsSync(foreignFile), 'foreign temp files must be kept');
const bulkDir = fs.mkdtempSync(path.join(process.env.TMPDIR, 'brief-output-bulk-'));
const bulkTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
for (let i = 0; i < 505; i++) {
  const file = path.join(bulkDir, `harness-output.${String(i).padStart(6, '0')}`);
  fs.writeFileSync(file, 'log', { mode: 0o600 });
  fs.utimesSync(file, bulkTime, bulkTime);
}
const activeLog = path.join(bulkDir, 'harness-output.active');
fs.writeFileSync(activeLog, 'active', { mode: 0o600 });
fs.utimesSync(activeLog, staleTime, staleTime);
const portableBin = fs.mkdtempSync(path.join(process.env.TMPDIR, 'brief-output-portable-'));
const realFind = spawnSync('sh', ['-c', 'command -v find'], { encoding: 'utf8' }).stdout.trim();
fs.writeFileSync(path.join(portableBin, 'find'), `#!/bin/sh
for arg do
  if [ "$arg" = -printf ]; then exit 1; fi
done
exec "$BRIEF_TEST_FIND" "$@"
`, { mode: 0o700 });
const bulkResult = spawnSync('flock', [activeLog, 'bash', script, process.execPath, '-e', 'process.stdout.write("ok")'], {
  encoding: 'utf8', env: {
    ...process.env, TMPDIR: bulkDir, PATH: portableBin + path.delimiter + process.env.PATH, BRIEF_TEST_FIND: realFind,
  },
});
assert.equal(bulkResult.status, 0, bulkResult.stderr);
const bulkLog = bulkResult.stdout.match(/full_log=(.+)/)?.[1];
assert.ok(bulkLog);
assert.ok(fs.existsSync(bulkLog));
assert.ok(fs.existsSync(activeLog), 'active harness logs must be kept');
const completedLogs = fs.readdirSync(bulkDir).filter((name) =>
  name.startsWith('harness-output.') && name !== path.basename(bulkLog) && name !== 'harness-output.active');
assert.ok(completedLogs.length <= 500, `completed harness logs must be bounded, got ${completedLogs.length}`);
