// Pure UI formatting, URL builders, hash filter encoding, and snapshot compaction helpers.
// Zero external dependencies, zero DOM mutations, zero ES2018 lookbehinds.

import { HASH_PREFIX } from '../core/constants.js';

export const HANDOFF_KEY = 'lvpp_pending_filter_v1';

export function compactItemForSnapshot(it) {
  return {
    id: it.id,
    source: it.source,
    title: it.title,
    url: it.url,
    image: it.image,
    fullImage: it.fullImage,
    shop: it.shop,
    shopUrl: it.shopUrl,
    canonicalShop: it.canonicalShop || '',
    price: it.price,
    deliveryCost: it.deliveryCost ?? null,
    deliveryDaysMin: it.deliveryDaysMin ?? null,
    deliveryDaysMax: it.deliveryDaysMax ?? null,
    freeShippingThreshold: it.freeShippingThreshold ?? null,
    pickupAvailable: Boolean(it.pickupAvailable),
    pickupFee: it.pickupFee ?? null,
    pickupDaysMin: it.pickupDaysMin ?? null,
    pickupDaysMax: it.pickupDaysMax ?? null,
    deliverySummary: it.deliverySummary,
    deliverySpeed: it.deliverySpeed,
    stockText: it.stockText,
    inStock: it.inStock,
    category: it.category,
    rating: it.rating,
    reviews: it.reviews,
    badges: it.badges,
    serviceFee: it.serviceFee ?? null,
    isVatZero: Boolean(it.isVatZero),
    nativeUnitPrice: it.nativeUnitPrice || null,
    isRecommended: it.isRecommended,
    isSponsored: it.isSponsored,
    isUsed: it.isUsed,
    skus: it.skus,
  };
}

export function fmtPrice(val) {
  if (val == null || !Number.isFinite(val)) return '—';
  return `${val.toFixed(2).replace('.', ',')}\u00a0€`;
}

export function cleanTitleForExternal(title) {
  return String(title || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 7)
    .join(' ');
}

export function buildAmazonUrl(item) {
  const q = item.skus?.[0] || cleanTitleForExternal(item.title);
  return `https://www.amazon.de/s?k=${encodeURIComponent(q)}`;
}

export function buildIdealoUrl(item) {
  const q = item.skus?.[0] || cleanTitleForExternal(item.title);
  return `https://www.idealo.de/preisvergleich/MainSearchProductCategory.html?q=${encodeURIComponent(q)}`;
}

export function encodeHashFilter(filterText) {
  if (!filterText || !filterText.trim()) return '';
  return `${HASH_PREFIX}${encodeURIComponent(filterText.trim().slice(0, 512))}`;
}

export function readInitialLocalFilter() {
  let handoffVal = '';
  try {
    const raw = window.sessionStorage.getItem(HANDOFF_KEY);
    // Always consume & clear unconditionally so stale handoffs can NEVER leak to future searches
    if (raw) {
      window.sessionStorage.removeItem(HANDOFF_KEY);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.filter === 'string' && Date.now() - Number(parsed.ts || 0) < 15000) {
        handoffVal = parsed.filter.slice(0, 512);
      }
    }
  } catch {
    // ignore
  }

  try {
    const hash = window.location.hash || '';
    const idx = hash.indexOf(HASH_PREFIX);
    if (idx !== -1) {
      return decodeURIComponent(hash.slice(idx + HASH_PREFIX.length)).slice(0, 512);
    }
  } catch {
    // ignore
  }
  return handoffVal;
}
