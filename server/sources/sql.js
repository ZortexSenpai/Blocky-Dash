// Reads Blocky's query log from the table its database writer maintains
// (default name "log_entries"; columns request_ts, client_ip, client_name,
// duration_ms, reason, response_type, question_type, question_name,
// effective_tldp, answer, response_code, hostname).

import { HttpError } from '../range.js';
import {
  BLOCKED,
  CACHED,
  RESOLVED,
  denseTimeline,
  nameCounts,
  num,
  parseGoTime,
  upstreamReason,
  upstreamsFromReasons,
} from './common.js';
import { parseMysqlDsn, parsePostgresDsn } from './dsn.js';

const CLIENT = "COALESCE(NULLIF(client_name, ''), client_ip)";
const IS_BLOCKED = `CASE WHEN response_type = '${BLOCKED}' THEN 1 ELSE 0 END`;
// Everything but BLOCKED, as the dashboard's "allowed" = queries - blocked.
const NOT_BLOCKED = `(response_type IS NULL OR response_type <> '${BLOCKED}')`;

const epochSqlite = "CAST(strftime('%s', request_ts) AS INTEGER)";

// SQLite stores request_ts as local-time text with a zone suffix, so the exact
// filter goes through strftime(). The plain text comparison before it is a wide
// (-13h) prefilter that lets SQLite use the request_ts index.
const looseSqliteBound = (ms) => new Date(ms - 13 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

// The first blocklist group in a block reason: the text after "(" up to the first
// ":", "," or ")". Same rule as blockGroupOf() in common.js.
const sqliteInner = "substr(reason, instr(reason, '(') + 1)";
const sqliteStop = (ch) => `COALESCE(NULLIF(instr(${sqliteInner}, '${ch}'), 0), 100000)`;
const sqliteBlockGroup =
  `COALESCE(CASE WHEN instr(reason, '(') = 0 THEN '' ELSE ` +
  `substr(${sqliteInner}, 1, min(${sqliteStop(':')}, ${sqliteStop(',')}, ${sqliteStop(')')}) - 1) END, '')`;

/**
 * Changes of the process' UTC offset (daylight saving time) in [from, to):
 * `at` is the first millisecond of the new offset, `delta` the seconds it moved by.
 */
export function offsetChanges(from, to) {
  const offset = (t) => -new Date(t).getTimezoneOffset();
  const changes = [];
  for (let t = from; t < to; t += 86_400_000) {
    let lo = t;
    let hi = Math.min(t + 86_400_000, to);
    if (offset(lo) === offset(hi)) continue;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (offset(mid) === offset(lo)) lo = mid;
      else hi = mid;
    }
    changes.push({ at: hi, delta: (offset(hi) - offset(lo)) * 60 });
  }
  return changes;
}

export const DIALECTS = {
  postgresql: {
    quote: (name) => name.split('.').map((p) => `"${p}"`).join('.'),
    like: 'ILIKE',
    time: (from, to) => ({ sql: 'request_ts >= ? AND request_ts < ?', params: [new Date(from), new Date(to)] }),
    bucket: (from, sec) => ({ sql: 'FLOOR((EXTRACT(EPOCH FROM request_ts) - ?) / ?)', params: [from / 1000, sec] }),
    blockGroup: "COALESCE(substring(reason from '[(]([^:,)]*)'), '')",
    placeholders: (sql) => {
      let i = 0;
      return sql.replace(/\?/g, () => `$${++i}`);
    },
  },
  mysql: {
    quote: (name) => name.split('.').map((p) => `\`${p}\``).join('.'),
    like: 'LIKE',
    time: (from, to) => ({ sql: 'request_ts >= ? AND request_ts < ?', params: [new Date(from), new Date(to)] }),
    // Relative to `from`, which the driver sends in the same zone the DATETIME values were written in.
    // With loc=Local those are wall-clock times, so a DST change inside the range shifts every later
    // difference by its delta: subtract it again for rows written after the change.
    bucket: (from, sec, { to, localTime } = {}) => {
      const changes = localTime ? offsetChanges(from, to) : [];
      return {
        sql: `FLOOR((TIMESTAMPDIFF(SECOND, ?, request_ts)${changes.map(() => ' - CASE WHEN request_ts >= ? THEN ? ELSE 0 END').join('')}) / ?)`,
        params: [new Date(from), ...changes.flatMap((c) => [new Date(c.at), c.delta]), sec],
      };
    },
    // REGEXP_SUBSTR: MySQL 8.0+, MariaDB 10.0.5+
    blockGroup: "COALESCE(SUBSTRING(REGEXP_SUBSTR(reason, '[(][^:,)]*'), 2), '')",
    placeholders: (sql) => sql,
  },
  sqlite: {
    quote: (name) => name.split('.').map((p) => `"${p}"`).join('.'),
    like: 'LIKE',
    time: (from, to) => ({
      sql: `request_ts >= ? AND ${epochSqlite} >= ? AND ${epochSqlite} < ?`,
      params: [looseSqliteBound(from), Math.floor(from / 1000), Math.ceil(to / 1000)],
    }),
    bucket: (from, sec) => ({ sql: `((${epochSqlite} - ?) / ?)`, params: [Math.floor(from / 1000), sec] }),
    blockGroup: sqliteBlockGroup,
    placeholders: (sql) => sql,
  },
};

