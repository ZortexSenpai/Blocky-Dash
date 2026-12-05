// Turns Blocky's `queryLog.target` connection strings into Node driver options,
// so the value can be copied straight from the Blocky config.

/**
 * Parses a go-sql-driver/mysql DSN: [user[:password]@][net[(addr)]]/dbname[?param=value&...]
 * Also accepts mysql:// URLs.
 */
export function parseMysqlDsn(dsn) {
  let user = '';
  let password = '';
  let net = 'tcp';
  let addr = '';
  let database = '';
  let params = new URLSearchParams();

  if (/^mysql:\/\//i.test(dsn)) {
    const url = new URL(dsn);
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    addr = url.host;
    database = decodeURIComponent(url.pathname.replace(/^\//, ''));
    params = url.searchParams;
  } else {
    // Same algorithm as go-sql-driver's ParseDSN: split at the last '/'.
    const slash = dsn.lastIndexOf('/');
    if (slash < 0) throw new Error('MySQL DSN must contain "/dbname", e.g. user:pass@tcp(mysql:3306)/blocky');
    const left = dsn.slice(0, slash);
    const at = left.lastIndexOf('@');
    if (at >= 0) {
      const creds = left.slice(0, at);
      const colon = creds.indexOf(':');
      user = colon >= 0 ? creds.slice(0, colon) : creds;
      password = colon >= 0 ? creds.slice(colon + 1) : '';
    }
    const netAddr = left.slice(at + 1);
    const paren = netAddr.indexOf('(');
    if (paren >= 0) {
      if (!netAddr.endsWith(')')) throw new Error('MySQL DSN has an invalid address: expected net(addr)');
      net = netAddr.slice(0, paren) || 'tcp';
      addr = netAddr.slice(paren + 1, -1);
    } else if (netAddr) {
      net = netAddr;
    }
    const right = dsn.slice(slash + 1);
    const q = right.indexOf('?');
    database = q >= 0 ? right.slice(0, q) : right;
    if (q >= 0) params = new URLSearchParams(right.slice(q + 1));
  }

  const options = { user: user || undefined, password: password || undefined, database: database || undefined };
  if (net === 'unix') {
    options.socketPath = addr || '/tmp/mysql.sock';
  } else {
    const [host, port] = splitHostPort(addr || '127.0.0.1:3306', 3306);
    options.host = host;
    options.port = port;
  }

  // go-sql-driver stores and reads DATETIME values in `loc` (default UTC). Blocky's
  // example DSN uses loc=Local, i.e. the time zone of the Blocky container.
  const loc = getParam(params, 'loc');
  options.timezone = !loc || loc.toUpperCase() === 'UTC' ? 'Z' : 'local';

  const tls = getParam(params, 'tls')?.toLowerCase();
  if (tls === 'true') options.ssl = {};
  else if (tls === 'skip-verify') options.ssl = { rejectUnauthorized: false };

  const timeout = getParam(params, 'timeout');
  const ms = timeout ? goDurationMs(timeout) : null;
  if (ms) options.connectTimeout = ms;

  return options;
}

/**
 * Parses a PostgreSQL target: a postgres:// URL or a libpq "key=value" string.
 */
export function parsePostgresDsn(dsn) {
  if (/^postgres(ql)?:\/\//i.test(dsn)) return { connectionString: dsn };

  const options = {};
  const re = /(\w+)\s*=\s*('((?:[^'\\]|\\.)*)'|\S+)/g;
  let m;
  let matched = false;
  while ((m = re.exec(dsn))) {
    matched = true;
    const key = m[1].toLowerCase();
    const value = m[3] !== undefined ? m[3].replace(/\\(.)/g, '$1') : m[2];
    if (key === 'host') options.host = value;
    else if (key === 'port') options.port = Number(value);
    else if (key === 'user') options.user = value;
    else if (key === 'password') options.password = value;
    else if (key === 'dbname') options.database = value;
    else if (key === 'sslmode') {
      if (value === 'require' || value === 'prefer' || value === 'allow') options.ssl = { rejectUnauthorized: false };
      else if (value === 'verify-ca' || value === 'verify-full') options.ssl = {};
    }
  }
  if (!matched) throw new Error('PostgreSQL target must be a postgres:// URL or "host=... user=... dbname=..."');
  return options;
}

function getParam(params, name) {
  for (const [key, value] of params) if (key.toLowerCase() === name) return value;
  return undefined;
}

function splitHostPort(addr, defaultPort) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(addr) ?? /^([^:]*)(?::(\d+))?$/.exec(addr);
  if (!m) return [addr, defaultPort];
  return [m[1] || '127.0.0.1', m[2] ? Number(m[2]) : defaultPort];
}

/** Parses a Go duration such as "15s", "1m30s" or "500ms" into milliseconds. */
export function goDurationMs(value) {
  const units = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  let total = 0;
  let rest = value.trim();
  const re = /^(\d+(?:\.\d+)?)(ms|s|m|h)/;
  if (!rest) return null;
  while (rest) {
    const m = re.exec(rest);
    if (!m) return null;
    total += Number(m[1]) * units[m[2]];
    rest = rest.slice(m[0].length);
  }
  return total;
}
