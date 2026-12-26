import './env-isolate.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { boundTextResult, contextOutputDir } from '../bin/context-state.mjs';
import { databaseVersion, sourceVersion } from '../bin/sync-state.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const proxy = path.resolve(here, '../bin/mcp-proxy.mjs');
const backend = path.join(here, 'fixtures/fake-mcp.mjs');
const initialize = { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: '1' } };

function client(t, { lazy = false, playwright = false, restartOnLegacyFallback = false, extension = false, token = true, protocol, policy = {}, stubborn = false, descendant = false, breakOnce = false, name, resources = false, onRequest, onNotification, handshakeDelayMs = 0, recordCalls = false, recordInitialize = false, clock = false, environment = {}, backendScript } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-proxy-'));
  const starts = path.join(dir, 'starts');
  const calls = recordCalls ? path.join(dir, 'calls') : undefined;
  const handshake = recordInitialize ? path.join(dir, 'initialize.json') : undefined;  const catalog = path.join(dir, 'catalog.json');
  const policyFile = path.join(dir, 'policy.json');
  const clockFile = clock ? path.join(dir, 'clock') : undefined;
  if (clockFile) fs.writeFileSync(clockFile, '1000000000000');
  fs.writeFileSync(policyFile, JSON.stringify(policy));
  const tools = playwright
    ? JSON.parse(fs.readFileSync(path.resolve(here, '../../mcp/playwright-tools.json'), 'utf8')).tools.filter(tool => ['browser_navigate', 'browser_tabs', 'browser_click', 'browser_take_screenshot', 'browser_evaluate', 'browser_run_code_unsafe'].includes(tool.name))
    : [{ name: 'read', description: 'Cached description', inputSchema: { type: 'object' } }];
  const backendArgs = extension ? [backendScript ?? backend, '--extension'] : [backendScript ?? backend];
  fs.writeFileSync(catalog, JSON.stringify({ command: process.execPath, args: backendArgs, initialize, tools }));
  const p = spawn(process.execPath, [...(clockFile ? ['--import', path.join(here, 'fixtures/proxy-clock.mjs')] : []), proxy, ...(lazy ? ['--catalog', catalog, ...(playwright ? ['--playwright-compat'] : [])] : ['--compact']), ...(restartOnLegacyFallback ? ['--restart-on-legacy-fallback'] : []), '--', process.execPath, ...backendArgs], {
    env: { ...process.env, HARNESS_ENV_FILE: path.join(dir, 'harness.env'), PLAYWRIGHT_MCP_EXTENSION_TOKEN: token ? 'test-token' : '', HARNESS_MCP_POLICY_FILE: policyFile, FAKE_MCP_STARTS: starts, FAKE_MCP_STUBBORN: stubborn ? '1' : '', FAKE_MCP_DESCENDANT: descendant ? '1' : '', FAKE_MCP_BREAK_ONCE: breakOnce ? '1' : '', FAKE_MCP_NAME: name ?? '', FAKE_MCP_RESOURCES: resources ? '1' : '', FAKE_MCP_HANDSHAKE_DELAY_MS: String(handshakeDelayMs), ...(calls ? { FAKE_MCP_CALLS: calls } : {}), ...(handshake ? { FAKE_MCP_INITIALIZE: handshake } : {}), ...(protocol ? { FAKE_MCP_PROTOCOL: protocol } : {}), ...(clockFile ? { PROXY_CLOCK: clockFile } : {}), ...environment }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  const notifications = [];
  const messages = [];
  let nextId = 0;
  let stderr = '';
  p.stderr.on('data', (data) => { stderr += data; });
  createInterface({ input: p.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method) {
      notifications.push(message);
      if (Object.hasOwn(message, 'id') && onRequest) send({ id: message.id, ...onRequest(message) });
      else onNotification?.(message);
      return;
    }
    messages.push(message);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const exited = new Promise((resolve) => p.on('close', resolve));
  t.after(async () => {
    p.stdin.end();
    const timer = setTimeout(() => p.kill('SIGKILL'), 2000);
    await exited;
    clearTimeout(timer);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function send(message) {
    p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }
  function rpc(method, params = {}, requestId) {
    const id = requestId ?? ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`No response to ${method}: ${stderr}`)); }, 3000);
      pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
      send({ id, method, params });
    });
  }
  return { rpc, send, starts, calls, handshake, clock: clockFile, notifications, messages, exited, p };
}

test('managed Playwright tabs expose stable routing and list an unused workspace without starting Chrome', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true });
  await c.rpc('initialize', initialize);
  const list = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list', tabId: 'ses_test:main' } });
  assert.ifError(list.error);
  assert.equal(fs.existsSync(c.starts), false);
  const { result } = await c.rpc('tools/list');
  for (const tool of result.tools.filter(tool => tool.name.startsWith('browser_'))) {
    assert.equal(tool.inputSchema.properties.tabId.type, 'string');
    assert.ok(tool.inputSchema.required.includes('tabId'));
  }
  for (const args of [{ tabId: 'main' }, { tabId: 'ses_test:main', index: 0 }, { tabId: 'ses_test:main', action: 'new', url: 'file:///tmp/example' }]) {
    const invalid = await c.rpc('tools/call', { name: 'browser_tabs', arguments: args });
    assert.equal(invalid.error.code, -32602);
  }
  assert.equal(fs.existsSync(c.starts), false);
});

test('legacy fallback starts a fresh backend after stdio discovery times out', { timeout: 5000 }, async (t) => {
  const discovery = Promise.withResolvers();
  const c = client(t, {
    restartOnLegacyFallback: true,
    recordInitialize: true,
    environment: { FAKE_MCP_DUAL_ERA: 'hold' },
    onRequest: () => ({ result: {} }),
    onNotification: discovery.resolve,
  });
  const id = 'probe';
  c.send({ id, method: 'server/discover' });
  assert.deepEqual(await discovery.promise, { jsonrpc: '2.0', method: 'test/discovery_received', params: {} });

  const response = await c.rpc('initialize', initialize, id);

  assert.ifError(response.error);
  assert.equal(response.result.protocolVersion, initialize.protocolVersion);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.handshake, 'utf8')), initialize);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
  assert.equal((await c.rpc('tools/call', { name: 'read' })).result.content[0].text, 'file content once');
  assert.deepEqual(c.messages.filter(message => message.id === id), [response]);
});

test('queued discovery is not written to the replacement backend when initialize reuses its id', async (t) => {
  const c = client(t, { restartOnLegacyFallback: true, environment: { FAKE_MCP_DUAL_ERA: '1' } });
  const id = 'probe';
  c.p.stdin.cork();
  c.send({ id, method: 'server/discover' });
  const initialization = c.rpc('initialize', initialize, id);
  c.p.stdin.uncork();

  const response = await initialization;
  assert.ifError(response.error);
  assert.equal(response.result.protocolVersion, initialize.protocolVersion);
  assert.deepEqual(c.messages, [response]);
});

test('legacy fallback still restarts when the discovery response has already arrived', async (t) => {
  const c = client(t, { restartOnLegacyFallback: true, environment: { FAKE_MCP_DUAL_ERA: '1' } });
  const id = 'probe';
  assert.deepEqual((await c.rpc('server/discover', {}, id)).result, { modern: true });

  assert.ifError((await c.rpc('initialize', initialize, id)).error);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
});

test('modern discovery and tool calls stay on the original backend', async (t) => {
  const c = client(t, { restartOnLegacyFallback: true, recordCalls: true, environment: { FAKE_MCP_DUAL_ERA: '1' } });
  assert.deepEqual((await c.rpc('server/discover')).result, { modern: true });
  assert.equal((await c.rpc('tools/call', { name: 'read' })).result.content[0].text, 'file content once');

  assert.equal((await c.rpc('initialize', initialize)).error?.code, -32601);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
  assert.equal(fs.readFileSync(c.calls, 'utf8'), '2:read\n');
});

test('direct legacy initialize and servers without the fallback option keep the original backend', async (t) => {
  const direct = client(t, { restartOnLegacyFallback: true, environment: { FAKE_MCP_DUAL_ERA: '1' } });
  const unconfigured = client(t, { environment: { FAKE_MCP_DUAL_ERA: '1' } });

  assert.ifError((await direct.rpc('initialize', initialize)).error);
  assert.deepEqual((await unconfigured.rpc('server/discover')).result, { modern: true });
  assert.equal((await unconfigured.rpc('initialize', initialize)).error?.code, -32601);
  assert.equal(fs.readFileSync(direct.starts, 'utf8'), 'start\n');
  assert.equal(fs.readFileSync(unconfigured.starts, 'utf8'), 'start\n');
});

test('catalog discovery and ping do not launch the lazy backend; concurrent calls launch it once', async (t) => {
  const c = client(t, { lazy: true });
  assert.deepEqual((await c.rpc('initialize', initialize)).result, initialize);
  assert.equal((await c.rpc('tools/list')).result.tools[0].description, 'Cached description');
  assert.deepEqual((await c.rpc('ping')).result, {});
  assert.equal(fs.existsSync(c.starts), false);
  const results = await Promise.all([c.rpc('tools/call', { name: 'read' }), c.rpc('tools/call', { name: 'read' })]);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
  for (const response of results) assert.equal(response.result.content[0].text, 'file content once');
});

test('catalog server/discover is answered locally without launching Chrome or the backend', async (t) => {
  const c = client(t, { lazy: true, playwright: true, extension: true });
  const probe = await c.rpc('server/discover');
  assert.equal(probe.error.code, -32601);
  assert.match(probe.error.message, /initialize|legacy/i);
  assert.equal(probe.result, undefined);
  assert.equal(fs.existsSync(c.starts), false);

  assert.deepEqual((await c.rpc('initialize', initialize)).result, initialize);
  assert.ok((await c.rpc('tools/list')).result.tools.some(tool => tool.name === 'browser_tabs'));
  assert.deepEqual((await c.rpc('ping')).result, {});
  assert.equal(fs.existsSync(c.starts), false);
});

