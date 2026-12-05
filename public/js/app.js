import { createBlockingControl } from './blocking.js';
import { createDashboard } from './dashboard.js';
import { createLogs } from './logs.js';
import { createLookup } from './lookup.js';
import { $, api, setAlert } from './util.js';

// ----- theme -----
const root = document.documentElement;
const media = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const stored = localStorage.getItem('blocky-dash:theme');
  if (stored) root.dataset.theme = stored;
  else delete root.dataset.theme;
  const effective = stored || (media.matches ? 'dark' : 'light');
  root.dataset.effectiveTheme = effective;
  $('theme-toggle').setAttribute('aria-label', `Switch to ${effective === 'dark' ? 'light' : 'dark'} theme`);
}
media.addEventListener('change', applyTheme);
$('theme-toggle').addEventListener('click', () => {
  const next = root.dataset.effectiveTheme === 'dark' ? 'light' : 'dark';
  // Back to "follow the system" when the choice matches it.
  if ((next === 'dark') === media.matches) localStorage.removeItem('blocky-dash:theme');
  else localStorage.setItem('blocky-dash:theme', next);
  applyTheme();
});
applyTheme();

// ----- boot -----
let info;
try {
  info = await api('/api/info');
} catch (err) {
  const main = document.querySelector('main');
  const box = document.createElement('div');
  box.className = 'alert error';
  main.replaceChildren(box);
  setAlert(box, `Cannot reach the Blocky Dash server: ${err.message}`, { error: true });
  throw err;
}

const blocking = info.blocky.configured ? createBlockingControl() : null;
const logs = createLogs({ info });
const views = {
  dashboard: createDashboard({
    info,
    onClientsLoaded: (names) => logs.setClients(names),
    onGroupsLoaded: (names) => blocking?.setGroups(names),
  }),
  logs,
  lookup: createLookup({ info }),
};
blocking?.start();

// ----- routing (#/, #/logs?..., #/lookup) -----
let current = null;
function route() {
  const hash = location.hash.replace(/^#\/?/, '');
  const [path, query = ''] = hash.split('?');
  const name = path === 'logs' ? 'logs' : path === 'lookup' ? 'lookup' : 'dashboard';
  if (current && current !== name) views[current].leave();
  for (const key of Object.keys(views)) $(`view-${key}`).hidden = key !== name;
  for (const a of document.querySelectorAll('.tabs a')) {
    if (a.dataset.view === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  current = name;
  views[name].enter(new URLSearchParams(query));
  document.title = `${{ dashboard: 'Dashboard', logs: 'Query log', lookup: 'DNS lookup' }[name]} · Blocky Dash`;
}
addEventListener('hashchange', route);
route();
