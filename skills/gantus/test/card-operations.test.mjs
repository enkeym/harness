import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  boardFixture, boardPath, bootstrapPath, gantusEnv, identity, runCli, sendJson,
  startServer, task
} from './helpers.mjs';

const attachmentsPath = '/api/attachments/12';
const checklistPath = '/api/data/tasks/12/checklist';
const fileContent = 'test report bytes';
const attachment = {
  id: '98', taskId: '12', name: 'Отчёт; Q4.docx',
  url: `/uploads/${encodeURIComponent('Отчёт; Q4.docx')}`,
  mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  size: Buffer.byteLength(fileContent), kind: 'file',
  createdAt: '2026-11-25T10:00:00Z', expiresAt: '2026-12-25T10:00:00Z'
};

async function fixture(t, routes, { tasks = [task(12)], comments = true } = {}) {
  const server = await startServer((req, res, body) => {
    if (req.method === 'GET') {
      if (req.url === '/api/auth/me') return sendJson(res, 200, identity);
      if (req.url === boardPath) return sendJson(res, 200, boardFixture(tasks));
      if (req.url === bootstrapPath) {
        return sendJson(res, 200, {
          departments: [{ id: 'dept-1', tag: 'STR', teamComments: { Команда: comments } }],
          tasks
        });
      }
    }
    const handler = routes[`${req.method} ${req.url}`];
    return handler ? handler(res, body) : sendJson(res, 404);
  });
  t.after(() => server.close());
  return {
    requests: server.requests,
    run: (...args) => runCli(args, { env: gantusEnv(server.url) })
  };
}

