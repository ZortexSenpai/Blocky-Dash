// Blocking status and pause/resume control in the top bar.

import { $, api, fmtCountdown, h, toast } from './util.js';

const POLL_MS = 15_000;

export function createBlockingControl() {
  const pill = $('blocking-pill');
  const text = $('blocking-text');
  const resume = $('blocking-resume');
  const menu = $('blocking-menu');
  let status = null;
  let fetchedAt = 0;
  let groups = [];

  function render() {
    pill.classList.remove('on', 'off', 'unknown');
    if (!status) {
      pill.classList.add('unknown');
      text.textContent = 'Blocky unreachable';
      resume.hidden = true;
      menu.hidden = true;
      return;
    }
    const left = status.autoEnableInSec ? Math.max(0, status.autoEnableInSec - Math.floor((Date.now() - fetchedAt) / 1000)) : 0;
    if (status.enabled) {
      pill.classList.add('on');
      text.textContent = 'Blocking on';
    } else {
      pill.classList.add('off');
      const partial = status.disabledGroups?.length && groups.length && status.disabledGroups.length < groups.length;
      const what = partial ? `Paused: ${status.disabledGroups.join(', ')}` : 'Blocking paused';
      text.textContent = left ? `${what} · ${fmtCountdown(left)}` : what;
      if (status.autoEnableInSec && left === 0) refresh();
    }
    resume.hidden = status.enabled;
    menu.hidden = !status.enabled;
  }

  async function refresh() {
    try {
      status = await api('/api/blocky/status');
      fetchedAt = Date.now();
    } catch {
      status = null;
    }
    render();
  }

  async function change(path, body) {
    try {
      status = await api(path, { method: 'POST', body });
      fetchedAt = Date.now();
      render();
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  menu.querySelector('.menu-panel').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-duration]');
    if (!b) return;
    const selected = [...menu.querySelectorAll('#blocking-group-list input:checked')].map((i) => i.value);
    menu.open = false;
    change('/api/blocky/disable', { duration: b.dataset.duration || undefined, groups: selected });
  });
  resume.addEventListener('click', () => change('/api/blocky/enable', {}));
  document.addEventListener('click', (e) => {
    if (menu.open && !menu.contains(e.target)) menu.open = false;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menu.open) {
      menu.open = false;
      menu.querySelector('summary').focus();
    }
  });

  return {
    start() {
      $('blocking').hidden = false;
      refresh();
      setInterval(() => document.visibilityState === 'visible' && refresh(), POLL_MS);
      setInterval(() => status && !status.enabled && status.autoEnableInSec && render(), 1000);
    },
    setGroups(names) {
      const key = names.join(',');
      if (key === groups.join(',')) return;
      groups = names;
      $('blocking-groups').hidden = names.length < 2;
      $('blocking-group-list').replaceChildren(
        ...names.map((g) => h('label', {}, h('input', { type: 'checkbox', value: g }), g)),
      );
    },
  };
}
