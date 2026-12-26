import './env-isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { boundToolResult } from '../../opencode/output-bounds.mjs';
import { databaseVersion, sourceVersion, syncState } from '../bin/sync-state.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
function client(t, automation = true, policy = {}, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-proxy-'));
  const generation = path.join(dir, 'generation.json'); fs.writeFileSync(generation, JSON.stringify({ v: 1, task: 'one', generation: 1 }));
  const budget = path.join(dir, 'budget.log'); fs.writeFileSync(budget, '');
  const log = path.join(dir, 'calls.jsonl');
  const policyFile = path.join(dir, 'policy.json'); fs.writeFileSync(policyFile, JSON.stringify(policy));
  const clock = path.join(dir, 'clock'); fs.writeFileSync(clock, '100000');
  const child = spawn(process.execPath, ['--import', path.join(here, 'fixtures/proxy-clock.mjs'), path.join(here, '../bin/mcp-proxy.mjs'), '--', process.execPath, path.join(here, 'fixtures/context-mcp.mjs')], {
    cwd: os.tmpdir(),
    env: { ...process.env, XDG_STATE_HOME: dir, CONTEXT_CALL_LOG: log, HARNESS_MCP_POLICY_FILE: policyFile, PROXY_CLOCK: clock, HARNESS_CONTEXT_GENERATION_FILE: '', HARNESS_CONTEXT_OUTPUT_BUDGET_FILE: '', ...(automation ? { HARNESS_CONTEXT_GENERATION_FILE: generation, HARNESS_CONTEXT_OUTPUT_BUDGET_FILE: budget } : {}), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume(); let id = 0; const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line); pending.get(m.id)?.(m); pending.delete(m.id);
  });
  const exited = new Promise(resolve => child.on('exit', resolve));
  t.after(async () => { child.stdin.end(); const timer = setTimeout(() => child.kill('SIGKILL'), 2000); await exited; clearTimeout(timer); fs.rmSync(dir, { recursive: true, force: true }); });
  return { generation, budget, dir, clock, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse),
    call(name, args = {}, _meta) {
      const current = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('proxy timed out')), 4000);
        pending.set(current, value => { clearTimeout(timer); resolve(value); });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: current, method: 'tools/call', params: { name, arguments: args, _meta } })}\n`);
      });
    } };
}

test('proxy suppresses only content still held in the current generation', async t => {
  const c = client(t);
  const args = { file: 'a', mode: 'lines', lines: '1-2' };
  assert.match((await c.call('tokensave_read', args)).result.content[0].text, /useful content/);
  assert.equal((await c.call('tokensave_read', args)).result.content[0].text, 'unchanged: true');
  assert.equal(c.calls()[1].arguments.if_digest, 'a'.repeat(64));
  await c.call('tokensave_read', { ...args, lines: '3-4' });
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined, 'a different range is not the held body');
  await c.call('tokensave_read', { ...args, lines: '1 - 2' });
  assert.equal(c.calls().at(-1).arguments.if_digest, 'a'.repeat(64), 'the same range in another notation still matches');
  await c.call('tokensave_read', { ...args, format: 'json' });
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined, 'a different format is not the held body');
  fs.writeFileSync(c.generation, JSON.stringify({ v: 1, task: 'one', generation: 2 }));
  assert.match((await c.call('tokensave_read', args)).result.content[0].text, /useful content/);
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);
  await c.call('tokensave_read', { ...args, graph_root: '/another/project' });
  assert.equal(c.calls().at(-1).arguments.graph_root, '/another/project');
});

test('aggregate adapter budget preserves full artifacts and never caches truncated reads', async t => {
  const c = client(t);
  const results = await Promise.all([c.call('large'), c.call('large')]);
  const bytes = results.reduce((sum, r) => sum + r.result.content.reduce((n, b) => n + Buffer.byteLength(b.text), 0), 0);
  const markers = results.reduce((sum, r) => sum + Buffer.byteLength(r.result.content.at(-1).text), 0);
  assert.ok(bytes - markers <= 13000);
  for (const { result } of results) {
    const artifact = JSON.parse(fs.readFileSync(result._meta.harnessFullResult));
    assert.equal(artifact.content[0].text, 'я'.repeat(20000));
  }
  await c.call('tokensave_read', { file: 'a' });
  await c.call('tokensave_read', { file: 'a' });
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined, 'hidden content is not held by the model');
});

test('finite retries/circuit apply to safe reads and never to writes', async t => {
  const c = client(t);
  for (let i = 0; i < 3; i++) assert.equal((await c.call('tokensave_search', { failure: 'invalid argument' })).error.code, -32602);
  assert.equal(c.calls().length, 2);
  await c.call('tokensave_read', { transport: true });
  assert.equal(c.calls().filter(x => x.name === 'tokensave_read').length, 3);
  const response = await c.call('tokensave_edit', { transport: true });
  assert.equal(response.error.message, 'ECONNRESET');
  assert.equal(c.calls().filter(x => x.name === 'tokensave_edit').length, 1);
});

test('fixed workload preserves outcomes while reducing emitted text and duplicate backend errors', async t => {
  const measured = [];
  for (const optimized of [false, true]) {
    const c = client(t, false, optimized ? {} : { outputEnabled: false, errorsEnabled: false }); let emittedBytes = 0; let successes = 0; let errors = 0;
    for (const [name, args] of [['tokensave_read', { file: 'a' }], ['tokensave_read', { file: 'a' }],
      ['large', {}], ['large', {}], ...Array.from({ length: 3 }, () => ['tokensave_search', { failure: 'invalid argument' }])]) {
      const result = await c.call(name, args);
      emittedBytes += Buffer.byteLength(JSON.stringify(result));
      if (result.error) errors++; else successes++;
      if (name === 'large') {
        const full = result.result._meta?.harnessFullResult ? JSON.parse(fs.readFileSync(result.result._meta.harnessFullResult)) : result.result;
        assert.equal(full.content[0].text, 'я'.repeat(20000));
      }
    }
    measured.push({ optimized, emittedBytes, successes, errors, backendCalls: c.calls().length,
      backendErrors: c.calls().filter(x => x.arguments?.failure).length });
  }
  assert.equal(measured[0].successes, measured[1].successes); assert.equal(measured[0].errors, measured[1].errors);
  assert.ok(measured[1].emittedBytes < measured[0].emittedBytes / 2);
  assert.equal(measured[1].backendCalls, measured[0].backendCalls - 1);
  console.log(`context_benchmark=${JSON.stringify(measured)}`);
});

test('ordinary sessions bound text and retrieve exact artifacts or UTF-8 ranges through MCP', async t => {
  const c = client(t, false);
  const { result } = await c.call('large');
  assert.ok(Buffer.byteLength(result.content.map(b => b.text).join('')) <= 13000);
  const file = result._meta.harnessFullResult;
  assert.match(result.content.at(-1).text, /harness_read_result/);
  const range = (await c.call('harness_read_result', { path: file, offset: 2, bytes: 9 })).result;
  assert.equal(range.content[0].text, 'я'.repeat(4));
  assert.deepEqual(range.structuredContent, { text: 'я'.repeat(4), offset: 2, nextOffset: 10, totalBytes: 40000 });
  const snapped = (await c.call('harness_read_result', { path: file, offset: 1, bytes: 9 })).result;
  assert.deepEqual(snapped.structuredContent, { text: 'я'.repeat(4), offset: 2, nextOffset: 10, totalBytes: 40000 });
  const full = (await c.call('harness_read_result', { path: file, full: true })).result;
  assert.equal(full.content[0].text, 'я'.repeat(20000));
  assert.equal(full._meta, undefined);
  assert.deepEqual(full.structuredContent, { harnessArtifact: true, full: true, path: file, text: 'я'.repeat(20000) });
  assert.equal(c.calls().length, 1);
  assert.equal((await c.call('harness_read_result', { path: file, offset: 40001 })).error.code, -32602);
  assert.equal((await c.call('harness_read_result', { path: c.generation })).error.code, -32602);
});

test('artifact reads return complete results for MCP 2026-07-28', async t => {
  const c = client(t, false);
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const proxyArtifact = (await c.call('large')).result._meta.harnessFullResult;
  const text = 'я'.repeat(4000);
  const event = { status: 'completed', tool: 'execute', result: { content: [{ type: 'text', text }] } };
  assert.equal(boundToolResult(event, { dir: path.dirname(proxyArtifact) }), true);
  const executeArtifact = event.result._meta.harnessFullResult;

  const [{ result: range }, { result: full }] = await Promise.all([
    c.call('harness_read_result', { path: proxyArtifact, offset: 2, bytes: 8 }, meta),
    c.call('harness_read_result', { path: executeArtifact, full: true }, meta),
  ]);

  assert.deepEqual([range.resultType, full.resultType], ['complete', 'complete']);
  assert.deepEqual(range.structuredContent, { text: 'я'.repeat(4), offset: 2, nextOffset: 10, totalBytes: 40000 });
  assert.deepEqual(full.structuredContent, { harnessArtifact: true, full: true, path: executeArtifact, text });
});

test('a full proxy artifact within the ceiling passes the output bound', async t => {
  const c = client(t, false);
  const source = path.join(c.dir, 'source');
  fs.writeFileSync(source, 'я'.repeat(10000));
  const initial = (await c.call('tokensave_read', { file: source })).result;
  const full = (await c.call('harness_read_result', { path: initial._meta.harnessFullResult, full: true })).result;
  const event = { status: 'completed', tool: 'execute', result: { content: [{ type: 'text', text: JSON.stringify(full.structuredContent) }] } };
  assert.equal(boundToolResult(event, { dir: path.dirname(initial._meta.harnessFullResult) }), false);
  assert.equal(JSON.parse(event.result.content[0].text).text, full.content[0].text);
  assert.ok(Buffer.byteLength(full.content[0].text) > 6 * 1024);
});

test('a full proxy artifact over the ceiling keeps the original file for ranged reads', async t => {
  const c = client(t, false);
  const original = (await c.call('large')).result._meta.harnessFullResult;
  const dir = path.dirname(original);
  const files = fs.readdirSync(dir).sort();

  for (let attempt = 0; attempt < 2; attempt++) {
    const full = (await c.call('harness_read_result', { path: original, full: true })).result;
    const event = { status: 'completed', tool: 'execute', result: { content: [{ type: 'text', text: JSON.stringify(full.structuredContent) }] } };
    assert.equal(boundToolResult(event, { dir }), true);
    assert.equal(event.result._meta.harnessFullResult, original);
    assert.equal(event.result._meta.originalTextBytes, 40000);
    const text = event.result.content.map(block => block.text).join('');
    assert.ok(Buffer.byteLength(text) <= 6 * 1024);
    assert.match(text, /harness_read_artifact\(path, offset, bytes\)/);
    assert.doesNotMatch(text, /or full=true/);
  }

  assert.deepEqual(fs.readdirSync(dir).sort(), files);
  const range = (await c.call('harness_read_result', { path: original, offset: 2, bytes: 8 })).result;
  assert.deepEqual(range.structuredContent, { text: 'я'.repeat(4), offset: 2, nextOffset: 10, totalBytes: 40000 });
});

test('artifact write failure returns successful unabridged backend output', async t => {
  const c = client(t, false);
  fs.writeFileSync(path.join(c.dir, 'harness'), 'blocked');
  const { result } = await c.call('large');
  assert.equal(result.content[0].text, 'я'.repeat(20000));
  assert.equal(result._meta, undefined);
  assert.match((await c.call('tokensave_read', { file: 'a' })).result.content[0].text, /useful/);
});

test('unknown lifecycle never injects digests and explicit digest and force survive', async t => {
  const c = client(t, false);
  await c.call('tokensave_read', { file: 'a' }); await c.call('tokensave_read', { file: 'a' });
  assert.equal(c.calls()[1].arguments.if_digest, undefined);
  await c.call('tokensave_read', { file: 'a', if_digest: 'a'.repeat(64) });
  assert.equal(c.calls()[2].arguments.if_digest, 'a'.repeat(64));
  const managed = client(t);
  await managed.call('tokensave_read', { file: 'a' });
  await managed.call('tokensave_read', { file: 'a', force: true });
  assert.equal(managed.calls().at(-1).arguments.if_digest, undefined);
  fs.writeFileSync(managed.generation, '{invalid');
  await managed.call('tokensave_read', { file: 'a' });
  assert.equal(managed.calls().at(-1).arguments.if_digest, undefined);
  fs.writeFileSync(managed.generation, JSON.stringify({ v: 1, task: 'new-session', generation: 1, model: 'new-model' }));
  await managed.call('tokensave_read', { file: 'a' });
  assert.equal(managed.calls().at(-1).arguments.if_digest, undefined);
  fs.unlinkSync(managed.generation);
  assert.ok((await managed.call('large')).result.content[0].text.length > 0);
});

test('circuit normalizes arguments and allows a successful probe after expiry without lifecycle', async t => {
  const c = client(t, false);
  const failure = { failure: 'invalid argument', recover: true };
  await c.call('tokensave_search', failure); await c.call('tokensave_search', failure);
  const suppressed = await c.call('tokensave_search', { recover: true, failure: 'invalid argument' });
  assert.equal(c.calls().length, 2);
  assert.match(suppressed.error.message, /suppressed temporarily/);
  fs.writeFileSync(c.clock, '130001');
  const recovered = await c.call('tokensave_search', failure);
  assert.equal(recovered.error, undefined);
  await c.call('tokensave_search', failure);
  assert.equal(c.calls().length, 4);
});

test('unknown failures never open the circuit, writes and unknown tools never retry', async t => {
  const c = client(t, false);
  for (let i = 0; i < 3; i++) await c.call('tokensave_search', { failure: 'unclassified backend failure' });
  assert.equal(c.calls().length, 3);
  await c.call('tokensave_edit', { transport: true });
  await c.call('unknown', { transport: true });
  assert.equal(c.calls().length, 5);
});

test('changed file content is validated by the backend even when a held digest is injected', async t => {
  const c = client(t);
  const file = path.join(c.dir, 'source'); fs.writeFileSync(file, 'first content');
  await c.call('tokensave_read', { file });
  fs.writeFileSync(file, 'updated content');
  assert.match((await c.call('tokensave_read', { file })).result.content[0].text, /updated content/);
  assert.ok(c.calls()[1].arguments.if_digest);
  assert.equal((await c.call('tokensave_read', { file })).result.content[0].text, 'unchanged: true');
  assert.notEqual(c.calls()[1].arguments.if_digest, c.calls()[2].arguments.if_digest);
});

test('index replacement and project switches discard the held digest', async t => {
  const c = client(t);
  const project = path.join(c.dir, 'project');
  const index = path.join(project, '.tokensave', 'tokensave.db');
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.writeFileSync(index, 'initial index');
  const args = { file: 'a', graph_root: project };

  await c.call('tokensave_read', args);
  assert.equal((await c.call('tokensave_read', args)).result.content[0].text, 'unchanged: true');
  fs.writeFileSync(`${index}.new`, 'replacement index');
  fs.renameSync(`${index}.new`, index);

  assert.match((await c.call('tokensave_read', args)).result.content[0].text, /useful content/);
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);
  await c.call('tokensave_read', { ...args, graph_root: c.dir });
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);

  const nested = { ...args, graph_root: path.join(project, 'nested') };
  await c.call('tokensave_read', nested);
  assert.equal((await c.call('tokensave_read', nested)).result.content[0].text, 'unchanged: true');
  const nestedIndex = path.join(nested.graph_root, '.tokensave', 'tokensave.db');
  fs.mkdirSync(path.dirname(nestedIndex), { recursive: true });
  fs.writeFileSync(nestedIndex, 'closer index');
  assert.match((await c.call('tokensave_read', nested)).result.content[0].text, /useful content/);
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);

  const indexDir = path.dirname(index);
  const branchDatabase = 'branches/topic.db';
  const branchIndex = path.join(indexDir, branchDatabase);
  fs.mkdirSync(path.dirname(branchIndex));
  fs.writeFileSync(path.join(indexDir, 'branch-meta.json'), JSON.stringify({
    branches: { topic: { db_file: branchDatabase } }
  }));
  fs.writeFileSync(branchIndex, 'topic index');
  const branch = { ...args, graph_branch: 'topic' };
  await c.call('tokensave_read', branch);
  assert.equal((await c.call('tokensave_read', branch)).result.content[0].text, 'unchanged: true');
  fs.writeFileSync(branchIndex, 'updated topic index');
  assert.match((await c.call('tokensave_read', branch)).result.content[0].text, /useful content/);
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);
});

test('branch switches change digest keys without spawning git', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const bin = path.join(repo, 'bin'); fs.mkdirSync(bin);
  const marker = path.join(repo, 'git-spawned');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n: > ${marker}\nexit 1\n`);
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const c = client(t, true, {}, { PATH: bin });
  fs.mkdirSync(path.join(repo, '.git'));
  const head = path.join(repo, '.git', 'HEAD');
  fs.writeFileSync(head, 'ref: refs/heads/main\n');
  const args = { file: 'a', graph_root: repo };
  await c.call('tokensave_read', args);
  await c.call('tokensave_read', args);
  assert.equal(c.calls()[1].arguments.if_digest, 'a'.repeat(64));
  assert.equal(fs.existsSync(marker), false, 'readKey must not spawn git');
  fs.writeFileSync(head, 'ref: refs/heads/other\n');
  await c.call('tokensave_read', args);
  assert.equal(c.calls()[2].arguments.if_digest, undefined, 'branch switch invalidates the held digest key');
});

