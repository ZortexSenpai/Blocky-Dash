// Deterministic fake query log entries for development and tests.

import { baseDomain } from '../server/sources/common.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CLIENTS = [
  { ip: '192.168.1.10', name: 'laptop.lan', weight: 30 },
  { ip: '192.168.1.11', name: 'phone-anna.lan', weight: 22 },
  { ip: '192.168.1.12', name: 'phone-ben.lan', weight: 18 },
  { ip: '192.168.1.20', name: 'living-room-tv.lan', weight: 14 },
  { ip: '192.168.1.30', name: 'nas.lan', weight: 8 },
  { ip: '192.168.1.40', name: 'thermostat.lan', weight: 4 },
  { ip: '192.168.1.41', name: '', weight: 3 },
  { ip: 'fd00::1a2b', name: 'tablet.lan', weight: 6 },
];

const ALLOWED = [
  ['www.google.com', 30],
  ['api.github.com', 14],
  ['github.com', 10],
  ['i.ytimg.com', 16],
  ['www.youtube.com', 12],
  ['rr3---sn-4g5e6nsz.googlevideo.com', 9],
  ['outlook.office365.com', 8],
  ['time.apple.com', 7],
  ['gateway.icloud.com', 9],
  ['www.wikipedia.org', 4],
  ['cdn.jsdelivr.net', 5],
  ['connectivitycheck.gstatic.com', 11],
  ['news.bbc.co.uk', 3],
  ['nas.lan', 6],
  ['router.lan', 4],
  ['api.spotify.com', 8],
  ['netflix.com', 5],
  ['assets.nflxext.com', 6],
  ['registry.npmjs.org', 4],
  ['updates.example-iot.net', 3],
];

// [domain, weight, reason]. Reasons in the formats Blocky writes: "BLOCKED (group: rule, …)"
// with the matching groups sorted, "BLOCKED CNAME (…)" for a blocked CNAME target, and
// "BLOCKED (group)" from older versions or with log privacy.
const BLOCKED_DOMAINS = [
  ['googleads.g.doubleclick.net', 20, 'BLOCKED (ads: doubleclick.net)'],
  ['app-measurement.com', 14, 'BLOCKED (tracking: app-measurement.com)'],
  ['ads.example-adnetwork.com', 9, 'BLOCKED (ads: /^ads\\./)'],
  ['telemetry.example-tv.com', 12, 'BLOCKED (smart-tv: telemetry.example-tv.com, tracking: example-tv.com)'],
  ['pagead2.googlesyndication.com', 10, 'BLOCKED (ads: googlesyndication.com, tracking: googlesyndication.com)'],
  ['metrics.example-analytics.io', 7, 'BLOCKED CNAME (tracking: example-analytics.io)'],
  ['malware-check.bad-domain.test', 2, 'BLOCKED (malware)'],
  ['scorecardresearch.com', 5, 'BLOCKED (tracking: scorecardresearch.com)'],
];

// [upstream, weight, typical extra latency in ms]
const UPSTREAMS = [
  ['tcp+udp:1.1.1.1', 45, 0],
  ['tcp+udp:9.9.9.9', 35, 15],
  ['https://dns.google/dns-query', 20, 40],
];

const QTYPES = [
  ['A', 55],
  ['AAAA', 28],
  ['HTTPS', 12],
  ['PTR', 3],
  ['TXT', 1],
  ['SRV', 1],
];

function pick(rand, list, weightIndex = 1) {
  const total = list.reduce((s, x) => s + x[weightIndex], 0);
  let r = rand() * total;
  for (const x of list) {
    r -= x[weightIndex];
    if (r <= 0) return x;
  }
  return list.at(-1);
}

/**
 * Generates log entries between `from` and `to` (epoch ms), oldest first.
 * @returns {Array<{time:number, clientIp:string, clientName:string, durationMs:number, reason:string,
 *   responseType:string, responseCode:string, questionType:string, questionName:string, effectiveTldp:string,
 *   answer:string, hostname:string}>}
 */