function resultOf(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gantus-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('attach uploads one multipart file and confirms the new item on the exact card', async (t) => {
  const file = path.join(temporaryDirectory(t), 'Отчёт; "Q4".docx');
  const uploadedItem = { ...attachment, name: 'Отчёт; %22Q4%22.docx' };
  fs.writeFileSync(file, fileContent);
  let uploaded = false;
  const api = await fixture(t, {
    [`GET ${attachmentsPath}`]: (res) => sendJson(res, 200, uploaded ? [uploadedItem] : []),
    [`POST ${attachmentsPath}`]: (res) => {
      uploaded = true;
      sendJson(res, 201);
    }
  });

  const result = resultOf(await api.run('attach', '--key', 'STR-12', '--file', file));

  assert.deepEqual(result, { taskKey: 'STR-12', attachmentId: '98', name: uploadedItem.name, size: attachment.size });
  assert.deepEqual(api.requests.slice(-3).map(({ method }) => method), ['GET', 'POST', 'GET']);
  const post = api.requests.at(-2);
  assert.equal(post.url, attachmentsPath);
  assert.equal(post.headers.cookie, 'session=test-cookie');
  assert.match(post.headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.ok(post.body.includes(`name="files"; filename="${uploadedItem.name}"`));
  assert.ok(post.body.includes(`Content-Type: ${attachment.mime}\r\n`));
  assert.ok(post.body.includes(`\r\n\r\n${fileContent}\r\n`));
});

test('attach rejects unsupported files and protected cards and does not retry an unconfirmed upload', async (t) => {
  const dir = temporaryDirectory(t);
  const file = path.join(dir, 'report.xlsx');
  const pdf = path.join(dir, 'report.pdf');
  const large = path.join(dir, 'large.docx');
  for (const name of [file, pdf, large]) fs.writeFileSync(name, fileContent);
  fs.truncateSync(large, 150 * 1024 * 1024 + 1);
  const protectedCard = await fixture(t, {}, { tasks: [task(12, { editProtected: true })] });
  const api = await fixture(t, {
    [`GET ${attachmentsPath}`]: (res) => sendJson(res, 200, []),
    [`POST ${attachmentsPath}`]: (res) => sendJson(res, 201, {})
  });

  for (const name of [pdf, large, dir]) {
    const invalid = await api.run('attach', '--key', 'STR-12', '--file', name);
    assert.equal(invalid.status, 2, invalid.stderr);
  }
  assert.equal(api.requests.length, 0);

  const forbidden = await protectedCard.run('attach', '--key', 'STR-12', '--file', file);
  assert.equal(forbidden.status, 1, forbidden.stderr);
  assert.match(forbidden.stderr, /правка недоступна/);
  assert.ok(protectedCard.requests.every(({ method }) => method === 'GET'));

  const unconfirmed = await api.run('attach', '--key', 'STR-12', '--file', file);
  assert.equal(unconfirmed.status, 1, unconfirmed.stderr);
  assert.match(unconfirmed.stderr, /не повторяй/);
  assert.equal(api.requests.filter(({ method }) => method === 'POST').length, 1);
});

test('attachment commands expose metadata, download without overwriting and delete only a listed id', async (t) => {
  const out = path.join(temporaryDirectory(t), 'report.docx');
  const content = Buffer.from([0x50, 0x4b, 0x00, 0xff]);
  const item = { ...attachment, size: content.length };
  let removed = false;
  const api = await fixture(t, {
    [`GET ${attachmentsPath}`]: (res) => sendJson(res, 200, removed ? [] : [item]),
    [`GET ${attachment.url}`]: (res) => res.end(content),
    'DELETE /api/attachments/98': (res) => {
      removed = true;
      sendJson(res, 204);
    }
  });
  const key = ['--key', 'STR-12'];
  const id = ['--id', '98'];

  const list = resultOf(await api.run('attachments', ...key));
  assert.deepEqual(list.attachments.map(({ id, name }) => ({ id, name })), [{ id: '98', name: attachment.name }]);
  assert.equal(Object.hasOwn(list.attachments[0], 'url'), false);

  const download = resultOf(await api.run('download-attachment', ...key, ...id, '--out', out));
  assert.equal(download.attachmentId, '98');
  assert.deepEqual(fs.readFileSync(out), content);
  assert.equal((await api.run('download-attachment', ...key, ...id, '--out', out)).status, 2);
  const invalidOut = await api.run('download-attachment', ...key, ...id, '--out', path.join(out, 'nested.docx'));
  assert.equal(invalidOut.status, 2, invalidOut.stderr);
  assert.equal(api.requests.filter(({ url }) => url === attachment.url).length, 1);

  assert.equal((await api.run('remove-attachment', ...key, ...id)).status, 2);
  assert.equal((await api.run('remove-attachment', ...key, '--id', '99', '--confirm', 'yes')).status, 1);
  assert.equal(api.requests.some(({ method }) => method === 'DELETE'), false);
  assert.deepEqual(resultOf(await api.run('remove-attachment', ...key, ...id, '--confirm', 'yes')), {
    taskKey: 'STR-12', attachmentId: '98', removed: true
  });
  assert.deepEqual(api.requests.filter(({ method }) => method === 'DELETE').map(({ url }) => url), ['/api/attachments/98']);
});

test('download cannot follow a server-supplied foreign URL or leave a partial output', async (t) => {
  const dir = temporaryDirectory(t);
  const out = path.join(dir, 'report.docx');
  let url = 'http://example.invalid/uploads/report.docx';
  const api = await fixture(t, {
    [`GET ${attachmentsPath}`]: (res) => sendJson(res, 200, [{ ...attachment, url }]),
    [`GET ${attachment.url}`]: (res) => res.end('short')
  });
  const args = ['download-attachment', '--key', 'STR-12', '--id', '98', '--out', out];

  const rejected = await api.run(...args);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /адрес вложения/);
  assert.equal(api.requests.some((request) => request.url === attachment.url), false);
  url = '/uploads/%2e%2e%2fother';
  const escaped = await api.run(...args);
  assert.equal(escaped.status, 1, escaped.stderr);
  assert.match(escaped.stderr, /адрес вложения/);
  assert.ok(api.requests.every((request) => !request.url.startsWith('/uploads/')));
  url = attachment.url;
  const partial = await api.run(...args);
  assert.equal(partial.status, 1, partial.stderr);
  assert.match(partial.stderr, /размер/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('read commands show board columns, scoped comments and activity without raw responses', async (t) => {
  const api = await fixture(t, {
    'GET /api/data/tasks/12/comments': (res) => sendJson(res, 200, [{ body: 'QA notes', authorId: 7 }]),
    'GET /api/data/tasks/12/activity': (res) => sendJson(res, 200, [
      { action: 'created', at: '2026-11-25T10:00:00Z', actor: 'Employee', detail: null }
    ])
  });
  const disabled = await fixture(t, {}, { comments: false });

  const columns = resultOf(await api.run('columns'));
  assert.deepEqual(columns.columns.map(({ id }) => id), boardFixture().columns.map(({ id }) => id));
  assert.deepEqual(resultOf(await api.run('list-cards', '--column', 'col-todo')).cards, [
    { taskKey: 'STR-12', name: 'Задача 12', columnId: 'col-todo', priority: 'P2' }
  ]);
  assert.equal((await api.run('list-cards', '--column', 'missing')).status, 1);
  assert.deepEqual(resultOf(await api.run('comments', '--key', 'STR-12')), {
    taskKey: 'STR-12', comments: [{ body: 'QA notes' }]
  });
  assert.deepEqual(resultOf(await api.run('activity', '--key', 'STR-12')), {
    taskKey: 'STR-12', activity: [{ action: 'created', at: '2026-11-25T10:00:00Z' }]
  });
  assert.equal((await disabled.run('comments', '--key', 'STR-12')).status, 1);
  assert.ok(disabled.requests.every(({ url }) => !url.endsWith('/comments')));
  assert.ok(api.requests.every(({ method }) => method === 'GET'));
});

test('checklist operations add and set an item by id without toggling or editing another card', async (t) => {
  const items = [];
  const api = await fixture(t, {
    [`GET ${checklistPath}`]: (res) => sendJson(res, 200, items),
    [`POST ${checklistPath}`]: (res, body) => {
      items.push({ id: 'cl-1', taskId: '12', text: JSON.parse(body).text, done: false, position: 0 });
      sendJson(res, 201);
    },
    'GET /api/data/tasks/124/checklist': (res) => sendJson(res, 200, []),
    'PATCH /api/data/checklist/cl-1': (res, body) => {
      Object.assign(items[0], JSON.parse(body));
      sendJson(res, 200, items[0]);
    }
  }, { tasks: [task(12), task(123, { editProtected: true }), task(124)] });
  const key = ['--key', 'STR-12'];
  const changes = ['--id', 'cl-1', '--text', 'Verify report', '--done', 'true'];
  const update = ['checklist-update', ...key, ...changes];

  const protectedAdd = await api.run('checklist-add', '--key', 'STR-123', '--text', 'Check report');
  assert.match(protectedAdd.stderr, /правка недоступна/);
  const protectedUpdate = await api.run('checklist-update', '--key', 'STR-123', ...changes);
  assert.match(protectedUpdate.stderr, /правка недоступна/);
  assert.ok(api.requests.every(({ method }) => method === 'GET'));
  assert.equal((await api.run(...update)).status, 1);
  assert.deepEqual(resultOf(await api.run('checklist-add', ...key, '--text', 'Check report')).item, {
    id: 'cl-1', text: 'Check report', done: false, position: 0
  });
  const foreignUpdate = await api.run('checklist-update', '--key', 'STR-124', ...changes);
  assert.match(foreignUpdate.stderr, /пункт чек-листа не найден/);
  assert.equal(resultOf(await api.run(...update)).updated, true);
  assert.equal(resultOf(await api.run(...update)).updated, false);
  assert.deepEqual(resultOf(await api.run('checklist', ...key)).items, [
    { id: 'cl-1', text: 'Verify report', done: true, position: 0 }
  ]);
  assert.deepEqual(api.requests.filter(({ method }) => method === 'PATCH').map(({ url, body }) => [url, JSON.parse(body)]),
    [['/api/data/checklist/cl-1', { text: 'Verify report', done: true }]]);
});
