import { CsvSource } from './csv.js';
import { SqlSource, openMysql, openPostgres, openSqlite } from './sql.js';

/**
 * Creates the query log source for the configured QUERY_LOG_TYPE, or null when
 * no query log is configured.
 */
export async function createSource(queryLog) {
  if (!queryLog) return null;
  const { type, target, table } = queryLog;
  switch (type) {
    case 'csv':
      return new CsvSource(target);
    case 'sqlite':
      return new SqlSource('sqlite', await openSqlite(target), table);
    case 'postgresql':
      return new SqlSource('postgresql', await openPostgres(target), table);
    case 'mysql':
      return new SqlSource('mysql', await openMysql(target), table);
    default:
      throw new Error(`unsupported query log type ${type}`);
  }
}
