// Reads query logs written by Blocky's `csv` / `csv-client` query log types:
// tab-separated files named YYYY-MM-DD_<ALL|client>.log in the target directory,
// one entry per line with the columns
//   time, client IP, client names, duration (ms), reason, question name,
//   answer, response code, response type, question type, Blocky instance.
// Times are written in Blocky's local time zone without an offset.

import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from '../range.js';
import { BLOCKED, CACHED, RESOLVED, baseDomain, blockGroupOf, bucketCount, upstreamOf, upstreamsFromReasons } from './common.js';

const FILE_RE = /^(\d{4})-(\d{2})-(\d{2})_.*\.log$/;
const DAY_MS = 86_400_000;

/** Parses tab-separated text as written by Go's encoding/csv (quotes only when needed). */
export function parseTsv(text) {
  const records = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) continue;
    if (!line.includes('"')) {
      records.push(line.split('\t'));
      continue;
    }
    // Slow path: quoted fields, possibly spanning lines.
    const fields = [];
    let field = '';
    let pos = 0;
    let quoted = false;
    for (;;) {
      if (pos >= line.length) {
        if (quoted && i + 1 < lines.length) {
          field += '\n';
          line = lines[++i];
          if (line.endsWith('\r')) line = line.slice(0, -1);
          pos = 0;
          continue;
        }
        fields.push(field);
        break;
      }
      const c = line[pos];
      if (quoted) {
        if (c === '"') {
          if (line[pos + 1] === '"') {
            field += '"';
            pos += 2;
          } else {
            quoted = false;
            pos++;
          }
        } else {
          field += c;
          pos++;
        }
      } else if (c === '"' && field === '') {
        quoted = true;
        pos++;
      } else if (c === '\t') {
        fields.push(field);
        field = '';
        pos++;
      } else {
        field += c;
        pos++;
      }
    }
    records.push(fields);
  }
  return records;
}

/** "2006-01-02 15:04:05" in the process' local time zone → epoch ms. */
function parseLocalTime(s) {
  if (s.length < 19) return NaN;
  return new Date(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16), +s.slice(17, 19)).getTime();
}

export function recordToEntry(r) {
  return {
    time: parseLocalTime(r[0] ?? ''),
    clientIp: r[1] ?? '',
    clientName: r[2] ?? '',
    durationMs: r[3] === undefined || r[3] === '' ? null : Number(r[3]),
    reason: r[4] ?? '',
    questionName: r[5] ?? '',
    answer: r[6] ?? '',
    responseCode: r[7] ?? '',
    responseType: r[8] ?? '',
    questionType: r[9] ?? '',
    hostname: r[10] ?? '',
  };
}

const clientOf = (e) => e.clientName || e.clientIp;

const top = (map, n) =>
  [...map]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, n)
    .map(([name, count]) => ({ name, count }));

const inc = (map, key, by = 1) => map.set(key, (map.get(key) ?? 0) + by);

/** Computes dashboard stats from parsed log entries (same shape as SqlSource#stats). */
export function aggregate(entries, { from, to, bucketSeconds, domains = 'full', top: n = 10 }) {
  const buckets = bucketCount(from, to, bucketSeconds);
  const timeline = Array.from({ length: buckets }, (_, i) => ({ t: from + i * bucketSeconds * 1000, queries: 0, blocked: 0 }));
  const bucketMs = bucketSeconds * 1000;
  let queries = 0;
  let blocked = 0;
  let cached = 0;
  let forwarded = 0;
  let durSum = 0;
  let durN = 0;
  const clients = new Map();
  const clientBlocked = new Map();
  const responseTypes = new Map();
  const queryTypes = new Map();
  const responseCodes = new Map();
  const doms = new Map();
  const allowedDoms = new Map();
  const blockedDoms = new Map();
  const blockLists = new Map();
  const upstreams = new Map();

  for (const e of entries) {
    if (!(e.time >= from && e.time < to)) continue;
    queries++;
    const isBlocked = e.responseType === BLOCKED;
    const point = timeline[Math.floor((e.time - from) / bucketMs)];
    point.queries++;
    if (isBlocked) {
      blocked++;
      point.blocked++;
    } else if (e.responseType === CACHED) cached++;
    else if (e.responseType === RESOLVED) forwarded++;
    if (e.durationMs !== null && Number.isFinite(e.durationMs)) {
      durSum += e.durationMs;
      durN++;
    }
    const client = clientOf(e);
    inc(clients, client);
    if (isBlocked) inc(clientBlocked, client);
    inc(responseTypes, e.responseType);
    inc(queryTypes, e.questionType);
    inc(responseCodes, e.responseCode);
    const domain = domains === 'base' ? baseDomain(e.questionName) : e.questionName;
    inc(doms, domain);
    if (isBlocked) {
      inc(blockedDoms, domain);
      inc(blockLists, blockGroupOf(e.reason));
    } else inc(allowedDoms, domain);
    if (e.responseType === RESOLVED) {
      const u = upstreams.get(e.reason) ?? { reason: e.reason, count: 0, dur_sum: 0, dur_n: 0 };
      u.count++;
      if (e.durationMs !== null && Number.isFinite(e.durationMs)) {
        u.dur_sum += e.durationMs;
        u.dur_n++;
      }
      upstreams.set(e.reason, u);
    }
  }

  return {
    source: 'querylog',
    from,
    to,
    bucketSeconds,
    summary: { queries, blocked, cached, forwarded, avgResponseMs: durN ? durSum / durN : null, clients: clients.size },
    timeline,
    responseTypes: top(responseTypes, Infinity),
    queryTypes: top(queryTypes, n),
    responseCodes: top(responseCodes, n),
    topDomains: top(doms, n),
    topAllowed: top(allowedDoms, n),
    topBlocked: top(blockedDoms, n),
    topClients: top(clients, n).map((c) => ({ ...c, blocked: clientBlocked.get(c.name) ?? 0 })),
    upstreams: upstreamsFromReasons(upstreams.values(), n),
    blockLists: top(blockLists, n),
  };
}