test('Playwright diagnostics record bounded phases without payload, URLs or tokens', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-trace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const trace = path.join(dir, 'trace.jsonl');
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    token: true,
    environment: { HARNESS_MCP_TRACE_FILE: trace },
  });
  assert.equal((await c.rpc('initialize', initialize)).error, undefined);
  assert.equal((await c.rpc('server/discover')).error.code, -32601);
  await c.rpc('tools/list');
  await c.rpc('tools/call', {
    name: 'browser_tabs',
    arguments: { action: 'new', url: 'http://127.0.0.1:5173/secret-url?token=secret-query' },
  });
  await c.rpc('tools/call', { name: 'browser_evaluate', arguments: { expression: 'secret-expression()' } });

  const raw = fs.readFileSync(trace, 'utf8');
  assert.doesNotMatch(raw, /secret-url|secret-query|secret-expression|test-token|http:\/\//);
  const events = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.every(event => Number.isFinite(event.time) && Number.isInteger(event.seq) && Number.isInteger(event.generation) && typeof event.event === 'string'));
  for (const category of ['discovery', 'extension', 'command']) {
    assert.ok(events.some(event => event.category === category), category);
  }
  assert.ok(events.some(event => event.method === 'server/discover' && event.outcome));
  assert.ok(events.some(event => ['launch', 'handshake', 'ready'].includes(event.event)));
  assert.ok(events.some(event => event.event === 'queued' && event.method === 'tools/call'));
  assert.ok(events.some(event => event.event === 'sent' && event.action === 'new'));
  assert.ok(events.some(event => event.event === 'reply'));
  assert.ok(events.some(event => event.event === 'outcome'));
});

test('two simultaneous first new-tab calls share one launch and keep separate targets', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  await c.rpc('initialize', initialize);

  const [first, second] = await Promise.all([
    c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/first' } }, 'first'),
    c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/second' } }, 'second'),
  ]);
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  assert.deepEqual(first.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/first' });
  assert.deepEqual(second.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/second' });
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_tabs',
    'browser_tabs',
  ]);
});

test('the MCP artifact reader preserves full content, UTF-8 ranges, and error replies', async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-artifact-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const c = client(t, { lazy: true, environment: { XDG_STATE_HOME: state } });
  const text = 'aя🌿'.repeat(100);
  const result = { content: [{ type: 'text', text }] };
  const bounded = boundTextResult(result, 400, contextOutputDir(state));
  const file = bounded._meta.harnessFullResult;
  const read = (args) => c.rpc('tools/call', { name: 'harness_read_result', arguments: { path: file, ...args } });

  const full = (await read({ full: true })).result;
  assert.deepEqual(full.content, result.content);
  assert.deepEqual(full.structuredContent, { harnessArtifact: true, full: true, path: file, text });
  const range = (await read({ offset: 2, bytes: 4 })).result;
  assert.deepEqual(range.content[0], { type: 'text', text: '🌿' });
  assert.match(range.content[1]?.text ?? '', /nextOffset=7\b/);
  assert.deepEqual(range.structuredContent, { offset: 3, nextOffset: 7, totalBytes: 700, text: '🌿' });
  const last = (await read({ offset: 696, bytes: 8 })).result;
  assert.deepEqual(last.structuredContent, { offset: 696, nextOffset: null, totalBytes: 700, text: '🌿' });
  assert.deepEqual(last.content[0], { type: 'text', text: '🌿' });
  assert.match(last.content[1].text, /end of artifact.*nextOffset=null/i);
  const end = (await read({ offset: 700 })).result;
  assert.deepEqual(end.structuredContent, { offset: 700, nextOffset: null, totalBytes: 700, text: '' });
  assert.match(end.content[0].text, /end of artifact.*nextOffset=null/i);
  assert.deepEqual((await read({ offset: end.structuredContent.nextOffset })).error, { code: -32602, message: 'Invalid artifact arguments' });
  assert.deepEqual((await read({ offset: 701 })).error, { code: -32602, message: 'offset must be within the artifact' });
  assert.deepEqual((await read({ offset: 2, bytes: 1 })).error, { code: -32602, message: 'bytes must fit at least one UTF-8 character' });
  assert.equal(fs.existsSync(c.starts), false);
});

test('a catalog tool call before initialize uses the pinned handshake instead of crashing', async (t) => {
  const c = client(t, { lazy: true });
  const response = await c.rpc('tools/call', { name: 'read' });
  assert.ok(response.result, JSON.stringify(response));
  assert.equal(response.result.content[0].text, 'file content once');
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
});

test('a call before initialize sends client handshake params instead of the server result', async (t) => {
  const c = client(t, { lazy: true, recordInitialize: true });
  await c.rpc('tools/call', { name: 'read' });
  const params = JSON.parse(fs.readFileSync(c.handshake, 'utf8'));
  assert.deepEqual(params.capabilities, {});
  assert.deepEqual(params.clientInfo, { name: 'harness-mcp-proxy', version: '1' });
  assert.equal(params.serverInfo, undefined);
  assert.equal(params.protocolVersion, initialize.protocolVersion);
});

for (const lazy of [false, true]) {
  test(`backend requests receive client results and errors (${lazy ? 'lazy' : 'compact'})`, async t => {
    const roots = { roots: [{ uri: 'file:///workspace', name: 'workspace' }] };
    const error = { code: -32601, message: 'Roots unavailable' };
    let response = { result: roots };
    const c = client(t, { lazy, onRequest: request => {
      assert.equal(request.method, 'roots/list');
      return response;
    } });
    await c.rpc('initialize', initialize);

    const success = await c.rpc('tools/call', { name: 'request_roots' });
    assert.deepEqual(JSON.parse(success.result.content[0].text), roots);
    response = { error };
    const failure = await c.rpc('tools/call', { name: 'request_roots' });
    assert.deepEqual(JSON.parse(failure.result.content[0].text), error);
  });
}

test('Playwright starts on the first browser call, reuses attached tabs and accepts common browser call forms', async t => {
  const c = client(t, { lazy: true, playwright: true });
  await c.rpc('initialize', initialize);
  const listed = (await c.rpc('tools/list')).result.tools;
  const schema = name => listed.find(tool => tool.name === name).inputSchema;
  assert.ok(!schema('browser_tabs').required.includes('action'));
  assert.ok(schema('browser_tabs').properties.action.enum.includes('new'));
  assert.deepEqual(schema('browser_click').anyOf, [{ required: ['target'] }, { required: ['ref'] }]);
  assert.deepEqual(schema('browser_evaluate').anyOf, [{ required: ['function'] }, { required: ['expression'] }]);
  assert.ok(!schema('browser_take_screenshot').required.includes('scale'));

  assert.equal(fs.existsSync(c.starts), false);

  for (const [name, input, expected] of [
    ['browser_tabs', {}, { action: 'list' }],
    ['browser_tabs', { action: 'select', index: 1 }, { action: 'select', index: 1 }],
    ['browser_tabs', { action: 'new', url: 'http://localhost:5173/' }, { action: 'new', url: 'http://localhost:5173/' }],
    ['browser_click', { ref: 'e131', element: 'button' }, { target: 'e131', element: 'button' }],
    ['browser_take_screenshot', {}, { scale: 'css' }],
    ['browser_evaluate', { expression: '1 + 1' }, { function: '() => (1 + 1)' }],
  ]) {
    const response = await c.rpc('tools/call', { name, arguments: input });
    assert.deepEqual(response.result.structuredContent.arguments, expected);
    assert.equal(response.result.structuredContent.tokenPresent, true);
  }
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
});

test('Playwright forwards explicit navigation without assuming bootstrap ownership', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  await c.rpc('initialize', initialize);

  const navigated = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5173/start' } });
  assert.equal(navigated.error, undefined);
  assert.deepEqual(navigated.result.structuredContent.arguments, { url: 'http://127.0.0.1:5173/start' });

  const next = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5173/next' } });
  assert.deepEqual(next.result.structuredContent.arguments, { url: 'http://127.0.0.1:5173/next' });

  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_navigate',
    'browser_navigate',
  ]);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
});

test('new-tab with url stays a new tab instead of navigating an unconfirmed bootstrap tab', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  await c.rpc('initialize', initialize);

  const first = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/start' } });
  assert.equal(first.error, undefined);
  assert.deepEqual(first.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/start' });

  const second = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/next' } });
  assert.deepEqual(second.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/next' });

  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_tabs',
    'browser_tabs',
  ]);
});

test('a tab list does not create a content tab before the first navigation', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  await c.rpc('initialize', initialize);

  const listed = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } });
  assert.deepEqual(listed.result.structuredContent.arguments, { action: 'list' });

  const navigated = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/start' } });
  assert.deepEqual(navigated.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/start' });

  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_tabs',
    'browser_tabs',
  ]);
});

test('a rejected new-tab call does not affect the next explicit new tab', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  await c.rpc('initialize', initialize);

  const rejected = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: '' } });
  assert.equal(rejected.error.code, -32602);
  assert.equal(fs.existsSync(c.starts), false);

  const navigated = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/start' } });
  assert.deepEqual(navigated.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/start' });
  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), ['browser_tabs']);
});

test('a failed navigation does not alter explicit new-tab handling', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: { FAKE_MCP_JSON_ERROR: 'browser_navigate' },
  });
  await c.rpc('initialize', initialize);

  const failed = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5173/broken' } });
  assert.equal(failed.error.code, -32602);

  const navigated = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/start' } });
  assert.deepEqual(navigated.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/start' });

  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_navigate',
    'browser_tabs',
  ]);
});

