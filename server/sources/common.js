// Helpers shared by the query log sources.

export const BLOCKED = 'BLOCKED';
export const CACHED = 'CACHED';
export const RESOLVED = 'RESOLVED';

export const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Number of timeline buckets between from and to. */
export function bucketCount(from, to, bucketSeconds) {
  return Math.max(1, Math.ceil((to - from) / (bucketSeconds * 1000)));
}

/** Builds a dense timeline from rows of { bucket, queries, blocked } (bucket = index from `from`). */
export function denseTimeline(from, to, bucketSeconds, rows) {
  const n = bucketCount(from, to, bucketSeconds);
  const timeline = Array.from({ length: n }, (_, i) => ({ t: from + i * bucketSeconds * 1000, queries: 0, blocked: 0 }));
  for (const row of rows) {
    const i = Math.floor(num(row.bucket));
    if (i >= 0 && i < n) {
      timeline[i].queries += num(row.queries);
      timeline[i].blocked += num(row.blocked);
    }
  }
  return timeline;
}

export const nameCounts = (rows) => rows.map((r) => ({ name: r.name ?? '', count: num(r.count) }));

/** Sorts { name, count } by count (desc), then name, like the SQL queries do. */
export const byCountThenName = (a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Parses timestamps as stored by Blocky's SQLite writer ("2006-01-02 15:04:05.999999999-07:00")
 * and similar Go formats. Strings without a zone are read as local time.
 */
export function parseGoTime(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?/.exec(String(value ?? ''));
  if (!m) return NaN;
  const frac = m[3] ? `.${m[3].slice(0, 3).padEnd(3, '0')}` : '';
  let zone = m[4] ?? '';
  if (zone && zone !== 'Z' && !zone.includes(':')) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  return Date.parse(`${m[1]}T${m[2]}${frac}${zone}`);
}

/** The upstream in a reason like "RESOLVED (tcp+udp:1.1.1.1)"; the reason itself otherwise. */
export function upstreamOf(reason) {
  const m = /^RESOLVED \((.*)\)$/.exec(reason ?? '');
  return m ? m[1] : (reason ?? '');
}

export const upstreamReason = (upstream) => `RESOLVED (${upstream})`;

/**
 * The (first) blocklist group in a block reason. Blocky writes
 * "BLOCKED[ IP|CNAME] (group: rule[, group: rule…])", or "BLOCKED (group[, group…])"
 * in older versions and with log privacy. Groups are sorted, so this is the
 * alphabetically first matching group. Must match DIALECTS[*].blockGroup in sql.js.
 */
export function blockGroupOf(reason) {
  const m = /\(([^:,)]*)/.exec(reason ?? '');
  return m ? m[1] : '';
}

/**
 * Merges rows of { reason, count, dur_sum, dur_n } (one per RESOLVED reason) into
 * upstreams of { name, count, avgMs }, sorted by count, at most `top` of them.
 */
export function upstreamsFromReasons(rows, top = Infinity) {
  const byName = new Map();
  for (const r of rows) {
    const name = upstreamOf(r.reason);
    const cur = byName.get(name) ?? { name, count: 0, durSum: 0, durN: 0 };
    cur.count += num(r.count);
    cur.durSum += num(r.dur_sum);
    cur.durN += num(r.dur_n);
    byName.set(name, cur);
  }
  return [...byName.values()]
    .map(({ name, count, durSum, durN }) => ({ name, count, avgMs: durN ? durSum / durN : null }))
    .sort(byCountThenName)
    .slice(0, top);
}

const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gv', 'mil']);

/**
 * Approximates the registrable domain (eTLD+1) without the public suffix list:
 * the last two labels, or three for patterns like example.co.uk.
 * Only used for CSV logs; databases store Blocky's own effective_tldp column.
 */
export function baseDomain(name) {
  const labels = String(name).toLowerCase().replace(/\.$/, '').split('.');
  if (labels.length <= 2) return labels.join('.');
  const take = labels.at(-1).length === 2 && SECOND_LEVEL.has(labels.at(-2)) ? 3 : 2;
  return labels.slice(-take).join('.');
}

/** Small TTL cache that also shares in-flight promises between identical requests. */
export class TtlCache {
  constructor(maxEntries = 64) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get(key, ttlMs, compute) {
    const now = Date.now();
    const hit = this.map.get(key);
    if (hit && hit.expires > now) return hit.value;
    const value = Promise.resolve().then(compute);
    this.map.set(key, { value, expires: now + ttlMs });
    value.catch(() => this.map.delete(key));
    if (this.map.size > this.maxEntries) {
      for (const [k, v] of this.map) if (v.expires <= now || this.map.size > this.maxEntries) this.map.delete(k);
    }
    return value;
  }
}

/** How long stats for a given span may be served from cache. */
export function statsTtl(spanMs) {
  if (spanMs <= 6 * 3_600_000) return 10_000;
  if (spanMs <= 24 * 3_600_000) return 20_000;
  return 60_000;
}
