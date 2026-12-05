// SVG charts: a stacked column timeline (allowed + blocked) and ranked bar lists.

import { fmtCompact, fmtDay, fmtDayHm, fmtHm, fmtInt, fmtPct, h, s } from './util.js';

const PLOT_H = 200;
const AXIS_H = 26;
const TOP = 8;

function niceStep(max, count) {
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
}

function yTicks(max) {
  if (max <= 0) return { ticks: [0, 1], top: 1 };
  const step = Math.max(1, niceStep(max, 4));
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
  return { ticks, top };
}

/** Column with a 4px rounded data end and a square base. */
function columnPath(x, y, w, hgt, r) {
  const rr = Math.min(r, w / 2, hgt);
  return `M${x},${y + hgt}V${y + rr}A${rr},${rr} 0 0 1 ${x + rr},${y}H${x + w - rr}A${rr},${rr} 0 0 1 ${x + w},${y + rr}V${y + hgt}Z`;
}

const TICK_INTERVALS = [60, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400, 172_800, 604_800].map((x) => x * 1000);

const localMs = (t) => t - new Date(t).getTimezoneOffset() * 60_000;

function bucketLabel(point, bucketMs, spanMs) {
  const end = point.t + bucketMs;
  if (bucketMs >= 86_400_000) return fmtDay(point.t);
  if (spanMs > 86_400_000) return `${fmtDayHm(point.t)} – ${fmtHm(end)}`;
  return `${fmtHm(point.t)} – ${fmtHm(end)}`;
}

export class TimelineChart {
  /**
   * @param {HTMLElement} el
   * @param {{onSelect?: (point: {t:number, end:number}) => void}} opts
   */
  constructor(el, { onSelect } = {}) {
    this.el = el;
    this.onSelect = onSelect;
    this.data = null;
    this.active = -1;
    this.showTable = false;
    this.width = 0;
    new ResizeObserver(() => {
      if (this.el.clientWidth !== this.width) this.render();
    }).observe(el);
  }

  update(data) {
    this.data = data;
    this.active = -1;
    this.render();
  }

  setTable(on) {
    this.showTable = on;
    this.render();
  }