test('a tool-level navigation error does not alter explicit new-tab handling', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: { FAKE_MCP_IS_ERROR: 'browser_navigate' },
  });
  await c.rpc('initialize', initialize);

  const failed = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5173/broken' } });
  assert.equal(failed.result.isError, true);

  const navigated = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/start' } });
  assert.deepEqual(navigated.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/start' });

  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_navigate',
    'browser_tabs',
  ]);
});

test('Playwright keeps an explicitly created or selected tab for the next navigation', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  await c.rpc('initialize', initialize);

  await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new' } });
  const afterNew = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5173/start' } });
  assert.deepEqual(afterNew.result.structuredContent.arguments, { url: 'http://127.0.0.1:5173/start' });

  await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'select', index: 1 } });
  const afterSelect = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5173/next' } });
  assert.deepEqual(afterSelect.result.structuredContent.arguments, { url: 'http://127.0.0.1:5173/next' });

  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_tabs',
    'browser_navigate',
    'browser_tabs',
    'browser_navigate',
  ]);
});

test('Playwright forwards an unknown target navigation unchanged', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  await c.rpc('initialize', initialize);

  for (const input of [{}, { url: '' }, { url: '   ' }, { url: 'about:blank' }]) {
    const response = await c.rpc('tools/call', { name: 'browser_navigate', arguments: input });
    assert.equal(response.error, undefined);
    assert.deepEqual(response.result.structuredContent.arguments, input);
  }

  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_navigate',
    'browser_navigate',
    'browser_navigate',
    'browser_navigate',
  ]);
});

test('a successful about:blank navigation still keeps explicit new-tab separate', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  await c.rpc('initialize', initialize);

  const blank = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'about:blank' } });
  assert.equal(blank.error, undefined);

  const navigated = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/start' } });
  assert.deepEqual(navigated.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/start' });
  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_navigate',
    'browser_tabs',
  ]);
});

test('new-tab with url stays new and is not replayed after a backend restart', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: { FAKE_MCP_HANG_NAMES: 'browser_evaluate' },
    policy: { browserRequestTimeoutMs: 200, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);

  const armed = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5173/start' } });
  assert.equal(armed.error, undefined);

  const timedOut = await c.rpc('tools/call', { name: 'browser_evaluate', arguments: { expression: 'location.href' } }, 'evaluate');
  assert.equal(timedOut.error.code, -32603);

  const navigated = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/start' } }, 'navigate');
  assert.equal(navigated.error, undefined);
  assert.deepEqual(navigated.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/start' });

  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_navigate',
    'browser_evaluate',
    'browser_tabs',
  ]);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
});

test('parallel Playwright sessions open their own target tabs', async t => {
  const first = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  const second = client(t, { lazy: true, playwright: true, extension: true, recordCalls: true });
  await Promise.all([first.rpc('initialize', initialize), second.rpc('initialize', initialize)]);

  const [navigatedFirst, navigatedSecond] = await Promise.all([
    first.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/first' } }),
    second.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/second' } }),
  ]);
  assert.deepEqual(navigatedFirst.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/first' });
  assert.deepEqual(navigatedSecond.result.structuredContent.arguments, { action: 'new', url: 'http://127.0.0.1:5173/second' });
  assert.deepEqual(fs.readFileSync(first.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), ['browser_tabs']);
  assert.deepEqual(fs.readFileSync(second.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), ['browser_tabs']);
});

test('browser_tabs rejects a url without action or with an incompatible explicit action', async t => {
  const c = client(t, { lazy: true, playwright: true });
  await c.rpc('initialize', initialize);
  for (const input of [
    { url: 'http://127.0.0.1:5173/start' },
    { action: 'list', url: 'http://127.0.0.1:5173/start' },
    { action: 'select', index: 1, url: 'http://127.0.0.1:5173/start' },
    { action: 'close', url: 'http://127.0.0.1:5173/start' },
  ]) {
    const response = await c.rpc('tools/call', { name: 'browser_tabs', arguments: input });
    assert.equal(response.error?.code, -32602, JSON.stringify(input));
    assert.match(response.error?.message ?? '', /action "new"/, JSON.stringify(input));
    assert.doesNotMatch(response.error?.message ?? '', /selected tab/, JSON.stringify(input));
    assert.match(response.error?.message ?? '', /provably owns/, JSON.stringify(input));
    assert.equal(response.result, undefined, JSON.stringify(input));
  }
  assert.equal(fs.existsSync(c.starts), false);
});

test('browser_tabs schema keeps the documented omitted-action default and states the list risk', async t => {
  const c = client(t, { lazy: true, playwright: true });
  await c.rpc('initialize', initialize);
  const listed = await c.rpc('tools/list');
  const tabs = listed.result.tools.find(tool => tool.name === 'browser_tabs');
  assert.equal(tabs.inputSchema.properties.action.default, 'list');
  assert.equal(tabs.inputSchema.required?.includes('action') ?? false, false);
  assert.match(tabs.inputSchema.properties.action.description, /Defaults to list when omitted/);
  assert.match(tabs.inputSchema.properties.action.description, /about:blank/);
  assert.match(tabs.inputSchema.properties.action.description, /health check/);
  const omitted = await c.rpc('tools/call', { name: 'browser_tabs', arguments: {} });
  assert.equal(omitted.error, undefined);
  assert.equal(omitted.result.structuredContent.arguments.action, 'list');
});

test('browser_tabs rejects empty, whitespace and non-string new urls before starting the backend', async t => {
  const c = client(t, { lazy: true, playwright: true });
  await c.rpc('initialize', initialize);
  for (const url of ['', '   ', null, 42, {}]) {
    const response = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url } });
    assert.equal(response.error?.code, -32602, JSON.stringify(url));
    assert.match(response.error?.message ?? '', /url/i, JSON.stringify(url));
    assert.equal(response.result, undefined, JSON.stringify(url));
  }
  assert.equal(fs.existsSync(c.starts), false);
});

test('browser_tabs url misuse is not dispatched to an already running backend', async t => {
  const c = client(t, { lazy: true, playwright: true, recordCalls: true });
  await c.rpc('initialize', initialize);
  assert.equal((await c.rpc('tools/call', { name: 'browser_tabs' })).error, undefined);
  const before = fs.readFileSync(c.calls, 'utf8');
  const response = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list', url: 'http://127.0.0.1:5173/' } });
  assert.equal(response.error?.code, -32602);
  assert.equal(fs.readFileSync(c.calls, 'utf8'), before);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
});

