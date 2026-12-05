import { $, api, fmtTime, h, responseLabel, setAlert } from './util.js';

const HISTORY_KEY = 'blocky-dash:lookups';

export function createLookup({ info }) {
  const form = $('lookup-form');
  const result = $('lookup-result');
  let history = [];
  try {
    history = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
  } catch {
    history = [];
  }

  function renderHistory() {
    $('lookup-clear').hidden = !history.length;
    if (!history.length) {
      $('lookup-history').replaceChildren(h('li', { class: 'muted' }, 'Lookups you run appear here.'));
      return;
    }
    $('lookup-history').replaceChildren(
      ...history.map((item) =>
        h(
          'li',
          {},
          h('span', { class: `badge ${item.responseType === 'BLOCKED' ? 'blocked' : ''}` }, responseLabel(item.responseType)),
          h(
            'button',
            {
              class: 'linkish grow',
              type: 'button',
              onclick: () => {
                $('lookup-domain').value = item.query;
                $('lookup-type').value = item.type;
                run();
              },
            },
            `${item.query} `,
            h('span', { class: 'muted' }, item.type),
          ),
          h('span', { class: 'muted small' }, fmtTime(item.at)),
        ),
      ),
    );
  }

  function renderResult(query, type, r) {
    const blocked = r.responseType === 'BLOCKED';
    result.replaceChildren(
      h(
        'div',
        { class: 'lookup-result' },
        h(
          'dl',
          { class: 'kv' },
          h('dt', {}, 'Result'),
          h('dd', {}, h('span', { class: `badge ${blocked ? 'blocked' : ''}` }, responseLabel(r.responseType))),
          h('dt', {}, 'Query'),
          h('dd', { class: 'mono' }, `${query} ${type}`),
          h('dt', {}, 'Reason'),
          h('dd', {}, r.reason || '–'),
          h('dt', {}, 'Return code'),
          h('dd', {}, r.returnCode || '–'),
          h('dt', {}, 'Answer'),
          h('dd', { class: 'mono' }, r.response || '(empty)'),
        ),
      ),
    );
  }

  async function run() {
    const query = $('lookup-domain').value.trim().replace(/\.$/, '');
    const type = $('lookup-type').value;
    if (!query) return;
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const r = await api('/api/blocky/query', { method: 'POST', body: { query, type } });
      setAlert($('lookup-alert'), '');
      renderResult(query, type, r);
      history = [{ query, type, responseType: r.responseType, at: Date.now() }, ...history.filter((x) => x.query !== query || x.type !== type)].slice(0, 12);
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
      renderHistory();
    } catch (err) {
      result.replaceChildren();
      setAlert($('lookup-alert'), `Lookup failed: ${err.message}`, { error: true });
    } finally {
      btn.disabled = false;
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    run();
  });
  $('lookup-clear').addEventListener('click', () => {
    history = [];
    localStorage.removeItem(HISTORY_KEY);
    renderHistory();
  });

  return {
    enter() {
      if (!info.blocky.configured) {
        setAlert($('lookup-alert'), 'Set BLOCKY_URL to run lookups through Blocky.');
        form.querySelector('button[type="submit"]').disabled = true;
      }
      renderHistory();
      $('lookup-domain').focus();
    },
    leave() {},
  };
}
