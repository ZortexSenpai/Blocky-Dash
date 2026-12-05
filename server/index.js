import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { BlockyClient } from './blocky.js';
import { loadConfig } from './config.js';
import { createSource } from './sources/index.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`Configuration error: ${err.message}`);
  process.exit(1);
}

const blocky = config.blocky ? new BlockyClient(config.blocky.url, { timeoutMs: config.blocky.timeoutMs }) : null;
const source = await createSource(config.queryLog);

console.log(`Blocky API: ${blocky ? blocky.base : 'not configured (set BLOCKY_URL)'}`);
console.log(`Query log:  ${config.queryLog ? `${config.queryLog.rawType}` : 'not configured (set QUERY_LOG_TYPE and QUERY_LOG_TARGET)'}`);
console.log(`Auth:       ${config.auth ? 'basic auth enabled' : 'disabled'}`);
if (!blocky && !source) console.warn('Neither BLOCKY_URL nor a query log is configured; the dashboard will be empty.');

if (source) {
  source
    .health()
    .then(({ latest }) =>
      console.log(`Query log reachable; newest entry: ${latest ? new Date(latest).toISOString() : 'none yet'}`),
    )
    .catch((err) => console.warn(`Query log not readable yet: ${err.message}`));
}

const handler = createApp({ config, source, blocky, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
const server = createServer((req, res) => {
  handler(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});
server.keepAliveTimeout = 65_000;

server.listen(config.port, config.host, () => {
  console.log(`Blocky Dash listening on http://${config.host}:${config.port}`);
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  server.close();
  server.closeIdleConnections?.();
  await source?.close().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
