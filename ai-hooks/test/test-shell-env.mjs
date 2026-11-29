import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installShell } from '../../bin/shell-install.mjs';
import { apiFixture, boardFixture, initRepo, remote, startServer, task } from '../../skills/gantus/test/helpers.mjs';

const repo = path.resolve(import.meta.dirname, '../..');
const gantusCli = path.join(repo, 'skills/gantus/scripts/gantus.mjs');
const hasZsh = spawnSync('zsh', ['-f', '--version'], { encoding: 'utf8' }).status === 0;

function sandbox(t, shell = 'bash') {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-shell-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.config/harness'), { recursive: true });
  fs.symlinkSync(path.join(repo, 'shell/harness.bash'), path.join(home, '.config/harness/bashrc'));
  assert.equal(installShell(home, false, { SHELL: `/bin/${shell}` }), 0);
  return home;
}

function settings(home, text) {
  fs.writeFileSync(path.join(home, '.config/harness/env'), text);
}

function canonicalSettings(home, text) {
  const directory = path.join(home, 'xdg/harness');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'env'), text);
}

function runBash(home, script, cwd = home, extra = {}, shell = 'bash') {
  return new Promise((resolve) => {
    const child = spawn(shell, ['-c', script, shell, process.execPath, gantusCli], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, ...extra }
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function allexportScript(before) {
  return `${before}. "$HOME/.bashrc"\ncase $- in *a*) printf 'allexport=on\\n' ;; *) printf 'allexport=off\\n' ;; esac\n`;
}

test('bash bootstrap exports unexported harness env for review lookup without writes', async (t) => {
  const home = sandbox(t);
  const cwd = initRepo(t, { branch: 'dev' });
  const tasks = [task(12, { name: 'Требования карточки', desc: 'Описание карточки' })];
  const api = await apiFixture(t, { tasks, board: boardFixture(tasks) });
  settings(home, [
    `GANTUS_BASE_URL=${api.server.url}`,
    'GANTUS_TEAM_ID=team-1',
    'GANTUS_SESSION_COOKIE=session=test-cookie',
    'GANTUS_USER_ID=7',
    `GANTUS_GIT_REMOTE=${remote}`,
    ''
  ].join('\n'));

  const result = await runBash(home, '. "$HOME/.bashrc"\n"$1" "$2" review-lookup --branch feature/STR-12\n', cwd);

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.configured, true);
  assert.equal(output.applicable, true);
  assert.equal(output.found, true);
  assert.equal(output.taskKey, 'STR-12');
  assert.equal(output.card.id, '12');
  assert.ok(api.server.requests.length > 0);
  assert.deepEqual(api.server.requests.map(({ method }) => method).filter((method) => method !== 'GET'), []);
  assert.deepEqual(api.writes(), []);
});

test('bash bootstrap leaves review lookup unconfigured without required settings or env file', async (t) => {
  const server = await startServer((req, res) => {
    res.writeHead(500);
    res.end();
  });
  t.after(() => server.close());

  for (const text of [undefined, `GANTUS_GIT_REMOTE=${remote}\n`]) {
    const home = sandbox(t);
    if (text !== undefined) settings(home, text);

    const result = await runBash(home, '. "$HOME/.bashrc"\n"$1" "$2" review-lookup --branch feature/STR-12\n');

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { configured: false });
    assert.deepEqual(server.requests, []);
  }
});

test('bash bootstrap reports a partial harness env by setting name without secrets or requests', async (t) => {
  const home = sandbox(t);
  const server = await startServer((req, res) => {
    res.writeHead(500);
    res.end();
  });
  t.after(() => server.close());
  settings(home, [
    `GANTUS_BASE_URL=${server.url}`,
    'GANTUS_SESSION_COOKIE=session=super-secret',
    ''
  ].join('\n'));

  const result = await runBash(home, '. "$HOME/.bashrc"\n"$1" "$2" review-lookup --branch feature/STR-12\n');

  assert.equal(result.status, 2);
  assert.match(result.stderr, /не настроено: GANTUS_TEAM_ID/);
  assert.equal(result.stderr.includes('super-secret'), false);
  assert.deepEqual(server.requests, []);
});

test('bash bootstrap keeps the previous allexport state around the sourced env', async (t) => {
  const defaultHome = sandbox(t);
  settings(defaultHome, 'HARNESS_TEST_SETTING=value\n');
  const defaultResult = await runBash(defaultHome, allexportScript(''));
  assert.equal(defaultResult.status, 0, defaultResult.stderr);
  assert.match(defaultResult.stdout, /allexport=off/);

  const presetHome = sandbox(t);
  settings(presetHome, 'HARNESS_TEST_SETTING=value\n');
  const presetResult = await runBash(presetHome, allexportScript('set -a\n'));
  assert.equal(presetResult.status, 0, presetResult.stderr);
  assert.match(presetResult.stdout, /allexport=on/);
});

test('sourcing the bootstrap leaves no exported scratch variables', async (t) => {
  for (const shell of ['bash', 'sh']) {
    const home = sandbox(t, shell);
    settings(home, 'HARNESS_TEST_SETTING=file\n');
    const bootstrap = JSON.stringify(path.join(repo, 'shell/harness.bash'));
    const result = await runBash(
      home,
      [
        'set -a',
        `. ${bootstrap}`,
        `. ${bootstrap}`,
        'env',
        ''
      ].join('\n'),
      home,
      {},
      shell
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^HARNESS_TEST_SETTING=file$/m);
    assert.doesNotMatch(result.stdout, /^harness_[A-Za-z0-9_]*=/m);
  }
});

test('exported readonly settings are not reassigned by the bootstrap', async (t) => {
  for (const shell of ['bash', 'sh']) {
    const home = sandbox(t, shell);
    canonicalSettings(home, 'HARNESS_TEST_SETTING=file\n');
    const startup = shell === 'bash' ? '. "$HOME/.bashrc"' : '. "$HOME/.profile"';
    const result = await runBash(
      home,
      [
        'HARNESS_READONLY=keep',
        'readonly HARNESS_READONLY',
        'export HARNESS_READONLY',
        shell === 'bash' ? 'set -e' : null,
        startup,
        'printf \'readonly=%s\\n\' "$HARNESS_READONLY"',
        'printf \'value=%s\\n\' "$HARNESS_TEST_SETTING"',
        ''
      ]
        .filter(line => line !== null)
        .join('\n'),
      home,
      { XDG_CONFIG_HOME: path.join(home, 'xdg') },
      shell
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /readonly=keep/);
    assert.match(result.stdout, /value=file/);
  }
});

test('the canonical XDG harness env is the only env file for bash and sh', async (t) => {
  for (const shell of ['bash', 'sh']) {
    const home = sandbox(t, shell);
    settings(home, 'HARNESS_TEST_SETTING=decoy\n');
    canonicalSettings(home, 'HARNESS_TEST_SETTING=canonical\n');
    const startup = shell === 'bash' ? '. "$HOME/.bashrc"' : '. "$HOME/.profile"';
    const result = await runBash(
      home,
      `${startup}\nprintf 'value=%s\\n' "$HARNESS_TEST_SETTING"\n`,
      home,
      { XDG_CONFIG_HOME: path.join(home, 'xdg') },
      shell
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /value=canonical/);
    assert.doesNotMatch(result.stdout, /value=decoy/);
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-install-startup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const xdg = path.join(home, 'xdg');
  const config = path.join(home, 'opencode');
  fs.mkdirSync(path.join(home, '.config/harness'), { recursive: true });
  settings(home, 'HARNESS_TEST_SETTING=decoy\n');
  canonicalSettings(home, 'HARNESS_TEST_SETTING=installed\n');
  const installed = spawnSync('bash', [path.join(repo, 'install.sh')], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      XDG_STATE_HOME: path.join(home, 'state'),
      XDG_DATA_HOME: path.join(home, 'data'),
      OPENCODE_CONFIG_DIR: config,
      SHELL: '/bin/bash'
    },
    encoding: 'utf8',
    timeout: 120000
  });
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  assert.equal(
    fs.realpathSync(path.join(home, '.config/harness/bashrc')),
    path.join(repo, 'shell/harness.bash')
  );
  const startup = await runBash(
    home,
    '. "$HOME/.bashrc"\nprintf \'value=%s\\n\' "$HARNESS_TEST_SETTING"\n',
    home,
    { XDG_CONFIG_HOME: xdg }
  );
  assert.equal(startup.status, 0, startup.stderr);
  assert.match(startup.stdout, /value=installed/);
  assert.doesNotMatch(startup.stdout, /value=decoy/);
});

