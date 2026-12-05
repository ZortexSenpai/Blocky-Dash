// Parsing of time ranges and filters from query strings.

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const badRequest = (message) => new HttpError(400, message);

export const RANGE_PRESETS = {
  '15m': 900,
  '1h': 3600,
  '6h': 21_600,
  '24h': 86_400,
  '7d': 604_800,
  '30d': 2_592_000,
  '90d': 7_776_000,
};

const BUCKETS = [60, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];

/** Picks the smallest bucket size (seconds) that keeps the timeline at or below `maxBuckets` points. */
export function chooseBucket(spanSeconds, maxBuckets = 100) {
  return BUCKETS.find((b) => spanSeconds / b <= maxBuckets) ?? Math.ceil(spanSeconds / maxBuckets / 86_400) * 86_400;
}

/**
 * Rounds `fromMs` down to a bucket boundary in the viewer's time zone.
 * `tzOffsetMin` is what the browser's Date#getTimezoneOffset() returns.
 */
export function alignStart(fromMs, bucketSeconds, tzOffsetMin = 0) {
  const shift = -tzOffsetMin * 60;
  const s = Math.floor(fromMs / 1000);
  return (Math.floor((s + shift) / bucketSeconds) * bucketSeconds - shift) * 1000;
}

function parseTime(value, name) {
  if (value === null || value === '') return null;
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(ms)) throw badRequest(`${name} is not a valid time`);
  return ms;
}

/** Resolves `range` (preset) or `from`/`to` (epoch ms or ISO 8601) into epoch ms. */
export function resolveRange(params, { now = Date.now(), defaultRange = '24h', allowAll = false } = {}) {
  const to = parseTime(params.get('to'), 'to') ?? now;
  let from = parseTime(params.get('from'), 'from');
  if (from === null) {
    const range = params.get('range') || defaultRange;
    if (allowAll && range === 'all') return { from: 0, to };
    const span = RANGE_PRESETS[range];
    if (!span) throw badRequest(`unknown range "${range}"; use one of ${Object.keys(RANGE_PRESETS).join(', ')}`);
    from = to - span * 1000;
  }
  if (!(from < to)) throw badRequest('from must be before to');
  return { from, to };
}

export function parseTzOffset(params) {
  const raw = params.get('tzo');
  if (raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || Math.abs(n) > 16 * 60) throw badRequest('tzo must be the browser time zone offset in minutes');
  return n;
}

function text(params, name, max, pattern) {
  const value = (params.get(name) ?? '').trim();
  if (!value) return undefined;
  if (value.length > max) throw badRequest(`${name} is too long`);
  if (pattern && !pattern.test(value)) throw badRequest(`${name} has an invalid format`);
  return value;
}

function int(params, name, { min, max, fallback }) {
  const raw = params.get(name);
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${name} must be an integer between ${min} and ${max}`);
  return n;
}

export function parseLogQuery(params, now = Date.now()) {
  const { from, to } = resolveRange(params, { now, allowAll: true });
  return {
    from,
    to,
    q: text(params, 'q', 253),
    client: text(params, 'client', 255),
    responseType: text(params, 'responseType', 32, /^[A-Z_]+$/),
    queryType: text(params, 'queryType', 16, /^[A-Z0-9]+$/),
    responseCode: text(params, 'responseCode', 16, /^[A-Z0-9]+$/),
    upstream: text(params, 'upstream', 255),
    group: text(params, 'group', 128),
    limit: int(params, 'limit', { min: 1, max: 500, fallback: 50 }),
    offset: int(params, 'offset', { min: 0, max: 1_000_000, fallback: 0 }),
  };
}

export function parseStatsQuery(params, now = Date.now()) {
  const { from, to } = resolveRange(params, { now });
  const tzOffsetMin = parseTzOffset(params);
  const bucketSeconds = chooseBucket((to - from) / 1000);
  const domains = params.get('domains') === 'base' ? 'base' : 'full';
  return { from: alignStart(from, bucketSeconds, tzOffsetMin), to, bucketSeconds, domains, top: int(params, 'top', { min: 1, max: 50, fallback: 10 }) };
}
