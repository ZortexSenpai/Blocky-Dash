import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { BlockyError, normalizeBlockyStats } from './blocky.js';
import { HttpError, badRequest, parseLogQuery, parseStatsQuery } from './range.js';
import { TtlCache, statsTtl } from './sources/common.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'self'";

/** Loads the static frontend into memory (it is small) with ETags. */
function loadStatic(dir) {
  const files = new Map();
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) walk(path);
      else {
        const body = readFileSync(path);
        const url = `/${relative(dir, path).split(sep).join('/')}`;
        files.set(url, {
          body,
          type: CONTENT_TYPES[extname(name)] ?? 'application/octet-stream',
          etag: `"${createHash('sha1').update(body).digest('base64url')}"`,
        });
      }
    }
  };
  walk(dir);
  files.set('/', files.get('/index.html'));
  return files;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function readJson(req, limit = 16 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest('invalid JSON body');
  }
}

function checkAuth(req, auth) {
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Basic ')) return false;
  const given = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const expected = `${auth.username}:${auth.password}`;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

const DURATION_RE = /^(\d+(ms|s|m|h))+$/;
const GROUP_RE = /^[\w.\- ]{1,64}$/;
const DOMAIN_RE = /^[A-Za-z0-9._-]{1,253}$/;
const QTYPE_RE = /^[A-Z0-9]{1,10}$/;

/**
 * @param {{config: object, source: object|null, blocky: import('./blocky.js').BlockyClient|null, publicDir: string}} deps
 */
export function createApp({ config, source, blocky, publicDir }) {
  const staticFiles = loadStatic(publicDir);
  const cache = new TtlCache();

  const requireBlocky = () => {
    if (!blocky) throw new HttpError(404, 'Blocky API is not configured (set BLOCKY_URL)');
    return blocky;
  };
  const requireSource = () => {
    if (!source) throw new HttpError(404, 'No query log is configured (set QUERY_LOG_TYPE and QUERY_LOG_TARGET)');
    return source;
  };

  const queryLogHealth = () =>
    cache.get('health', 10_000, async () => {
      try {
        return { ok: true, ...(await withTimeout(source.health(), 5000)) };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });

  const routes = {
    'GET /healthz': async () => ({ ok: true }),

    'GET /api/info': async () => ({
      version: VERSION,
      blocky: blocky ? { configured: true, url: blocky.base } : { configured: false },
      queryLog: source
        ? { configured: true, type: config.queryLog.rawType, ...(await queryLogHealth()) }
        : { configured: false },
    }),

    'GET /api/stats': async ({ params }) => {
      const src = requireSource();
      const q = parseStatsQuery(params);
      // Round the end time so that requests within the cache window share one result.
      const ttl = statsTtl(q.to - q.from);
      const key = `stats:${q.from}:${Math.floor(q.to / ttl)}:${q.bucketSeconds}:${q.domains}:${q.top}`;
      return cache.get(key, ttl, () => src.stats(q));
    },

    'GET /api/logs': async ({ params }) => requireSource().logs(parseLogQuery(params)),

    'GET /api/blocky/status': async () => requireBlocky().status(),

    'GET /api/blocky/stats': async () => {
      const client = requireBlocky();
      return cache.get('blocky-stats', 10_000, async () => {
        try {
          return { available: true, ...normalizeBlockyStats(await client.stats()) };
        } catch (err) {
          if (err instanceof BlockyError && (err.status === 503 || err.status === 404)) {
            return {
              available: false,
              reason:
                err.status === 503
                  ? 'Statistics are disabled in Blocky (set statistics.enable: true)'
                  : 'This Blocky version has no /api/stats endpoint (added in v0.32)',
            };
          }
          throw err;
        }
      });
    },

    'POST /api/blocky/enable': async () => {
      await requireBlocky().enable();
      return requireBlocky().status();
    },

    'POST /api/blocky/disable': async ({ req }) => {
      const body = await readJson(req);
      const duration = body.duration ? String(body.duration) : undefined;
      if (duration && !DURATION_RE.test(duration)) throw badRequest('duration must look like 30s, 5m or 1h30m');
      const groups = body.groups ?? [];
      if (!Array.isArray(groups) || !groups.every((g) => typeof g === 'string' && GROUP_RE.test(g))) {
        throw badRequest('groups must be a list of group names');
      }
      await requireBlocky().disable({ duration, groups });
      return requireBlocky().status();
    },

    'POST /api/blocky/lists/refresh': async () => {
      await requireBlocky().refreshLists();
      cache.map.delete('blocky-stats');
      return { ok: true };
    },

    'POST /api/blocky/cache/flush': async () => {
      await requireBlocky().flushCache();
      cache.map.delete('blocky-stats');
      return { ok: true };
    },

    'POST /api/blocky/query': async ({ req }) => {
      const body = await readJson(req);
      const query = String(body.query ?? '').trim();
      const type = String(body.type ?? 'A').trim().toUpperCase();
      if (!DOMAIN_RE.test(query)) throw badRequest('query must be a domain name');
      if (!QTYPE_RE.test(type)) throw badRequest('type must be a DNS record type such as A or AAAA');
      return requireBlocky().query(query, type);
    },
  };

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    if (config.auth && path !== '/healthz' && !checkAuth(req, config.auth)) {
      res.writeHead(401, { ...SECURITY_HEADERS, 'www-authenticate': 'Basic realm="Blocky Dash", charset="UTF-8"' });
      res.end('Authentication required');
      return;
    }

    const route = routes[`${req.method} ${path}`];
    if (route) {
      // State-changing calls must carry a JSON content type: browsers only send that cross-site
      // after a CORS preflight, which this server never approves, so other sites cannot trigger them.
      if (req.method === 'POST' && !(req.headers['content-type'] ?? '').startsWith('application/json')) {
        sendJson(res, 415, { error: 'expected Content-Type: application/json' });
        return;
      }
      try {
        sendJson(res, 200, (await route({ req, params: url.searchParams })) ?? { ok: true });
      } catch (err) {
        let status = 500;
        if (err instanceof HttpError) status = err.status;
        else if (err instanceof BlockyError) status = err.status >= 400 && err.status < 500 ? 400 : 502;
        if (status >= 500) console.error(`[http] ${req.method} ${path}: ${err.message}`);
        sendJson(res, status, { error: err.message });
      }
      return;
    }

    if (path.startsWith('/api/') || path === '/healthz') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...SECURITY_HEADERS, allow: 'GET, HEAD' });
      res.end();
      return;
    }

    const file = staticFiles.get(path);
    if (!file) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const headers = {
      ...SECURITY_HEADERS,
      'content-type': file.type,
      etag: file.etag,
      'cache-control': 'no-cache',
    };
    if (file.type.startsWith('text/html')) headers['content-security-policy'] = CSP;
    if (req.headers['if-none-match'] === file.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': file.body.length });
    res.end(req.method === 'HEAD' ? undefined : file.body);
  };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