test('browser_tabs defaults to list and forwards explicit operations and known urls unchanged', async t => {
  const c = client(t, { lazy: true, playwright: true, recordCalls: true });
  await c.rpc('initialize', initialize);
  for (const [params, expected] of [
    [{ name: 'browser_tabs' }, { action: 'list' }],
    [{ name: 'browser_tabs', arguments: {} }, { action: 'list' }],
    [{ name: 'browser_tabs', arguments: { action: 'list' } }, { action: 'list' }],
    [{ name: 'browser_tabs', arguments: { action: 'select', index: 1 } }, { action: 'select', index: 1 }],
    [{ name: 'browser_tabs', arguments: { action: 'close', index: 2 } }, { action: 'close', index: 2 }],
    [{ name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/start?x=1#frag' } }, { action: 'new', url: 'http://127.0.0.1:5173/start?x=1#frag' }],
    [{ name: 'browser_tabs', arguments: { action: 'new', url: 'http://localhost:5173/' } }, { action: 'new', url: 'http://localhost:5173/' }],
    [{ name: 'browser_tabs', arguments: { action: 'new', url: 'about:blank' } }, { action: 'new', url: 'about:blank' }],
  ]) {
    const response = await c.rpc('tools/call', params);
    assert.deepEqual(response.result.structuredContent.arguments, expected);
    assert.deepEqual(response.result.content, [{ type: 'text', text: 'file content once' }]);
  }
  const records = fs.readFileSync(c.calls, 'utf8').trim().split('\n');
  assert.equal(records.length, 8);
  assert.ok(records.every(record => record.endsWith(':browser_tabs')));
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
});

test('browser_tabs new without url keeps the result and adds a hint to that reply only', async t => {
  const c = client(t, { lazy: true, playwright: true, environment: { FAKE_MCP_DELAY_ID: 'slow', FAKE_MCP_DELAY_MS: '120' } });
  await c.rpc('initialize', initialize);
  const slow = c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new' } }, 'slow');
  const fast = c.rpc('tools/call', { name: 'browser_tabs' }, 'fast');
  const fastResponse = await fast;
  assert.deepEqual(fastResponse.result.content, [{ type: 'text', text: 'file content once' }]);
  const response = await slow;
  assert.deepEqual(response.result.structuredContent.arguments, { action: 'new' });
  assert.equal(response.result.structuredContent.distinctMetadata, 42);
  assert.equal(response.result.structuredContent.tokenPresent, true);
  assert.equal(response.result.content[0].text, 'file content once');
  assert.equal(response.result.content.length, 2);
  assert.match(response.result.content[1].text, /browser_navigate/);
  assert.match(response.result.content[1].text, /url/i);
  assert.match(response.result.content[1].text, /Page URL|snapshot/);
  assert.equal(response.result.isError, false);
});

test('browser_tabs new without url does not mask backend errors', async t => {
  const rejected = client(t, { lazy: true, playwright: true, environment: { FAKE_MCP_JSON_ERROR: 'browser_tabs' } });
  await rejected.rpc('initialize', initialize);
  const jsonError = await rejected.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new' } });
  assert.deepEqual(jsonError.error, { code: -32602, message: 'backend rejected arguments' });
  assert.equal(jsonError.result, undefined);

  const failed = client(t, { lazy: true, playwright: true, environment: { FAKE_MCP_IS_ERROR: 'browser_tabs' } });
  await failed.rpc('initialize', initialize);
  const toolError = await failed.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new' } });
  assert.deepEqual(toolError.result, {
    content: [{ type: 'text', text: 'backend tool failed' }],
    structuredContent: { failure: true },
    isError: true,
  });
});

test('browser_tabs new with url keeps a tool error and adds recovery guidance', async t => {
  const c = client(t, { lazy: true, playwright: true, recordCalls: true, environment: { FAKE_MCP_IS_ERROR: 'browser_tabs' } });
  await c.rpc('initialize', initialize);
  const response = await c.rpc('tools/call', {
    name: 'browser_tabs',
    arguments: { action: 'new', url: 'http://127.0.0.1:5173/start?secret=none' },
  });
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, true);
  assert.deepEqual(response.result.structuredContent, { failure: true });
  assert.equal(response.result.content.length, 1);
  assert.ok(response.result.content[0].text.startsWith('backend tool failed'));
  assert.match(response.result.content[0].text, /browser_tabs.*list|action "list"/i);
  assert.match(response.result.content[0].text, /browser_navigate/);
  assert.match(response.result.content[0].text, /Page URL|snapshot/);
  assert.doesNotMatch(response.result.content[0].text, /127\.0\.0\.1|5173|secret/);
  assert.equal(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length, 1);
});

test('Playwright run_code_unsafe snippets clean up page listeners and turn listener errors into tool errors', async t => {
  const { EventEmitter } = await import('node:events');
  const c = client(t, { lazy: true, playwright: true });
  await c.rpc('initialize', initialize);
  const listed = (await c.rpc('tools/list')).result.tools;
  const schema = listed.find(tool => tool.name === 'browser_run_code_unsafe').inputSchema;
  assert.match(schema.properties.code.description, /listeners.*removed/i);

  const load = async (code) => {
    const response = await c.rpc('tools/call', { name: 'browser_run_code_unsafe', arguments: { code } });
    assert.equal(response.error, undefined);
    return new Function(`return (${response.result.structuredContent.arguments.code})`)();
  };
  const page = new EventEmitter();
  const context = new EventEmitter();
  page.context = () => context;
  const clean = await load(`async (page) => {
    page.on('requestfailed', () => {});
    page.once('request', () => {});
    page.context().on('page', () => {});
    return 'ok';
  }`);
  assert.equal(await clean(page), 'ok');
  assert.equal(page.listenerCount('requestfailed'), 0);
  assert.equal(page.listenerCount('request'), 0);
  assert.equal(context.listenerCount('page'), 0);
  assert.equal(Object.hasOwn(page, 'on'), false);

  const failing = await load(`async (page) => {
    page.on('boom', () => { throw new Error('listener failed'); });
    page.emit('boom');
    return 'ok';
  }`);
  const failedPage = new EventEmitter();
  failedPage.context = () => new EventEmitter();
  await assert.rejects(failing(failedPage), /listener failed/);
  assert.equal(failedPage.listenerCount('boom'), 0);

  const snippetError = await load(`async (page) => {
    page.on('requestfailed', () => {});
    throw new Error('snippet failed');
  }`);
  const erroredPage = new EventEmitter();
  erroredPage.context = () => new EventEmitter();
  await assert.rejects(snippetError(erroredPage), /snippet failed/);
  assert.equal(erroredPage.listenerCount('requestfailed'), 0);
});

test('browser_tabs recovery guidance is limited to tool errors on new with url', async t => {
  const listed = client(t, { lazy: true, playwright: true, environment: { FAKE_MCP_IS_ERROR: 'browser_tabs' } });
  await listed.rpc('initialize', initialize);
  const listError = await listed.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } });
  assert.deepEqual(listError.result, {
    content: [{ type: 'text', text: 'backend tool failed' }],
    structuredContent: { failure: true },
    isError: true,
  });

  const transport = client(t, { lazy: true, playwright: true, environment: { FAKE_MCP_JSON_ERROR: 'browser_tabs' } });
  await transport.rpc('initialize', initialize);
  const rejected = await transport.rpc('tools/call', {
    name: 'browser_tabs',
    arguments: { action: 'new', url: 'http://127.0.0.1:5173/start' },
  });
  assert.deepEqual(rejected.error, { code: -32602, message: 'backend rejected arguments' });
  assert.equal(rejected.result, undefined);
});

test('browser_tabs schema documents default list, health checks and explicit owned tabs', async t => {
  const c = client(t, { lazy: true, playwright: true });
  await c.rpc('initialize', initialize);
  const schema = (await c.rpc('tools/list')).result.tools.find(tool => tool.name === 'browser_tabs').inputSchema;
  assert.match(schema.properties.action.description, /Defaults to list/i);
  assert.match(schema.properties.action.description, /health/i);
  assert.match(schema.properties.action.description, /prove.*ownership|ownership/i);
  assert.match(schema.properties.url.description, /action "new"/);
  assert.match(schema.properties.url.description, /snapshot/i);
  assert.match(schema.properties.url.description, /about:blank/);
  assert.equal(schema.anyOf, undefined);
  assert.equal(schema.oneOf, undefined);
  assert.equal(fs.existsSync(c.starts), false);
});

test('the pinned Playwright catalog matches the registered backend command', () => {
  const servers = JSON.parse(fs.readFileSync(path.resolve(here, '../../mcp/servers.json'), 'utf8'));
  const catalog = JSON.parse(fs.readFileSync(path.resolve(here, '../../mcp/playwright-tools.json'), 'utf8'));
  const args = servers.playwright.args;
  const split = args.indexOf('--');
  assert.ok(split > 0, 'registry args must separate proxy options with --');
  assert.deepEqual([catalog.command, ...catalog.args], args.slice(split + 1));
  assert.ok(catalog.args.includes('--timeout-action'), 'backend keeps an explicit action timeout');
});

test('Playwright browser calls fail fast without the extension token instead of waiting', async t => {
  const c = client(t, { lazy: true, playwright: true, extension: true, token: false });
  await c.rpc('initialize', initialize);
  const response = await c.rpc('tools/call', { name: 'browser_tabs', arguments: {} });
  assert.equal(response.error.code, -32603);
  assert.match(response.error.message, /PLAYWRIGHT_MCP_EXTENSION_TOKEN/);
  const invalidUrl = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { url: 'http://127.0.0.1:5173/' } });
  assert.equal(invalidUrl.error.code, -32603);
  assert.match(invalidUrl.error.message, /PLAYWRIGHT_MCP_EXTENSION_TOKEN/);
  assert.equal(fs.existsSync(c.starts), false);
});

test('Playwright uses the extension token from the configured .env file', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'PLAYWRIGHT_MCP_EXTENSION_TOKEN=file-token\n', { mode: 0o600 });
  const c = client(t, { lazy: true, playwright: true, extension: true, token: false, environment: { HARNESS_ENV_FILE: envFile } });
  await c.rpc('initialize', initialize);
  const response = await c.rpc('tools/call', { name: 'browser_tabs', arguments: {} });
  assert.equal(response.result.structuredContent.tokenPresent, true);
});

test('Playwright resolves WSL Chrome at backend launch and preserves an explicit override', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-wsl-chrome-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const chrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(chrome, '', { mode: 0o700 });

  for (const [lookupPath, explicitPath, expectedPath] of [
    [dir, '', chrome],
    [dir, '/custom/chrome', '/custom/chrome'],
    [path.join(dir, 'missing'), '', ''],
  ]) {
    const c = client(t, { lazy: true, playwright: true, extension: true, environment: {
      WSL_DISTRO_NAME: 'test', PATH: lookupPath, PLAYWRIGHT_MCP_EXECUTABLE_PATH: explicitPath,
    } });
    await c.rpc('initialize', initialize);
    assert.equal(fs.existsSync(c.starts), false);
    const response = await c.rpc('tools/call', { name: 'browser_tabs', arguments: {} });
    assert.equal(response.result.structuredContent.chromePath, expectedPath);
  }
});

test('tokensave symbol tools accept name and id aliases', async (t) => {
  const c = client(t);
  await c.rpc('initialize', initialize);
  for (const [name, input, expected] of [
    ['tokensave_body', { name: '_clash' }, { symbol: '_clash' }],
    ['tokensave_callers', { id: 'method:1' }, { node_id: 'method:1' }],
    ['tokensave_callees', { name: '_clash', id: 'method:1' }, { symbol: '_clash', node_id: 'method:1' }],
    ['tokensave_impact', { symbol: 'Tunnel::_clash', name: 'ignored', node_id: 'method:1' }, { symbol: 'Tunnel::_clash', node_id: 'method:1' }],
    ['tokensave_similar', { name: '_clash' }, { symbol: '_clash' }],
    ['tokensave_signature', { id: 'method:1' }, { node_id: 'method:1' }],
    ['tokensave_search', { name: 'keep' }, { name: 'keep' }],
    ['tokensave_find_exact_symbol', { name: '_clash' }, { name: '_clash' }],
  ]) {
    const response = await c.rpc('tools/call', { name, arguments: input });
    assert.deepEqual(response.result.structuredContent.arguments, expected);
  }
  const read = await c.rpc('tools/call', { name: 'read', arguments: { name: '_clash' } });
  assert.deepEqual(read.result.structuredContent, { distinctMetadata: 42 });
});

