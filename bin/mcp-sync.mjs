import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome } from './home-path.mjs';
import { good, warn, bad } from './report.mjs';
import { resolveCommand } from './command-path.mjs';
import { harnessEnvFile } from './env.mjs';

const HARNESS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVERS = path.join(HARNESS, 'mcp', 'servers.json');
const LOCAL_ENV = harnessEnvFile(HARNESS);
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

const servers = {};
const unresolved = new Set();
const dockerWriter = process.env.HARNESS_AUTOPILOT_ISOLATED_ENV === "1" &&
  Boolean(process.env.HARNESS_AUTOPILOT_WRITER);
for (const [name, s] of Object.entries(readJson(SERVERS))) {
  const command = resolveCommand(s.command);
  if (!command) {
    bad(`${name} — команда ${s.command} не найдена в PATH, сервер пропущен`);
    unresolved.add(name);
    continue;
  }
  const args = (s.args ?? []).map(expandHome);
  if (name === "playwright" && dockerWriter) args.splice(1, 0, "--playwright-headless");
  servers[name] = { command, args, env: s.env ?? {} };
}
const canonicalJson = (value) => JSON.stringify(value, (_key, item) => (
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item
));
const sameJson = (a, b) => canonicalJson(a) === canonicalJson(b);

const ENV_REFERENCE = /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
const opencodeEnvironment = (environment) => Object.fromEntries(
  Object.entries(environment)
    .filter(([, value]) => !(typeof value === 'string' && ENV_REFERENCE.test(value)))
    .sort(([a], [b]) => a.localeCompare(b))
);

async function syncOpenCode() {
  const { loadConfig, writeConfig } = await import('../opencode/config.mjs');
  const { settings, current } = loadConfig();
  current.mcp ??= {};
  current.mcp.servers ??= {};
  let changed = false;
  for (const [name, server] of Object.entries(servers)) {
    const have = current.mcp.servers[name];
    const environment = opencodeEnvironment({ ...server.env, ...have?.environment });
    const command = [server.command, ...server.args];
    const desired = { ...have, type: 'local', command };
    delete desired.url;
    if (name === 'playwright' && dockerWriter) desired.codemode = false;
    else if (have?.command?.includes('--playwright-headless')) delete desired.codemode;
    if (Object.keys(environment).length) desired.environment = environment;
    else delete desired.environment;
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
