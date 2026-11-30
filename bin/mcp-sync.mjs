import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome } from './home-path.mjs';
import { good, warn, bad } from './report.mjs';
import { resolveCommand } from './command-path.mjs';
import { loadEnv } from './env.mjs';

const HARNESS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVERS = path.join(HARNESS, 'mcp', 'servers.json');
const LOCAL_ENV = path.join(HARNESS, '.env.local');
const CHECK = process.argv.includes('--check');
const args = process.argv.slice(2);
if (args.some(arg => arg !== '--check')) {
  console.error('Использование: node bin/mcp-sync.mjs [--check]');
  process.exit(2);
}

let drift = 0;


const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function ensureLocalEnvPermissions() {
  if (!fs.existsSync(LOCAL_ENV)) return;
  const mode = fs.statSync(LOCAL_ENV).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    if (CHECK) {
      drift++;
      warn('.env.local — требуются приватные права доступа (600)');
    } else {
      fs.chmodSync(LOCAL_ENV, 0o600);
      warn('.env.local — права доступа ограничены владельцем (600)');
    }
  }
}

ensureLocalEnvPermissions();
const resolvedEnv = loadEnv({ harnessRoot: HARNESS });
function serverEnv(name, configuredEnv = {}) {
  const prefix = `${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_MCP_`;
  const local = Object.fromEntries(Object.entries(resolvedEnv).filter(([key, value]) => value && key.startsWith(prefix)));
  return { ...local, ...configuredEnv };
}

const servers = {};
const unresolved = new Set();
for (const [name, s] of Object.entries(readJson(SERVERS))) {
  const command = resolveCommand(s.command);
  if (!command) {
    bad(`${name} — команда ${s.command} не найдена в PATH, сервер пропущен`);
    unresolved.add(name);
    continue;
  }
  servers[name] = { command, args: (s.args ?? []).map(expandHome), env: serverEnv(name, s.env ?? {}) };
}
const canonicalJson = (value) => JSON.stringify(value, (_key, item) => (
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item
));
const sameJson = (a, b) => canonicalJson(a) === canonicalJson(b);

const opencodeEnvironment = (name, environment) => {
  const keys = new Set(Object.keys(environment));
  if (name === 'playwright' && resolvedEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN) keys.add('PLAYWRIGHT_MCP_EXTENSION_TOKEN');
  return Object.fromEntries([...keys].sort().map((key) => {
    const value = environment[key];
    return [key, typeof value === 'string' && /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/.test(value) ? value : `{env:${key}}`];
  }));
};

async function syncOpenCode() {
  const { loadConfig, writeConfig } = await import('../opencode/config.mjs');
  const { settings, current } = loadConfig();
  current.mcp ??= {};
  current.mcp.servers ??= {};
  let changed = false;
  for (const [name, server] of Object.entries(servers)) {
    const have = current.mcp.servers[name];
    const environment = opencodeEnvironment(name, { ...server.env, ...have?.environment });
    const command = [server.command, ...server.args];
    const desired = { ...have, type: 'local', command, environment };
    delete desired.url;
    if (sameJson(have, desired)) { good(name); continue; }
    drift++;
    if (CHECK) { warn(`${name} — требуется синхронизация OpenCode`); continue; }
    current.mcp.servers[name] = desired;
    changed = true;
    good(`${name} — зарегистрирован в OpenCode`);
  }
  if (changed) {
    writeConfig(settings, current);
  }
}

await syncOpenCode();
process.exit(unresolved.size || (CHECK && drift > 0) ? 1 : 0);
