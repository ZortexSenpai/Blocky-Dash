# Blocky Dash

A lightweight web dashboard for [Blocky](https://github.com/0xERR0R/blocky), the DNS proxy and ad-blocker.
It runs as one small container with no build step, and it can read Blocky's query log straight from the database (or CSV files) Blocky writes to.

![Dashboard](docs/dashboard.png)

## Features

- **Dashboard**: query count, blocked share, cache hit rate, average response time and active clients, for the last hour up to 30 days. A stacked timeline shows allowed vs. blocked queries. Lists show the top domains (full or grouped by base domain), top allowed and top blocked domains, top clients with their blocked share, and response types, record types and response codes.
- **Breakdowns**: how many queries each upstream resolver answered and how fast, and which denylist group blocked how many queries. Click a column, domain, client, upstream, group or type to open the matching queries.
- **Query log**: filter by time range, domain, client, response type and record type, page through the results, or follow new queries in live mode. Filters for an upstream, a block group or a response code come from the dashboard, or from clicking them in the table.
- **Blocking control**: blocking status in the header. Pause for 5 min, 15 min, 1 h or until resumed, optionally only for some groups. Resume with one click.
- **DNS lookup**: resolve a name through Blocky and see how it was answered (blocked, cached, resolved…) and why.
- **Maintenance**: refresh the allow- and denylists, flush the cache, and see list sizes per group and the cache size.
- Light and dark themes (following the system), works on phones, optional basic auth.

![Breakdowns](docs/breakdowns.png)

![Query log](docs/query-log.png)

## Data sources

Configure either source, or both:

| Source | Settings | What it gives you |
|---|---|---|
| **Query log**: MySQL/MariaDB, PostgreSQL, TimescaleDB, SQLite or CSV | `QUERY_LOG_TYPE`, `QUERY_LOG_TARGET` | The dashboard for any time range, and the query log browser. Blocky Dash only ever reads (`SELECT`). |
| **Blocky REST API** | `BLOCKY_URL` | Blocking control, DNS lookup, list refresh and cache flush. With `statistics.enable: true` in Blocky (v0.32+), it also gives a 24-hour dashboard without a query log, plus list and cache sizes. |

## Quick start

[`docker-compose.yml`](docker-compose.yml) is a complete example with Blocky logging to PostgreSQL. To add Blocky Dash to an existing setup:

```sh
docker run -d --name blocky-dash -p 8080:8080 \
  -e BLOCKY_URL=http://blocky:4000 \
  -e QUERY_LOG_TYPE=postgresql \
  -e QUERY_LOG_TARGET=postgres://blocky:secret@postgres:5432/blocky \
  -e TZ=Europe/Berlin \
  ghcr.io/zortexsenpai/blocky-dash:latest
```

Then open http://localhost:8080. The container must be able to reach Blocky's HTTP port and the database, e.g. by joining the same Docker network.

Images are published for `linux/amd64` and `linux/arm64` with every release. Use `latest`, a major version (`1`), a minor version (`1.4`) or an exact version (`1.4.2`). While the repository is private, the image is private too: run `docker login ghcr.io` with a personal access token that has the `read:packages` scope first. To build the image yourself instead, run `docker build -t blocky-dash .`.

## Configuration

All settings are environment variables. Each one can also be read from a file by appending `_FILE` to its name (e.g. `AUTH_PASSWORD_FILE=/run/secrets/dash_password`), for Docker secrets.

| Variable | Default | Description |
|---|---|---|
| `BLOCKY_URL` | – | Blocky's HTTP endpoint (the `ports.http` port), e.g. `http://blocky:4000`. Credentials in the URL (`http://user:pass@host`) are sent as basic auth, for a Blocky behind an authenticating proxy. |
| `QUERY_LOG_TYPE` | – | `mysql`, `postgresql`, `timescale`, `sqlite`, `csv` or `csv-client`: the same value as `queryLog.type` in Blocky's config. |
| `QUERY_LOG_TARGET` | – | The same value as `queryLog.target`: a connection string, an SQLite file, or the CSV directory, as seen from inside the Blocky Dash container. |
| `QUERY_LOG_TABLE` | `log_entries` | Table name, only needed if yours differs. |
| `TZ` | `UTC` | Set this to Blocky's time zone when using `csv`, or `mysql` with `loc=Local`. Both store times without a zone. The browser shows all times in its own time zone. |
| `AUTH_USERNAME`, `AUTH_PASSWORD` | – | Turns on HTTP basic auth for everything except `/healthz`. |
| `PORT` | `8080` | Listening port. |
| `HOST` | `0.0.0.0` | Listening address. |
| `BLOCKY_TIMEOUT_MS` | `10000` | Timeout for calls to Blocky. |

## Query log setups

### PostgreSQL / TimescaleDB

Use the same target as Blocky:

```yaml
# Blocky config.yml
queryLog:
  type: postgresql          # or timescale
  target: postgres://blocky:secret@postgres:5432/blocky
```

```yaml
# Blocky Dash
QUERY_LOG_TYPE: postgresql
QUERY_LOG_TARGET: postgres://blocky_dash:change-me@postgres:5432/blocky
```

Both `postgres://` URLs and `host=… user=… dbname=…` strings work. A read-only role is a good idea:

```sql
CREATE ROLE blocky_dash LOGIN PASSWORD 'change-me';
GRANT CONNECT ON DATABASE blocky TO blocky_dash;
GRANT USAGE ON SCHEMA public TO blocky_dash;
GRANT SELECT ON log_entries TO blocky_dash;
```

### MySQL / MariaDB

Paste Blocky's go-sql-driver DSN unchanged (`mysql://user:pass@host:3306/db` URLs also work). The `loc`, `tls` and `timeout` parameters are honoured. The "Blocked by group" breakdown needs MySQL 8.0+ or MariaDB 10.0.5+; on MySQL 5.7 the rest of the dashboard works without it.

```yaml
QUERY_LOG_TYPE: mysql
QUERY_LOG_TARGET: blocky_dash:change-me@tcp(mariadb:3306)/blocky?charset=utf8mb4&parseTime=True&loc=Local
TZ: Europe/Berlin   # same as the Blocky container, because of loc=Local
```

With `loc=Local`, Blocky stores wall-clock times without a zone. Blocky Dash accounts for daylight saving time changes. Only the hour that repeats when the clocks go back is ambiguous: its queries may be counted in the wrong hour.

```sql
CREATE USER 'blocky_dash'@'%' IDENTIFIED BY 'change-me';
GRANT SELECT ON blocky.log_entries TO 'blocky_dash'@'%';
```

### SQLite

Share the directory that holds Blocky's database with both containers. Blocky Dash opens the file read-only:

```yaml
services:
  blocky:
    volumes:
      - blocky-data:/var/lib/blocky       # queryLog: { type: sqlite, target: /var/lib/blocky/querylog.db }
  blocky-dash:
    environment:
      QUERY_LOG_TYPE: sqlite
      QUERY_LOG_TARGET: /var/lib/blocky/querylog.db
    volumes:
      - blocky-data:/var/lib/blocky
```

Mount the directory, not just the file: SQLite keeps its journal next to the database. Blocky Dash runs as uid 1000 and must be able to read the file. SQLite suits small and medium networks; for large logs over long ranges, PostgreSQL or MySQL is faster.

### CSV

Point Blocky Dash at the directory Blocky writes `YYYY-MM-DD_*.log` files to (`csv` and `csv-client` both work):

```yaml
services:
  blocky:
    volumes:
      - ./querylog:/logs                  # queryLog: { type: csv, target: /logs }
  blocky-dash:
    environment:
      QUERY_LOG_TYPE: csv
      QUERY_LOG_TARGET: /logs
      TZ: Europe/Berlin                   # same as Blocky
    volumes:
      - ./querylog:/logs:ro
```

Files are parsed in memory. Growing files are read incrementally, and parsed files are cached up to 2 million entries. That is fine for a home network; for millions of queries a day, use a database. CSV logs have no registrable-domain column, so the "Base" domain grouping is approximated.

### No query log

Set only `BLOCKY_URL` and enable statistics in Blocky (v0.32+):

```yaml
statistics:
  enable: true
```

The dashboard then shows Blocky's rolling 24-hour statistics. The query log page, and the upstream and block group breakdowns, need a query log.

## Good to know

- Blocky writes to databases in batches (`queryLog.flushInterval`, default 30 s), so the newest queries appear after that delay.
- There is no authentication by default, and the dashboard can pause blocking. Put it behind your reverse proxy's auth, or set `AUTH_USERNAME`/`AUTH_PASSWORD`. State-changing endpoints only accept JSON requests, so other websites cannot trigger them from a visitor's browser.
- `GET /healthz` is the container health check and needs no auth.

### HTTP API

The frontend uses these endpoints, and they are handy for scripts and homepage widgets:

| Endpoint | Description |
|---|---|
| `GET /api/info` | Version, configured sources, time of the newest query log entry |
| `GET /api/stats?range=24h` | Aggregated statistics from the query log (`range`: `15m`, `1h`, `6h`, `24h`, `7d`, `30d`, `90d`, or `from`/`to` in epoch ms) |
| `GET /api/logs?range=1h&q=&client=&responseType=&queryType=&limit=50&offset=0` | Query log entries, newest first. Also filters by `upstream` (e.g. `tcp+udp:1.1.1.1`), `group` (denylist group) and `responseCode` (e.g. `NXDOMAIN`) |
| `GET /api/blocky/status` | Blocking status |
| `GET /api/blocky/stats` | Blocky's own 24-hour statistics, normalized |
| `POST /api/blocky/enable`, `POST /api/blocky/disable` | Body `{"duration": "5m", "groups": ["ads"]}`, both optional |
| `POST /api/blocky/lists/refresh`, `POST /api/blocky/cache/flush` | Maintenance |
| `POST /api/blocky/query` | Body `{"query": "example.com", "type": "A"}` |

## Development

Requires Node.js 24 or newer. The frontend is plain JavaScript modules with no build step.

```sh
npm install
npm run dev:seed   # demo data in dev/data/: SQLite and CSV, in Blocky's formats
npm run dev:mock   # fake Blocky API on port 4000 (separate terminal)
npm run dev        # dashboard on http://localhost:8080 with the demo SQLite log, restarts on changes
npm test
```

The tests run one generated query log through the SQLite, PostgreSQL ([PGlite](https://pglite.dev)) and CSV sources and compare every result with an in-memory reference.

`npm run test:db` runs the same suite against real PostgreSQL, MySQL and MariaDB servers, with the tables Blocky creates (and both MySQL time zone layouts, `loc=UTC` and `loc=Local`). It drops and recreates its tables, so point it at throwaway databases. Each server is skipped unless its variable is set:

```sh
TZ=Europe/Berlin \
TEST_POSTGRES_URL=postgres://blocky:blocky@127.0.0.1:5432/blocky \
TEST_MYSQL_DSN='root:blocky@tcp(127.0.0.1:3306)/blocky' \
TEST_MARIADB_DSN='root:blocky@tcp(127.0.0.1:3307)/blocky' \
npm run test:db
```

CI starts these servers as service containers on every pull request.

### Releases

Releases are automatic. Every push to `main` runs [`release.yml`](.github/workflows/release.yml), which runs the tests and then [semantic-release](https://semantic-release.gitbook.io). semantic-release reads the [Conventional Commits](https://www.conventionalcommits.org) since the last release and picks the next version:

| Commit | Release | Example |
|---|---|---|
| `fix: …`, `perf: …` | patch | 1.4.2 → 1.4.3 |
| `feat: …` | minor | 1.4.2 → 1.5.0 |
| `feat!: …`, or a `BREAKING CHANGE:` footer on any type | major | 1.4.2 → 2.0.0 |
| `docs:`, `chore:`, `ci:`, `refactor:`, `test:`, `build:`, `style:` | none | |

If there is something to release, the workflow:

1. updates the version in `package.json` and `package-lock.json`, and adds the notes to `CHANGELOG.md`;
2. commits this as `chore(release): x.y.z [skip ci]` and tags it `vx.y.z`;
3. creates a GitHub release with the generated notes;
4. builds and pushes the Docker image to `ghcr.io` (tags `x.y.z`, `x.y`, `x` and `latest`).

Merge pull requests with **squash merging**, so that the pull request title becomes the commit message on `main`. The [`pr-title.yml`](.github/workflows/pr-title.yml) check makes sure the title is a valid Conventional Commit. With merge commits or rebasing, the individual commit messages count instead. [`ci.yml`](.github/workflows/ci.yml) runs the tests, the database tests and a Docker build on every pull request.

```
server/            Node.js server: config, Blocky API client, HTTP routes
server/sources/    query log readers (SQL dialects, CSV parser, connection-string parsing)
public/            frontend (HTML, CSS, JS modules)
dev/               demo data generator and mock Blocky API
test/              node:test suites
```

Inspired by [blocky-visor](https://github.com/JCHHeilmann/blocky-visor).
