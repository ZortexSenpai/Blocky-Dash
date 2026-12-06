import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeBlockyStats } from '../server/blocky.js';
import { loadConfig } from '../server/config.js';
import { alignStart, chooseBucket, parseLogQuery, resolveRange } from '../server/range.js';
import { baseDomain, blockGroupOf, parseGoTime, upstreamOf, upstreamsFromReasons } from '../server/sources/common.js';
import { aggregate, parseTsv } from '../server/sources/csv.js';
import { DIALECTS, SqlSource, offsetChanges } from '../server/sources/sql.js';
import { goDurationMs, parseMysqlDsn, parsePostgresDsn } from '../server/sources/dsn.js';

test('parses go-sql-driver MySQL DSNs as used in Blocky configs', () => {
  assert.deepEqual(parseMysqlDsn('db_user:db_password@tcp(db_host_or_ip:3306)/db_name?charset=utf8mb4&parseTime=True&loc=Local'), {
    user: 'db_user',
    password: 'db_password',
    database: 'db_name',
    host: 'db_host_or_ip',
    port: 3306,
    timezone: 'local',
  });
  const o = parseMysqlDsn('user:p@ss:w/rd@tcp(10.0.0.5)/blocky?timeout=15s&tls=skip-verify');
  assert.equal(o.user, 'user');
  assert.equal(o.password, 'p@ss:w/rd');
  assert.equal(o.host, '10.0.0.5');
  assert.equal(o.port, 3306);
  assert.equal(o.timezone, 'Z');
  assert.equal(o.connectTimeout, 15000);
  assert.deepEqual(o.ssl, { rejectUnauthorized: false });
  assert.equal(parseMysqlDsn('root@unix(/run/mysqld/mysqld.sock)/q').socketPath, '/run/mysqld/mysqld.sock');
  assert.equal(parseMysqlDsn('mysql://a:b%40c@db:3307/logs').password, 'b@c');
  assert.equal(parseMysqlDsn('u:p@tcp([::1]:3306)/x').host, '::1');
  assert.throws(() => parseMysqlDsn('no-slash'));
});

test('parses PostgreSQL targets', () => {
  assert.deepEqual(parsePostgresDsn('postgres://user:pw@db:5432/blocky'), { connectionString: 'postgres://user:pw@db:5432/blocky' });
  assert.deepEqual(parsePostgresDsn("host=db port=5433 user=blocky password='a b\\'c' dbname=logs sslmode=disable"), {
    host: 'db',
    port: 5433,
    user: 'blocky',
    password: "a b'c",
    database: 'logs',
  });
  assert.throws(() => parsePostgresDsn('nonsense'));
});

test('go durations', () => {
  assert.equal(goDurationMs('1m30s'), 90_000);
  assert.equal(goDurationMs('250ms'), 250);
  assert.equal(goDurationMs('abc'), null);
});

test('parses Go time strings', () => {
  assert.equal(parseGoTime('2026-12-05 14:00:00.123456789+01:00'), Date.parse('2026-12-05T13:00:00.123Z'));
  assert.equal(parseGoTime('2026-12-05 14:00:00+0000'), Date.parse('2026-12-05T14:00:00Z'));
  assert.equal(parseGoTime('2026-12-05T14:00:00Z'), Date.parse('2026-12-05T14:00:00Z'));
  assert.equal(parseGoTime(new Date(5)), 5);
  assert.ok(Number.isNaN(parseGoTime('garbage')));
});

test('parses tab-separated CSV with quoted fields', () => {
  const text = 'a\tb\t"TXT (""v=spf1"")"\n\nc\t"multi\nline"\td\r\n"x\ty"\t\n';
  assert.deepEqual(parseTsv(text), [
    ['a', 'b', 'TXT ("v=spf1")'],
    ['c', 'multi\nline', 'd'],
    ['x\ty', ''],
  ]);
});

