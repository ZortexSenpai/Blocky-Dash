// A stand-in for Blocky's REST API for local development (port 4000 by default).
// Usage: node dev/mock-blocky.js [port]

import { createServer } from 'node:http';
import { aggregate } from '../server/sources/csv.js';
import { generateEntries } from './generate.js';

const port = Number(process.argv[2] ?? 4000);
const groups = ['ads', 'malware', 'smart-tv', 'tracking'];
let enabled = true;
let disabledGroups = [];
let reenableAt = null;
let cacheEntries = 1834;

function status() {
  if (reenableAt && Date.now() >= reenableAt) {
    enabled = true;
    disabledGroups = [];
    reenableAt = null;
  }
  return {
    enabled,
    disabledGroups,
    autoEnableInSec: reenableAt ? Math.ceil((reenableAt - Date.now()) / 1000) : 0,
  };
}

function parseDuration(s) {
  const units = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  let total = 0;
  for (const [, n, u] of s.matchAll(/(\d+)(ms|s|m|h)/g)) total += Number(n) * units[u];
  return total;
}

function stats() {
  const end = Date.now();
  const start = end - 86_400_000;
  const entries = generateEntries({ from: start, to: end, perHour: 500, seed: 7 });
  const s = aggregate(entries, { from: Math.floor(start / 3_600_000) * 3_600_000, to: end, bucketSeconds: 3600, top: 10 });
  const toMap = (list) => Object.fromEntries(list.map((x) => [x.name, x.count]));
  return {
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    summary: {
      queries: s.summary.queries,
      cached: s.summary.cached,
      forwarded: s.summary.forwarded,
      blocked: s.summary.blocked,
      filtered: s.responseTypes.find((r) => r.name === 'FILTERED')?.count ?? 0,
      local: 0,
      dropped: 0,
      errors: 0,
      avgResponseMs: Math.round(s.summary.avgResponseMs),
      cacheHitRate: s.summary.cached / s.summary.queries,
    },
    byResponseType: toMap(s.responseTypes),
    byQueryType: toMap(s.queryTypes),
    byResponseCode: toMap(s.responseCodes),
    perHour: s.timeline.map((p) => ({ hour: new Date(p.t).toISOString(), queries: p.queries, blocked: p.blocked, filtered: 0 })),
    topDomains: s.topDomains,
    topBlockedDomains: s.topBlocked,
    topClients: s.topClients.map(({ name, count }) => ({ name, count })),
    lists: { denylist: { ads: 184_312, tracking: 61_207, malware: 23_874, 'smart-tv': 1_208 }, allowlist: { ads: 14 } },
    cache: { entries: cacheEntries },
  };
}

const send = (res, code, body) => {
  if (body === undefined) {
    res.writeHead(code);
    res.end();
  } else if (typeof body === 'string') {
    res.writeHead(code, { 'content-type': 'text/plain' });
    res.end(body);
  } else {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }
};

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;
  let body = '';
  for await (const chunk of req) body += chunk;
  console.log(route, url.search);

  switch (route) {
    case 'GET /api/blocking/status':
      return send(res, 200, status());
    case 'GET /api/blocking/enable':
      enabled = true;
      disabledGroups = [];
      reenableAt = null;
      return send(res, 200);
    case 'GET /api/blocking/disable': {
      const g = (url.searchParams.get('groups') ?? '').split(',').filter(Boolean);
      const unknown = g.find((x) => !groups.includes(x));
      if (unknown) return send(res, 400, `group '${unknown}' is unknown`);
      const duration = url.searchParams.get('duration');
      enabled = false;
      disabledGroups = g.length ? g : groups;
      reenableAt = duration ? Date.now() + parseDuration(duration) : null;
      return send(res, 200);
    }
    case 'POST /api/lists/refresh':
      return send(res, 200);
    case 'POST /api/cache/flush':
      cacheEntries = 0;
      return send(res, 200);
    case 'GET /api/stats':
      return send(res, 200, stats());
    case 'POST /api/query': {
      const { query, type } = JSON.parse(body || '{}');
      if (!query) return send(res, 400, 'query is required');
      const blocked = /ads|doubleclick|telemetry|tracking/.test(query);
      return send(res, 200, {
        reason: blocked ? 'BLOCKED (ads)' : 'RESOLVED (tcp+udp:1.1.1.1)',
        response: blocked ? `${type} (0.0.0.0)` : `${type} (93.184.215.14)`,
        responseType: blocked ? 'BLOCKED' : 'RESOLVED',
        returnCode: 'NOERROR',
      });
    }
    default:
      return send(res, 404, 'not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`Mock Blocky API on http://127.0.0.1:${port}`));
