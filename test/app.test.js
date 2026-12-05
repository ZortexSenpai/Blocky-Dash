// HTTP-level tests: routing, auth, validation, Blocky proxying and static files.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { generateEntries, toCsvFiles } from '../dev/generate.js';
import { createApp } from '../server/app.js';
import { BlockyClient } from '../server/blocky.js';
import { loadConfig } from '../server/config.js';
import { CsvSource } from '../server/sources/csv.js';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));

// Fake Blocky: records calls, answers like the real API.
const calls = [];
let statsStatus = 200;
const blockyServer = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const url = new URL(req.url, 'http://x');
  calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization });
  const json = (code, data) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (url.pathname === '/api/blocking/status') return json(200, { enabled: true, disabledGroups: [], autoEnableInSec: 0 });
  if (url.pathname === '/api/blocking/disable' && url.searchParams.get('groups') === 'nope') {
    res.writeHead(400, { 'content-type': 'text/plain' });
    return res.end("group 'nope' is unknown");
  }
  if (url.pathname === '/api/stats') {
    if (statsStatus !== 200) {
      res.writeHead(statsStatus, { 'content-type': 'text/plain' });
      return res.end('statistics are disabled');
    }
    return json(200, { start: '2026-01-01T00:00:00Z', end: '2026-01-01T02:00:00Z', summary: { queries: 3 }, perHour: [] });
  }
  if (url.pathname === '/api/cache/flush' && req.method === 'POST') {
    res.writeHead(405);
    return res.end();
  }
  if (url.pathname === '/api/query') return json(200, { reason: 'CACHED', response: 'A (1.2.3.4)', responseType: 'CACHED', returnCode: 'NOERROR' });
  res.writeHead(200);
  res.end();
});

const dir = mkdtempSync(join(tmpdir(), 'blocky-dash-app-'));
let base;
let authBase;
let servers = [];
let lastEntryTime;

before(async () => {
  const blockyUrl = await listen(blockyServer);
  const now = Date.now();
  const entries = generateEntries({ from: now - 2 * 86_400_000, to: now - 1000, perHour: 100 });
  lastEntryTime = Math.floor(entries.at(-1).time / 1000) * 1000;
  for (const [name, content] of toCsvFiles(entries)) writeFileSync(join(dir, name), content);
  const config = loadConfig({ BLOCKY_URL: blockyUrl, QUERY_LOG_TYPE: 'csv', QUERY_LOG_TARGET: dir });
  const u = new URL(blockyUrl);
  u.username = 'admin';
  u.password = 'p@ss';
  const app = createApp({ config, source: new CsvSource(dir), blocky: new BlockyClient(u.toString()), publicDir });
  const authed = createApp({
    config: loadConfig({ AUTH_USERNAME: 'me', AUTH_PASSWORD: 'secret' }),
    source: null,
    blocky: null,
    publicDir,
  });
  const s1 = createServer(app);
  const s2 = createServer(authed);
  servers = [s1, s2, blockyServer];
  base = await listen(s1);
  authBase = await listen(s2);
});

after(() => {
  for (const s of servers) s.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path, body, headers = { 'content-type': 'application/json' }) =>
  fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });

