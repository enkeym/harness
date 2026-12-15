import fs from 'node:fs';
import path from 'node:path';
import { writeWithBackup } from './install-files.mjs';

const legacyEnvSource = /^(?:\[\s*-f\s+["']?(?:\$HOME|\$\{HOME\})\/\.config\/harness\/env["']?\s*\]\s*&&\s*)?(?:\.|source)\s+["']?(?:\$HOME|\$\{HOME\})\/\.config\/harness\/env["']?$/;

function isLegacyEnvSource(line) {
  return legacyEnvSource.test(line.trim());
}

function startupTargets(home, env, platform) {
  const shell = path.basename(env.SHELL || 'bash');
  if (!['bash', 'zsh', 'sh'].includes(shell)) return null;
  const targets = [shell === 'zsh' ? path.join(env.ZDOTDIR || home, '.zshenv') : path.join(home, shell === 'sh' ? '.profile' : '.bashrc')];
  if (shell === 'bash' && platform === 'darwin') {
    targets.push(['.bash_profile', '.bash_login', '.profile'].map(name => path.join(home, name)).find(file => fs.existsSync(file)) || path.join(home, '.bash_profile'));
  }
  return targets;
}

export function installShell(home, check, env = process.env, platform = process.platform) {
  const targets = startupTargets(home, env, platform);
  if (!targets) {
    console.error(`✗ Shell ${path.basename(env.SHELL || 'bash')}: настройте загрузку окружения harness вручную`);
    return 1;
  }
  return targets.reduce((drift, target) => drift + installStartup(target, check), 0);
}

export function uninstallShell(home, check, env = process.env, platform = process.platform) {
  const targets = startupTargets(home, env, platform);
  if (!targets) return 0;
  return targets.reduce((drift, target) => drift + uninstallStartup(target, check), 0);
}

function installStartup(target, check) {
  if (!fs.existsSync(target)) {
    try {
      if (fs.lstatSync(target).isSymbolicLink()) throw new Error(`Dangling startup link preserved: ${target}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const source = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const bootstrap = '[ -f "$HOME/.config/harness/bashrc" ] && . "$HOME/.config/harness/bashrc"\n';
  const user = source.split(/(?<=\n)/)
    .filter(line => line.trimEnd() !== bootstrap.trimEnd() && !isLegacyEnvSource(line))
    .join('');
  const desired = bootstrap + user;
  if (source === desired) return 0;
  if (check) {
    console.error(`✗ ${target} — загрузка harness до выхода из неинтерактивной оболочки`);
    return 1;
  }
  writeWithBackup(target, desired);
  console.log(`✓ ${target} — окружение harness`);
  return 0;
}

function uninstallStartup(target, check) {
  if (!fs.existsSync(target)) return 0;
  const source = fs.readFileSync(target, 'utf8');
  const bootstrap = '[ -f "$HOME/.config/harness/bashrc" ] && . "$HOME/.config/harness/bashrc"\n';
  const desired = source.split(/(?<=\n)/)
    .filter(line => line.trimEnd() !== bootstrap.trimEnd() && !isLegacyEnvSource(line))
    .join('');
  if (source === desired) return 0;
  if (check) {
    console.error(`✗ ${target} — загрузка harness должна быть удалена`);
    return 1;
  }
  writeWithBackup(target, desired);
  console.log(`✓ ${target} — загрузка harness удалена`);
  return 0;
}