  render() {
    const { el, data } = this;
    this.width = el.clientWidth;
    if (!data || !this.width) return;
    const points = data.timeline;
    const total = points.reduce((sum, p) => sum + p.queries, 0);

    if (this.showTable) return this.renderTable();
    if (!points.length || total === 0) {
      el.replaceChildren(h('div', { class: 'chart-empty' }, 'No queries in this time range'));
      return;
    }

    const width = this.width;
    const bucketMs = data.bucketSeconds * 1000;
    const spanMs = points.length * bucketMs;
    const { ticks, top } = yTicks(Math.max(...points.map((p) => p.queries)));
    const left = Math.max(...ticks.map((t) => fmtCompact(t).length)) * 7 + 10;
    const plotW = Math.max(10, width - left - 2);
    const slot = plotW / points.length;
    const barW = Math.min(24, Math.max(1, slot - Math.max(2, slot * 0.28)));
    const y = (v) => TOP + PLOT_H - (v / top) * PLOT_H;
    const baseY = TOP + PLOT_H;
    const height = TOP + PLOT_H + AXIS_H;

    const svg = s('svg', {
      width,
      height,
      viewBox: `0 0 ${width} ${height}`,
      tabindex: 0,
      role: 'img',
      'aria-label': `Column chart of ${fmtInt(total)} queries over time, allowed and blocked. Use the arrow keys to read each column; the Table button shows all values.`,
    });

    for (const t of ticks) {
      const yy = Math.round(y(t)) + 0.5;
      if (t > 0) svg.append(s('line', { class: 'gridline', x1: left, x2: width, y1: yy, y2: yy }));
      svg.append(s('text', { class: 'tick', x: left - 8, y: yy + 4, 'text-anchor': 'end' }, fmtCompact(t)));
    }

    this.band = s('rect', { class: 'hover-band', x: 0, y: TOP, width: slot, height: PLOT_H, visibility: 'hidden' });
    svg.append(this.band);

    const bars = s('g');
    points.forEach((p, i) => {
      const x = left + i * slot + (slot - barW) / 2;
      const allowed = p.queries - p.blocked;
      let hA = (allowed / top) * PLOT_H;
      let hB = (p.blocked / top) * PLOT_H;
      if (allowed > 0) hA = Math.max(hA, 1);
      if (p.blocked > 0) hB = Math.max(hB, 1);
      const r = Math.min(4, barW / 2);
      if (hA > 0) {
        bars.append(s('path', { class: 'bar-allowed', d: hB > 0 ? `M${x},${baseY}V${baseY - hA}H${x + barW}V${baseY}Z` : columnPath(x, baseY - hA, barW, hA, r) }));
      }
      if (hB > 0) {
        // 2px surface gap between the stacked segments, carved out of the upper one.
        const gap = hA > 0 ? (hB >= 4 ? 2 : hB >= 2 ? 1 : 0) : 0;
        const segH = Math.max(1, hB - gap);
        bars.append(s('path', { class: 'bar-blocked', d: columnPath(x, baseY - hA - gap - segH, barW, segH, r) }));
      }
    });
    svg.append(bars);
    svg.append(s('line', { class: 'baseline', x1: left, x2: width, y1: baseY + 0.5, y2: baseY + 0.5 }));

    // X-axis labels at round local times, at least ~70px apart.
    const minInterval = Math.ceil(70 / slot) * bucketMs;
    const interval = TICK_INTERVALS.find((iv) => iv >= minInterval && iv % bucketMs === 0) ?? minInterval;
    points.forEach((p, i) => {
      const lt = localMs(p.t);
      if (lt % interval !== 0) return;
      const cx = left + i * slot + slot / 2;
      if (cx < left + 16 || cx > width - 16) return;
      const midnight = lt % 86_400_000 === 0;
      const label = interval >= 86_400_000 || (midnight && spanMs > 86_400_000) ? fmtDay(p.t) : fmtHm(p.t);
      svg.append(s('text', { class: 'tick', x: cx, y: baseY + 17, 'text-anchor': 'middle' }, label));
    });

    // One hit area per column, covering the full plot height.
    const hits = s('rect', { class: 'hit', x: left, y: TOP, width: plotW, height: PLOT_H });
    svg.append(hits);
    const indexAt = (evt) => {
      const rect = svg.getBoundingClientRect();
      return Math.min(points.length - 1, Math.max(0, Math.floor((evt.clientX - rect.left - left) / slot)));
    };
    hits.addEventListener('pointermove', (evt) => this.setActive(indexAt(evt)));
    hits.addEventListener('pointerleave', () => this.setActive(-1));
    hits.addEventListener('click', (evt) => this.select(indexAt(evt)));
    svg.addEventListener('keydown', (evt) => {
      const keys = { ArrowLeft: -1, ArrowRight: 1 };
      if (evt.key in keys) {
        evt.preventDefault();
        const start = this.active < 0 ? (keys[evt.key] > 0 ? -1 : points.length) : this.active;
        this.setActive(Math.min(points.length - 1, Math.max(0, start + keys[evt.key])));
      } else if (evt.key === 'Home' || evt.key === 'End') {
        evt.preventDefault();
        this.setActive(evt.key === 'Home' ? 0 : points.length - 1);
      } else if (evt.key === 'Enter' && this.active >= 0) {
        this.select(this.active);
      } else if (evt.key === 'Escape') {
        this.setActive(-1);
      }
    });
    svg.addEventListener('blur', () => this.setActive(-1));

    this.tooltip = h('div', { class: 'tooltip', hidden: true });
    this.geom = { left, slot, bucketMs, spanMs, width };
    el.replaceChildren(svg, this.tooltip);
  }

  select(i) {
    const p = this.data?.timeline[i];
    if (p && this.onSelect) this.onSelect({ t: p.t, end: p.t + this.geom.bucketMs });
  }

  setActive(i) {
    this.active = i;
    const { band, tooltip, geom, data } = this;
    if (!band || !tooltip) return;
    if (i < 0) {
      band.setAttribute('visibility', 'hidden');
      tooltip.hidden = true;
      return;
    }
    const p = data.timeline[i];
    const x = geom.left + i * geom.slot;
    band.setAttribute('x', x);
    band.setAttribute('width', geom.slot);
    band.setAttribute('visibility', 'visible');

    const allowed = p.queries - p.blocked;
    const row = (key, value, label, cls = '') =>
      h('div', { class: `tt-row ${cls}` }, h('span', { class: `line-key ${key}` }), h('strong', {}, fmtInt(value)), h('span', {}, label));
    tooltip.replaceChildren(
      h('div', { class: 'tt-title' }, bucketLabel(p, geom.bucketMs, geom.spanMs)),
      row('allowed', allowed, 'Allowed'),
      row('blocked', p.blocked, `Blocked${p.queries ? ` · ${fmtPct(p.blocked, p.queries)}` : ''}`),
      row('none', p.queries, 'Total', 'total'),
    );
    tooltip.hidden = false;
    const tw = tooltip.offsetWidth;
    const cx = x + geom.slot / 2;
    let tx = cx + 14;
    if (tx + tw > geom.width) tx = cx - 14 - tw;
    tooltip.style.left = `${Math.max(0, tx)}px`;
    tooltip.style.top = `${TOP + 4}px`;
  }