describe('api', () => {
  test('info describes the configured sources', async () => {
    const info = await (await fetch(`${base}/api/info`)).json();
    assert.equal(info.blocky.configured, true);
    assert.equal(info.queryLog.type, 'csv');
    assert.equal(info.queryLog.ok, true);
    assert.equal(info.queryLog.latest, lastEntryTime);
    assert.ok(!info.blocky.url.includes('p@ss'), 'credentials are not exposed');
  });

  test('stats and logs from the query log', async () => {
    const stats = await (await fetch(`${base}/api/stats?range=24h&tzo=-60`)).json();
    assert.equal(stats.source, 'querylog');
    assert.ok(stats.summary.queries > 1000);
    // 24 h of 15-minute buckets, plus the current partial bucket.
    assert.ok(stats.timeline.length === 96 || stats.timeline.length === 97);
    const logs = await (await fetch(`${base}/api/logs?limit=3&responseType=BLOCKED`)).json();
    assert.equal(logs.entries.length, 3);
    assert.ok(logs.entries.every((e) => e.responseType === 'BLOCKED'));
    assert.equal(logs.hasMore, true);
  });

  test('rejects invalid parameters', async () => {
    const res = await fetch(`${base}/api/logs?limit=0`);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /limit/);
    assert.equal((await fetch(`${base}/api/stats?range=5y`)).status, 400);
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  });

  test('POST requires a JSON content type', async () => {
    const res = await fetch(`${base}/api/blocky/enable`, { method: 'POST', body: '{}', headers: { 'content-type': 'text/plain' } });
    assert.equal(res.status, 415);
    const form = await fetch(`${base}/api/blocky/disable`, { method: 'POST', body: 'duration=5m', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(form.status, 415);
  });

  test('disable forwards duration and groups, with credentials from BLOCKY_URL', async () => {
    calls.length = 0;
    const res = await post('/api/blocky/disable', { duration: '5m', groups: ['ads', 'tracking'] });
    assert.equal(res.status, 200);
    const call = calls.find((c) => c.path === '/api/blocking/disable');
    assert.deepEqual(call.query, { duration: '5m', groups: 'ads,tracking' });
    assert.equal(call.auth, `Basic ${Buffer.from('admin:p@ss').toString('base64')}`);
    assert.equal((await post('/api/blocky/disable', { duration: '5 minutes' })).status, 400);
    assert.equal((await post('/api/blocky/disable', { groups: 'ads' })).status, 400);
    const unknown = await post('/api/blocky/disable', { groups: ['nope'] });
    assert.equal(unknown.status, 400);
    assert.match((await unknown.json()).error, /unknown/);
  });

  test('cache flush falls back to PUT on 405', async () => {
    calls.length = 0;
    assert.equal((await post('/api/blocky/cache/flush', {})).status, 200);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      ['POST /api/cache/flush', 'PUT /api/cache/flush'],
    );
  });

  test('query validates input', async () => {
    assert.equal((await post('/api/blocky/query', { query: 'example.com', type: 'aaaa' })).status, 200);
    assert.equal(calls.at(-1).body, JSON.stringify({ query: 'example.com', type: 'AAAA' }));
    assert.equal((await post('/api/blocky/query', { query: 'bad domain' })).status, 400);
  });

  test('blocky stats report when statistics are disabled', async () => {
    statsStatus = 503;
    const res = await (await fetch(`${base}/api/blocky/stats`)).json();
    assert.equal(res.available, false);
    assert.match(res.reason, /statistics.enable/);
    statsStatus = 200;
  });

  test('unreachable Blocky gives 502', async () => {
    const app = createApp({ config: loadConfig({}), source: null, blocky: new BlockyClient('http://127.0.0.1:1', { timeoutMs: 1000 }), publicDir });
    const s = createServer(app);
    servers.push(s);
    const url = await listen(s);
    const res = await fetch(`${url}/api/blocky/status`);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /not reachable/);
    assert.equal((await fetch(`${url}/api/stats`)).status, 404);
  });
});

describe('static files and auth', () => {
  test('serves the frontend with security headers and ETags', async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    const etag = res.headers.get('etag');
    assert.equal((await fetch(`${base}/`, { headers: { 'if-none-match': etag } })).status, 304);
    assert.match((await fetch(`${base}/js/app.js`)).headers.get('content-type'), /javascript/);
    assert.equal((await fetch(`${base}/missing.js`)).status, 404);
    assert.equal((await fetch(`${base}/%2e%2e/package.json`)).status, 404);
  });

  test('basic auth protects everything except /healthz', async () => {
    assert.equal((await fetch(`${authBase}/`)).status, 401);
    assert.equal((await fetch(`${authBase}/api/info`)).status, 401);
    assert.equal((await fetch(`${authBase}/healthz`)).status, 200);
    const wrong = { authorization: `Basic ${Buffer.from('me:nope').toString('base64')}` };
    assert.equal((await fetch(`${authBase}/api/info`, { headers: wrong })).status, 401);
    const ok = { authorization: `Basic ${Buffer.from('me:secret').toString('base64')}` };
    const info = await (await fetch(`${authBase}/api/info`, { headers: ok })).json();
    assert.equal(info.blocky.configured, false);
    assert.equal(info.queryLog.configured, false);
  });
});
