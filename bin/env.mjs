import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const harnessRoot = () => path.resolve(import.meta.dirname, '..');

export const harnessEnvFile = () => path.join(os.homedir(), '.config/harness/env');

export function readEnvFile(file) {
  const env = {};
  if (!fs.existsSync(file)) return env;

  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const [index, source] of lines.entries()) {
    const line = source.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new Error(`${file}:${index + 1} — ожидается NAME=VALUE`);

    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '');
    }
    env[match[1]] = value;
  }
  return env;
}

export function loadEnv({ harnessRoot, env = process.env } = {}) {
  if (env.HARNESS_AUTOPILOT_ISOLATED_ENV === "1") return Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === "string"));
  const merged = {};
  if (harnessRoot) Object.assign(merged, readEnvFile(path.join(harnessRoot, '.env.local')));
  Object.assign(merged, readEnvFile(harnessEnvFile()));
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') merged[key] = value;
  }
  return merged;
}

export function resolveEnv(name, options) {
  return loadEnv(options)[name] || undefined;
}