test('an explicit process override wins over the canonical harness env with literals intact', async (t) => {
  for (const shell of ['bash', 'sh']) {
    const home = sandbox(t, shell);
    canonicalSettings(home, [
      "HARNESS_TEST_SETTING='file value'",
      "HARNESS_LITERAL='$HOME \"quoted\"'",
      'HARNESS_MULTILINE=file',
      'HARNESS_SECRET=super-secret',
      ''
    ].join('\n'));
    const startup = shell === 'bash' ? '. "$HOME/.bashrc"' : '. "$HOME/.profile"';
    const result = await runBash(
      home,
      [
        startup,
        'printf \'override=%s\\n\' "$HARNESS_TEST_SETTING"',
        'printf \'literal=%s\\n\' "$HARNESS_LITERAL"',
        'printf \'multiline=%s\\n\' "$HARNESS_MULTILINE"',
        'case $- in *a*) printf \'allexport=on\\n\' ;; *) printf \'allexport=off\\n\' ;; esac',
        ''
      ].join('\n'),
      home,
      {
        XDG_CONFIG_HOME: path.join(home, 'xdg'),
        HARNESS_TEST_SETTING: 'process value',
        HARNESS_MULTILINE: 'process first\nprocess second'
      },
      shell
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /override=process value/);
    assert.match(result.stdout, /literal=\$HOME "quoted"/);
    assert.match(result.stdout, /multiline=process first\nprocess second/);
    assert.match(result.stdout, /allexport=off/);
    assert.doesNotMatch(result.stdout, /super-secret/);
  }
});

