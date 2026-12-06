import { TimelineChart, renderLegend, renderRankList } from './charts.js';
import { $, api, fmtAgo, fmtCompact, fmtInt, fmtMs, fmtPct, fmtTime, h, responseLabel, setAlert, toast } from './util.js';

const RANGE_LABELS = { '1h': 'last hour', '6h': 'last 6 hours', '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days' };
const REFRESH_MS = 30_000;

export function createDashboard({ info, onClientsLoaded, onGroupsLoaded }) {
  const state = {
    range: localStorage.getItem('blocky-dash:range') || '24h',
    domains: localStorage.getItem('blocky-dash:domains') || 'full',
    loading: false,
    timer: null,
    active: false,
    source: null,
    table: false,
  };
  if (!RANGE_LABELS[state.range]) state.range = '24h';

  const content = $('dash-content');
  const chart = new TimelineChart($('timeline'), {
    onSelect: ({ t, end }) => {
      if (state.source !== 'querylog') return;
      location.hash = `#/logs?from=${t}&to=${end}`;
    },
  });

  const openLogs = (params) => {
    if (state.source !== 'querylog') return;
    const p = new URLSearchParams({ range: state.range, ...params });
    location.hash = `#/logs?${p}`;
  };

  // ----- controls -----
  const setPressed = (container, attr, value) => {
    for (const b of container.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset[attr] === value));
  };
  setPressed($('range'), 'range', state.range);
  setPressed($('domain-mode'), 'mode', state.domains);

  $('range').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-range]');
    if (!b) return;
    state.range = b.dataset.range;
    localStorage.setItem('blocky-dash:range', state.range);
    setPressed($('range'), 'range', state.range);
    load();
  });
  $('domain-mode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (!b) return;
    state.domains = b.dataset.mode;
    localStorage.setItem('blocky-dash:domains', state.domains);
    setPressed($('domain-mode'), 'mode', state.domains);
    load();
  });
  $('dash-refresh').addEventListener('click', () => load());
  $('timeline-table-toggle').addEventListener('click', (e) => {
    const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
    e.currentTarget.setAttribute('aria-pressed', String(on));
    state.table = on;
    $('timeline-caption').hidden = on || state.source !== 'querylog';
    chart.setTable(on);
  });

  const action = (id, path, done) =>
    $(id).addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await api(path, { method: 'POST', body: {} });
        toast(done);
        load();
      } catch (err) {
        toast(err.message, { error: true });
      } finally {
        btn.disabled = false;
      }
    });
  action('refresh-lists', '/api/blocky/lists/refresh', 'Blocky is reloading its allow- and denylists');
  action('flush-cache', '/api/blocky/cache/flush', 'DNS cache flushed');

  if (!info.blocky.configured) {
    $('blocky-actions').hidden = true;
  }
  $('domain-mode').hidden = !info.queryLog.configured;
  $('range').hidden = !info.queryLog.configured;

  // ----- rendering -----
  function renderTiles(stats) {
    const sum = stats.summary;
    const spanLabel = stats.source === 'blocky' ? 'last 24 hours' : RANGE_LABELS[state.range];
    $('t-queries').textContent = fmtCompact(sum.queries);
    $('t-queries-sub').textContent = spanLabel;
    $('t-blocked').textContent = fmtCompact(sum.blocked);
    $('t-blocked-sub').textContent = `${fmtPct(sum.blocked, sum.queries)} of queries`;
    $('t-cached').textContent = fmtPct(sum.cached, sum.queries);
    $('t-cached-sub').textContent = `${fmtInt(sum.cached)} queries`;
    $('t-latency').textContent = fmtMs(sum.avgResponseMs);
    $('t-latency-sub').textContent = `${fmtInt(sum.forwarded)} forwarded upstream`;
    $('t-clients').textContent = sum.clients === null ? '–' : fmtInt(sum.clients);
    $('t-clients-sub').textContent = sum.clients === null ? 'needs the query log' : 'distinct clients';
  }

  function renderBlockyCard(live) {
    const el = $('blocky-info');
    if (!info.blocky.configured) {
      el.replaceChildren(h('p', { class: 'muted' }, 'Set BLOCKY_URL to show list sizes and enable these controls.'));
      return;
    }
    if (!live?.available) {
      el.replaceChildren(h('p', { class: 'muted small' }, live?.reason || 'Blocky statistics are not available.'));
      return;
    }
    const rows = [];
    const deny = Object.entries(live.lists?.denylist ?? {}).sort((a, b) => b[1] - a[1]);
    const allow = Object.entries(live.lists?.allowlist ?? {}).sort((a, b) => b[1] - a[1]);
    const total = (list) => list.reduce((sum, [, n]) => sum + n, 0);
    rows.push(h('dt', {}, 'Denylist entries'), h('dd', {}, fmtInt(total(deny))));
    for (const [group, n] of deny) rows.push(h('dt', { class: 'indent' }, group), h('dd', { class: 'muted' }, fmtInt(n)));
    if (allow.length) rows.push(h('dt', {}, 'Allowlist entries'), h('dd', {}, fmtInt(total(allow))));
    if (live.cache) rows.push(h('dt', {}, 'Cached responses'), h('dd', {}, fmtInt(live.cache.entries)));
    el.replaceChildren(h('dl', { class: 'kv' }, rows));
  }

  function render(stats, live) {
    state.source = stats.source;
    const fromQueryLog = stats.source === 'querylog';
    $('range').hidden = !fromQueryLog;
    $('dash-source').textContent = fromQueryLog
      ? `Query log (${info.queryLog.type})`
      : 'Blocky statistics · last 24 hours';
    $('timeline-caption').hidden = !fromQueryLog || state.table;
    $('timeline-title').textContent = 'Queries over time';

    renderTiles(stats);
    const sum = stats.summary;
    renderLegend($('timeline-legend'), [
      { key: 'allowed', label: 'Allowed', value: fmtCompact(sum.queries - sum.blocked) },
      { key: 'blocked', label: 'Blocked', value: fmtCompact(sum.blocked) },
    ]);
    chart.update(stats);

    const total = sum.queries;
    renderRankList($('top-domains'), stats.topDomains, { total, onSelect: fromQueryLog ? (i) => openLogs({ q: i.name }) : null });
    // Blocky's own statistics have no list of allowed domains.
    $('top-allowed-card').hidden = !stats.topAllowed;
    if (stats.topAllowed) {
      renderRankList($('top-allowed'), stats.topAllowed, {
        total,
        empty: 'No allowed queries in this time range',
        onSelect: (i) => openLogs({ q: i.name }),
      });
    }
    renderRankList($('top-blocked'), stats.topBlocked, {
      total,
      tone: () => 'blocked',
      empty: 'Nothing blocked in this time range',
      onSelect: fromQueryLog ? (i) => openLogs({ q: i.name, responseType: 'BLOCKED' }) : null,
    });
    const stacked = stats.topClients.some((c) => c.blocked !== null && c.blocked !== undefined);
    renderRankList($('top-clients'), stats.topClients, { total, stacked, onSelect: fromQueryLog ? (i) => openLogs({ client: i.name }) : null });
    renderLegend(
      $('clients-legend'),
      stacked
        ? [
            { key: 'allowed', label: 'Allowed' },
            { key: 'blocked', label: 'Blocked' },
          ]
        : [],
    );
    renderRankList($('response-types'), stats.responseTypes, {
      total,
      label: (i) => responseLabel(i.name),
      tone: (i) => (i.name === 'BLOCKED' ? 'blocked' : 'allowed'),
      onSelect: fromQueryLog ? (i) => openLogs({ responseType: i.name }) : null,
    });
    renderRankList($('query-types'), stats.queryTypes, {
      total,
      onSelect: fromQueryLog ? (i) => openLogs({ queryType: i.name }) : null,
    });
    renderRankList($('response-codes'), stats.responseCodes ?? [], {
      total,
      onSelect: fromQueryLog ? (i) => openLogs({ responseCode: i.name }) : null,
      selectable: (i) => /^[A-Z0-9]+$/.test(i.name),
    });

    // Only the query log knows upstreams and block reasons.
    $('upstreams-card').hidden = !stats.upstreams;
    $('block-lists-card').hidden = !stats.blockLists;
    if (stats.upstreams) {
      renderRankList($('upstreams'), stats.upstreams, {
        total: sum.forwarded,
        detail: (i) => `avg ${fmtMs(i.avgMs)}`,
        title: (i) => `${i.name || '(empty)'}: ${fmtInt(i.count)} queries (${fmtPct(i.count, sum.forwarded)} of forwarded), average response time ${fmtMs(i.avgMs)}`,
        empty: 'No queries forwarded upstream in this time range',
        onSelect: (i) => openLogs({ upstream: i.name }),
        selectable: (i) => Boolean(i.name),
      });
    }
    if (stats.blockLists) {
      renderRankList($('block-lists'), stats.blockLists, {
        total: sum.blocked,
        tone: () => 'blocked',
        label: (i) => i.name || '(no group)',
        title: (i) => `${i.name || '(no group)'}: ${fmtInt(i.count)} queries (${fmtPct(i.count, sum.blocked)} of blocked)`,
        empty: 'Nothing blocked in this time range',
        onSelect: (i) => openLogs({ group: i.name }),
        selectable: (i) => Boolean(i.name),
      });
    }
    renderBlockyCard(live);
    onClientsLoaded?.(stats.topClients.map((c) => c.name));
    if (live?.lists?.denylist) onGroupsLoaded?.(Object.keys(live.lists.denylist));
    $('dash-updated').textContent = `Updated ${fmtTime(Date.now())}`;
  }

  async function load() {
    if (state.loading) return;
    state.loading = true;
    content.classList.add('is-loading');
    try {
      const tzo = new Date().getTimezoneOffset();
      const [stats, live] = await Promise.all([
        info.queryLog.configured
          ? api(`/api/stats?${new URLSearchParams({ range: state.range, tzo, domains: state.domains })}`)
          : null,
        info.blocky.configured ? api('/api/blocky/stats').catch((err) => ({ available: false, reason: err.message })) : null,
      ]);
      const data = stats ?? (live?.available ? live : null);
      $('dash-empty').hidden = Boolean(data);
      content.hidden = !data;
      $('dash-empty-detail').textContent = !data && live?.reason ? `Blocky: ${live.reason}` : '';
      if (data) render(data, live);

      let warning = '';
      if (info.queryLog.configured && info.queryLog.latest && Date.now() - info.queryLog.latest > 15 * 60_000 && stats?.summary.queries === 0) {
        warning = `The newest query log entry is from ${fmtAgo(info.queryLog.latest)}. Is Blocky still writing to this query log?`;
      }
      setAlert($('dash-alert'), warning);
    } catch (err) {
      setAlert($('dash-alert'), `Could not load statistics: ${err.message}`, { error: true });
    } finally {
      state.loading = false;
      content.classList.remove('is-loading');
    }
  }

  function schedule() {
    clearInterval(state.timer);
    state.timer = setInterval(() => {
      if (state.active && document.visibilityState === 'visible') load();
    }, REFRESH_MS);
  }

  return {
    enter() {
      state.active = true;
      load();
      schedule();
    },
    leave() {
      state.active = false;
      clearInterval(state.timer);
    },
  };
}
