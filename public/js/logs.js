import { $, api, debounce, fmtDay, fmtDayHm, fmtFull, fmtHm, fmtMs, fmtTime, h, isSameDay, responseLabel, setAlert } from './util.js';

const FILTERS = ['q', 'client', 'responseType', 'queryType'];
const LIVE_MS = 5000;

function reasonDetail(e) {
  const m = /\((.*)\)\s*$/.exec(e.reason || '');
  const parts = [];
  if (m) parts.push(m[1]);
  else if (e.reason && e.reason.replace(/\s+/g, '').toUpperCase() !== e.responseType) parts.push(e.reason);
  if (e.responseCode && e.responseCode !== 'NOERROR') parts.push(e.responseCode);
  return parts.join(' · ');
}

export function createLogs({ info }) {
  const el = {
    range: $('log-range'),
    q: $('log-q'),
    client: $('log-client'),
    responseType: $('log-rtype'),
    queryType: $('log-qtype'),
    limit: $('log-limit'),
    live: $('log-live'),
    body: $('log-body'),
    newer: $('log-newer'),
    older: $('log-older'),
    page: $('log-page'),
    card: $('logs-card'),
    alert: $('logs-alert'),
  };
  const state = { custom: null, offset: 0, active: false, timer: null, seq: 0 };
  el.limit.value = localStorage.getItem('blocky-dash:log-limit') || '50';

  function setCustomRange(from, to) {
    el.range.querySelector('option[value="custom"]')?.remove();
    state.custom = from ? { from, to } : null;
    if (state.custom) {
      const label = isSameDay(from, to - 1) ? `${fmtDayHm(from)} – ${fmtHm(to)}` : `${fmtDay(from)} – ${fmtDay(to)}`;
      el.range.prepend(h('option', { value: 'custom' }, label));
      el.range.value = 'custom';
    }
  }

  function params() {
    const p = new URLSearchParams();
    if (state.custom) {
      p.set('from', state.custom.from);
      p.set('to', state.custom.to);
    } else {
      p.set('range', el.range.value);
    }
    for (const f of FILTERS) if (el[f].value.trim()) p.set(f, el[f].value.trim());
    return p;
  }

  function syncHash() {
    history.replaceState(null, '', `#/logs?${params()}`);
  }

  const changed = () => {
    state.offset = 0;
    syncHash();
    load();
  };

  async function load({ quiet = false } = {}) {
    if (!info.queryLog.configured) {
      setAlert(el.alert, 'No query log is configured. Set QUERY_LOG_TYPE and QUERY_LOG_TARGET to browse queries.');
      el.card.hidden = true;
      $('logs-toolbar').hidden = true;
      return;
    }
    const seq = ++state.seq;
    const limit = Number(el.limit.value);
    const p = params();
    p.set('limit', limit);
    p.set('offset', state.offset);
    if (!quiet) el.card.classList.add('is-loading');
    try {
      const data = await api(`/api/logs?${p}`);
      if (seq !== state.seq) return;
      setAlert(el.alert, '');
      render(data, limit);
    } catch (err) {
      if (seq !== state.seq) return;
      setAlert(el.alert, `Could not load the query log: ${err.message}`, { error: true });
    } finally {
      if (seq === state.seq) el.card.classList.remove('is-loading');
    }
  }

  function filterBy(name, value) {
    if (name === 'q') el.q.value = value;
    else if (name === 'client') el.client.value = value;
    changed();
  }

  function render({ entries, hasMore }, limit) {
    const today = Date.now();
    if (!entries.length) {
      el.body.replaceChildren(h('tr', { class: 'table-message' }, h('td', { colspan: 7 }, state.offset ? 'No more entries.' : 'No queries match these filters.')));
    } else {
      el.body.replaceChildren(
        ...entries.map((e) => {
          const client = e.clientName || e.clientIp;
          const detail = reasonDetail(e);
          return h(
            'tr',
            {},
            h('td', { class: 'time', title: fmtFull(e.time) }, isSameDay(e.time, today) ? fmtTime(e.time) : `${fmtDay(e.time)}, ${fmtTime(e.time)}`),
            h(
              'td',
              {},
              h('button', { class: 'linkish', type: 'button', title: 'Show only this client', onclick: () => filterBy('client', client) }, client),
              e.clientName && e.clientIp && !e.clientName.includes(e.clientIp) ? h('span', { class: 'sub' }, e.clientIp) : null,
            ),
            h(
              'td',
              { class: 'domain' },
              h('button', { class: 'linkish', type: 'button', title: 'Show only this domain', onclick: () => filterBy('q', e.questionName) }, e.questionName),
            ),
            h('td', {}, e.questionType),
            h(
              'td',
              {},
              h('span', { class: `badge ${e.responseType === 'BLOCKED' ? 'blocked' : ''}`, title: e.reason }, responseLabel(e.responseType)),
              detail ? h('span', { class: 'sub' }, detail) : null,
            ),
            h('td', { class: 'answer', title: e.answer }, e.answer),
            h('td', { class: 'num' }, fmtMs(e.durationMs)),
          );
        }),
      );
    }
    el.newer.disabled = state.offset === 0;
    el.older.disabled = !hasMore;
    el.page.textContent = entries.length ? `Rows ${state.offset + 1}–${state.offset + entries.length}` : '';
  }

  // ----- events -----
  el.range.addEventListener('change', () => {
    if (el.range.value !== 'custom') setCustomRange(null);
    changed();
  });
  for (const f of ['responseType', 'queryType']) el[f].addEventListener('change', changed);
  const typed = debounce(changed, 350);
  for (const f of ['q', 'client']) el[f].addEventListener('input', typed);
  el.limit.addEventListener('change', () => {
    localStorage.setItem('blocky-dash:log-limit', el.limit.value);
    changed();
  });
  el.newer.addEventListener('click', () => {
    state.offset = Math.max(0, state.offset - Number(el.limit.value));
    load();
  });
  el.older.addEventListener('click', () => {
    state.offset += Number(el.limit.value);
    load();
  });
  $('log-reset').addEventListener('click', () => {
    setCustomRange(null);
    el.range.value = '24h';
    for (const f of FILTERS) el[f].value = '';
    changed();
  });
  el.live.addEventListener('change', () => {
    clearInterval(state.timer);
    if (el.live.checked) {
      state.timer = setInterval(() => {
        if (state.active && state.offset === 0 && document.visibilityState === 'visible') load({ quiet: true });
      }, LIVE_MS);
    }
  });

  return {
    enter(p) {
      state.active = true;
      state.offset = 0;
      const from = Number(p.get('from'));
      const to = Number(p.get('to'));
      setCustomRange(from && to ? from : null, to);
      if (!state.custom) el.range.value = ['15m', '1h', '24h', '7d', '30d', 'all'].includes(p.get('range')) ? p.get('range') : '24h';
      for (const f of FILTERS) el[f].value = p.get(f) ?? '';
      load();
    },
    leave() {
      state.active = false;
    },
    setClients(names) {
      $('client-options').replaceChildren(...names.map((n) => h('option', { value: n })));
    },
  };
}