export function generateEntries({ from, to, perHour = 600, seed = 42 }) {
  const rand = mulberry32(seed);
  const clients = CLIENTS.map((c) => [c, c.weight]);
  const out = [];
  let t = from;
  while (t < to) {
    // Busier in the evening, quiet at night (local time of the generating process).
    const hour = new Date(t).getHours();
    const activity = 0.25 + 0.75 * Math.max(0, Math.sin(((hour - 5) / 24) * 2 * Math.PI)) + (hour >= 18 && hour <= 22 ? 0.5 : 0);
    const rate = (perHour * activity) / 3_600_000;
    t += Math.max(1, Math.round(-Math.log(1 - rand()) / rate));
    if (t >= to) break;

    const [client] = pick(rand, clients);
    const [qtype] = pick(rand, QTYPES);
    const blocked = rand() < 0.13;
    let name;
    let responseType;
    let reason;
    let answer = '';
    let responseCode = 'NOERROR';
    let durationMs = 0;

    if (blocked) {
      [name, , reason] = pick(rand, BLOCKED_DOMAINS);
      responseType = 'BLOCKED';
      answer = qtype === 'AAAA' ? 'AAAA (::)' : qtype === 'A' ? 'A (0.0.0.0)' : '';
    } else {
      [name] = pick(rand, ALLOWED);
      const r = rand();
      if (name.endsWith('.lan')) {
        responseType = name === 'nas.lan' ? 'CUSTOMDNS' : 'CONDITIONAL';
        reason = responseType === 'CUSTOMDNS' ? 'CUSTOM DNS' : 'CONDITIONAL';
        durationMs = 1 + Math.floor(rand() * 3);
      } else if (r < 0.42) {
        responseType = 'CACHED';
        reason = 'CACHED';
      } else if (r < 0.45 && qtype === 'AAAA') {
        responseType = 'FILTERED';
        reason = 'FILTERED';
      } else {
        const [upstream, , slower] = pick(rand, UPSTREAMS);
        responseType = 'RESOLVED';
        reason = `RESOLVED (${upstream})`;
        durationMs = 4 + slower + Math.floor(rand() * rand() * 120);
        const rc = rand();
        if (rc < 0.02) responseCode = 'NXDOMAIN';
        else if (rc < 0.025) responseCode = 'SERVFAIL';
      }
      if (responseCode === 'NOERROR' && responseType !== 'FILTERED') {
        if (qtype === 'A') answer = `A (142.250.${Math.floor(rand() * 255)}.${Math.floor(rand() * 255)})`;
        else if (qtype === 'AAAA') answer = 'AAAA (2a00:1450:400a:803::2004)';
        else if (qtype === 'HTTPS') answer = 'HTTPS (1 . alpn="h2,h3")';
        else if (qtype === 'TXT') answer = 'TXT ("v=spf1 include:_spf.example.com ~all")';
      }
    }

    out.push({
      time: t,
      clientIp: client.ip,
      clientName: client.name,
      durationMs,
      reason,
      responseType,
      responseCode,
      questionType: qtype,
      questionName: name,
      effectiveTldp: baseDomain(name),
      answer,
      hostname: 'blocky',
    });
  }
  return out;
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Formats like Go's time.Format("2006-01-02 15:04:05.999999999-07:00") in local time. */
export function goTimeString(ms) {
  const d = new Date(ms);
  const frac = d.getMilliseconds() ? `.${pad(d.getMilliseconds(), 3)}`.replace(/0+$/, '') : '';
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${frac}` +
    `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  );
}

/** Formats like Blocky's CSV writer: "2006-01-02 15:04:05" in local time. */
export function csvTimeString(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Quotes a field the way Go's encoding/csv does. */
function csvField(s) {
  return /["\t\r\n]/.test(s) || /^\s/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Renders entries as Blocky CSV lines, grouped by file name (YYYY-MM-DD_ALL.log). */
export function toCsvFiles(entries) {
  const files = new Map();
  for (const e of entries) {
    const time = csvTimeString(e.time);
    const name = `${time.slice(0, 10)}_ALL.log`;
    const line = [
      time,
      e.clientIp,
      e.clientName || e.clientIp,
      String(e.durationMs),
      e.reason,
      e.questionName,
      e.answer,
      e.responseCode,
      e.responseType,
      e.questionType,
      e.hostname,
    ]
      .map(csvField)
      .join('\t');
    files.set(name, `${files.get(name) ?? ''}${line}\n`);
  }
  return files;
}

/** Schema as created by GORM's SQLite driver for Blocky's logEntry struct. */
export const SQLITE_SCHEMA = [
  'CREATE TABLE `log_entries` (`request_ts` datetime NOT NULL,`client_ip` text,`client_name` text,`duration_ms` integer,`reason` text,`response_type` text,`question_type` text,`question_name` text,`effective_tldp` text,`answer` text,`response_code` text,`hostname` text)',
  'CREATE INDEX `idx_log_entries_request_ts` ON `log_entries`(`request_ts`)',
  'CREATE INDEX `idx_log_entries_client_name` ON `log_entries`(`client_name`)',
  'CREATE INDEX `idx_log_entries_response_type` ON `log_entries`(`response_type`)',
];

export const SQL_COLUMNS =
  'request_ts, client_ip, client_name, duration_ms, reason, response_type, question_type, question_name, effective_tldp, answer, response_code, hostname';

export const sqlValues = (e, ts) => [
  ts,
  e.clientIp,
  e.clientName,
  e.durationMs,
  e.reason,
  e.responseType,
  e.questionType,
  e.questionName,
  e.effectiveTldp,
  e.answer,
  e.responseCode,
  e.hostname,
];