export function matchesFilter(e, { q, client, responseType, queryType, responseCode, upstream, group }) {
  if (responseType && e.responseType !== responseType) return false;
  if (queryType && e.questionType !== queryType) return false;
  if (responseCode && e.responseCode !== responseCode) return false;
  if (upstream && (e.responseType !== RESOLVED || upstreamOf(e.reason) !== upstream)) return false;
  if (group && (e.responseType !== BLOCKED || blockGroupOf(e.reason) !== group)) return false;
  if (q && !e.questionName.toLowerCase().includes(q.toLowerCase())) return false;
  if (client) {
    const c = client.toLowerCase();
    if (!e.clientName.toLowerCase().includes(c) && !e.clientIp.toLowerCase().includes(c)) return false;
  }
  return true;
}

export class CsvSource {
  /** @param {string} dir  @param {{maxCachedEntries?: number}} [opts] */
  constructor(dir, { maxCachedEntries = 2_000_000 } = {}) {
    this.kind = 'csv';
    this.dir = dir;
    this.maxCachedEntries = maxCachedEntries;
    /** @type {Map<string, {size: number, mtimeMs: number, offset: number, entries: object[]}>} */
    this.cache = new Map();
  }

  async listFiles() {
    let names;
    try {
      names = await readdir(this.dir);
    } catch (err) {
      throw new HttpError(503, `Cannot read CSV query log directory ${this.dir}: ${err.message}`);
    }
    const files = [];
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (m) files.push({ name, day: new Date(+m[1], +m[2] - 1, +m[3]).getTime() });
    }
    return files.sort((a, b) => a.day - b.day || a.name.localeCompare(b.name));
  }

  /** Files that can hold entries between from and to (a file holds one local day). */
  async filesFor(from, to) {
    return (await this.listFiles()).filter((f) => f.day + DAY_MS + 3_600_000 > from && f.day - 3_600_000 < to);
  }

  /** Returns all entries of a file, reading only bytes appended since the last call. */
  async readFile(name) {
    const path = join(this.dir, name);
    let info;
    try {
      info = await stat(path);
    } catch (err) {
      // Blocky's logRetentionDays cleanup may delete a file between listing and reading.
      if (err.code === 'ENOENT') {
        this.cache.delete(name);
        return [];
      }
      throw err;
    }
    let cached = this.cache.get(name);
    if (cached && (info.size < cached.offset || info.mtimeMs < cached.mtimeMs)) cached = undefined;
    if (!cached) cached = { size: 0, mtimeMs: 0, offset: 0, entries: [] };

    if (info.size > cached.offset) {
      const fh = await open(path, 'r');
      try {
        const buf = Buffer.alloc(info.size - cached.offset);
        const { bytesRead } = await fh.read(buf, 0, buf.length, cached.offset);
        // Only consume complete lines; a line still being written is picked up next time.
        const end = buf.lastIndexOf(0x0a, bytesRead - 1) + 1;
        if (end > 0) {
          for (const r of parseTsv(buf.subarray(0, end).toString('utf8'))) {
            const e = recordToEntry(r);
            if (Number.isFinite(e.time)) cached.entries.push(e);
          }
          cached.offset += end;
        }
      } finally {
        await fh.close();
      }
    }
    cached.size = info.size;
    cached.mtimeMs = info.mtimeMs;
    // Re-insert to mark as most recently used.
    this.cache.delete(name);
    this.cache.set(name, cached);
    this.evict();
    return cached.entries;
  }

  evict() {
    let total = 0;
    for (const c of this.cache.values()) total += c.entries.length;
    for (const [name, c] of this.cache) {
      if (total <= this.maxCachedEntries || this.cache.size <= 1) break;
      total -= c.entries.length;
      this.cache.delete(name);
    }
  }

  async entriesFor(from, to) {
    const out = [];
    for (const f of await this.filesFor(from, to)) {
      for (const e of await this.readFile(f.name)) if (e.time >= from && e.time < to) out.push(e);
    }
    return out;
  }

  async stats(opts) {
    return aggregate(await this.entriesFor(opts.from, opts.to), opts);
  }

  async logs(filter) {
    const { from, to, limit, offset } = filter;
    const files = await this.filesFor(from, to);
    // Group by day (csv-client writes one file per client and day), newest day first.
    const days = new Map();
    for (const f of files) days.set(f.day, [...(days.get(f.day) ?? []), f.name]);
    const need = offset + limit + 1;
    const matches = [];
    for (const day of [...days.keys()].sort((a, b) => b - a)) {
      const dayMatches = [];
      for (const name of days.get(day)) {
        for (const e of await this.readFile(name)) {
          if (e.time >= from && e.time < to && matchesFilter(e, filter)) dayMatches.push(e);
        }
      }
      dayMatches.sort((a, b) => b.time - a.time);
      matches.push(...dayMatches);
      if (matches.length >= need) break;
    }
    return { entries: matches.slice(offset, offset + limit), hasMore: matches.length > offset + limit };
  }

  async health() {
    const files = await this.listFiles();
    if (!files.length) return { latest: null };
    const newestDay = files.at(-1).day;
    let latest = null;
    for (const f of files.filter((x) => x.day === newestDay)) {
      const entries = await this.readFile(f.name);
      const last = entries.at(-1)?.time ?? null;
      if (last !== null && (latest === null || last > latest)) latest = last;
    }
    return { latest };
  }

  async close() {
    this.cache.clear();
  }
}
