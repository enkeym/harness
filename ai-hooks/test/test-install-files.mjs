import './env-isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installShell, uninstallShell } from '../../bin/shell-install.mjs';
import { harnessLinks, installDefaults, installLink } from '../../bin/install-files.mjs';
import { runInstaller, sandbox as installerSandbox } from './opencode-support.mjs';

function sandbox(t) {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-install-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('bash bootstrap moves ahead of early return without duplicates or losing user bytes', t => {
  const home = sandbox(t);
  const file = path.join(home, '.bashrc');
  const bootstrap = '[ -f "$HOME/.config/harness/bashrc" ] && . "$HOME/.config/harness/bashrc"\n';
  const user = 'case $- in *i*) ;; *) return;; esac\nexport PERSONAL=value\n';
  fs.writeFileSync(file, user + bootstrap + bootstrap);

  assert.equal(installShell(home, true, { SHELL: '/bin/bash' }), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), user + bootstrap + bootstrap);
  installShell(home, false, { SHELL: '/bin/bash' });
  assert.equal(fs.readFileSync(file, 'utf8'), bootstrap + user);
  const names = fs.readdirSync(home);
  installShell(home, false, { SHELL: '/bin/bash' });
  assert.deepEqual(fs.readdirSync(home), names);
});

test('shell bootstrap removes legacy env sourcing so .env is not overridden', t => {
  const home = sandbox(t);
  const file = path.join(home, '.bashrc');
  const bootstrap = '[ -f "$HOME/.config/harness/bashrc" ] && . "$HOME/.config/harness/bashrc"\n';
  const legacy = '[ -f "$HOME/.config/harness/env" ] && . "$HOME/.config/harness/env"\n';
  const user = 'export PERSONAL=value\n';
  fs.writeFileSync(file, bootstrap + user + legacy);

  assert.equal(installShell(home, true, { SHELL: '/bin/bash' }), 1);
  installShell(home, false, { SHELL: '/bin/bash' });
  assert.equal(fs.readFileSync(file, 'utf8'), bootstrap + user);
  assert.equal(installShell(home, true, { SHELL: '/bin/bash' }), 0);

  fs.writeFileSync(file, `${bootstrap}${user}${legacy}`);
  uninstallShell(home, false, { SHELL: '/bin/bash' });
  assert.equal(fs.readFileSync(file, 'utf8'), user);
});

test('zsh uses ZDOTDIR and does not create bash startup files', t => {
  const home = sandbox(t);
  const dotdir = path.join(home, 'zsh config');
  fs.mkdirSync(dotdir);
  fs.writeFileSync(path.join(dotdir, '.zshenv'), 'export PERSONAL=value\n');
  const env = { SHELL: '/bin/zsh', ZDOTDIR: dotdir };

  installShell(home, false, env);
  const text = fs.readFileSync(path.join(dotdir, '.zshenv'), 'utf8');
  assert.ok(text.endsWith('export PERSONAL=value\n'));
  assert.equal(fs.existsSync(path.join(home, '.bashrc')), false);
  assert.equal(installShell(home, true, env), 0);
});