test('zsh keeps canonical env, readonly, multiline and allexport intact', { skip: !hasZsh }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-zsh-env-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const marker = path.join(home, 'marker');
  fs.mkdirSync(path.join(home, '.config/harness'), { recursive: true });
  settings(home, 'HARNESS_TEST_SETTING=decoy\n');
  canonicalSettings(home, [
    'HARNESS_TEST_SETTING=canonical',
    'HARNESS_LITERAL=file',
    'HARNESS_MULTILINE=file',
    'HARNESS_SECRET=super-secret',
    'HARNESS_NEW=file',
    ''
  ].join('\n'));
  const script = [
    'set -e',
    'HARNESS_READONLY=keep',
    'readonly HARNESS_READONLY',
    'export HARNESS_READONLY',
    'set -a',
    `. ${JSON.stringify(path.join(repo, 'shell/harness.bash'))}`,
    'printf \'setting=%s\\n\' "$HARNESS_TEST_SETTING"',
    'printf \'literal=%s\\n\' "$HARNESS_LITERAL"',
    'printf \'multiline=%s\\n\' "$HARNESS_MULTILINE"',
    'printf \'readonly=%s\\n\' "$HARNESS_READONLY"',
    'printf \'new=%s\\n\' "$HARNESS_NEW"',
    'case $- in *a*) printf \'allexport=on\\n\' ;; *) printf \'allexport=off\\n\' ;; esac',
    '[ "$HARNESS_TEST_SETTING" = canonical ]',
    `[ "$HARNESS_LITERAL" = '$HOME "quoted" \`touch ${marker}\`' ]`,
    '[ "$HARNESS_MULTILINE" = "$(printf \'process first\\nprocess second\')" ]',
    '[ "$HARNESS_READONLY" = keep ]',
    ''
  ].join('\n');
  const result = spawnSync('zsh', ['-f', '-c', script, 'zsh'], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, 'xdg'),
      HARNESS_MULTILINE: 'process first\nprocess second',
      HARNESS_LITERAL: `$HOME "quoted" \`touch ${marker}\``
    },
    encoding: 'utf8',
    timeout: 20000
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /setting=canonical/);
  assert.match(result.stdout, /multiline=process first\nprocess second/);
  assert.match(result.stdout, /readonly=keep/);
  assert.match(result.stdout, /new=file/);
  assert.match(result.stdout, /allexport=on/);
  assert.doesNotMatch(result.stdout, /super-secret/);
  assert.equal(fs.existsSync(marker), false);
});

test('installer check neither executes nor requires the canonical harness env', (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-install-env-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const xdg = path.join(home, 'xdg');
  const config = path.join(home, 'opencode');
  const marker = path.join(home, 'marker');
  fs.mkdirSync(path.join(xdg, 'harness'), { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  const env = path.join(xdg, 'harness/env');
  const poisoned = `touch ${JSON.stringify(marker)}\nexit 9\n`;
  fs.writeFileSync(env, poisoned);
  const run = (...args) =>
    spawnSync('bash', [path.join(repo, 'install.sh'), ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: xdg,
        XDG_STATE_HOME: path.join(home, 'state'),
        OPENCODE_CONFIG_DIR: config,
        SHELL: '/bin/bash'
      },
      encoding: 'utf8',
      timeout: 30000
    });

  const installed = run();
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  assert.equal(fs.readFileSync(env, 'utf8'), poisoned);
  assert.equal(fs.existsSync(marker), false);

  const checked = run('--check');
  assert.equal(checked.status, 0, checked.stderr + checked.stdout);
  assert.equal(fs.readFileSync(env, 'utf8'), poisoned);
  assert.equal(fs.existsSync(marker), false);

  fs.rmSync(env);
  const withoutEnv = run('--check');
  assert.equal(withoutEnv.status, 0, withoutEnv.stderr + withoutEnv.stdout);
  assert.equal(fs.existsSync(marker), false);
});