test('detached HEAD uses the commit sha as the digest key identity', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const c = client(t);
  fs.mkdirSync(path.join(repo, '.git'));
  const head = path.join(repo, '.git', 'HEAD');
  fs.writeFileSync(head, `${'0'.repeat(40)}\n`);
  const args = { file: 'a', graph_root: repo };
  await c.call('tokensave_read', args);
  await c.call('tokensave_read', args);
  assert.equal(c.calls()[1].arguments.if_digest, 'a'.repeat(64));
  fs.writeFileSync(head, `${'1'.repeat(40)}\n`);
  await c.call('tokensave_read', args);
  assert.equal(c.calls()[2].arguments.if_digest, undefined);
});

test('branch switches invalidate digest keys from a nested project directory', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const nested = path.join(repo, 'packages', 'app');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'));
  const head = path.join(repo, '.git', 'HEAD');
  fs.writeFileSync(head, 'ref: refs/heads/main\n');
  const c = client(t);
  const args = { file: 'a', graph_root: nested };
  await c.call('tokensave_read', args);
  await c.call('tokensave_read', args);
  assert.equal(c.calls()[1].arguments.if_digest, 'a'.repeat(64));
  fs.writeFileSync(head, 'ref: refs/heads/other\n');
  await c.call('tokensave_read', args);
  assert.equal(c.calls()[2].arguments.if_digest, undefined);
});