  renderTable() {
    const { data } = this;
    const bucketMs = data.bucketSeconds * 1000;
    const spanMs = data.timeline.length * bucketMs;
    const rows = [...data.timeline].reverse().map((p) =>
      h(
        'tr',
        {},
        h('td', {}, bucketLabel(p, bucketMs, spanMs)),
        h('td', { class: 'num' }, fmtInt(p.queries - p.blocked)),
        h('td', { class: 'num' }, fmtInt(p.blocked)),
        h('td', { class: 'num' }, fmtInt(p.queries)),
      ),
    );
    this.band = null;
    this.tooltip = null;
    this.el.replaceChildren(
      h(
        'div',
        { class: 'table-view' },
        h(
          'table',
          { class: 'data-table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Time'), h('th', { class: 'num' }, 'Allowed'), h('th', { class: 'num' }, 'Blocked'), h('th', { class: 'num' }, 'Total'))),
          h('tbody', {}, rows),
        ),
      ),
    );
  }
}

/**
 * Renders ranked horizontal bars (largest first) into an <ol>.
 * @param {HTMLOListElement} ol
 * @param {{name: string, count: number, blocked?: number|null}[]} items
 * @param {{tone?: (item) => 'allowed'|'blocked', stacked?: boolean, onSelect?: (item) => void,
 *          label?: (item) => string, title?: (item) => string, total?: number, empty?: string}} opts
 */
export function renderRankList(ol, items, opts = {}) {
  const {
    tone = () => 'allowed',
    stacked = false,
    onSelect,
    selectable = () => true,
    label = (i) => i.name || '(empty)',
    detail,
    total,
    empty = 'No data',
  } = opts;
  if (!items.length) {
    ol.replaceChildren(h('li', { class: 'rank-empty' }, empty));
    return;
  }
  const max = Math.max(...items.map((i) => i.count), 1);
  const pct = (v) => `${(v / max) * 100}%`;
  ol.replaceChildren(
    ...items.map((item) => {
      const name = label(item);
      const bars = [];
      if (stacked && item.blocked !== null && item.blocked !== undefined) {
        const allowed = item.count - item.blocked;
        if (allowed > 0) bars.push(h('span', { class: 'rank-bar' }));
        if (item.blocked > 0) bars.push(h('span', { class: 'rank-bar blocked' }));
        if (allowed > 0) bars[0].style.width = pct(allowed);
        if (item.blocked > 0) bars.at(-1).style.width = pct(item.blocked);
      } else {
        const bar = h('span', { class: `rank-bar ${tone(item) === 'blocked' ? 'blocked' : ''}` });
        bar.style.width = pct(item.count);
        bars.push(bar);
      }
      let title = `${name}: ${fmtInt(item.count)} queries`;
      if (total) title += ` (${fmtPct(item.count, total)})`;
      if (stacked && item.blocked !== null && item.blocked !== undefined) title += `, ${fmtInt(item.blocked)} blocked`;
      if (opts.title) title = opts.title(item);
      const extra = detail?.(item);
      const children = [
        h('span', { class: 'rank-name' }, name),
        extra ? h('span', { class: 'rank-detail' }, extra) : null,
        h('span', { class: 'rank-value' }, fmtCompact(item.count)),
        h('span', { class: 'rank-track' }, bars),
      ];
      const cls = `rank-row${detail ? ' has-detail' : ''}`;
      const row =
        onSelect && selectable(item)
          ? h('button', { class: cls, type: 'button', title, onclick: () => onSelect(item) }, children)
          : h('div', { class: cls, title }, children);
      return h('li', {}, row);
    }),
  );
}

/** Legend entries: a swatch, a label and a figure. */
export function renderLegend(el, entries) {
  el.replaceChildren(
    ...entries.map((e) =>
      h('span', { class: 'legend-item' }, h('span', { class: `swatch swatch-${e.key}` }), e.label, e.value !== undefined ? h('strong', {}, e.value) : null),
    ),
  );
}
