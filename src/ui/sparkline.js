// Pure SVG 30-day Omnibus price history sparkline & badge DOM builders.
// Uses document.createElementNS('http://www.w3.org/2000/svg', ...) exclusively — ZERO innerHTML!
// Zero external deps, zero ES2018 lookbehinds.

import { h } from './dom.js';
import { fmtPrice } from './formatters.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function makeSvg(tag, attrs = null) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null) continue;
      el.setAttribute(k, String(v));
    }
  }
  return el;
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return sorted[idx];
}

function computeClippedBounds(series) {
  const vals = [];
  for (let i = 0; i < series.pointsAll.length; i++) {
    const p = series.pointsAll[i].price;
    if (Number.isFinite(p) && p > 0) vals.push(p);
  }
  if (Array.isArray(series.pointsTrusted)) {
    for (let i = 0; i < series.pointsTrusted.length; i++) {
      const p = series.pointsTrusted[i].price;
      if (Number.isFinite(p) && p > 0) vals.push(p);
    }
  }
  vals.sort((a, b) => a - b);
  if (vals.length === 0) return { yMin: 0, yMax: 1, lowerFence: 0, upperFence: 1 };

  const p25 = quantileSorted(vals, 0.25);
  const p75 = quantileSorted(vals, 0.75);
  const p95 = quantileSorted(vals, 0.95);
  const iqr = Math.max(0, p75 - p25);
  const upperFence = Math.max(p95, iqr > 0 ? p75 + iqr * 2.5 : p95 * 1.5);
  const lowerFence = iqr > 0 ? Math.max(vals[0], p25 - iqr * 2.5) : vals[0];

  let yMin = Infinity;
  let yMax = -Infinity;
  for (let i = 0; i < vals.length; i++) {
    const clamped = Math.min(upperFence, Math.max(lowerFence, vals[i]));
    if (clamped < yMin) yMin = clamped;
    if (clamped > yMax) yMax = clamped;
  }
  return { yMin, yMax, lowerFence, upperFence };
}

function buildTooltipText(series) {
  const trustedPart =
    series.min30Trusted != null ? ` (доверенные мин: ${fmtPrice(series.min30Trusted)})` : '';
  return `История за ${series.daysCount} дн.: мин ${fmtPrice(series.min30All)} · макс ${fmtPrice(series.max30All)}${trustedPart}`;
}