test('tokensave_read normalizes line ranges and reads a whole file without one', async (t) => {
  const c = client(t);
  await c.rpc('initialize', initialize);
  for (const [lines, expected] of [
    ['590,615', '590-615'],
    ['590, 615', '590-615'],
    ['590 615', '590-615'],
    ['590;615', '590-615'],
    ['590–615', '590-615'],
    ['590—615', '590-615'],
    ['590 - 615', '590-615'],
    ['615,590', '590-615'],
    [' 590,615 ', '590-615'],
    ['590-615', '590-615'],
    ['590', '590'],
    ['590615', '590615'],
  ]) {
    const response = await c.rpc('tools/call', { name: 'tokensave_read', arguments: { file: 'a.mjs', mode: 'lines', lines } });
    assert.equal(response.result.structuredContent.arguments.lines, expected);
  }
  for (const [input, expected] of [
    [{ file: 'a.mjs', mode: 'lines' }, { file: 'a.mjs', mode: 'full' }],
    [{ file: 'a.mjs', mode: 'lines', lines: '  ' }, { file: 'a.mjs', mode: 'full' }],
    [{ file: 'a.mjs', mode: 'lines', start: 10 }, { file: 'a.mjs', mode: 'lines', start: 10 }],
  ]) {
    const response = await c.rpc('tools/call', { name: 'tokensave_read', arguments: input });
    assert.deepEqual(response.result.structuredContent.arguments, expected);
  }
  const untouched = await c.rpc('tools/call', { name: 'tokensave_search', arguments: { query: 'a', lines: '590,615' } });
  assert.equal(untouched.result.structuredContent.arguments.lines, '590,615');
});

test('tokensave_body rejects calls without a symbol or node_id', async (t) => {
  const c = client(t);
  await c.rpc('initialize', initialize);
  for (const input of [{}, { symbol: '   ' }, { node_id: '' }]) {
    const response = await c.rpc('tools/call', { name: 'tokensave_body', arguments: input });
    assert.equal(response.error.code, -32602);
    assert.match(response.error.message, /symbol or node_id/);
  }
  const accepted = await c.rpc('tools/call', { name: 'tokensave_body', arguments: { name: '_clash' } });
  assert.deepEqual(accepted.result.structuredContent.arguments, { symbol: '_clash' });
});

test('a newer client uses the catalog protocol when the lazy backend starts', async (t) => {
  const c = client(t, { lazy: true });
  const response = await c.rpc('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'modern-client', version: '1' },
  });
  assert.equal(response.result.protocolVersion, initialize.protocolVersion);
  assert.equal(fs.existsSync(c.starts), false);

  const call = await c.rpc('tools/call', { name: 'read' });
  assert.equal(call.error, undefined);
  assert.equal(call.result.content[0].text, 'file content once');
});

test('compact catalogs preserve schemas, dynamic discovery, errors and complete call results', async (t) => {
  const c = client(t);
  assert.deepEqual((await c.rpc('initialize', initialize)).result, initialize, 'shared instructions must not be repeated per tool');
  const list = (await c.rpc('tools/list')).result;
  assert.deepEqual(list.tools.filter(tool => tool.name !== 'harness_read_result'), [{ name: 'read', description: 'Read a bounded range.', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }]);
  assert.equal(list.tools.find(tool => tool.name === 'harness_read_result').annotations.readOnlyHint, true);
  const result = (await c.rpc('tools/call', { name: 'more' })).result;
  assert.deepEqual(result, { content: [{ type: 'text', text: 'file content once' }], structuredContent: { distinctMetadata: 42 }, isError: false });
  assert.equal(c.notifications[0].method, 'notifications/tools/list_changed');
  assert.deepEqual((await c.rpc('tools/list')).result, list);
  assert.deepEqual((await c.rpc('tools/call', { name: 'fail' })).error, { code: -32602, message: 'bad arguments' });
});

test('a lazy backend protocol mismatch returns an error instead of silently using stale metadata', async (t) => {
  const c = client(t, { lazy: true, protocol: 'changed' });
  await c.rpc('initialize', initialize);
  const response = await c.rpc('tools/call', { name: 'read' });
  assert.equal(response.error.code, -32603);
  assert.match(response.error.message, /protocol changed/);
  assert.equal(await c.exited, 1);
});

test('direct mode negotiates the backend protocol and preserves prompts, resources and mixed RPC ids', async t => {
  const c = client(t, { protocol: '2025-11-25' });
  const init = await c.rpc('initialize', { ...initialize, protocolVersion: '2025-11-25' }, 'init');
  assert.equal(init.id, 'init');
  assert.equal(init.result.protocolVersion, '2025-11-25');
  const [prompts, resources] = await Promise.all([c.rpc('prompts/list', {}, 0), c.rpc('resources/list', {}, 'resources')]);
  assert.equal(prompts.id, 0); assert.deepEqual(prompts.result, { prompts: [] });
  assert.equal(resources.id, 'resources'); assert.deepEqual(resources.result, { resources: [] });
});

test('tokensave stops advertising resources so no client asks for templates', async t => {
  const c = client(t, { name: 'tokensave', resources: true });
  const init = await c.rpc('initialize', initialize);
  assert.equal(init.result.capabilities.resources, undefined);
  assert.deepEqual(init.result.capabilities.tools, { listChanged: true });
});

test('other backends keep the resources they advertise', async t => {
  const c = client(t, { resources: true });
  const init = await c.rpc('initialize', initialize);
  assert.deepEqual(init.result.capabilities.resources, {});
});

test('a hung backend fails pending requests and exits without replaying operations', async t => {
  const c = client(t, { stubborn: true, descendant: true, policy: { requestTimeoutMs: 200, shutdownGraceMs: 20 } });
  await c.rpc('initialize', initialize);
  const results = await Promise.all([
    c.rpc('tools/call', { name: 'hang' }),
    c.rpc('tools/call', { name: 'hang' }),
  ]);
  for (const response of results) {
    assert.equal(response.error.code, -32603);
    assert.match(response.error.message, /timed out; completion unknown/);
  }
  assert.equal(await c.exited, 1);
  assert.ok(c.notifications.some(message => message.method === 'test/descendant'));
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
});

test('catalog mode reports a request timeout and keeps serving after a backend restart', async t => {
  const c = client(t, { lazy: true, policy: { requestTimeoutMs: 200, shutdownGraceMs: 20 } });
  const init = await c.rpc('initialize', initialize);
  assert.equal(init.result.protocolVersion, initialize.protocolVersion);

  const hung = await c.rpc('tools/call', { name: 'hang' });
  assert.equal(hung.error.code, -32603);
  assert.match(hung.error.message, /timed out; completion unknown/);
  assert.equal(c.p.exitCode, null);

  assert.deepEqual((await c.rpc('ping')).result, {});

  const call = await c.rpc('tools/call', { name: 'read' });
  assert.equal(call.error, undefined);
  assert.equal(call.result.content[0].text, 'file content once');
  assert.match(hung.error.message, /^MCP backend request timed out; completion unknown$/);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
});

test('Playwright browser calls use the browser request timeout without restarting the backend', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { FAKE_MCP_DELAY_ID: 'slow', FAKE_MCP_DELAY_MS: '400' },
    policy: { requestTimeoutMs: 100, browserRequestTimeoutMs: 1000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  const response = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'about:blank' } }, 'slow');
  assert.equal(response.error, undefined);
  assert.equal(response.result.structuredContent.arguments.url, 'about:blank');
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
});

test('Playwright run_code_unsafe uses its own budget separate from browser and request limits', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: { FAKE_MCP_DELAY_ID: 'slow', FAKE_MCP_DELAY_MS: '250' },
    policy: {
      requestTimeoutMs: 100,
      browserRequestTimeoutMs: 150,
      browserRunTimeoutMs: 1000,
      shutdownGraceMs: 20,
    },
  });
  await c.rpc('initialize', initialize);
  const response = await c.rpc('tools/call', { name: 'browser_run_code_unsafe', arguments: { code: 'return 1' } }, 'slow');
  assert.equal(response.error, undefined);
  assert.equal(response.result.structuredContent.arguments.code.includes('return 1'), true);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
});

test('Playwright timeout restart preserves unknown completion and adds tab recovery guidance', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { FAKE_MCP_HANG_NAMES: 'browser_evaluate,browser_navigate' },
    policy: { browserRequestTimeoutMs: 1000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  const evaluatedPromise = c.rpc('tools/call', { name: 'browser_evaluate', arguments: { expression: 'location.href' } }, 'evaluate');
  const navigatedPromise = c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5173/start' } }, 'navigate');
  const sentDeadline = Date.now() + 1500;
  while ((!fs.existsSync(c.calls) || fs.readFileSync(c.calls, 'utf8').trim().split('\n').length < 2) && Date.now() < sentDeadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length >= 2);
  const [evaluated, navigated] = await Promise.all([evaluatedPromise, navigatedPromise]);
  for (const response of [evaluated, navigated]) {
    assert.equal(response.error.code, -32603);
    assert.match(response.error.message, /timed out; completion unknown/);
    assert.match(response.error.message, /browser_tabs.*list|action "list"/i);
    assert.match(response.error.message, /about:blank/);
    assert.match(response.error.message, /does not prove/i);
    assert.match(response.error.message, /do not select, close or reuse/i);
    assert.match(response.error.message, /known HTTP\(S\) URL/i);
    assert.match(response.error.message, /Page URL|snapshot/i);
    assert.match(response.error.message, /refs|indices/i);
    assert.doesNotMatch(response.error.message, /127\.0\.0\.1|5173|location\.href|http:/);
  }
  assert.equal(c.p.exitCode, null);
  assert.equal(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length, 2);
});