test('unsupported shell fails without creating unrelated startup files', t => {
  const home = sandbox(t);
  assert.equal(installShell(home, false, { SHELL: '/bin/fish' }), 1);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('defaults preserve personal configuration and bootstrap missing files only', t => {
  const home = sandbox(t);
  const target = path.join(home, 'config.toml');
  const source = path.join(home, 'source.toml');
  fs.writeFileSync(source, 'upload_enabled = false\n');
  assert.equal(installDefaults(target, source, true), 1);
  assert.equal(fs.existsSync(target), false);
  installDefaults(target, source, false);
  fs.writeFileSync(target, 'upload_enabled = true\ncustom = "personal"\n');
  installDefaults(target, source, false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'upload_enabled = true\ncustom = "personal"\n');
});

test('dangling configuration and shell links do not create their missing referents', t => {
  const home = sandbox(t);
  const missing = path.join(home, 'missing');
  const source = path.join(home, 'source');
  const config = path.join(home, 'config.toml');
  fs.writeFileSync(source, 'defaults');
  fs.symlinkSync(missing, config);
  fs.symlinkSync(missing, path.join(home, '.bashrc'));

  assert.throws(() => installDefaults(config, source, false), /Dangling/);
  assert.throws(() => installShell(home, false, { SHELL: '/bin/bash' }), /Dangling/);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(fs.readlinkSync(config), missing);
});

test('CLI warns about exact legacy links without drift, writes or touching foreign links', t => {
  const home = installerSandbox(t);
  const directory = path.join(home, 'opencode');
  fs.mkdirSync(directory, { recursive: true });
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'opencode'), '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "--version" ]\n', { mode: 0o755 });
  const run = runInstaller(home, { PATH: bin + path.delimiter + process.env.PATH });
  const installed = run(directory);
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);

  const root = path.resolve(import.meta.dirname, '../..');
  const legacyTarget = path.join(root, 'bin/autopilot');
  const legacy = ['agent', 'autopilot'].map(name => path.join(home, '.local/bin', name));
  for (const link of legacy) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(legacyTarget, link);
  }
  const foreign = path.join(home, '.local/bin/foreign');
  const foreignTarget = path.join(home, 'own-tool');
  fs.writeFileSync(foreignTarget, 'user');
  fs.symlinkSync(foreignTarget, foreign);
  const links = [...legacy, foreign];
  const targets = new Map(links.map(link => [link, fs.readlinkSync(link)]));
  const settings = path.join(directory, 'opencode.jsonc');
  const content = fs.readFileSync(settings, 'utf8');
  const mtime = fs.statSync(settings, { bigint: true }).mtimeNs;

  const checked = run(directory, '--check');
  assert.equal(checked.status, 0, checked.stderr + checked.stdout);
  for (const link of legacy) assert.ok(checked.stderr.includes(link), checked.stderr);
  assert.doesNotMatch(checked.stderr, /\.local\/bin\/foreign|own-tool/);
  for (const link of links) assert.equal(fs.readlinkSync(link), targets.get(link));
  assert.equal(fs.readFileSync(settings, 'utf8'), content);
  assert.equal(fs.statSync(settings, { bigint: true }).mtimeNs, mtime);

  const reinstalled = run(directory);
  assert.equal(reinstalled.status, 0, reinstalled.stderr + reinstalled.stdout);
  for (const link of legacy) assert.ok(reinstalled.stderr.includes(link), reinstalled.stderr);
  assert.doesNotMatch(reinstalled.stderr, /\.local\/bin\/foreign|own-tool/);
  for (const link of links) assert.equal(fs.readlinkSync(link), targets.get(link));
  assert.equal(fs.readFileSync(settings, 'utf8'), content);
  assert.equal(fs.statSync(settings, { bigint: true }).mtimeNs, mtime);
});

test('link conflicts preserve active user directories, files and dangling links', t => {
  const home = sandbox(t);
  const source = path.join(home, 'source');
  fs.mkdirSync(source);
  for (const name of ['directory', 'file', 'link']) {
    const target = path.join(home, name);
    if (name === 'directory') fs.mkdirSync(target);
    else if (name === 'file') fs.writeFileSync(target, 'personal');
    else fs.symlinkSync(path.join(home, 'missing'), target);
    assert.equal(installLink(target, source, false), 1);
    if (name === 'directory') assert.ok(fs.lstatSync(target).isDirectory());
    else if (name === 'file') assert.equal(fs.readFileSync(target, 'utf8'), 'personal');
    else assert.equal(fs.readlinkSync(target), path.join(home, 'missing'));
  }
  const target = path.join(home, 'managed');
  assert.equal(installLink(target, source, true), 1);
  assert.equal(fs.existsSync(target), false);
  assert.equal(installLink(target, source, false), 0);
  assert.equal(installLink(target, source, true), 0);
});

test('the installer exposes the tasker command through its wrapper', t => {
  const home = sandbox(t);
  const links = new Map(harnessLinks(home));

  assert.equal(links.get(path.join(home, '.local/bin/tasker')), 'bin/tasker');
  assert.equal(links.has(path.join(home, '.local/bin/agent')), false);
});

test('macOS bash updates the selected login profile and preserves user shell settings', t => {
  const home = sandbox(t);
  const target = path.join(home, '.bash_login');
  fs.writeFileSync(target, 'export PERSONAL=mac\n');
  const env = { SHELL: '/bin/bash' };

  assert.equal(installShell(home, false, env, 'darwin'), 0);
  assert.ok(fs.readFileSync(target, 'utf8').endsWith('export PERSONAL=mac\n'));
  assert.equal(fs.existsSync(path.join(home, '.bash_profile')), false);
  assert.equal(fs.existsSync(path.join(home, '.zshenv')), false);
  assert.equal(installShell(home, true, env, 'darwin'), 0);
});
