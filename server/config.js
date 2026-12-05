import { readFileSync } from 'node:fs';

// Query log types accepted in QUERY_LOG_TYPE. The names mirror Blocky's own
// `queryLog.type` values so the setting can be copied from the Blocky config.
const QUERY_LOG_TYPES = {
  mysql: 'mysql',
  mariadb: 'mysql',
  postgresql: 'postgresql',
  postgres: 'postgresql',
  timescale: 'postgresql',
  sqlite: 'sqlite',
  csv: 'csv',
  'csv-client': 'csv',
};

/**
 * Reads an environment variable. `<NAME>_FILE` takes precedence and points at a
 * file holding the value (Docker secrets).
 */
function env(source, name, fallback = '') {
  const file = source[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  const value = source[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function positiveInt(name, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return n;
}

export function loadConfig(source = process.env) {
  const rawType = env(source, 'QUERY_LOG_TYPE').toLowerCase();
  if (rawType && !(rawType in QUERY_LOG_TYPES)) {
    throw new Error(`QUERY_LOG_TYPE "${rawType}" is not supported; use one of: ${Object.keys(QUERY_LOG_TYPES).join(', ')}`);
  }
  const target = env(source, 'QUERY_LOG_TARGET');
  if (rawType && !target) throw new Error('QUERY_LOG_TARGET is required when QUERY_LOG_TYPE is set');

  const table = env(source, 'QUERY_LOG_TABLE', 'log_entries');
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(table)) {
    throw new Error(`QUERY_LOG_TABLE "${table}" is not a valid table name`);
  }

  const blockyUrl = env(source, 'BLOCKY_URL');
  if (blockyUrl) {
    let parsed;
    try {
      parsed = new URL(blockyUrl);
    } catch {
      throw new Error(`BLOCKY_URL "${blockyUrl}" is not a valid URL (expected e.g. http://blocky:4000)`);
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('BLOCKY_URL must start with http:// or https://');
  }

  const username = env(source, 'AUTH_USERNAME');
  const password = env(source, 'AUTH_PASSWORD');
  if (Boolean(username) !== Boolean(password)) throw new Error('Set both AUTH_USERNAME and AUTH_PASSWORD, or neither');

  return {
    host: env(source, 'HOST', '0.0.0.0'),
    port: positiveInt('PORT', env(source, 'PORT', '8080')),
    blocky: blockyUrl ? { url: blockyUrl, timeoutMs: positiveInt('BLOCKY_TIMEOUT_MS', env(source, 'BLOCKY_TIMEOUT_MS', '10000')) } : null,
    queryLog: rawType ? { type: QUERY_LOG_TYPES[rawType], rawType, target, table } : null,
    auth: username ? { username, password } : null,
  };
}
