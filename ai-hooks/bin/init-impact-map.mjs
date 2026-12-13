#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { repoRootOr } from '../state-core.mjs';
import { MAP_DIR, INDEX_NAME, LEGACY_MAP } from '../links-core.mjs';

const INDEX_SKELETON = `# Карта скрытых связей — индекс

Связи, которых нет в графе вызовов: «тронул X → проверь Y, потому что Z».
На impact-проходе открывай по этому индексу домены, чьи \`paths:\` совпадают
с затронутыми файлами. Формат строки:
\`- <домен> — <файл>.md — <одна фраза>\`, проверка ссылок и глобов:
\`node ~/.ai-hooks/bin/check-impact-map.mjs\`.
`;

const args = process.argv.slice(2);
const directory = path.resolve(args.find((arg) => arg !== '--reseed') || process.cwd());
const say = (line) => process.stdout.write(`${line}\n`);

if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
  say(`карта: нет каталога проекта ${directory}`);
  process.exit(1);
}

const root = repoRootOr(directory);
if (fs.existsSync(path.join(root, MAP_DIR))) {
  say(`карта: ${MAP_DIR} — уже есть`);
  process.exit(0);
}

if (fs.existsSync(path.join(root, LEGACY_MAP))) {
  say(`карта: ${LEGACY_MAP} — плоская, разбить на INDEX.md и файлы сущностей`);
  process.exit(1);
}

const indexFile = path.join(root, MAP_DIR, INDEX_NAME);
if (args.includes('--reseed')) {
  say(`карта: ${MAP_DIR} — карты нет; запустите /impact-map без --reseed`);
  process.exit(0);
}

fs.mkdirSync(path.dirname(path.dirname(indexFile)), { recursive: true });
try {
  fs.mkdirSync(path.dirname(indexFile));
  fs.writeFileSync(indexFile, INDEX_SKELETON, { flag: 'wx' });
  say(`карта: создана ${MAP_DIR}/${INDEX_NAME}`);
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  say(`карта: ${MAP_DIR} — уже есть`);
}