test('a worktree .git pointer resolves HEAD for digest keys', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-worktree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c = client(t);
  const gitdir = path.join(root, 'repo', '.git', 'worktrees', 'work');
  fs.mkdirSync(gitdir, { recursive: true });
  const work = path.join(root, 'work'); fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, '.git'), `gitdir: ${gitdir}\n`);
  const head = path.join(gitdir, 'HEAD');
  fs.writeFileSync(head, 'ref: refs/heads/main\n');
  const args = { file: 'a', graph_root: work };
  await c.call('tokensave_read', args);
  await c.call('tokensave_read', args);
  assert.equal(c.calls()[1].arguments.if_digest, 'a'.repeat(64));
  fs.writeFileSync(head, 'ref: refs/heads/other\n');
  await c.call('tokensave_read', args);
  assert.equal(c.calls()[2].arguments.if_digest, undefined);
});

test('an observed index creation clears the missing-index circuit immediately', async t => {
  const c = client(t, false);
  const args = { graph_root: c.dir, failure: 'missing index', recover: true };
  await c.call('tokensave_search', args); await c.call('tokensave_search', args);
  assert.match((await c.call('tokensave_search', args)).error.message, /suppressed/);
  fs.mkdirSync(path.join(c.dir, '.tokensave'));
  fs.writeFileSync(path.join(c.dir, '.tokensave/tokensave.db'), 'fixture');
  assert.equal((await c.call('tokensave_search', args)).error, undefined);
  assert.equal(c.calls().length, 3);
});