const escapeLike = (s) => s.replace(/[!%_]/g, (c) => `!${c}`);

export function mapLogRow(row) {
  return {
    time: parseGoTime(row.request_ts),
    clientIp: row.client_ip ?? '',
    clientName: row.client_name ?? '',
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : num(row.duration_ms),
    reason: row.reason ?? '',
    responseType: row.response_type ?? '',
    responseCode: row.response_code ?? '',
    questionType: row.question_type ?? '',
    questionName: row.question_name ?? '',
    answer: row.answer ?? '',
    hostname: row.hostname ?? '',
  };
}

export class SqlSource {
  /**
   * @param {'postgresql'|'mysql'|'sqlite'} dialect
   * @param {{exec: (sql: string, params: any[]) => Promise<object[]>, close?: () => Promise<void>}} conn
   * @param {string} table
   */
  constructor(dialect, conn, table = 'log_entries') {
    this.kind = dialect;
    this.d = DIALECTS[dialect];
    this.conn = conn;
    this.table = this.d.quote(table);
    // MySQL with loc=Local: DATETIME values are wall-clock times in this process' zone.
    this.localTime = Boolean(conn.localTime);
  }

  async exec(sql, params) {
    try {
      return await this.conn.exec(this.d.placeholders(sql), params);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(503, `Query log database error: ${err.message}`);
    }
  }

  async stats({ from, to, bucketSeconds, domains = 'full', top = 10 }) {
    const T = this.table;
    const t = this.d.time(from, to);
    const b = this.d.bucket(from, bucketSeconds, { to, localTime: this.localTime });
    const domain = domains === 'base' ? "COALESCE(NULLIF(effective_tldp, ''), question_name)" : 'question_name';

    const [summary, timeline, responseTypes, queryTypes, responseCodes, topDomains, topAllowed, topBlocked, topClients, upstreams, blockLists] =
      await Promise.all([
        this.exec(
          `SELECT COUNT(*) AS queries,
             SUM(${IS_BLOCKED}) AS blocked,
             SUM(CASE WHEN response_type = '${CACHED}' THEN 1 ELSE 0 END) AS cached,
             SUM(CASE WHEN response_type = '${RESOLVED}' THEN 1 ELSE 0 END) AS forwarded,
             SUM(duration_ms) AS dur_sum,
             COUNT(duration_ms) AS dur_n,
             COUNT(DISTINCT ${CLIENT}) AS clients
           FROM ${T} WHERE ${t.sql}`,
          t.params,
        ),
        this.exec(
          `SELECT ${b.sql} AS bucket, COUNT(*) AS queries, SUM(${IS_BLOCKED}) AS blocked
           FROM ${T} WHERE ${t.sql} GROUP BY 1`,
          [...b.params, ...t.params],
        ),
        this.exec(
          `SELECT response_type AS name, COUNT(*) AS count FROM ${T} WHERE ${t.sql}
           GROUP BY response_type ORDER BY 2 DESC, 1`,
          t.params,
        ),
        this.exec(
          `SELECT question_type AS name, COUNT(*) AS count FROM ${T} WHERE ${t.sql}
           GROUP BY question_type ORDER BY 2 DESC, 1 LIMIT ?`,
          [...t.params, top],
        ),
        this.exec(
          `SELECT response_code AS name, COUNT(*) AS count FROM ${T} WHERE ${t.sql}
           GROUP BY response_code ORDER BY 2 DESC, 1 LIMIT ?`,
          [...t.params, top],
        ),
        this.exec(
          `SELECT ${domain} AS name, COUNT(*) AS count FROM ${T} WHERE ${t.sql}
           GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ?`,
          [...t.params, top],
        ),
        this.exec(
          `SELECT ${domain} AS name, COUNT(*) AS count FROM ${T} WHERE ${t.sql} AND ${NOT_BLOCKED}
           GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ?`,
          [...t.params, top],
        ),
        this.exec(
          `SELECT ${domain} AS name, COUNT(*) AS count FROM ${T} WHERE ${t.sql} AND response_type = '${BLOCKED}'
           GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ?`,
          [...t.params, top],
        ),
        this.exec(
          `SELECT ${CLIENT} AS name, COUNT(*) AS count, SUM(${IS_BLOCKED}) AS blocked FROM ${T} WHERE ${t.sql}
           GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ?`,
          [...t.params, top],
        ),
        // One row per upstream: Blocky writes "RESOLVED (<upstream>)".
        this.exec(
          `SELECT reason, COUNT(*) AS count, SUM(duration_ms) AS dur_sum, COUNT(duration_ms) AS dur_n
           FROM ${T} WHERE ${t.sql} AND response_type = '${RESOLVED}' GROUP BY reason`,
          t.params,
        ),
        // Needs REGEXP_SUBSTR on MySQL (8.0+); without it the card is left out.
        this.exec(
          `SELECT ${this.d.blockGroup} AS name, COUNT(*) AS count FROM ${T} WHERE ${t.sql} AND response_type = '${BLOCKED}'
           GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ?`,
          [...t.params, top],
        ).catch((err) => {
          if (!this.warnedBlockLists) console.warn(`[querylog] blocked-by-group breakdown unavailable: ${err.message}`);
          this.warnedBlockLists = true;
          return null;
        }),
      ]);

    const s = summary[0] ?? {};
    const queries = num(s.queries);
    return {
      source: 'querylog',
      from,
      to,
      bucketSeconds,
      summary: {
        queries,
        blocked: num(s.blocked),
        cached: num(s.cached),
        forwarded: num(s.forwarded),
        // Averaged here: MySQL rounds AVG() to 4 decimal places.
        avgResponseMs: num(s.dur_n) ? num(s.dur_sum) / num(s.dur_n) : null,
        clients: num(s.clients),
      },
      timeline: denseTimeline(from, to, bucketSeconds, timeline),
      responseTypes: nameCounts(responseTypes),
      queryTypes: nameCounts(queryTypes),
      responseCodes: nameCounts(responseCodes),
      topDomains: nameCounts(topDomains),
      topAllowed: nameCounts(topAllowed),
      topBlocked: nameCounts(topBlocked),
      topClients: topClients.map((r) => ({ name: r.name ?? '', count: num(r.count), blocked: num(r.blocked) })),
      upstreams: upstreamsFromReasons(upstreams, top),
      blockLists: blockLists && nameCounts(blockLists),
    };
  }

