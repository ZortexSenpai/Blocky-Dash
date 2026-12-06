// The shared query log test: one generated log, loaded into each source, must give
// the same stats and log pages as the in-memory reference (aggregate/matchesFilter).
// Used by sources.test.js (SQLite, PGlite, CSV) and databases.test.js (real servers).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { SQL_COLUMNS, generateEntries, sqlValues } from '../../dev/generate.js';
import { parseLogQuery, parseStatsQuery } from '../../server/range.js';
import { aggregate, matchesFilter } from '../../server/sources/csv.js';
import { baseDomain } from '../../server/sources/common.js';

export const NOW = Math.floor(Date.UTC(2026, 10, 20, 15, 37, 12) / 1000) * 1000;

const edge = (i, responseType, reason, extra = {}) => ({
  time: NOW - 58_000 + i * 2000 + 250,
  clientIp: '192.168.1.10',
  clientName: 'laptop.lan',
  durationMs: 7,
  reason,
  responseType,
  responseCode: 'NOERROR',
  questionType: 'A',
  questionName: 'edge-case.example.com',
  effectiveTldp: baseDomain('edge-case.example.com'),
  answer: '',
  hostname: 'blocky',
  ...extra,
});

// Reasons the SQL dialects must take apart the same way as blockGroupOf()/upstreamOf().
// They sit in the last minute, after the generated entries.
const EDGE_CASES = [
  edge(0, 'BLOCKED', 'BLOCKED (ALLOWLIST ONLY)'),
  edge(1, 'BLOCKED', 'BLOCKED'),
  edge(2, 'BLOCKED', 'BLOCKED ()'),
  edge(3, 'BLOCKED', 'BLOCKED IP (malware: 203.0.113.7)'),
  edge(4, 'BLOCKED', 'BLOCKED IP (malware: 2001:db8::1)', { questionType: 'AAAA' }),
  edge(5, 'BLOCKED', 'BLOCKED (kids, social)'),
  edge(6, 'BLOCKED', 'BLOCKED CNAME (social: /^(www\\.)?tiktok\\.com$/)'),
  edge(7, 'BLOCKED', 'BLOCKED (100%_off: promo.example.com)'),
  edge(8, 'RESOLVED', 'RESOLVED (tcp-tls:dns.quad9.net)', { durationMs: 31 }),
  edge(9, 'RESOLVED', 'RESOLVED', { durationMs: 12, responseCode: 'SERVFAIL' }),
  edge(10, 'RESOLVED', 'RESOLVED (https://dns.example.com/dns-query?x=(1))', { durationMs: 55 }),
];

export const entries = [
  ...generateEntries({ from: NOW - 9 * 86_400_000, to: NOW - 60_000, perHour: 300, seed: 1 }),
  ...EDGE_CASES,
].sort((a, b) => a.time - b.time);

// The CSV format only keeps whole seconds; truncate the reference the same way.
// Bucket and range bounds are whole seconds, so this changes no result.
export const reference = entries.map((e) => ({ ...e, time: Math.floor(e.time / 1000) * 1000 }));

/** Inserts the entries in batches through `insert(sql, params)` with "?" placeholders. */
export async function insertEntries(insert, table, timestamp, { batch = 500, placeholders = (sql) => sql } = {}) {
  for (let i = 0; i < entries.length; i += batch) {
    const chunk = entries.slice(i, i + batch);
    const params = chunk.flatMap((e) => sqlValues(e, timestamp(e.time)));
    const row = `(${SQL_COLUMNS.split(',').map(() => '?').join(', ')})`;
    await insert(placeholders(`INSERT INTO ${table} (${SQL_COLUMNS}) VALUES ${chunk.map(() => row).join(', ')}`), params);
  }
}

export const pgPlaceholders = (sql) => {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
};

/** The table as GORM's PostgreSQL driver creates it for Blocky. */
export const PG_SCHEMA = (table = 'log_entries') => [
  `DROP TABLE IF EXISTS ${table}`,
  `CREATE TABLE ${table} (
    request_ts timestamptz, client_ip text, client_name text, duration_ms bigint, reason text,
    response_type text, question_type text, question_name text, effective_tldp text, answer text,
    response_code text, hostname text, id bigserial PRIMARY KEY)`,
  `CREATE INDEX idx_${table}_request_ts ON ${table} (request_ts)`,
  `CREATE INDEX idx_${table}_client_name ON ${table} (client_name)`,
  `CREATE INDEX idx_${table}_response_type ON ${table} (response_type)`,
];

/** The table as GORM's MySQL driver creates it for Blocky. */
export const MYSQL_SCHEMA = (table = 'log_entries') => [
  `DROP TABLE IF EXISTS \`${table}\``,
  `CREATE TABLE \`${table}\` (\`request_ts\` datetime(3) NULL,\`client_ip\` longtext,\`client_name\` varchar(191),
    \`duration_ms\` bigint,\`reason\` longtext,\`response_type\` varchar(191),\`question_type\` longtext,
    \`question_name\` longtext,\`effective_tldp\` longtext,\`answer\` longtext,\`response_code\` longtext,
    \`hostname\` longtext,\`id\` bigint unsigned AUTO_INCREMENT,PRIMARY KEY (\`id\`),
    INDEX \`idx_${table}_request_ts\` (\`request_ts\`),INDEX \`idx_${table}_client_name\` (\`client_name\`),
    INDEX \`idx_${table}_response_type\` (\`response_type\`))`,
];