test('Playwright restart serves fresh calls and does not replay timed-out browser work', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { FAKE_MCP_HANG_NAMES: 'browser_evaluate' },
    policy: { browserRequestTimeoutMs: 800, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  const warm = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } }, 'warm');
  assert.equal(warm.error, undefined);
  const timedOutPromise = c.rpc('tools/call', { name: 'browser_evaluate', arguments: { expression: 'location.href' } }, 'reused');
  const sentDeadline = Date.now() + 1000;
  while ((!fs.existsSync(c.calls) || fs.readFileSync(c.calls, 'utf8').trim().split('\n').length < 2) && Date.now() < sentDeadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length >= 2);
  const timedOut = await timedOutPromise;
  assert.equal(timedOut.error.code, -32603);
  assert.match(timedOut.error.message, /timed out; completion unknown/);
  assert.match(timedOut.error.message, /browser_tabs.*list|action "list"/i);
  assert.equal(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length, 2);

  const listed = await c.rpc('tools/call', { name: 'browser_tabs' }, 'reused');
  assert.equal(listed.error, undefined);
  assert.deepEqual(listed.result.structuredContent.arguments, { action: 'list' });

  const navigated = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5173/start' } }, 'navigate');
  assert.equal(navigated.error, undefined);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_tabs',
    'browser_evaluate',
    'browser_tabs',
    'browser_navigate',
  ]);
});

test('a repeated Playwright timeout after restart keeps the recovery guidance', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { FAKE_MCP_HANG_NAMES: 'browser_evaluate' },
    policy: { browserRequestTimeoutMs: 800, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  for (const [index, round] of ['first', 'second'].entries()) {
    const timedOutPromise = c.rpc('tools/call', { name: 'browser_evaluate', arguments: { expression: 'location.href' } }, round);
    const sentDeadline = Date.now() + 1500;
    while ((!fs.existsSync(c.calls) || fs.readFileSync(c.calls, 'utf8').trim().split('\n').length < index + 1) && Date.now() < sentDeadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length >= index + 1);
    const timedOut = await timedOutPromise;
    assert.equal(timedOut.error.code, -32603);
    assert.match(timedOut.error.message, /timed out; completion unknown/);
    assert.match(timedOut.error.message, /Playwright backend was restarted/);
    assert.match(timedOut.error.message, /browser_tabs.*list|action "list"/i);
    assert.doesNotMatch(timedOut.error.message, /location\.href|http:/);
  }
  assert.equal(c.p.exitCode, null);
  const listed = await c.rpc('tools/call', { name: 'browser_tabs' });
  assert.equal(listed.error, undefined);
  assert.deepEqual(listed.result.structuredContent.arguments, { action: 'list' });
  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_evaluate',
    'browser_evaluate',
    'browser_tabs',
  ]);
});

test('a cancelled Playwright browser call gets no recovery text and is not replayed', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { FAKE_MCP_HANG_NAMES: 'browser_evaluate' },
    policy: { browserRequestTimeoutMs: 150, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  const listed = await c.rpc('tools/call', { name: 'browser_tabs' });
  assert.equal(listed.error, undefined);
  c.send({ id: 'cancelled-eval', method: 'tools/call', params: { name: 'browser_evaluate', arguments: { expression: 'location.href' } } });
  await new Promise((resolve) => setTimeout(resolve, 40));
  c.send({ method: 'notifications/cancelled', params: { requestId: 'cancelled-eval' } });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(c.messages.filter((message) => message.id === 'cancelled-eval').length, 0);
  assert.equal(c.p.exitCode, null);
  const after = await c.rpc('tools/call', { name: 'browser_tabs' });
  assert.equal(after.error, undefined);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_tabs',
    'browser_evaluate',
    'browser_tabs',
  ]);
});

test('catalog backend exit reports unknown outcome for a sent call and stays serving', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: { FAKE_MCP_EXIT_NAMES: 'browser_evaluate' },
    policy: { browserRequestTimeoutMs: 1000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  const failed = await c.rpc('tools/call', { name: 'browser_evaluate', arguments: { expression: 'location.href' } }, 'exit-call');
  assert.equal(failed.error.code, -32603);
  assert.match(failed.error.message, /MCP backend exited \(7\)/);
  assert.match(failed.error.message, /completion unknown/);
  assert.match(failed.error.message, /Playwright backend was restarted/);
  assert.equal(c.p.exitCode, null);
  const after = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } });
  assert.equal(after.error, undefined);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_evaluate',
    'browser_tabs',
  ]);
});

test('a handshake deadline restart reports queued calls as unsent and does not dispatch them', async t => {
  const c = client(t, {
    lazy: true,
    handshakeDelayMs: 300,
    recordCalls: true,
    policy: { launchTimeoutMs: 100, requestTimeoutMs: 1000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  const call = await c.rpc('tools/call', { name: 'read' });
  assert.equal(call.error.code, -32603);
  assert.match(call.error.message, /initialization timed out/i);
  assert.match(call.error.message, /not sent|before this request was sent|not dispatched/i);
  assert.match(call.error.message, /not replayed/i);
  assert.equal(fs.existsSync(c.calls), false);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
  assert.equal(c.p.exitCode, null);
});

test('browser_tabs list uses its short connection budget separate from long browser scenarios', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: { FAKE_MCP_HANG_NAMES: 'browser_tabs' },
    policy: { browserListTimeoutMs: 300, browserRequestTimeoutMs: 5000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  const warm = await c.rpc('tools/call', { name: 'browser_navigate', arguments: { url: 'about:blank' } }, 'warm');
  assert.equal(warm.error, undefined);
  const started = Date.now();
  const listedPromise = c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } }, 'list');
  const sentDeadline = Date.now() + 800;
  while ((!fs.existsSync(c.calls) || !fs.readFileSync(c.calls, 'utf8').includes('browser_tabs')) && Date.now() < sentDeadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.readFileSync(c.calls, 'utf8').includes('browser_tabs'));
  const listed = await listedPromise;
  assert.equal(listed.error.code, -32603);
  assert.match(listed.error.message, /timed out; completion unknown/);
  assert.ok(Date.now() - started < 1000);
});