test('compaction while an automatic digest request is in flight fetches the complete text again', async t => {
  const c = client(t);
  const args = { file: 'a', invalidateGeneration: true };
  await c.call('tokensave_read', args);
  const response = await c.call('tokensave_read', args);
  assert.match(response.result.content[0].text, /useful content/);
  assert.equal(c.calls().length, 3);
  assert.equal(c.calls()[1].arguments.if_digest, 'a'.repeat(64));
  assert.equal(c.calls()[2].arguments.if_digest, undefined);
});

test('RAG circuit observes the explicit project database rather than the proxy working directory', async t => {
  const c = client(t, false);
  const args = { project: c.dir, failure: 'индекс для проекта не построен', recover: true };
  await c.call('rag_search', args); await c.call('rag_search', args);
  assert.match((await c.call('rag_search', args)).error.message, /suppressed/);
  fs.mkdirSync(path.join(c.dir, '.ragsave'));
  fs.writeFileSync(path.join(c.dir, '.ragsave/rag.db'), 'fixture');
  assert.equal((await c.call('rag_search', args)).error, undefined);
  assert.equal(c.calls().length, 3);
});

async function freshProject(t, kind, { git = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-project-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (git) {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: root });
    fs.writeFileSync(path.join(root, 'source.txt'), 'first content');
    execFileSync('git', ['add', 'source.txt'], { cwd: root });
    execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'init'], { cwd: root });
  } else {
    fs.writeFileSync(path.join(root, 'source.txt'), 'first content');
  }
  const marker = kind === 'ragsave' ? '.ragsave' : '.tokensave';
  const db = kind === 'ragsave' ? '.ragsave/rag.db' : '.tokensave/tokensave.db';
  fs.mkdirSync(path.join(root, marker), { recursive: true });
  fs.writeFileSync(path.join(root, db), 'db-1');
  return root;
}

