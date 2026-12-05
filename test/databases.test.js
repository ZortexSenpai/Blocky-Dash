// Runs the shared query log suite against real database servers, through the same
// code path as the app (createSource with Blocky's connection strings). Each server
// is optional and skipped unless its variable is set; CI starts all of them:
//
//   TEST_POSTGRES_URL  postgres://blocky:blocky@127.0.0.1:5432/blocky
//   TEST_MYSQL_DSN     root:blocky@tcp(127.0.0.1:3306)/blocky   (go-sql-driver DSN, no loc)
//   TEST_MARIADB_DSN   root:blocky@tcp(127.0.0.1:3307)/blocky
//
// The tables are dropped and recreated. Run with a TZ other than UTC (CI uses
// Europe/Berlin) so that MySQL's zone-less DATETIME handling is really tested.

import { parseMysqlDsn, parsePostgresDsn } from '../server/sources/dsn.js';
import { createSource } from '../server/sources/index.js';
import { MYSQL_SCHEMA, PG_SCHEMA, insertEntries, pgPlaceholders, sourceSuite } from './helpers/source-suite.js';

const { TEST_POSTGRES_URL, TEST_MYSQL_DSN, TEST_MARIADB_DSN } = process.env;
const notSet = (name) => `${name} is not set`;

sourceSuite(
  'postgresql server',
  async () => {
    const { default: pg } = await import('pg');
    const admin = new pg.Client(parsePostgresDsn(TEST_POSTGRES_URL));
    await admin.connect();
    try {
      for (const stmt of PG_SCHEMA('log_entries')) await admin.query(stmt);
      await insertEntries((sql, params) => admin.query(sql, params), 'log_entries', (ms) => new Date(ms), {
        placeholders: pgPlaceholders,
      });
    } finally {
      await admin.end();
    }
    return createSource({ type: 'postgresql', target: TEST_POSTGRES_URL, table: 'log_entries' });
  },
  { skip: !TEST_POSTGRES_URL && notSet('TEST_POSTGRES_URL') },
);

const withParam = (dsn, param) => `${dsn}${dsn.includes('?') ? '&' : '?'}${param}`;

/**
 * Blocky's MySQL writer stores DATETIME values in the DSN's `loc` zone: UTC by
 * default, the container's zone with loc=Local. Both layouts get their own table.
 */
function mysqlSuites(label, dsn, variable) {
  for (const [loc, table, timezone] of [
    ['UTC', 'log_entries_utc', 'Z'],
    ['Local', 'log_entries_local', 'local'],
  ]) {
    sourceSuite(
      `${label} server, loc=${loc}`,
      async () => {
        const { default: mysql } = await import('mysql2/promise');
        const admin = await mysql.createConnection({ ...parseMysqlDsn(dsn), timezone });
        try {
          for (const stmt of MYSQL_SCHEMA(table)) await admin.query(stmt);
          await insertEntries((sql, params) => admin.query(sql, params), `\`${table}\``, (ms) => new Date(ms));
        } finally {
          await admin.end();
        }
        const target = loc === 'Local' ? withParam(dsn, 'parseTime=True&loc=Local') : withParam(dsn, 'parseTime=True');
        return createSource({ type: 'mysql', target, table });
      },
      { skip: !dsn && notSet(variable) },
    );
  }
}

mysqlSuites('mysql', TEST_MYSQL_DSN, 'TEST_MYSQL_DSN');
mysqlSuites('mariadb', TEST_MARIADB_DSN, 'TEST_MARIADB_DSN');
