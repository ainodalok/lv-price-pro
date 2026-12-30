// Compact interactive price distribution histogram ("Accessory killer")
// Handles single-price edge case (min === max), fractional low prices, and priceMax conflict guards.

import { h } from './dom.js';

export function renderHistogramNode(histogram, priceMin, priceMax, fmtPrice) {
  if (!histogram || !histogram.buckets || histogram.buckets.length === 0) {
    return h('div', { className: 'lvpp-muted lvpp-small' }, 'Нет данных о ценах');
  }

  const preserveDecimals = histogram.max < 10;

  const barNodes = histogram.buckets.map((b) => {
    const pct = Math.max(6, Math.round((b.count / histogram.maxCount) * 100));
    const inRange =
      (priceMin == null || b.to >= priceMin) &&
      (priceMax == null || b.from <= priceMax);
    const fromVal = preserveDecimals ? Math.round(b.from * 100) / 100 : Math.floor(b.from);
    const toVal = preserveDecimals ? Math.round(b.to * 100) / 100 : Math.ceil(b.to);
    const tooltip = `${fmtPrice(b.from)} – ${fmtPrice(b.to)}: ${b.count} шт. (клик — отсечь ниже ${fmtPrice(fromVal)})`;
    return h(
      'button',
      {
        type: 'button',
        className: `lvpp-hist-col ${inRange ? 'is-in' : 'is-out'}`,
        dataset: { histFrom: fromVal, histTo: toVal },
        title: tooltip,
        'aria-label': tooltip,
      },
      h('span', {
        className: `lvpp-hist-bar ${inRange ? 'is-in' : 'is-out'}`,
        style: { height: `${b.count === 0 ? 3 : pct}%` },
      })
    );
  });

  // Only suggest cutting cheap outliers if cheap items are visible AND priceMax wouldn't contradict it
  const hasVisibleCheap =
    histogram.suggestedMin != null &&
    (priceMax == null || priceMax > histogram.suggestedMin) &&
    histogram.buckets.some(
      (b) => b.count > 0 && b.from < histogram.suggestedMin && (priceMin == null || b.to > priceMin)
    );
  const cutPill =
    hasVisibleCheap && (priceMin == null || priceMin < histogram.suggestedMin * 0.85)
      ? h(
          'button',
          {
            type: 'button',
            className: 'lvpp-cut-pill',
            dataset: { action: 'apply-suggested-min', val: histogram.suggestedMin },
          },
          `Отсечь мелочь (< ${histogram.suggestedMin}\u00a0€)`
        )
      : null;

  return h(
    'div',
    { className: 'lvpp-hist-wrap' },
    h(
      'div',
      { className: 'lvpp-hist-stats' },
      h('span', null, 'Мин: ', h('b', null, fmtPrice(histogram.min))),
      h('span', null, 'Медиана: ', h('b', null, fmtPrice(histogram.median))),
      h('span', null, 'Макс: ', h('b', null, fmtPrice(histogram.max)))
    ),
    h('div', { className: 'lvpp-hist-bars' }, barNodes),
    cutPill
  );
}