async function syncSnapshot(root, kind, overrides = {}) {
  const marker = kind === 'ragsave' ? '.ragsave' : '.tokensave';
  const source = await sourceVersion(root);
  const state = {
    status: 'ok',
    started: 1000,
    finished: 2000,
    generation: '1',
    head: '',
    branch: '',
    source,
    database: databaseVersion(root, kind),
    ...overrides
  };
  fs.writeFileSync(path.join(root, marker, '.harness-sync.json'), JSON.stringify(state));
  return state;
}

test('a sync record without a database version cannot establish freshness', async t => {
  for (const kind of ['tokensave', 'ragsave']) {
    const root = await freshProject(t, kind);
    await syncSnapshot(root, kind, { database: undefined });
    assert.equal(syncState(root, kind).status, 'unknown');
  }
});

function hasFreshnessNote(response) {
  return (response.result?.content ?? []).some(block => /Harness:.*freshness|Harness:.*index/.test(block.text ?? ''))
    || /Harness:/.test(response.error?.message ?? '');
}

test('a freshness warning leaves the JSON response intact', async () => {
  const { appendNote } = await import('../bin/index-freshness.mjs');
  const message = { result: { content: [{ type: 'text', text: '{"count":2}' }] } };
  appendNote(message, 'Harness: index freshness is unconfirmed');
  assert.deepEqual(JSON.parse(message.result.content[0].text), { count: 2 });
  assert.match(message.result.content[1].text, /Harness:/);
});

