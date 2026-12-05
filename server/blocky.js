// Client for Blocky's REST API (https://0xerr0r.github.io/blocky/latest/interfaces/).

export class BlockyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class BlockyClient {
  constructor(baseUrl, { timeoutMs = 10000 } = {}) {
    const url = new URL(baseUrl);
    this.headers = { accept: 'application/json' };
    // fetch() refuses URLs with credentials, so turn them into a header.
    if (url.username || url.password) {
      const creds = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
      this.headers.authorization = `Basic ${Buffer.from(creds).toString('base64')}`;
      url.username = '';
      url.password = '';
    }
    this.base = url.toString().replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  async request(method, path, { query, body } = {}) {
    const url = new URL(this.base + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
    }
    const headers = { ...this.headers };
    if (body !== undefined) headers['content-type'] = 'application/json';

    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const cause = err.cause;
      const reason =
        err.name === 'TimeoutError'
          ? `timed out after ${this.timeoutMs} ms`
          : cause?.code || cause?.errors?.[0]?.code || cause?.message || err.message;
      throw new BlockyError(502, `Blocky is not reachable at ${this.base}: ${reason}`);
    }

    const text = await res.text();
    if (!res.ok) throw new BlockyError(res.status, text.trim() || res.statusText || `HTTP ${res.status}`);
    if (!text) return null;
    if ((res.headers.get('content-type') || '').includes('json')) return JSON.parse(text);
    return text;
  }

  status() {
    return this.request('GET', '/api/blocking/status');
  }

  enable() {
    return this.request('GET', '/api/blocking/enable');
  }

  /** @param {{duration?: string, groups?: string[]}} opts */
  disable({ duration, groups } = {}) {
    return this.request('GET', '/api/blocking/disable', {
      query: { duration, groups: groups?.length ? groups.join(',') : undefined },
    });
  }

  query(query, type) {
    return this.request('POST', '/api/query', { body: { query, type } });
  }

  refreshLists() {
    return this.request('POST', '/api/lists/refresh');
  }

  async flushCache() {
    try {
      return await this.request('POST', '/api/cache/flush');
    } catch (err) {
      // Some older releases registered this route for a different verb.
      if (err instanceof BlockyError && err.status === 405) return this.request('PUT', '/api/cache/flush');
      throw err;
    }
  }

  /** Blocky's in-memory statistics (v0.32+, needs `statistics.enable: true`). */
  stats() {
    return this.request('GET', '/api/stats');
  }
}

const mapToList = (map) =>
  Object.entries(map ?? {})
    .map(([name, count]) => ({ name, count: Number(count) || 0 }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

/** Converts the payload of Blocky's GET /api/stats into the dashboard's stats shape. */
export function normalizeBlockyStats(raw) {
  const summary = raw.summary ?? {};
  const hourMs = 3_600_000;
  const byHour = new Map();
  for (const point of raw.perHour ?? []) {
    const t = Math.floor(Date.parse(point.hour) / hourMs) * hourMs;
    if (Number.isFinite(t)) byHour.set(t, { queries: Number(point.queries) || 0, blocked: Number(point.blocked) || 0 });
  }
  let from = Date.parse(raw.start);
  const to = Date.parse(raw.end);
  if (!Number.isFinite(from)) from = byHour.size ? Math.min(...byHour.keys()) : to - 24 * hourMs;
  const timeline = [];
  if (Number.isFinite(to)) {
    for (let t = Math.floor(from / hourMs) * hourMs; t < to; t += hourMs) {
      timeline.push({ t, ...(byHour.get(t) ?? { queries: 0, blocked: 0 }) });
    }
  }

  return {
    source: 'blocky',
    from: timeline[0]?.t ?? from,
    to,
    bucketSeconds: 3600,
    summary: {
      queries: Number(summary.queries) || 0,
      blocked: Number(summary.blocked) || 0,
      cached: Number(summary.cached) || 0,
      forwarded: Number(summary.forwarded) || 0,
      avgResponseMs: summary.avgResponseMs ?? null,
      clients: null,
    },
    timeline,
    responseTypes: mapToList(raw.byResponseType),
    queryTypes: mapToList(raw.byQueryType),
    responseCodes: mapToList(raw.byResponseCode),
    topDomains: raw.topDomains ?? [],
    topBlocked: raw.topBlockedDomains ?? [],
    topClients: (raw.topClients ?? []).map((c) => ({ name: c.name, count: c.count, blocked: null })),
    lists: raw.lists ?? null,
    cache: raw.cache ?? null,
  };
}
