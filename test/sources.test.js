// Runs the same generated query log through every source (SQLite, PostgreSQL via
// PGlite, CSV) and checks that each returns what the in-memory reference computes.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { SQLITE_SCHEMA, SQL_COLUMNS, generateEntries, goTimeString, sqlValues, toCsvFiles } from '../dev/generate.js';
import { parseLogQuery, parseStatsQuery } from '../server/range.js';
import { CsvSource, aggregate, matchesFilter } from '../server/sources/csv.js';
import { SqlSource } from '../server/sources/sql.js';

const NOW = Math.floor(Date.UTC(2026, 10, 20, 15, 37, 12) / 1000) * 1000;
const entries = generateEntries({ from: NOW - 9 * 86_400_000, to: NOW - 1000, perHour: 300, seed: 1 });

const dir = mkdtempSync(join(tmpdir(), 'blocky-dash-test-'));
const sources = {};

before(async () => {
  // SQLite, as Blocky's GORM SQLite writer lays it out.
  const sqlitePath = join(dir, 'querylog.db');
  const db = new DatabaseSync(sqlitePath);
  for (const stmt of SQLITE_SCHEMA) db.exec(stmt);
  const insert = db.prepare(`INSERT INTO log_entries (${SQL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  db.exec('BEGIN');
  for (const e of entries) insert.run(...sqlValues(e, goTimeString(e.time)));
  db.exec('COMMIT');
  db.close();
  const ro = new DatabaseSync(sqlitePath, { readOnly: true });
  sources.sqlite = new SqlSource('sqlite', { exec: async (sql, params) => ro.prepare(sql).all(...params), close: async () => ro.close() });

  // PostgreSQL (GORM maps time.Time to timestamptz and adds a bigserial id).
  const pg = new PGlite();
  await pg.exec(`CREATE TABLE log_entries (
    request_ts timestamptz NOT NULL, client_ip text, client_name text, duration_ms bigint, reason text,
    response_type text, question_type text, question_name text, effective_tldp text, answer text,
    response_code text, hostname text, id bigserial PRIMARY KEY)`);
  await pg.exec('CREATE INDEX idx_log_entries_request_ts ON log_entries (request_ts)');
  for (let i = 0; i < entries.length; i += 500) {
    const chunk = entries.slice(i, i + 500);
    const params = [];
    const rows = chunk.map((e) => {
      const vals = sqlValues(e, new Date(e.time).toISOString());
      const start = params.length;
      params.push(...vals);
      return `(${vals.map((_, j) => `$${start + j + 1}`).join(', ')})`;
    });
    await pg.query(`INSERT INTO log_entries (${SQL_COLUMNS}) VALUES ${rows.join(', ')}`, params);
  }
  sources.postgresql = new SqlSource('postgresql', {
    exec: async (sql, params) => (await pg.query(sql, params)).rows,
    close: () => pg.close(),
  });

  // CSV files, as Blocky's csv writer names and formats them.
  const csvDir = join(dir, 'csv');
  rmSync(csvDir, { recursive: true, force: true });
  (await import('node:fs')).mkdirSync(csvDir);
  for (const [name, content] of toCsvFiles(entries)) writeFileSync(join(csvDir, name), content);
  sources.csv = new CsvSource(csvDir);
});

after(async () => {
  for (const s of Object.values(sources)) await s.close();
  rmSync(dir, { recursive: true, force: true });
});

// The CSV format only keeps whole seconds; truncate the reference the same way.
const reference = entries.map((e) => ({ ...e, time: Math.floor(e.time / 1000) * 1000 }));

const close = (a, b) => a === b || Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(a));

function assertStatsEqual(actual, expected, label) {
  assert.equal(actual.from, expected.from, `${label}: from`);
  assert.equal(actual.bucketSeconds, expected.bucketSeconds, `${label}: bucketSeconds`);
  const { avgResponseMs: a, ...restA } = actual.summary;
  const { avgResponseMs: b, ...restB } = expected.summary;
  assert.deepEqual(restA, restB, `${label}: summary`);
  assert.ok(close(a, b), `${label}: avgResponseMs ${a} vs ${b}`);
  assert.deepEqual(actual.timeline, expected.timeline, `${label}: timeline`);
  for (const key of ['responseTypes', 'queryTypes', 'responseCodes', 'topDomains', 'topBlocked', 'topClients']) {
    assert.deepEqual(actual[key], expected[key], `${label}: ${key}`);
  }
}

const statsCases = [
  ['1h', 'full', 0],
  ['24h', 'full', -60],
  ['7d', 'base', 300],
  ['30d', 'full', 0],
];

const logCases = [
  {},
  { range: '1h' },
  { responseType: 'BLOCKED' },
  { q: 'GOOGLE', range: '7d' },
  { client: 'phone', queryType: 'AAAA', limit: '20', offset: '40' },
  { client: '192.168.1.41' },
  { range: 'all', q: 'doubleclick', limit: '5', offset: '100' },
  { q: '%' },
];

for (const kind of ['sqlite', 'postgresql', 'csv']) {
  describe(`${kind} source`, () => {
    for (const [range, domains, tzo] of statsCases) {
      test(`stats for ${range} (${domains} domains, tzo ${tzo})`, async () => {
        const q = parseStatsQuery(new URLSearchParams({ range, domains, tzo: String(tzo) }), NOW);
        const expected = aggregate(reference, q);
        assert.ok(expected.summary.queries > 0);
        assertStatsEqual(await sources[kind].stats(q), expected, `${kind} ${range}`);
      });
    }

    for (const params of logCases) {
      test(`logs ${JSON.stringify(params)}`, async () => {
        const f = parseLogQuery(new URLSearchParams(params), NOW);
        const all = reference.filter((e) => e.time >= f.from && e.time < f.to && matchesFilter(e, f)).sort((a, b) => b.time - a.time);
        const { entries: got, hasMore } = await sources[kind].logs(f);
        const want = all.slice(f.offset, f.offset + f.limit);
        assert.equal(hasMore, all.length > f.offset + f.limit, 'hasMore');
        assert.equal(got.length, want.length, 'page size');
        // Entries within the same second may come back in any order; compare per second.
        const key = (e) => `${Math.floor(e.time / 1000)}|${e.clientIp}|${e.questionName}|${e.questionType}|${e.responseType}|${e.reason}|${e.answer}|${e.responseCode}`;
        assert.deepEqual(got.map(key).sort(), want.map(key).sort());
        for (const e of got) assert.equal(typeof e.time, 'number');
      });
    }

    test('health reports the newest entry', async () => {
      const { latest } = await sources[kind].health();
      assert.equal(Math.floor(latest / 1000), Math.floor(reference.at(-1).time / 1000));
    });
  });
}