test('a source change bypasses the held digest until a successful sync refreshes it', async t => {
  const c = client(t);
  const project = await freshProject(t, 'tokensave');
  await syncSnapshot(project, 'tokensave');
  const file = path.join(project, 'source.txt');
  const args = { file, graph_root: project };
  const first = await c.call('tokensave_read', args);
  assert.match(first.result.content[0].text, /first content/);
  const cached = await c.call('tokensave_read', args);
  assert.equal(cached.result.content[0].text, 'unchanged: true');
  assert.ok(c.calls()[1].arguments.if_digest);

  fs.writeFileSync(file, 'second updated content');
  const changed = await c.call('tokensave_read', args);
  assert.match(changed.result.content[0].text, /second updated content/);
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);
  assert.equal(hasFreshnessNote(changed), true);
  const repeated = await c.call('tokensave_read', args);
  assert.match(repeated.result.content[0].text, /second updated content/);
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);
  assert.equal(hasFreshnessNote(repeated), false, 'the same stale state is not announced twice');

  fs.writeFileSync(path.join(project, '.tokensave/tokensave.db-wal'), 'wal');
  await syncSnapshot(project, 'tokensave', { generation: '2', started: 3000, finished: 4000 });
  const refreshed = await c.call('tokensave_read', args);
  assert.match(refreshed.result.content[0].text, /second updated content/);
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);
  assert.equal(hasFreshnessNote(refreshed), false);
  const cachedAgain = await c.call('tokensave_read', args);
  assert.equal(cachedAgain.result.content[0].text, 'unchanged: true');
  assert.ok(c.calls().at(-1).arguments.if_digest);
  fs.appendFileSync(path.join(project, '.tokensave/tokensave.db-wal'), 'later write');
  const invalidated = await c.call('tokensave_read', args);
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);
  assert.equal(hasFreshnessNote(invalidated), true);
});