const close = (a, b) =>
  a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(a)));

function assertStatsEqual(actual, expected, label) {
  assert.equal(actual.from, expected.from, `${label}: from`);
  assert.equal(actual.bucketSeconds, expected.bucketSeconds, `${label}: bucketSeconds`);
  const { avgResponseMs: a, ...restA } = actual.summary;
  const { avgResponseMs: b, ...restB } = expected.summary;
  assert.deepEqual(restA, restB, `${label}: summary`);
  assert.ok(close(a, b), `${label}: avgResponseMs ${a} vs ${b}`);
  assert.deepEqual(actual.timeline, expected.timeline, `${label}: timeline`);
  for (const key of ['responseTypes', 'queryTypes', 'responseCodes', 'topDomains', 'topAllowed', 'topBlocked', 'topClients', 'blockLists']) {
    assert.deepEqual(actual[key], expected[key], `${label}: ${key}`);
  }
  const strip = (list) => list.map(({ avgMs, ...rest }) => rest);
  assert.deepEqual(strip(actual.upstreams), strip(expected.upstreams), `${label}: upstreams`);
  actual.upstreams.forEach((u, i) =>
    assert.ok(close(u.avgMs, expected.upstreams[i].avgMs), `${label}: upstream ${u.name} avgMs ${u.avgMs} vs ${expected.upstreams[i].avgMs}`),
  );
}

const second = (e) => Math.floor(e.time / 1000);
const logKey = (e) =>
  `${second(e)}|${e.clientIp}|${e.questionName}|${e.questionType}|${e.responseType}|${e.reason}|${e.answer}|${e.responseCode}`;

/**
 * Compares a page of log entries with the reference page. Databases order entries
 * within one second by their milliseconds, CSV (whole seconds) by file order, so
 * where a page boundary cuts through a second, either source may legitimately hold
 * other entries of that second. Every other second must match exactly.
 */
function assertSamePage(got, want, all) {
  assert.equal(got.length, want.length, 'page size');
  if (!want.length) return;
  const edges = new Set([second(want[0]), second(want.at(-1))]);
  const inner = (list) => list.filter((e) => !edges.has(second(e))).map(logKey).sort();
  assert.deepEqual(inner(got), inner(want), 'entries away from the page boundaries');
  for (const s of edges) {
    const gotKeys = got.filter((e) => second(e) === s).map(logKey);
    assert.equal(gotKeys.length, want.filter((e) => second(e) === s).length, `entries in boundary second ${s}`);
    const pool = all.filter((e) => second(e) === s).map(logKey);
    for (const k of gotKeys) {
      const i = pool.indexOf(k);
      assert.ok(i >= 0, `unexpected entry ${k}`);
      pool.splice(i, 1);
    }
  }
}

const STATS_CASES = [
  { range: '1h', domains: 'full', tzo: '0', top: '50' },
  { range: '24h', domains: 'full', tzo: '-60' },
  { range: '7d', domains: 'base', tzo: '300' },
  { range: '30d', domains: 'full', tzo: '0' },
];

const LOG_CASES = [
  {},
  { range: '1h' },
  { responseType: 'BLOCKED' },
  { q: 'GOOGLE', range: '7d' },
  { client: 'phone', queryType: 'AAAA', limit: '20', offset: '40' },
  { client: '192.168.1.41' },
  { range: 'all', q: 'doubleclick', limit: '5', offset: '100' },
  { q: '%' },
  { responseCode: 'NXDOMAIN', range: '7d' },
  { upstream: 'tcp+udp:9.9.9.9', client: 'laptop' },
  { upstream: 'https://dns.example.com/dns-query?x=(1)' },
  { upstream: 'RESOLVED' },
  { group: 'tracking', range: '7d', limit: '100' },
  { group: 'smart-tv' },
  { group: 'ALLOWLIST ONLY' },
  { group: '100%_off' },
  { group: 'kids' },
  { group: 'malware', queryType: 'AAAA' },
];

/**
 * Registers the shared tests for one source. `setup` returns the source and runs
 * before the tests; the source is closed afterwards.
 */
export function sourceSuite(name, setup, { skip } = {}) {
  describe(name, { skip }, () => {
    let source;
    before(async () => {
      source = await setup();
    });
    after(async () => {
      await source?.close();
    });

    for (const params of STATS_CASES) {
      test(`stats ${JSON.stringify(params)}`, async () => {
        const q = parseStatsQuery(new URLSearchParams(params), NOW);
        const expected = aggregate(reference, q);
        assert.ok(expected.summary.queries > 0);
        assertStatsEqual(await source.stats(q), expected, `${name} ${params.range}`);
      });
    }

    for (const params of LOG_CASES) {
      test(`logs ${JSON.stringify(params)}`, async () => {
        const f = parseLogQuery(new URLSearchParams(params), NOW);
        const all = reference.filter((e) => e.time >= f.from && e.time < f.to && matchesFilter(e, f)).sort((a, b) => b.time - a.time);
        const { entries: got, hasMore } = await source.logs(f);
        const want = all.slice(f.offset, f.offset + f.limit);
        assert.equal(hasMore, all.length > f.offset + f.limit, 'hasMore');
        assertSamePage(got, want, all);
        for (const e of got) assert.equal(typeof e.time, 'number');
      });
    }

    test('health reports the newest entry', async () => {
      const { latest } = await source.health();
      assert.equal(Math.floor(latest / 1000), Math.floor(reference.at(-1).time / 1000));
    });
  });
}
