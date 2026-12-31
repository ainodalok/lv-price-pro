// Pure UI formatting, URL builders, hash filter encoding, and snapshot compaction helpers.
// Zero external dependencies, zero DOM mutations, zero ES2018 lookbehinds.

import { HASH_PREFIX } from '../core/constants.js';
import { stripDiacritics } from '../core/tokenizer.js';

export const HANDOFF_KEY = 'lvpp_pending_filter_v1';
export const EU_OSS_VAT_DIVISOR = 1.0168;
export const AMAZON_DE_FREE_SHIP_EUR = 59;

const QWERTZ_DOMAIN_RE =
  /(?:^|[^a-zа-я0-9])(?:macbook|thinkpad|ideapad|legion|yoga|probook|elitebook|pavilion|victus|zenbook|vivobook|aspire|nitro|latitude|inspiron|xps|laptop|notebook|portativais|klepjdator|keyboard|klaviatur|ноутбук|клавиатур)(?=$|[^a-zа-я0-9])/i;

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

export function buildGeizhalsUrl(item) {
  const q = item?.skus?.[0] || cleanTitleForExternal(item?.title);
  return `https://geizhals.eu/?fs=${encodeURIComponent(q)}`;
}

export function buildHagglezonUrl(item) {
  const q = item?.skus?.[0] || cleanTitleForExternal(item?.title);
  return `https://www.hagglezon.com/en/s/${encodeURIComponent(q)}`;
}

export function computeAmazonDeParity(effPriceEur, item = null) {
  if (!Number.isFinite(effPriceEur) || effPriceEur <= 0) return null;
  const deBreakEvenEur = Math.round((effPriceEur / EU_OSS_VAT_DIVISOR) * 100) / 100;
  const deBreakEvenLabel = fmtPrice(deBreakEvenEur);
  const freeShipEligible = deBreakEvenEur >= AMAZON_DE_FREE_SHIP_EUR;
  const qwertzWarning = QWERTZ_DOMAIN_RE.test(stripDiacritics(item?.title || ''));
  const shipNote = freeShipEligible
    ? ' (бесплатная доставка в ЛВ от 59 €)'
    : ' (учтите доставку до 59 €)';
  const kbNote = qwertzWarning
    ? ' · ⚠ Внимание: у DE-ноутбуков/клавиатур раскладка QWERTZ!'
    : '';
  const tooltip = `С учётом LV PVN 21% вместо DE 19% (÷1.0168): выгодно на Amazon.de, если цена ниже ${deBreakEvenLabel}${shipNote}${kbNote}`;
  return {
    deBreakEvenEur,
    deBreakEvenLabel,
    freeShipEligible,
    qwertzWarning,
    tooltip,
  };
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