test('running, failed and changed-source states bypass both search circuits', async t => {
  for (const [kind, tool, argsFor] of [
    ['tokensave', 'tokensave_search', root => ({ graph_root: root })],
    ['ragsave', 'rag_search', root => ({ project: root })]
  ]) {
    const c = client(t, false);
    const project = await freshProject(t, kind);
    await syncSnapshot(project, kind);
    const args = { ...argsFor(project), failure: 'invalid argument' };
    await c.call(tool, args);
    await c.call(tool, args);
    const suppressed = await c.call(tool, args);
    assert.match(suppressed.error.message, /suppressed/);
    assert.equal(c.calls().length, 2);

    await syncSnapshot(project, kind, { status: 'running', generation: '2', started: 3000, finished: 0 });
    const active = await c.call(tool, args);
    assert.equal(c.calls().length, 3, `${tool} bypasses circuit while sync is running`);
    assert.doesNotMatch(active.error.message, /suppressed/);
    assert.equal(hasFreshnessNote(active), true);
    await syncSnapshot(project, kind, { status: 'running', generation: '2b', started: 3500, finished: 0 });
    const activeAgain = await c.call(tool, args);
    assert.equal(c.calls().length, 4);
    assert.equal(hasFreshnessNote(activeAgain), false);

    await syncSnapshot(project, kind, { status: 'failed', generation: '3', started: 5000, finished: 6000 });
    const failed = await c.call(tool, args);
    assert.equal(c.calls().length, 5);
    assert.doesNotMatch(failed.error.message, /suppressed/);
    assert.equal(hasFreshnessNote(failed), true);

    fs.writeFileSync(path.join(project, 'source.txt'), 'changed source before retry');
    await syncSnapshot(project, kind, { status: 'ok', generation: '4', started: 7000, finished: 8000 });
    await c.call(tool, args);
    await c.call(tool, args);
    const suppressedAgain = await c.call(tool, args);
    assert.equal(c.calls().length, 7, `${tool} circuit works after successful sync`);
    assert.match(suppressedAgain.error.message, /suppressed/);
  }
});

test('branch switches and nested roots invalidate digest confirmation', async t => {
  const c = client(t);
  const repo = await freshProject(t, 'tokensave', { git: true });
  const nested = path.join(repo, 'packages', 'app');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'index.js'), 'export const value = 1');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  await syncSnapshot(repo, 'tokensave', {
    head,
    branch: 'refs/heads/main',
    source: await sourceVersion(repo)
  });
  const file = path.join(repo, 'source.txt');
  const args = { file, graph_root: nested };
  await c.call('tokensave_read', args);
  assert.equal((await c.call('tokensave_read', args)).result.content[0].text, 'unchanged: true');
  assert.ok(c.calls()[1].arguments.if_digest);

  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/other'], { cwd: repo });
  const switched = await c.call('tokensave_read', args);
  assert.match(switched.result.content[0].text, /first content/);
  assert.equal(c.calls().at(-1).arguments.if_digest, undefined);
  assert.equal(hasFreshnessNote(switched), true);

  await syncSnapshot(repo, 'tokensave', {
    generation: '2',
    started: 3000,
    finished: 4000,
    head,
    branch: 'refs/heads/other',
    source: await sourceVersion(repo)
  });
  assert.match((await c.call('tokensave_read', args)).result.content[0].text, /first content/);
  assert.equal((await c.call('tokensave_read', args)).result.content[0].text, 'unchanged: true');
  assert.ok(c.calls().at(-1).arguments.if_digest);
});

test('parallel first reads after an edit share one stale verdict and one note', async t => {
  const c = client(t);
  const project = await freshProject(t, 'tokensave');
  await syncSnapshot(project, 'tokensave');
  const args = { file: path.join(project, 'source.txt'), graph_root: project };
  await c.call('tokensave_read', args);
  await c.call('tokensave_read', args);
  fs.writeFileSync(args.file, 'parallel updated content');
  const [left, right] = await Promise.all([
    c.call('tokensave_read', args),
    c.call('tokensave_read', args)
  ]);
  for (const response of [left, right]) {
    assert.match(response.result.content[0].text, /parallel updated content/);
  }
  assert.equal(c.calls().slice(2).filter(call => call.arguments.if_digest).length, 0);
  assert.equal([left, right].filter(hasFreshnessNote).length, 1);
});