test('base domain heuristic', () => {
  assert.equal(baseDomain('rr3---sn.googlevideo.com'), 'googlevideo.com');
  assert.equal(baseDomain('news.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(baseDomain('nas.lan'), 'nas.lan');
  assert.equal(baseDomain('localhost'), 'localhost');
});

test('time ranges and buckets', () => {
  const now = Date.UTC(2026, 0, 1, 12, 7, 30);
  assert.deepEqual(resolveRange(new URLSearchParams('range=1h'), { now }), { from: now - 3_600_000, to: now });
  assert.deepEqual(resolveRange(new URLSearchParams('from=1000&to=2000')), { from: 1000, to: 2000 });
  assert.throws(() => resolveRange(new URLSearchParams('range=2y')), /unknown range/);
  assert.throws(() => resolveRange(new URLSearchParams('from=3000&to=2000')), /before/);
  assert.equal(chooseBucket(3600), 60);
  assert.equal(chooseBucket(86_400), 900);
  assert.equal(chooseBucket(7 * 86_400), 7200);
  assert.equal(chooseBucket(30 * 86_400), 43_200);
  // Daily buckets align to the viewer's midnight (UTC+1 → 23:00 UTC).
  assert.equal(alignStart(Date.UTC(2026, 0, 1, 12), 86_400, -60), Date.UTC(2025, 11, 31, 23));
  assert.throws(() => parseLogQuery(new URLSearchParams('responseType=blocked')), /invalid format/);
  assert.throws(() => parseLogQuery(new URLSearchParams('limit=5000')), /between/);
});

test('config validation', () => {
  assert.equal(loadConfig({}).queryLog, null);
  assert.equal(loadConfig({}).port, 8080);
  const c = loadConfig({ QUERY_LOG_TYPE: 'timescale', QUERY_LOG_TARGET: 'postgres://x', BLOCKY_URL: 'http://blocky:4000' });
  assert.equal(c.queryLog.type, 'postgresql');
  assert.equal(c.queryLog.table, 'log_entries');
  assert.throws(() => loadConfig({ QUERY_LOG_TYPE: 'oracle', QUERY_LOG_TARGET: 'x' }), /not supported/);
  assert.throws(() => loadConfig({ QUERY_LOG_TYPE: 'csv' }), /QUERY_LOG_TARGET is required/);
  assert.throws(() => loadConfig({ QUERY_LOG_TYPE: 'csv', QUERY_LOG_TARGET: '/x', QUERY_LOG_TABLE: 'x; drop' }), /table name/);
  assert.throws(() => loadConfig({ AUTH_USERNAME: 'a' }), /both/);
  assert.throws(() => loadConfig({ BLOCKY_URL: 'blocky:4000' }), /BLOCKY_URL/);
});

test('takes block groups and upstreams out of Blocky reasons', () => {
  const groups = {
    'BLOCKED (ads: doubleclick.net)': 'ads',
    'BLOCKED (smart-tv: tv.example.com, tracking: example.com)': 'smart-tv',
    'BLOCKED IP (malware: 2001:db8::1)': 'malware',
    'BLOCKED CNAME (social: /^(www\\.)?tiktok\\.com$/)': 'social',
    'BLOCKED (kids, social)': 'kids',
    'BLOCKED (ads)': 'ads',
    'BLOCKED (ALLOWLIST ONLY)': 'ALLOWLIST ONLY',
    'BLOCKED ()': '',
    BLOCKED: '',
    '': '',
  };
  for (const [reason, group] of Object.entries(groups)) assert.equal(blockGroupOf(reason), group, reason);
  assert.equal(blockGroupOf(null), '');

  assert.equal(upstreamOf('RESOLVED (tcp+udp:1.1.1.1)'), 'tcp+udp:1.1.1.1');
  assert.equal(upstreamOf('RESOLVED (https://dns.example.com/q?x=(1))'), 'https://dns.example.com/q?x=(1)');
  assert.equal(upstreamOf('RESOLVED'), 'RESOLVED');

  // Rows per reason merge into one upstream, with the average over rows that have a duration.
  assert.deepEqual(
    upstreamsFromReasons([
      { reason: 'RESOLVED (b)', count: 2, dur_sum: 30, dur_n: 2 },
      { reason: 'RESOLVED (a)', count: '3', dur_sum: '30', dur_n: '3' },
      { reason: 'b', count: 1, dur_sum: null, dur_n: 0 },
      { reason: 'RESOLVED (c)', count: 1, dur_sum: null, dur_n: 0 },
    ]),
    [
      { name: 'a', count: 3, avgMs: 10 },
      { name: 'b', count: 3, avgMs: 15 },
      { name: 'c', count: 1, avgMs: null },
    ],
  );
  assert.equal(upstreamsFromReasons([{ reason: 'RESOLVED (a)', count: 1 }, { reason: 'RESOLVED (b)', count: 2 }], 1).length, 1);
});

test('top allowed domains count every response but BLOCKED', () => {
  const entry = (questionName, responseType) => ({
    time: 1000, clientIp: '192.168.1.10', clientName: '', durationMs: 5, reason: '',
    responseType, responseCode: 'NOERROR', questionType: 'A', questionName, answer: '', hostname: '',
  });
  const stats = aggregate(
    [
      entry('a.example', 'RESOLVED'),
      entry('a.example', 'CACHED'),
      entry('a.example', 'CUSTOMDNS'),
      entry('b.example', 'BLOCKED'),
      entry('b.example', 'RESOLVED'),
      entry('c.example', 'BLOCKED'),
    ],
    { from: 0, to: 60_000, bucketSeconds: 60 },
  );
  assert.deepEqual(stats.topAllowed, [
    { name: 'a.example', count: 3 },
    { name: 'b.example', count: 1 },
  ]);
  assert.deepEqual(stats.topBlocked, [
    { name: 'b.example', count: 1 },
    { name: 'c.example', count: 1 },
  ]);
});

test('stats work without REGEXP_SUBSTR (MySQL 5.7), minus the group breakdown', async () => {
  const conn = {
    exec: async (sql) => {
      if (sql.includes('REGEXP_SUBSTR')) throw new Error('FUNCTION blocky.REGEXP_SUBSTR does not exist');
      return [];
    },
  };
  const stats = await new SqlSource('mysql', conn).stats({ from: 0, to: 3_600_000, bucketSeconds: 60 });
  assert.equal(stats.blockLists, null);
  assert.deepEqual(stats.upstreams, []);
  assert.equal(stats.summary.queries, 0);
});

test('MySQL loc=Local buckets stay right across a DST change', () => {
  const saved = process.env.TZ;
  try {
    process.env.TZ = 'Europe/Berlin';
    const from = Date.UTC(2026, 9, 21, 15, 0); // CEST, +02:00
    const to = Date.UTC(2026, 10, 20, 15, 0); // CET, +01:00
    assert.deepEqual(offsetChanges(from, to), [{ at: Date.UTC(2026, 9, 25, 1), delta: -3600 }]);
    assert.deepEqual(offsetChanges(Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 1)), []);

    // What MySQL computes on wall-clock DATETIMEs, with the CASE terms from the dialect.
    const wall = (t) => t - new Date(t).getTimezoneOffset() * 60_000;
    const sec = 43_200;
    const b = DIALECTS.mysql.bucket(from, sec, { to, localTime: true });
    assert.equal((b.sql.match(/CASE WHEN/g) ?? []).length, 1);
    const [, at, delta] = b.params;
    const mysqlBucket = (t) => Math.floor(((wall(t) - wall(from)) / 1000 - (wall(t) >= wall(at.getTime()) ? delta : 0)) / sec);
    for (let t = from; t < to; t += 3_599_000) {
      // The hour that repeats when clocks go back cannot be told apart in a zone-less DATETIME.
      if (t >= Date.UTC(2026, 9, 25, 0) && t < Date.UTC(2026, 9, 25, 1)) continue;
      assert.equal(mysqlBucket(t), Math.floor((t - from) / 1000 / sec), new Date(t).toISOString());
    }
    assert.deepEqual(DIALECTS.mysql.bucket(from, sec, { to, localTime: false }).params.length, 2);

    process.env.TZ = 'America/New_York';
    assert.deepEqual(offsetChanges(Date.UTC(2026, 2, 1), Date.UTC(2026, 11, 1)), [
      { at: Date.UTC(2026, 2, 8, 7), delta: 3600 },
      { at: Date.UTC(2026, 10, 1, 6), delta: -3600 },
    ]);
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

test('validates the query log filters', () => {
  const parse = (q) => parseLogQuery(new URLSearchParams(q), Date.UTC(2026, 0, 1));
  const f = parse('upstream=tcp%2Budp%3A1.1.1.1&group=smart-tv&responseCode=NXDOMAIN');
  assert.equal(f.upstream, 'tcp+udp:1.1.1.1');
  assert.equal(f.group, 'smart-tv');
  assert.equal(f.responseCode, 'NXDOMAIN');
  assert.equal(parse('group=&upstream=').group, undefined);
  assert.throws(() => parse('responseCode=no%20error'), /responseCode/);
  assert.throws(() => parse(`group=${'x'.repeat(129)}`), /group/);
});

test('normalizes Blocky /api/stats', () => {
  const s = normalizeBlockyStats({
    start: '2026-01-01T10:20:00Z',
    end: '2026-01-01T13:05:00Z',
    summary: { queries: 10, blocked: 2, cached: 3, forwarded: 5, avgResponseMs: 12 },
    byResponseType: { RESOLVED: 5, CACHED: 3, BLOCKED: 2 },
    perHour: [{ hour: '2026-01-01T11:00:00Z', queries: 7, blocked: 1 }],
    topClients: [{ name: 'a', count: 3 }],
  });
  assert.deepEqual(
    s.timeline.map((p) => [new Date(p.t).toISOString().slice(11, 13), p.queries]),
    [['10', 0], ['11', 7], ['12', 0], ['13', 0]],
  );
  assert.deepEqual(s.responseTypes[0], { name: 'RESOLVED', count: 5 });
  assert.equal(s.topClients[0].blocked, null);
  assert.equal(s.summary.clients, null);
});