export function createSparklineNode(series, { width = 92, height = 24, showTooltip = true } = {}) {
  if (!series || series.daysCount < 3 || !Array.isArray(series.pointsAll) || series.pointsAll.length < 3) {
    return null;
  }

  const w = Math.max(36, Math.round(Number(width) || 92));
  const hPx = Math.max(14, Math.round(Number(height) || 24));
  const padX = 3;
  const padY = 3;
  const plotW = w - padX * 2;
  const plotH = hPx - padY * 2;

  const ptsAll = series.pointsAll;
  const ptsTr = Array.isArray(series.pointsTrusted) ? series.pointsTrusted : [];

  let minDay = ptsAll[0].day;
  let maxDay = ptsAll[ptsAll.length - 1].day;
  for (let i = 0; i < ptsTr.length; i++) {
    if (ptsTr[i].day < minDay) minDay = ptsTr[i].day;
    if (ptsTr[i].day > maxDay) maxDay = ptsTr[i].day;
  }
  const daySpan = Math.max(1, maxDay - minDay);

  const { yMin, yMax, lowerFence, upperFence } = computeClippedBounds(series);
  const ySpan = yMax - yMin;

  const toX = (day) => Math.round((padX + ((day - minDay) / daySpan) * plotW) * 10) / 10;
  const toY = (price) => {
    if (ySpan < 0.001) return Math.round((hPx / 2) * 10) / 10;
    const clamped = Math.min(upperFence, Math.max(lowerFence, price));
    const norm = (clamped - yMin) / ySpan;
    return Math.round((padY + (1 - norm) * plotH) * 10) / 10;
  };

  const tooltip = buildTooltipText(series);
  const svg = makeSvg('svg', {
    class: 'lvpp-sparkline',
    width: w,
    height: hPx,
    viewBox: `0 0 ${w} ${hPx}`,
    role: 'img',
    'aria-label': tooltip,
  });
  svg.style.width = `${w}px`;
  svg.style.height = `${hPx}px`;

  if (showTooltip) {
    const titleEl = makeSvg('title');
    titleEl.textContent = tooltip;
    svg.appendChild(titleEl);
  }

  const allCoords = ptsAll.map((pt) => [toX(pt.day), toY(pt.price)]);
  const allPointsAttr = allCoords.map(([x, y]) => `${x},${y}`).join(' ');

  // Soft area fill under all-shops curve
  const bottomY = Math.round((hPx - padY) * 10) / 10;
  const areaPoints = `${allCoords[0][0]},${bottomY} ${allPointsAttr} ${allCoords[allCoords.length - 1][0]},${bottomY}`;
  svg.appendChild(
    makeSvg('polygon', {
      points: areaPoints,
      fill: 'rgba(100, 116, 139, 0.14)',
      stroke: 'none',
    })
  );

  // Line 1: All shops
  svg.appendChild(
    makeSvg('polyline', {
      points: allPointsAttr,
      fill: 'none',
      stroke: '#64748b',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
  );

  // Line 2: Trusted shops (when >= 2 points)
  if (ptsTr.length >= 2) {
    const trCoords = ptsTr.map((pt) => [toX(pt.day), toY(pt.price)]);
    const trPointsAttr = trCoords.map(([x, y]) => `${x},${y}`).join(' ');
    svg.appendChild(
      makeSvg('polyline', {
        points: trPointsAttr,
        fill: 'none',
        stroke: 'var(--green, #22c55e)',
        'stroke-width': '1.75',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      })
    );
    const lastTr = trCoords[trCoords.length - 1];
    svg.appendChild(
      makeSvg('circle', {
        cx: lastTr[0],
        cy: lastTr[1],
        r: '2',
        fill: 'var(--green, #22c55e)',
      })
    );
  }

  // Latest all-shops end dot
  const lastAll = allCoords[allCoords.length - 1];
  svg.appendChild(
    makeSvg('circle', {
      cx: lastAll[0],
      cy: lastAll[1],
      r: '2.2',
      fill: series.isNewLow30d ? 'var(--green, #22c55e)' : '#64748b',
    })
  );

  return svg;
}

export function createOmnibusBadgeNode(series, currentEffPrice) {
  if (
    !series ||
    series.daysCount < 2 ||
    !Number.isFinite(currentEffPrice) ||
    currentEffPrice <= 0 ||
    !(series.min30All > 0)
  ) {
    return null;
  }

  const tooltip = buildTooltipText(series);

  if (currentEffPrice <= series.min30All * 1.005) {
    return h(
      'span',
      {
        className: 'lvpp-badge lvpp-badge-omnibus-low',
        title: tooltip,
        'aria-label': tooltip,
      },
      'Мин. за 30д'
    );
  }

  if (currentEffPrice <= series.min30All * 1.05) {
    return h(
      'span',
      {
        className: 'lvpp-badge lvpp-badge-omnibus-near',
        title: tooltip,
        'aria-label': tooltip,
      },
      '≈ мин. 30д'
    );
  }

  if (currentEffPrice >= series.min30All * 1.15) {
    const pct = Math.round(((currentEffPrice - series.min30All) / series.min30All) * 100);
    return h(
      'span',
      {
        className: 'lvpp-badge lvpp-badge-omnibus-high',
        title: tooltip,
        'aria-label': tooltip,
      },
      `+${pct}% к мин. 30д`
    );
  }

  return null;
}
