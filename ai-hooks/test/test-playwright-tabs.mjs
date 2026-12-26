import './env-isolate.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { installTabRouting } from '../bin/playwright-tabs.mjs';

test('backend refuses a shadowing Playwright MCP version before loading its CLI', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-version-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@playwright/mcp', version: '0.0.1' }));
  fs.writeFileSync(path.join(dir, 'playwright-mcp'), 'throw Error("unexpected CLI")');
  const run = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../bin/playwright-backend.mjs')], {
    env: { ...process.env, PATH: dir }, encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Playwright MCP version mismatch/);
});

test('named tabs survive index changes, navigation errors and backend reconnect without replay', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'named-tabs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = dir;
  t.after(() => { if (original === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = original; });
  const pages = [];
  let serial = 0;
  const context = {
    async ensureBrowserContext() {},
    tabs: () => pages,
    async newTab() {
      const id = String(++serial);
      const tab = {
        page: {
          _connection: { toImpl: () => ({ delegate: { _targetId: id } }) },
          url: () => tab.address, isClosed: () => !pages.includes(tab),
          close: () => pages.splice(pages.indexOf(tab), 1),
        },
        waitForInitialized: async () => {},
      };
      pages.push(tab);
      return tab;
    },
  };
  class Backend {
    _context = context;
    async callTool(name, input) {
      const tab = await this._context.ensureTab();
      if (name === 'browser_navigate') {
        tab.address = input.url;
        if (input.url.endsWith('/error')) throw new Error('navigation failed');
      }
      if (name === 'browser_evaluate') tab.value = input.value;
      return { content: [{ type: 'text', text: tab.value }] };
    }
  }
  installTabRouting(Backend);
  const first = new Backend();
  const main = 'ses_one:main';
  const other = 'ses_two:main';
  const open = (backend, tabId, url = 'http://localhost/') => backend.callTool('browser_tabs', { action: 'new', tabId, url });
  const foreign = await context.newTab();
  foreign.address = 'http://localhost/';
  await Promise.all([open(first, main), open(first, main), open(first, other)]);
  assert.equal(serial, 3);
  await Promise.all([main, other].map(tabId => first.callTool('browser_evaluate', { tabId, value: tabId })));
  assert.deepEqual(pages.map(page => page.value), [undefined, main, other]);
  pages.reverse();
  const second = new Backend();
  assert.equal((await open(second, main)).content.at(-1).text, main);
  await second.callTool('browser_tabs', { tabId: main, action: 'close' });
  await assert.rejects(open(second, main, 'http://localhost/error'), /navigation failed/);
  assert.match((await open(second, main)).content[0].text, /\/error/);
  assert.equal(serial, 4);
  pages.pop();
  await assert.rejects(open(second, main), /unavailable/);
  assert.equal(serial, 4);
  assert.ok(pages.includes(foreign));
  const interrupted = 'ses_one:interrupted';
  const create = context.newTab;
  context.newTab = async () => {
    await create();
    throw new Error('connection lost');
  };
  await assert.rejects(open(second, interrupted), /connection lost/);
  context.newTab = create;
  await assert.rejects(open(new Backend(), interrupted), /uncertain/);
  assert.equal(serial, 5);
});

test('Playwright MCP routes parallel pages through Chromium', { skip: !process.env.PLAYWRIGHT_TEST_CHROMIUM, timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chromium-'));
  const server = http.createServer((req, res) => res.end(`<title>${req.url}</title><input>`));
  server.listen(0, 'localhost');
  await once(server, 'listening');
  const url = `http://localhost:${server.address().port}`;
  const catalog = JSON.parse(fs.readFileSync(new URL('../../mcp/playwright-tools.json', import.meta.url)));
  const pkg = catalog.args.find(arg => arg.startsWith('@playwright/mcp@'));
  const chrome = spawn(process.env.PLAYWRIGHT_TEST_CHROMIUM, ['--headless', '--remote-debugging-port=0', `--user-data-dir=${dir}/profile`]);
  t.after(() => { server.close(); chrome.kill(); });
  const endpoint = await new Promise((resolve, reject) => {
    chrome.once('exit', () => reject(new Error('Chromium exited')));
    createInterface({ input: chrome.stderr }).on('line', line => {
      if (line.startsWith('DevTools listening on ')) resolve(line.split(' ').at(-1));
    });
  });
  const start = () => spawn('npx', ['--offline', '-y', `--package=${pkg}`, '--', process.execPath,
    path.resolve(import.meta.dirname, '../bin/playwright-backend.mjs'), '--cdp-endpoint', endpoint], {
    env: { ...process.env, XDG_STATE_HOME: dir }, cwd: dir, stdio: ['pipe', 'pipe', 'inherit'],
  });
  let child = start();
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) await once(child, 'close');
    if (chrome.exitCode === null && !chrome.signalCode) await once(chrome, 'close');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const pending = new Map();
  let id = 0;
  const listen = () => createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  });
  async function rpc(method, params) {
    const current = ++id;
    const response = new Promise(resolve => pending.set(current, resolve));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: current, method, params }) + '\n');
    const message = await response;
    assert.ifError(message.error);
    assert.ok(!message.result.isError, JSON.stringify(message.result.content));
    return message.result.content?.map(item => item.text).join('\n');
  }
  async function initialize() {
    listen();
    await rpc('initialize', { protocolVersion: catalog.initialize.protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  }
  await initialize();
  const call = (name, tabId, args) => rpc('tools/call', { name, arguments: { tabId, ...args } });
  const ids = ['ses_fixture:main', 'ses_fixture:other'];
  const open = tabId => call('browser_tabs', tabId, { action: 'new', url: `${url}/${tabId}` });
  const responses = await Promise.all(ids.map(open));
  ids.forEach((tabId, index) => assert.ok(responses[index].includes(`${tabId}: ${url}/${tabId}`), responses[index]));
  await Promise.all(ids.map(tabId => call('browser_evaluate', tabId, { function: `() => window.saved = '${tabId}'` })));
  child.stdin.end();
  await once(child, 'close');
  child = start();
  await initialize();
  await open(ids[0]);
  await Promise.all(ids.map(async tabId => {
    const text = await call('browser_evaluate', tabId, { function: '() => window.saved' });
    assert.ok(text.includes(`"${tabId}"`), text);
  }));
  await call('browser_tabs', ids[0], { action: 'close' });
  assert.match(await call('browser_evaluate', ids[1], { function: '() => window.saved' }), /"ses_fixture:other"/);
  await open(ids[0]);
});
