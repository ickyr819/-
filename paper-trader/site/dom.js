/**
 * Element builder. Token names come from strangers on-chain, so text always goes
 * through text nodes and never through innerHTML.
 */
export function h(tag, attrs = {}, ...children) {
  const svg = ['svg', 'path', 'line'].includes(tag);
  const el = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const rendered = new WeakMap();

/** Replaces children only when `data` changed, so links stay clickable between refreshes. */
export function renderInto(el, data, build) {
  const key = JSON.stringify(data);
  if (rendered.get(el) === key) return;
  rendered.set(el, key);
  el.replaceChildren(...[build()].flat());
}

/** Line chart over `{t, v}` points with an optional dashed reference line. */
export function lineChart(points, { base, format, onHover } = {}) {
  const W = 1000;
  const H = 100;
  const data = points.length > 1 ? points : [points[0], { ...points[0], t: points[0].t + 1 }];
  const values = data.map((p) => p.v).concat(base ?? []);
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const pad = (rawMax - rawMin) * 0.12 || rawMax * 0.02 || 1;
  const min = rawMin - pad;
  const max = rawMax + pad;
  const t0 = data[0].t;
  const span = data[data.length - 1].t - t0 || 1;
  const x = (t) => ((t - t0) / span) * W;
  const y = (v) => H - ((v - min) / (max - min)) * H;
  const last = data[data.length - 1].v;
  const color = last >= (base ?? data[0].v) ? 'var(--up)' : 'var(--down)';
  const d = data.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)} ${y(p.v).toFixed(2)}`).join('');

  const cursor = h('line', { class: 'cursor', y1: 0, y2: H, visibility: 'hidden' });
  const svg = h('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    base === undefined ? null : h('line', { class: 'base', x1: 0, x2: W, y1: y(base), y2: y(base) }),
    h('path', { class: 'line', d, stroke: color }),
    cursor);

  if (onHover) {
    svg.addEventListener('pointermove', (e) => {
      const box = svg.getBoundingClientRect();
      const t = t0 + ((e.clientX - box.left) / box.width) * span;
      const near = data.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
      cursor.setAttribute('x1', x(near.t));
      cursor.setAttribute('x2', x(near.t));
      cursor.setAttribute('visibility', 'visible');
      onHover(near);
    });
    svg.addEventListener('pointerleave', () => {
      cursor.setAttribute('visibility', 'hidden');
      onHover(null);
    });
  }
  const axis = rawMax > rawMin
    ? [rawMax, rawMin].map((v) => h('span', { class: 'axis', style: `top:${y(v)}%` }, format(v)))
    : [];
  return [svg, ...axis];
}