  async logs({ from, to, q, client, responseType, queryType, responseCode, upstream, group, limit, offset }) {
    const t = this.d.time(from, to);
    const where = [t.sql];
    const params = [...t.params];
    const like = this.d.like;
    if (q) {
      where.push(`question_name ${like} ? ESCAPE '!'`);
      params.push(`%${escapeLike(q)}%`);
    }
    if (client) {
      where.push(`(client_name ${like} ? ESCAPE '!' OR client_ip ${like} ? ESCAPE '!')`);
      params.push(`%${escapeLike(client)}%`, `%${escapeLike(client)}%`);
    }
    if (responseType) {
      where.push('response_type = ?');
      params.push(responseType);
    }
    if (queryType) {
      where.push('question_type = ?');
      params.push(queryType);
    }
    if (responseCode) {
      where.push('response_code = ?');
      params.push(responseCode);
    }
    if (upstream) {
      where.push(`response_type = '${RESOLVED}' AND (reason = ? OR reason = ?)`);
      params.push(upstreamReason(upstream), upstream);
    }
    if (group) {
      where.push(`response_type = '${BLOCKED}' AND ${this.d.blockGroup} = ?`);
      params.push(group);
    }
    const rows = await this.exec(
      `SELECT * FROM ${this.table} WHERE ${where.join(' AND ')} ORDER BY request_ts DESC LIMIT ? OFFSET ?`,
      [...params, limit + 1, offset],
    );
    return { entries: rows.slice(0, limit).map(mapLogRow), hasMore: rows.length > limit };
  }

  /** Checks that the table is readable and returns the time of the newest entry. */
  async health() {
    const rows = await this.exec(`SELECT request_ts FROM ${this.table} ORDER BY request_ts DESC LIMIT 1`, []);
    return { latest: rows.length ? parseGoTime(rows[0].request_ts) : null };
  }

  async close() {
    await this.conn.close?.();
  }
}

export async function openPostgres(target) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({
    ...parsePostgresDsn(target),
    max: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: 'blocky-dash',
  });
  pool.on('error', (err) => console.error(`[querylog] idle PostgreSQL connection error: ${err.message}`));
  return {
    exec: async (sql, params) => (await pool.query(sql, params)).rows,
    close: () => pool.end(),
  };
}

export async function openMysql(target) {
  const { default: mysql } = await import('mysql2/promise');
  const options = parseMysqlDsn(target);
  const pool = mysql.createPool({
    ...options,
    connectionLimit: 4,
    waitForConnections: true,
    dateStrings: false,
    supportBigNumbers: true,
  });
  return {
    exec: async (sql, params) => (await pool.query(sql, params))[0],
    close: () => pool.end(),
    localTime: options.timezone === 'local',
  };
}

export async function openSqlite(path) {
  const { DatabaseSync } = await import('node:sqlite');
  let db = null;
  // Opened lazily: Blocky may not have created the file yet.
  const handle = () => {
    if (!db) {
      try {
        db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
      } catch (err) {
        throw new HttpError(503, `Cannot open SQLite query log at ${path}: ${err.message}`);
      }
    }
    return db;
  };
  return {
    exec: async (sql, params) => handle().prepare(sql).all(...params),
    close: async () => db?.close(),
  };
}
