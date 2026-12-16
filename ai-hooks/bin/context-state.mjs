// Private, versioned context accounting. No provider pricing assumptions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { mcpPolicy } from './mcp-policy.mjs';
import { readArtifactResult } from './context-artifact.mjs';

export const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
export const contextOutputDir = (stateDirectory = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state')) =>
  path.join(stateDirectory, 'harness/context-output');
export function redactDiagnostic(value) {
  return String(value)
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b(api[_-]?key|password|secret|access[_-]?token)\b(["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1$2[redacted]')
    .replace(/\b(?:sk-|ghp_|xox[baprs]-)[A-Za-z0-9_-]{12,}/g, '[redacted]');
}
export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(value)}\n`); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function classify(error, write = false) {
  if (write) return 'uncertain-write';
  const s = String(error?.message ?? error);
  if (/permission|denied|unauth|forbidden|401|403/i.test(s)) return 'permission';
  if (/ENOENT|not found|missing.*index|индекс.*не построен/i.test(s)) return 'missing';
  if (/(invalid|bad).*(arg|param|schema)|-32602/i.test(s)) return 'argument';
  if (/ECONNRESET|ETIMEDOUT|temporar|transport closed|database is (?:locked|busy|closed)|connection closed|SQLITE_(?:BUSY|LOCKED)/i.test(s)) return 'transport';
  return 'protocol';
}

export function utf8Prefix(text, bytes) {
  const data = Buffer.from(text);
  let end = Math.min(data.length, Math.max(0, bytes));
  while (end > 0 && end < data.length && (data[end] & 0xc0) === 0x80) end--;
  return data.subarray(0, end).toString('utf8');
}

// Only explicitly plain text may be bounded. JSON, MCP errors, images and
// structuredContent are returned intact; never parse warning-prefixed text as JSON.
export function plainTextResult(result, { anyText = false } = {}) {
  return result && !result.isError && !Object.hasOwn(result, 'structuredContent') && Array.isArray(result.content) &&
    result.content.every(b => {
      if (b.type !== 'text' || typeof b.text !== 'string') return false;
      if (anyText) return true;
      if (/^[\s]*[\[{]/.test(b.text)) return false;
      try { JSON.parse(b.text); return false; } catch { return true; }
    });
}

export const artifactMarker = /\r?\n\[full_result=([^;\r\n]+); bytes=(\d+); read with [^\r\n]*?harness_read_(?:result|artifact)\([^\r\n]+\]\s*$/;

function reusableArtifact(result, dir) {
  const root = path.resolve(dir);
  const joined = result.content.map(block => block.text).join('');
  const marker = artifactMarker.exec(joined);
  const preview = marker ? joined.slice(0, marker.index) : joined;
  if (!preview) return null;
  const candidates = [];
  if (typeof result._meta?.harnessFullResult === 'string')
    candidates.push([result._meta.harnessFullResult, Number(result._meta.originalTextBytes)]);
  for (const block of result.content) {
    const match = artifactMarker.exec(block.text);
    if (match) candidates.push([match[1], Number(match[2])]);
  }
  for (const [candidate, bytes] of candidates) {
    if (!Number.isFinite(bytes) || bytes < 0) continue;
    try {
      const artifact = readArtifactResult({ path: candidate, full: true }, root, 1);
      if (Buffer.byteLength(artifact.text) !== bytes) continue;
      if (!artifact.text.startsWith(preview)) continue;
      return { file: candidate, bytes };
    } catch { continue; }
  }
  return null;
}

function writeArtifact(result, dir, policy) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((fs.statSync(dir).mode & 0o077) !== 0) throw new Error('Artifact directory must be private');
  const file = path.join(dir, `${crypto.randomUUID()}.json`);
  atomicJson(file, result);
  // Bounded private artifact retention; keep the newest result even if it alone
  // exceeds the retention target. Its contents are never silently truncated.
  const artifacts = fs.readdirSync(dir).filter(name => /^[a-f0-9-]{36}\.json$/.test(name))
    .flatMap(name => {
      const file = path.join(dir, name);
      try { return [{ file, stat: fs.statSync(file) }]; }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    })
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  let retainedBytes = 0;
  let retainedCount = 0;
  for (const [index, item] of artifacts.entries()) {
    retainedBytes += item.stat.size;
    if (item.file !== file && Date.now() - item.stat.mtimeMs >= policy.artifactGraceMs &&
        (index >= policy.artifactCount || retainedBytes > policy.artifactBytes)) {
      try { fs.unlinkSync(item.file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      retainedBytes -= item.stat.size;
    } else retainedCount++;
  }
  if (retainedCount > policy.artifactCount || (retainedCount > 1 && retainedBytes > policy.artifactBytes)) {
    fs.unlinkSync(file);
    throw new Error('Artifact capacity occupied by recent results');
  }
  return file;
}

export function boundTextResult(result, budget, dir, policy = mcpPolicy, options) {
  if (!plainTextResult(result, options)) return result;
  const bytes = result.content.reduce((n, b) => n + Buffer.byteLength(b.text), 0);
  if (bytes <= budget) return result;
  const reused = options?.validatedArtifact ?? reusableArtifact(result, dir);
  const file = reused ? reused.file : writeArtifact(result, dir, policy);
  const fullBytes = reused ? reused.bytes : bytes;
  const fullHint = options?.suggestFullRead === false || fullBytes > (options?.fullReadMaxBytes ?? Infinity) ? '' : ' or full=true';
  const reader = options?.artifactReader ?? 'the harness read-result tool <server>_harness_read_result';
  const marker = `\n[full_result=${file}; bytes=${fullBytes}; read with ${reader}(path, offset, bytes)${fullHint}]`;
  const content = [];
  let remaining = Math.max(0, budget - Buffer.byteLength(marker));
  for (const block of result.content) {
    const text = utf8Prefix(block.text, remaining);
    remaining -= Buffer.byteLength(text);
    if (text) content.push({ ...block, text });
  }
  content.push({ type: 'text', text: marker });
  return { ...result, content, _meta: { ...result._meta, harnessFullResult: file, originalTextBytes: fullBytes } };
}

// One append-only reservation ledger per runner turn. appendFileSync is atomic
// for these small records; each adapter accounts all earlier reservations before
// deciding its allowance. JSON/errors/binary are explicitly outside this cap.
export function reserveTextBudget(file, requested, limit = mcpPolicy.turnBytes) {
  const id = crypto.randomUUID();
  fs.appendFileSync(file, `${id} ${requested}\n`, { mode: 0o600 });
  let used = 0;
  for (const line of fs.readFileSync(file, 'utf8').trim().split('\n')) {
    const [key, count] = line.split(' ');
    if (key === id) return Math.min(requested, Math.max(0, limit - used));
    used += Number(count) || 0;
  }
  throw new Error('Missing output reservation');
}
