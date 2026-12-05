// Writes demo query logs in Blocky's formats to dev/data/:
//   dev/data/querylog.db   SQLite, as written by Blocky's sqlite query log
//   dev/data/csv/*.log     CSV, as written by Blocky's csv query log
// Usage: node dev/seed.js [days=8] [queriesPerHour=600]

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { SQLITE_SCHEMA, SQL_COLUMNS, generateEntries, goTimeString, sqlValues, toCsvFiles } from './generate.js';

const days = Number(process.argv[2] ?? 8);
const perHour = Number(process.argv[3] ?? 600);
const dir = fileURLToPath(new URL('./data/', import.meta.url));

const to = Date.now();
const entries = generateEntries({ from: to - days * 86_400_000, to, perHour });

mkdirSync(dir, { recursive: true });
rmSync(`${dir}querylog.db`, { force: true });
const db = new DatabaseSync(`${dir}querylog.db`);
for (const stmt of SQLITE_SCHEMA) db.exec(stmt);
const insert = db.prepare(`INSERT INTO log_entries (${SQL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
db.exec('BEGIN');
for (const e of entries) insert.run(...sqlValues(e, goTimeString(e.time)));
db.exec('COMMIT');
db.close();

rmSync(`${dir}csv`, { recursive: true, force: true });
mkdirSync(`${dir}csv`, { recursive: true });
for (const [name, content] of toCsvFiles(entries)) writeFileSync(`${dir}csv/${name}`, content);

console.log(`Wrote ${entries.length} entries over ${days} days to ${dir}querylog.db and ${dir}csv/`);