test('catalog mode recovers from a broken backend pipe without replaying the pending call', async t => {
  const c = client(t, { lazy: true, breakOnce: true, policy: { requestTimeoutMs: 1000, shutdownGraceMs: 20 } });
  await c.rpc('initialize', initialize);
  const listed = (await c.rpc('tools/list')).result.tools;
  const failed = c.rpc('tools/call', { name: 'break' });
  const deadline = Date.now() + 1000;
  while (!c.notifications.some(message => message.method === 'test/pipe_closed') && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(c.notifications.some(message => message.method === 'test/pipe_closed'));
  c.send({ id: 'trigger', method: 'tools/call', params: { name: 'read' } });
  const response = await failed;
  assert.equal(response.error.code, -32603);
  assert.match(response.error.message, /EPIPE|ECONNRESET|broken pipe/i);
  assert.deepEqual((await c.rpc('tools/list')).result.tools, listed);
  assert.equal((await c.rpc('tools/call', { name: 'read' })).result.content[0].text, 'file content once');
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
});

test('a lazy handshake longer than the call deadline rejects as unsent and does not dispatch', async t => {
  const c = client(t, { lazy: true, handshakeDelayMs: 300, recordCalls: true, policy: { requestTimeoutMs: 150, shutdownGraceMs: 20 } });
  await c.rpc('initialize', initialize);
  const call = await c.rpc('tools/call', { name: 'read' });
  assert.equal(call.error.code, -32603);
  assert.match(call.error.message, /not sent|before dispatch|not dispatched/i);
  assert.equal(fs.existsSync(c.calls), false);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
  await new Promise((resolve) => setTimeout(resolve, 220));
  const next = await c.rpc('tools/call', { name: 'read' });
  assert.equal(next.error, undefined);
  assert.equal(next.result.content[0].text, 'file content once');
});

test('cancellation during the freshness probe releases the id before dispatch', async t => {
  const c = client(t, { lazy: true, recordCalls: true });
  await c.rpc('initialize', initialize);
  const id = 'probing';
  const batch = [
    { id, method: 'tools/call', params: { name: 'rag_search', arguments: { query: 'first' } } },
    { method: 'notifications/cancelled', params: { requestId: id } }
  ];
  c.p.stdin.write(batch.map(m => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n');
  const next = await c.rpc('tools/call', { name: 'read' }, id);
  assert.ifError(next.error);
  assert.equal(fs.readFileSync(c.calls, 'utf8'), 'probing:read\n');
});

test('cancelling during a delayed handshake neither sends the call nor breaks the next one', async t => {
  const c = client(t, { lazy: true, handshakeDelayMs: 300, recordCalls: true, policy: { requestTimeoutMs: 1000, shutdownGraceMs: 20 } });
  await c.rpc('initialize', initialize);
  c.send({ id: 'waiting', method: 'tools/call', params: { name: 'read' } });
  const deadline = Date.now() + 1000;
  while (!fs.existsSync(c.starts) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(c.starts));
  c.send({ method: 'notifications/cancelled', params: { requestId: 'waiting' } });

  const next = await c.rpc('tools/call', { name: 'read' }, 'next');
  assert.equal(next.error, undefined);
  assert.equal(next.result.content[0].text, 'file content once');
  assert.equal(c.messages.filter((message) => message.id === 'waiting').length, 0);
  assert.equal(fs.readFileSync(c.calls, 'utf8'), 'next:read\n');
  assert.equal(c.p.exitCode, null);
});

test('a cancelled request is dropped and forwarded instead of timing out the backend', async t => {
  const c = client(t, { lazy: true, policy: { requestTimeoutMs: 150, shutdownGraceMs: 20 } });
  await c.rpc('initialize', initialize);
  assert.equal((await c.rpc('tools/call', { name: 'read' })).result.content[0].text, 'file content once');

  c.send({ id: 'hang', method: 'tools/call', params: { name: 'hang' } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  c.send({ method: 'notifications/cancelled', params: { requestId: 'hang' } });
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.equal(c.messages.filter((message) => message.id === 'hang').length, 0);
  assert.ok(c.notifications.some((message) => message.method === 'test/cancelled'));
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
  assert.equal(c.p.exitCode, null);

  const call = await c.rpc('tools/call', { name: 'read' });
  assert.equal(call.error, undefined);
  assert.equal(call.result.content[0].text, 'file content once');
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
});

test('a cancelled sent call ignores its late reply when the client reuses the id', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: { FAKE_MCP_DELAY_ID: 'reuse-me', FAKE_MCP_DELAY_MS: '220' },
    policy: { browserRequestTimeoutMs: 1000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  c.send({ id: 'reuse-me', method: 'tools/call', params: { name: 'browser_click', arguments: { target: 'old' } } });
  const deadline = Date.now() + 1000;
  while (!fs.existsSync(c.calls) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(c.calls));
  c.send({ method: 'notifications/cancelled', params: { requestId: 'reuse-me' } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const reused = await c.rpc('tools/call', { name: 'browser_click', arguments: { target: 'new' } }, 'reuse-me');
  assert.equal(reused.error, undefined);
  assert.deepEqual(reused.result.structuredContent.arguments, { target: 'new' });
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.deepEqual(c.messages.filter(message => message.id === 'reuse-me').map(message => message.result?.structuredContent?.arguments), [{ target: 'new' }]);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
  assert.equal(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length, 2);
});

test('trace exposes only whitelisted labels and discovery stages with callSeq', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-trace-labels-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const trace = path.join(dir, 'trace.jsonl');
  const secret = 'AlphaNumericSecret987654';
  const c = client(t, { lazy: true, playwright: true, recordCalls: true, environment: { HARNESS_MCP_TRACE_FILE: trace } });
  assert.equal((await c.rpc('initialize', initialize)).error, undefined);
  await c.rpc('tools/list');
  await c.rpc('tools/call', { name: secret });
  await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: secret } });
  await c.rpc('tools/call', { name: 'browser_click', arguments: { target: secret } });
  c.send({ id: 'secret-method', method: secret, params: {} });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const raw = fs.readFileSync(trace, 'utf8');
  assert.doesNotMatch(raw, new RegExp(secret));
  const events = raw.trim().split('\n').map(line => JSON.parse(line));
  const initializeOutcome = events.find(event => event.method === 'initialize' && event.outcome === 'ok');
  const listOutcome = events.find(event => event.method === 'tools/list' && event.outcome === 'ok');
  assert.ok(Number.isInteger(initializeOutcome.callSeq));
  assert.ok(Number.isInteger(listOutcome.callSeq));
  assert.notEqual(initializeOutcome.callSeq, listOutcome.callSeq);
  assert.ok(events.some(event => event.event === 'discovery' && event.method === 'initialize' && event.stage === 'received' && event.callSeq === initializeOutcome.callSeq));
  assert.equal(listOutcome.stage, 'replied');
  assert.ok(events.some(event => event.tool === 'browser_click' && event.outcome));
  assert.ok(events.every(event => event.tool !== secret && event.action !== secret && event.method !== secret));
});

test('a fast late reply settles a cancelled sent request without restarting the backend', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cancel-settle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const trace = path.join(dir, 'trace.jsonl');
  const pidFile = path.join(dir, 'pids');
  const c = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { HARNESS_MCP_TRACE_FILE: trace, FAKE_MCP_PID_FILE: pidFile, FAKE_MCP_DELAY_ID: 'late-reply', FAKE_MCP_DELAY_MS: '120' },
    policy: { browserRequestTimeoutMs: 500, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  c.send({ id: 'late-reply', method: 'tools/call', params: { name: 'browser_click', arguments: { target: 'old' } } });
  const deadline = Date.now() + 1000;
  while (!fs.existsSync(c.calls) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  c.send({ method: 'notifications/cancelled', params: { requestId: 'late-reply' } });
  await new Promise((resolve) => setTimeout(resolve, 700));
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(event => event.event === 'settle' && event.tool === 'browser_click' && event.outcome === 'cancelled-late-reply'));
  assert.ok(!events.some(event => event.event === 'settle' && event.outcome === 'cancel-timeout'));
  assert.deepEqual(c.messages.filter(message => message.id === 'late-reply'), []);
  assert.equal(c.p.exitCode, null);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
  assert.equal(fs.readFileSync(pidFile, 'utf8').trim().split('\n').length, 1);
});

test('a cancelled catalog request whose backend ignores cancellation restarts the hung generation and recovers', { timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cancel-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const trace = path.join(dir, 'trace.jsonl');
  const pidFile = path.join(dir, 'pids');
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: { HARNESS_MCP_TRACE_FILE: trace, FAKE_MCP_PID_FILE: pidFile, FAKE_MCP_HANG_NAMES: 'browser_evaluate,browser_run_code_unsafe' },
    policy: { browserRequestTimeoutMs: 400, browserRunTimeoutMs: 5000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  const warm = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } }, 'warm');
  assert.equal(warm.error, undefined);
  assert.equal(fs.readFileSync(pidFile, 'utf8').trim().split('\n').length, 1);
  c.send({ id: 'cancel-hang', method: 'tools/call', params: { name: 'browser_evaluate', arguments: { expression: 'location.href' } } });
  const otherHang = c.rpc('tools/call', { name: 'browser_run_code_unsafe', arguments: { code: 'old-marker' } }, 'other-hang');
  const sentDeadline = performance.now() + 1000;
  while ((!fs.existsSync(c.calls) || fs.readFileSync(c.calls, 'utf8').trim().split('\n').length < 3) && performance.now() < sentDeadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length >= 3);
  c.send({ method: 'notifications/cancelled', params: { requestId: 'cancel-hang' } });
  const notified = await otherHang;
  assert.equal(notified.error.code, -32603);
  assert.match(notified.error.message, /completion unknown/i);
  assert.match(notified.error.message, /Playwright backend was restarted/i);
  assert.equal(c.messages.filter(message => message.id === 'cancel-hang').length, 0);
  const recovered = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } }, 'recover');
  assert.equal(recovered.error, undefined);
  const pids = fs.readFileSync(pidFile, 'utf8').trim().split('\n');
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\nstart\n');
  assert.deepEqual(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]), [
    'browser_tabs',
    'browser_evaluate',
    'browser_run_code_unsafe',
    'browser_tabs',
  ]);
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(event => event.event === 'settle' && event.tool === 'browser_evaluate' && event.outcome === 'cancel-timeout'));
  assert.ok(events.some(event => event.event === 'restart'));
});

test('an active duplicate client id is rejected without overwriting the pending request', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { FAKE_MCP_DELAY_ID: 'dup', FAKE_MCP_DELAY_MS: '180' },
    policy: { browserRequestTimeoutMs: 1000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  c.send({ id: 'dup', method: 'tools/call', params: { name: 'browser_click', arguments: { target: 'first' } } });
  const deadline = Date.now() + 1000;
  while (!fs.existsSync(c.calls) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  c.send({ id: 'dup', method: 'tools/call', params: { name: 'browser_click', arguments: { target: 'second' } } });
  const replies = await (async () => {
    const until = Date.now() + 1000;
    while (Date.now() < until) {
      const found = c.messages.filter(message => message.id === 'dup');
      if (found.length >= 2) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return c.messages.filter(message => message.id === 'dup');
  })();
  const duplicate = replies.find(message => message.error?.code === -32600);
  const result = replies.find(message => message.result);
  assert.ok(duplicate);
  assert.match(duplicate.error.message, /Duplicate active request id/);
  assert.ok(result);
  assert.deepEqual(result.result.structuredContent.arguments, { target: 'first' });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(c.messages.filter(message => message.id === 'dup').length, 2);
  assert.equal(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length, 1);
});

test('active duplicate ids cannot bypass local artifact or catalog handlers', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { FAKE_MCP_DELAY_ID: 'dup', FAKE_MCP_DELAY_MS: '600' },
    policy: { browserRequestTimeoutMs: 2000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  c.send({ id: 'dup', method: 'tools/call', params: { name: 'browser_click', arguments: { target: 'first' } } });
  const sentDeadline = Date.now() + 1000;
  while (!fs.existsSync(c.calls) && Date.now() < sentDeadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(c.calls));
  c.send({ id: 'dup', method: 'tools/call', params: { name: 'harness_read_result', arguments: {} } });
  c.send({ id: 'dup', method: 'initialize' });
  c.send({ id: 'dup', method: 'ping' });
  c.send({ id: 'dup', method: 'tools/list' });
  c.send({ id: 'dup', method: 'server/discover' });
  const replies = await (async () => {
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      const found = c.messages.filter(message => message.id === 'dup');
      if (found.length >= 6) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return c.messages.filter(message => message.id === 'dup');
  })();
  const duplicates = replies.filter(message => message.error?.code === -32600);
  assert.equal(duplicates.length, 5, JSON.stringify(replies));
  for (const duplicate of duplicates)
    assert.match(duplicate.error.message, /Duplicate active request id/);
  const results = replies.filter(message => message.result);
  assert.equal(results.length, 1, JSON.stringify(replies));
  assert.deepEqual(results[0].result.structuredContent.arguments, { target: 'first' });
  assert.equal(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length, 1);
});

test('reusing an id after retired-id eviction ignores the old late reply', { timeout: 10000 }, async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: {
      FAKE_MCP_DELAY_ID: 'old-evict',
      FAKE_MCP_DELAY_TOOL: 'browser_run_code_unsafe',
      FAKE_MCP_DELAY_MS: '600',
      FAKE_MCP_DELAY_TOOL_MS: '2000',
      FAKE_MCP_DUPLICATE_REPLY_ID: 'old-evict',
      FAKE_MCP_DUPLICATE_REPLY_MS: '1200',
      FAKE_MCP_HANG_NAMES: 'browser_evaluate',
    },
    policy: { browserRequestTimeoutMs: 5000, browserRunTimeoutMs: 6000, shutdownGraceMs: 20 },
  });
  await c.rpc('initialize', initialize);
  c.send({ id: 'old-evict', method: 'tools/call', params: { name: 'browser_click', arguments: { target: 'old' } } });
  const oldDeadline = Date.now() + 1000;
  while ((!fs.existsSync(c.calls) || !fs.readFileSync(c.calls, 'utf8').includes('browser_click')) && Date.now() < oldDeadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  c.send({ method: 'notifications/cancelled', params: { requestId: 'old-evict' } });
  const total = 1025;
  for (let index = 0; index < total; index += 1)
    c.send({ id: `hung-${index}`, method: 'tools/call', params: { name: 'browser_evaluate', arguments: { expression: 'location.href' } } });
  const sentDeadline = Date.now() + 2000;
  while ((!fs.existsSync(c.calls) || fs.readFileSync(c.calls, 'utf8').trim().split('\n').length < total + 1) && Date.now() < sentDeadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.readFileSync(c.calls, 'utf8').trim().split('\n').length >= total + 1);
  for (let index = 0; index < total; index += 1)
    c.send({ method: 'notifications/cancelled', params: { requestId: `hung-${index}` } });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const reused = c.rpc('tools/call', { name: 'browser_run_code_unsafe', arguments: { code: 'new-marker' } }, 'old-evict');
  const response = await reused;
  assert.equal(response.error, undefined);
  assert.match(response.result.structuredContent.arguments.code, /new-marker/);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const replies = c.messages.filter(message => message.id === 'old-evict');
  assert.equal(replies.length, 1);
  assert.match(replies[0].result.structuredContent.arguments.code, /new-marker/);
  assert.equal(fs.readFileSync(c.starts, 'utf8'), 'start\n');
});

