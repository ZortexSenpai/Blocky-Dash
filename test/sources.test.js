// Runs the shared query log suite against SQLite, PostgreSQL (PGlite, in-process)
// and CSV files. databases.test.js runs it against real database servers.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { SQLITE_SCHEMA, goTimeString, toCsvFiles } from '../dev/generate.js';
import { CsvSource } from '../server/sources/csv.js';
import { SqlSource } from '../server/sources/sql.js';
import { PG_SCHEMA, entries, insertEntries, pgPlaceholders, sourceSuite } from './helpers/source-suite.js';

const dir = mkdtempSync(join(tmpdir(), 'blocky-dash-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// SQLite, as Blocky's GORM SQLite writer lays it out (local time text with offset).
sourceSuite('sqlite source', async () => {
  const path = join(dir, 'querylog.db');
  const db = new DatabaseSync(path);
  for (const stmt of SQLITE_SCHEMA) db.exec(stmt);
  db.exec('BEGIN');
  await insertEntries(async (sql, params) => db.prepare(sql).run(...params), 'log_entries', goTimeString, { batch: 50 });
  db.exec('COMMIT');
  db.close();
  const ro = new DatabaseSync(path, { readOnly: true });
  return new SqlSource('sqlite', { exec: async (sql, params) => ro.prepare(sql).all(...params), close: async () => ro.close() });
});

sourceSuite('postgresql source (PGlite)', async () => {
  const pg = new PGlite();
  for (const stmt of PG_SCHEMA()) await pg.exec(stmt);
  await insertEntries((sql, params) => pg.query(sql, params), 'log_entries', (ms) => new Date(ms).toISOString(), {
    placeholders: pgPlaceholders,
  });
  return new SqlSource('postgresql', { exec: async (sql, params) => (await pg.query(sql, params)).rows, close: () => pg.close() });
});

// CSV files, as Blocky's csv writer names and formats them.
sourceSuite('csv source', async () => {
  const csvDir = join(dir, 'csv');
  mkdirSync(csvDir);
  for (const [name, content] of toCsvFiles(entries)) writeFileSync(join(csvDir, name), content);
  return new CsvSource(csvDir);
});