test('a request is not dispatched after its deadline when the event loop was delayed', { timeout: 10000 }, async t => {
  const c = client(t, { lazy: true, recordCalls: true, clock: true, handshakeDelayMs: 300, policy: { requestTimeoutMs: 5000, shutdownGraceMs: 20 } });
  await c.rpc('initialize', initialize);
  c.send({ id: 'late-dispatch', method: 'tools/call', params: { name: 'read' } });
  const startDeadline = Date.now() + 5000;
  while (!fs.existsSync(c.starts) && Date.now() < startDeadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(c.starts));
  const advanced = path.join(path.dirname(c.clock), 'clock.next');
  fs.writeFileSync(advanced, String(Number(fs.readFileSync(c.clock, 'utf8')) + 10000));
  fs.renameSync(advanced, c.clock);
  const response = await (async () => {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const found = c.messages.find(message => message.id === 'late-dispatch');
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();
  assert.ok(response);
  assert.equal(response.error.code, -32603);
  assert.match(response.error.message, /timed out before it was sent|not sent/i);
  assert.match(response.error.message, /not dispatched/i);
  assert.equal(fs.existsSync(c.calls), false);
});

test('backend list with no tabs creates and returns about:blank without proxy substitution', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    extension: true,
    recordCalls: true,
    environment: { FAKE_MCP_EMPTY_TABS: '1' },
  });
  assert.equal((await c.rpc('initialize', initialize)).error, undefined);
  const listed = (await c.rpc('tools/list')).result.tools.find(tool => tool.name === 'browser_tabs');
  assert.match(listed.inputSchema.properties.action.description, /not passive/i);
  assert.match(listed.inputSchema.properties.action.description, /about:blank/);
  assert.match(listed.inputSchema.properties.action.description, /health check/i);
  const response = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } });
  assert.equal(response.error, undefined);
  assert.deepEqual(response.result.structuredContent.arguments, { action: 'list' });
  assert.deepEqual(response.result.structuredContent.tabs, [{ index: 0, url: 'about:blank', current: true }]);
  assert.equal(response.result.content[0].text, '- 0: (current) about:blank');
  assert.equal(fs.readFileSync(c.calls, 'utf8').trim().split('\n').map(line => line.split(':')[1]).join(), 'browser_tabs');
});

test('new-tab hint and error guidance keep ownership and list-only-for-task rules aligned', async t => {
  const c = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { FAKE_MCP_EMPTY_TABS: '1', FAKE_MCP_IS_ERROR: 'browser_tabs' },
  });
  await c.rpc('initialize', initialize);
  const response = await c.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new', url: 'http://127.0.0.1:5173/start' } });
  const text = response.result.content.map(block => block.text).join('\n');
  assert.match(text, /prove ownership|actual task needs/i);
  assert.match(text, /about:blank/);
  assert.match(text, /health check|health/i);
  assert.doesNotMatch(text, /Run browser_tabs action "list" first/i);

  const success = client(t, {
    lazy: true,
    playwright: true,
    recordCalls: true,
    environment: { FAKE_MCP_EMPTY_TABS: '1' },
  });
  await success.rpc('initialize', initialize);
  const created = await success.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'new' } });
  const hint = created.result.content.map(block => block.text).join('\n');
  assert.match(hint, /actual task needs/i);
  assert.match(hint, /health check/i);
  assert.match(hint, /about:blank/);
  assert.match(hint, /prove ownership|this task owns/i);
  assert.match(hint, /browser_navigate/);
});

test('an in-flight DB/WAL change is not cached for held reads and preserves structuredContent', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-in-flight-'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-backend-'));
  const script = path.join(scratch, 'backend.mjs');
  const argsLog = path.join(scratch, 'args.jsonl');
  fs.writeFileSync(script, `import fs from "node:fs"
import { createInterface } from "node:readline"
const digest = "c".repeat(64)
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line)
  if (!Object.hasOwn(message, "id")) return
  if (message.method !== "tools/call") return
  fs.appendFileSync(process.env.CUSTOM_CALLS, JSON.stringify(message.params) + "\\n")
  setTimeout(() => process.stdout.write(JSON.stringify(
    message.params.arguments?.failure
      ? { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "permission denied" } }
      : {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "digest: " + digest + "\\nfile content" }],
            structuredContent: { arguments: message.params.arguments ?? {} }
          }
        }
  ) + "\\n"), 200)
})
`);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, '.tokensave'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'source.txt'), 'source');
  fs.writeFileSync(path.join(dir, '.tokensave', 'tokensave.db'), 'db');
  const source = await sourceVersion(dir);
  const okState = JSON.stringify({
    database: databaseVersion(dir, 'tokensave'),
    status: 'ok', started: 1, finished: 2, generation: '1', head: '', branch: '', source
  });
  const stateFile = path.join(dir, '.tokensave', '.harness-sync.json');
  fs.writeFileSync(stateFile, okState);
  const c = client(t, {
    backendScript: script,
    environment: { CUSTOM_CALLS: argsLog }
  });
  const args = { graph_root: dir, lines: '1-2' };
  const pending = c.rpc('tools/call', { name: 'tokensave_read', arguments: args });
  let dispatched = false;
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(argsLog) && fs.readFileSync(argsLog, 'utf8').includes('tokensave_read')) {
      dispatched = true;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(dispatched, true);
  fs.writeFileSync(path.join(dir, '.tokensave', 'tokensave.db-wal'), 'wal-change');
  const first = await pending;
  assert.match(first.result.content[0].text, /file content/);
  assert.equal(first.result.structuredContent.arguments.lines, '1-2');
  assert.equal(first.result.structuredContent.arguments.if_digest, undefined);
  assert.ok(first.result.content.some(block => /Harness:/.test(block.text ?? '')));

  fs.rmSync(path.join(dir, '.tokensave', 'tokensave.db-wal'));
  const second = await c.rpc('tools/call', { name: 'tokensave_read', arguments: args });
  assert.equal(second.result.structuredContent.arguments.if_digest, undefined);

  const okFailureState = JSON.stringify({
    database: databaseVersion(dir, 'tokensave'),
    status: 'ok', started: 5, finished: 6, generation: '5', head: '', branch: '', source
  });
  fs.writeFileSync(stateFile, okFailureState);
  const failing = { graph_root: dir, failure: 'permission denied' };
  const failingPending = c.rpc('tools/call', { name: 'tokensave_search', arguments: failing });
  let failingDispatched = false;
  for (let i = 0; i < 100; i++) {
    if (fs.readFileSync(argsLog, 'utf8').includes('"failure":"permission denied"')) {
      failingDispatched = true;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(failingDispatched, true);
  fs.writeFileSync(stateFile, JSON.stringify({
    status: 'running', started: 10, finished: 0, generation: '2', head: '', branch: '', source
  }));
  const failedInFlight = await failingPending;
  assert.match(failedInFlight.error.message, /permission denied/);
  assert.match(failedInFlight.error.message, /Harness:/);
  fs.writeFileSync(stateFile, okFailureState);
  await c.rpc('tools/call', { name: 'tokensave_search', arguments: failing });
  await c.rpc('tools/call', { name: 'tokensave_search', arguments: failing });
  const suppressed = await c.rpc('tools/call', { name: 'tokensave_search', arguments: failing });
  assert.match(suppressed.error.message, /suppressed/);
  const searchCalls = fs.readFileSync(argsLog, 'utf8').split('\n').filter(line => line.includes('"failure":"permission denied"'));
  assert.equal(searchCalls.length, 3, 'the in-flight failure was not stored for the restored state');
});
