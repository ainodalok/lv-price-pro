// Hardened live DOM & HTML parser + URL builder for salidzini.lv

import { canonicalShop } from '../core/shopNormalizer.js';
import { extractSkus } from '../core/tokenizer.js';

const PAGE_SIZE = 38;

const UNIT_PRICE_INLINE_RE =
  /\(?\s*\d[\d\s.,]*\s*(?:€|eur\b)\s*\/\s*[a-zāčēģīķļņšūž0-9²³.]+\s*\)?/gi;

export const USED_TITLE_RE =
  /(?:^|[^a-zа-яёāčēģīķļņšūž0-9])(?:lietot(?:s|a|[aā]s|ais|ie|u)|atjaunot(?:s|a|[aā]s|ais|ie|u)|mazlietot(?:s|a|[aā]s|ais|ie|u)|ekspoz[iī]cij[a-zāčēģīķļņšūž]*|demo|used|refurb(?:ished)?|renewed|pre[\s-]?owned|open[\s-]*box|atv[eē]rt(?:s|a|[aā]s|ais|u)?\s+iepakojum(?:s|a|[aā]|u)?|nocenot(?:s|a|[aā]s|ais|ie|u)|b\/u|б\/у)(?=$|[^a-zа-яёāčēģīķļņšūž0-9])/i;

export const USED_BADGE_RE = /^(?:lietots|lietota|lietotas|atjaunots|mazlietots|demo)$/i;

export const OUT_OF_STOCK_RE =
  /^(?:0(?=$|[^0-9])|[-–—]+$|nav(?=$|[^a-zа-яёāčēģīķļņšūž])|pa[sš]laik\s+nav|p[eē]c\s+pas[uū]t|uz\s+pas[uū]t[iī]jum|pas[uū]t[iī][sš]anai|izp[aā]rdot|out\s+of\s+stock)/i;

export function stripCfChallengeParams(urlObj) {
  const toDelete = [];
  urlObj.searchParams.forEach((_val, key) => {
    if (/^__cf_chl_/i.test(key)) toDelete.push(key);
  });
  for (const key of toDelete) {
    urlObj.searchParams.delete(key);
  }
}

export function validMinPrice(val) {
  if (val == null || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
}

function absUrl(href, origin = 'https://www.salidzini.lv', allowDataImage = false) {
  const s = String(href || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (allowDataImage && /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);/i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/') && !s.startsWith('/\\')) return `${origin}${s}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return '';
  return `${origin}/${s}`;
}

function stableHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * Parse Euro prices accurately across European & international formats:
 * "349,99 €", "1 429,00 €", "1,429.00 €", "1.429,00 €", "3099.00 €*", "PVN 0% 349,99 €"
 */
export function parseEuroNumber(text) {
  if (!text) return null;
  const normalized = String(text).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  // Prefer a numeric price directly adjacent to € / EUR
  const euroMatch =
    normalized.match(/(\d[\d\s.,]*\d|\d)\s*(?:€|eur\b)/i) ||
    normalized.match(/(?:€|eur\b)\s*(\d[\d\s.,]*\d|\d)/i) ||
    normalized.match(/(\d[\d\s.,]*\d|\d)/);
  if (!euroMatch) return null;

  let numStr = euroMatch[1].replace(/\s+/g, '');
  // Thousands separators: "1,429.00" or "1.429,00" or "1,299" / "1.299"
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(numStr)) {
    numStr = numStr.replace(/,/g, '');
  } else if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(numStr)) {
    numStr = numStr.replace(/\./g, '').replace(',', '.');
  } else {
    numStr = numStr.replace(',', '.');
  }

  const val = Number(numStr);
  return Number.isFinite(val) && val >= 0 ? val : null;
}

function isUnitPriceSpan(el, txt, title) {
  if (/(?:€|eur\b)\s*\/\s*[a-zāčēģīķļņšūž0-9²³]/i.test(txt)) return true;
  if (/cena\s+par\s+/i.test(title)) return true;
  if (/unit[_-]?price/i.test(el.className || '')) return true;
  return false;
}

function extractNativeUnitPrice(text) {
  if (!text) return null;
  const m = String(text)
    .replace(/\u00a0/g, ' ')
    .match(/(\d[\d\s.,]*\d|\d)\s*(?:€|eur\b)\s*\/\s*([a-zāčēģīķļņšūž0-9²³.]+)/i);
  if (!m) return null;
  const value = parseEuroNumber(m[1]);
  const unit = m[2].toLowerCase().replace(/\.+$/, '');
  if (value == null || value <= 0 || !unit) return null;
  return { value, unit, raw: m[0].replace(/\s+/g, ' ').trim() };
}

/**
 * Extract leading numeric price from `<data>` without reading child text like `PVN 0%`,
 * unit-price spans (`€/kg`), or `Apkalpošanas maksa` fee spans.
 * Preserves `nativeUnitPrice` and `isVatZero` flags.
 */
function parsePriceElement(dataEl) {
  if (!dataEl) {
    return { price: null, serviceFee: null, badges: [], isVatZero: false, nativeUnitPrice: null };
  }
  const badges = [];
  let leadText = '';
  const fallbackPriceParts = [];
  let serviceFee = null;
  let serviceFeeTitle = '';
  let isVatZero = false;
  let nativeUnitPrice = null;

  for (const node of dataEl.childNodes) {
    if (node.nodeType === 3) {
      leadText += node.textContent;
    } else if (node.nodeType === 1) {
      const txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
      const title = node.getAttribute('title') || '';

      if (/apkalpo[sš]anas\s+maksa/i.test(title) || /apkalpo[sš]anas\s+maksa/i.test(txt)) {
        const feeVal = parseEuroNumber(txt) ?? parseEuroNumber(title);
        if (feeVal != null && feeVal > 0 && serviceFee === null) {
          serviceFee = feeVal;
          serviceFeeTitle = title || 'Apkalpošanas maksa';
        }
        continue;
      }

      if (isUnitPriceSpan(node, txt, title)) {
        if (nativeUnitPrice === null) {
          nativeUnitPrice = extractNativeUnitPrice(txt) || extractNativeUnitPrice(title);
        }
        continue;
      }

      if (/PVN\s*0%/i.test(txt)) {
        isVatZero = true;
        if (!badges.some((b) => b.label === 'PVN 0%')) {
          badges.push({
            label: 'PVN 0%',
            title: 'PVN 0% — проверьте, включён ли 21% НДС для физлица',
            tone: 'warn',
          });
        }
        continue;
      }

      if (/lojalit/i.test(title) || node.querySelector?.('img[alt*="loyalty"]')) {
        badges.push({ label: 'Lojalitātes', title: title || 'Lojalitātes pircēju cena', tone: 'info' });
        continue;
      }

      if (node.tagName === 'IMG' && /flags\//i.test(node.getAttribute('src') || '')) {
        const flag = (node.getAttribute('alt') || '').toUpperCase();
        if (flag) badges.push({ label: flag, title: title || flag, tone: 'neutral' });
        continue;
      }

      if (txt) {
        fallbackPriceParts.push(txt);
      }
    }
  }

  // Fallback for nested Apkalpošanas maksa span inside wrapper elements
  if (serviceFee === null) {
    for (const el of dataEl.querySelectorAll('[title]')) {
      const title = el.getAttribute('title') || '';
      if (/apkalpo[sš]anas\s+maksa/i.test(title)) {
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        const feeVal = parseEuroNumber(txt) ?? parseEuroNumber(title);
        if (feeVal != null && feeVal > 0) {
          serviceFee = feeVal;
          serviceFeeTitle = title;
          break;
        }
      }
    }
  }

  if (serviceFee != null) {
    badges.push({
      label: `Apkalp. +${serviceFee.toFixed(2).replace('.', ',')} €`,
      title: serviceFeeTitle || 'Apkalpošanas maksa',
      tone: 'warn',
    });
  }

  const rawFallback = fallbackPriceParts.join(' ');
  if (!isVatZero && /PVN\s*0%/i.test(`${leadText} ${rawFallback}`)) {
    isVatZero = true;
    if (!badges.some((b) => b.label === 'PVN 0%')) {
      badges.push({
        label: 'PVN 0%',
        title: 'PVN 0% — проверьте, включён ли 21% НДС для физлица',
        tone: 'warn',
      });
    }
  }

  if (nativeUnitPrice === null) {
    nativeUnitPrice = extractNativeUnitPrice(leadText) || extractNativeUnitPrice(rawFallback);
  }

  const cleanLead = leadText.replace(UNIT_PRICE_INLINE_RE, ' ').trim();
  const cleanFallback = rawFallback.replace(UNIT_PRICE_INLINE_RE, ' ').trim();
  const price = parseEuroNumber(cleanLead) ?? parseEuroNumber(cleanFallback);
  return { price, serviceFee, badges, isVatZero, nativeUnitPrice };
}

function matchEuroAmount(str) {
  const m =
    str.match(/(\d+(?:[.,]\d{1,2})?)\s*(?:€|eur\b)/i) ||
    str.match(/€\s*(\d+(?:[.,]\d{1,2})?)/);
  if (!m) return null;
  const val = Number(m[1].replace(',', '.'));
  return Number.isFinite(val) && val >= 0 ? val : null;
}

const THRESHOLD_AFTER_FREE_RE =
  /(?:^|[^a-zа-яёāčēģīķļņšūž])(?:no|virs|s[aā]kot(?:\s+no)?|pirkum[a-zāčēģīķļņšūž]*|pas[uū]t[a-zāčēģīķļņšūž]*)[^€0-9]{0,20}(?:(\d+(?:[.,]\d{1,2})?)\s*(?:€|eur\b)|€\s*(\d+(?:[.,]\d{1,2})?))/i;

const THRESHOLD_BEFORE_FREE_RE =
  /(?:^|[^a-zа-яёāčēģīķļņšūž])(?:virs|s[aā]kot(?:\s+no)?|pirkum[a-zāčēģīķļņšūž]*|pas[uū]t[a-zāčēģīķļņšūž]*)[^€0-9]{0,20}(?:(\d+(?:[.,]\d{1,2})?)\s*(?:€|eur\b)|€\s*(\d+(?:[.,]\d{1,2})?))/i;

export function parseShippingDetails(text) {
  if (!text) return { deliveryCost: null, freeShippingThreshold: null };
  const s = String(text).replace(/\u00a0/g, ' ');
  const freeMatch = s.match(/bezmaksas/i);
  if (freeMatch) {
    const beforeFree = s.slice(0, freeMatch.index);
    const afterFree = s.slice(freeMatch.index);

    let freeShippingThreshold = null;
    const afterThresh = afterFree.match(THRESHOLD_AFTER_FREE_RE);
    if (afterThresh) {
      const v = Number((afterThresh[1] || afterThresh[2]).replace(',', '.'));
      if (Number.isFinite(v) && v > 0) freeShippingThreshold = v;
    }
    if (freeShippingThreshold === null) {
      const beforeThresh = beforeFree.match(THRESHOLD_BEFORE_FREE_RE);
      if (beforeThresh) {
        const v = Number((beforeThresh[1] || beforeThresh[2]).replace(',', '.'));
        if (Number.isFinite(v) && v > 0) freeShippingThreshold = v;
      }
    }

    // Extract real shipping fee appearing BEFORE a conditional "bezmaksas ..." clause
    // e.g. "Piegāde: 3.50€, bezmaksas virs 50€" -> deliveryCost: 3.5, freeShippingThreshold: 50
    const feeBefore = matchEuroAmount(beforeFree);
    if (feeBefore != null && !/(?:virs|s[aā]kot|pirkum|pas[uū]t)/i.test(beforeFree)) {
      return { deliveryCost: feeBefore, freeShippingThreshold };
    }

    // Any "bezmaksas" paired with a €/EUR amount or conditional threshold wording is NOT unconditional 0€
    const hasEuroThreshold =
      /\d+(?:[.,]\d{1,2})?\s*(?:€|eur\b)/i.test(s) ||
      /€\s*\d/.test(s);
    const hasConditionalKeyword =
      /(?:^|[^a-zа-яёāčēģīķļņšūž])(?:no|virs|s[aā]kot|pirkum|pas[uū]t)/i.test(afterFree) &&
      /\d/.test(afterFree);
    if (freeShippingThreshold != null || hasEuroThreshold || hasConditionalKeyword) {
      if (freeShippingThreshold === null) {
        const fallbackThresh = matchEuroAmount(afterFree) ?? matchEuroAmount(beforeFree);
        if (fallbackThresh != null && fallbackThresh > 0) {
          freeShippingThreshold = fallbackThresh;
        }
      }
      return { deliveryCost: null, freeShippingThreshold };
    }
    return { deliveryCost: 0, freeShippingThreshold: null };
  }
  return { deliveryCost: matchEuroAmount(s), freeShippingThreshold: null };
}

export function extractShippingCost(text) {
  return parseShippingDetails(text).deliveryCost;
}

export function parseDaysRange(text) {
  if (!text) return { min: null, max: null };
  const s = String(text).replace(/\u00a0/g, ' ');
  const m = s.match(
    /(\d+)(?:\s*[-–—]\s*(\d+))?\s*(?:darb[a.]*(?:\s*d(?:ien[aāu]s?|\.)?)?|d\.?\s*d\.?|dien[aāu]s?|d(?=$|[^a-zа-яёāčēģīķļņšūž]))/i
  );
  if (m) {
    const a = Number(m[1]);
    const b = m[2] != null ? Number(m[2]) : a;
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b <= 365) {
      return { min: Math.min(a, b), max: Math.max(a, b) };
    }
  }
  const hasToday = /(?:^|[^a-zа-яёāčēģīķļņšūž])[sš]odien(?=$|[^a-zа-яёāčēģīķļņšūž])/i.test(s);
  const hasTomorrow = /(?:^|[^a-zа-яёāčēģīķļņšūž])r[iī]t(?=$|[^a-zа-яёāčēģīķļņšūž])/i.test(s);
  if (hasToday && hasTomorrow) return { min: 0, max: 1 };
  if (hasToday) return { min: 0, max: 0 };
  if (hasTomorrow) return { min: 1, max: 1 };
  return { min: null, max: null };
}

function formatDaysLabel(days) {
  if (!days || days.min == null || days.max == null) return null;
  if (days.min === 0 && days.max === 0) return '0d';
  return days.min === days.max ? `${days.min}d` : `${days.min}-${days.max}d`;
}

function parseDelivery(deliveryEl) {
  if (!deliveryEl) {
    return {
      deliveryCost: null,
      freeShippingThreshold: null,
      deliveryDaysMin: null,
      deliveryDaysMax: null,
      pickupAvailable: false,
      pickupFee: null,
      pickupDaysMin: null,
      pickupDaysMax: null,
      stockText: '',
      inStock: false,
      deliverySpeed: null,
      deliverySummary: '',
    };
  }

  let deliverySpeed = null;
  if (deliveryEl.querySelector('.delivery-fast')) deliverySpeed = 'fast';
  else if (deliveryEl.querySelector('.delivery-medium')) deliverySpeed = 'medium';

  let deliveryCost = null;
  let freeShippingThreshold = null;
  let deliveryDaysMin = null;
  let deliveryDaysMax = null;
  let pickupAvailable = false;
  let pickupFee = null;
  let pickupDaysMin = null;
  let pickupDaysMax = null;
  let stockText = '';
  let inStock = false;
  const parts = [];

  const truck = deliveryEl.querySelector('.fa-truck');
  if (truck) {
    const title = truck.getAttribute('title') || '';
    const siblingText = truck.nextSibling?.nodeType === 3 ? truck.nextSibling.textContent || '' : '';
    const primarySource = title || siblingText;
    const combinedSource = `${title} ${siblingText}`.trim();

    const ship = parseShippingDetails(primarySource);
    const shipCombined =
      ship.deliveryCost == null || ship.freeShippingThreshold == null
        ? parseShippingDetails(combinedSource)
        : ship;
    deliveryCost = ship.deliveryCost ?? shipCombined.deliveryCost;
    freeShippingThreshold = ship.freeShippingThreshold ?? shipCombined.freeShippingThreshold;

    const days = parseDaysRange(combinedSource);
    deliveryDaysMin = days.min;
    deliveryDaysMax = days.max;
    const daysLabel = formatDaysLabel(days);

    const lbl = [];
    if (daysLabel) lbl.push(daysLabel);
    if (deliveryCost != null) lbl.push(deliveryCost === 0 ? '0€' : `${deliveryCost.toFixed(2).replace(/\.00$/, '')}€`);
    if (lbl.length) parts.push(`🚚 ${lbl.join(' · ')}`);
    else if (title) parts.push(`🚚 ${title.replace(/^Piegāde:\s*/i, '')}`);
  }

  const shopIcon = deliveryEl.querySelector('.fa-shop');
  if (shopIcon) {
    pickupAvailable = true;
    const title = shopIcon.getAttribute('title') || '';
    const siblingText = shopIcon.nextSibling?.nodeType === 3 ? shopIcon.nextSibling.textContent || '' : '';
    const primaryShopSource = title || siblingText;
    const combinedShopSource = `${title} ${siblingText}`.trim();

    const pShip = parseShippingDetails(primaryShopSource);
    pickupFee = pShip.deliveryCost ?? parseShippingDetails(combinedShopSource).deliveryCost;

    const pDays = parseDaysRange(combinedShopSource);
    pickupDaysMin = pDays.min;
    pickupDaysMax = pDays.max;
    const pDaysLabel = formatDaysLabel(pDays);

    const pLbl = [];
    if (pDaysLabel) pLbl.push(pDaysLabel);
    if (pickupFee != null) pLbl.push(pickupFee === 0 ? '0€' : `${pickupFee.toFixed(2).replace(/\.00$/, '')}€`);
    if (pLbl.length) {
      parts.push(`🏪 ${pLbl.join(' · ')}`);
    } else if (title) {
      parts.push(`🏪 ${title.replace(/^Saņemšana veikalā:\s*/i, '')}`);
    }
  }

  const boxIcon = deliveryEl.querySelector('.fa-box');
  if (boxIcon) {
    const title = boxIcon.getAttribute('title') || '';
    const cleanStock = title.replace(/\s+/g, ' ').trim().replace(/^Noliktavā:\s*/i, '').trim();
    if (cleanStock) {
      stockText = cleanStock;
      inStock = !OUT_OF_STOCK_RE.test(cleanStock);
      parts.push(`📦 ${cleanStock}`);
    } else {
      inStock = true;
      stockText = 'Ir';
      parts.push('📦 Ir');
    }
  }

  return {
    deliveryCost,
    freeShippingThreshold,
    deliveryDaysMin,
    deliveryDaysMax,
    pickupAvailable,
    pickupFee,
    pickupDaysMin,
    pickupDaysMax,
    stockText,
    inStock,
    deliverySpeed,
    deliverySummary: parts.join('  '),
  };
}

function parseRating(shopEl) {
  if (!shopEl) return { rating: null, reviews: '' };
  const ratingEl = shopEl.querySelector('span[class*="rating-"]');
  if (!ratingEl) return { rating: null, reviews: '' };
  const cls = ratingEl.className || '';
  const m = cls.match(/rating-(\d+)/);
  let rating = null;
  if (m) {
    const code = m[1];
    rating = code.length === 2 ? Number(code) / 10 : Number(code);
  }
  const reviews = (ratingEl.textContent || '').trim();
  return { rating, reviews };
}

function extractHighResImage(imgEl, origin) {
  if (!imgEl) return { image: '', fullImage: '' };
  const rawSrc = (imgEl.getAttribute('src') || '').trim();
  if (!rawSrc || /no[_-]?image/i.test(rawSrc)) {
    return { image: '', fullImage: '' };
  }
  const image = absUrl(rawSrc, origin, true);
  let fullImage = image;
  if (image.includes('/item_image.jpg?')) {
    try {
      const u = new URL(image);
      const d = u.searchParams.get('d');
      const isHttps =
        /^https:/i.test(origin) ||
        (typeof window !== 'undefined' && window.location?.protocol === 'https:');
      if (d && /^https:\/\//i.test(d)) {
        fullImage = d;
      } else if (d && /^http:\/\//i.test(d)) {
        // On HTTPS pages, reject cleartext http:// merchant URLs so HoverZoom uses the HTTPS proxy thumbnail
        fullImage = isHttps ? null : d;
      }
    } catch {
      // ignore
    }
  }
  return { image, fullImage };
}

function decodeSlugQuery(slug) {
  let decoded = slug;
  try {
    decoded = decodeURIComponent(slug);
  } catch {
    // keep raw slug on malformed percent-encoding
  }
  // Decode literal "--" hyphens before converting single "-" word separators to spaces
  return decoded
    .replace(/--/g, '\u0000')
    .replace(/-/g, ' ')
    .replace(/\u0000/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export const salidziniAdapter = {
  id: 'salidzini',
  name: 'Salidzini.lv',
  supportsRatings: true,
  supportsPickup: true,
  pageSize: PAGE_SIZE,

  matchesHost(hostname) {
    return /(^|\.)salidzini\.lv$/i.test(hostname);
  },

  detectPageType(doc, urlObj) {
    const path = urlObj.pathname || '/';
    const hasSiteDom = Boolean(
      doc.querySelector('form#search_form, input#q, main > article, main > .search-stats')
    );
    if (!hasSiteDom) return 'other';

    // Always exclude /veikals/ shop profile pages even if they render article elements
    if (/^\/veikals(?:\/|$)/i.test(path)) {
      return 'other';
    }

    const hasResultsDom = Boolean(
      doc.querySelector('main > article') || doc.querySelector('main > .search-stats')
    );

    if ((path === '/' || path === '') && !urlObj.searchParams.get('q') && !hasResultsDom) {
      return 'home';
    }

    // Only exclude slash-delimited non-search routes (never hyphenated search slugs like /kontakti-rozete)
    // or non-search .php routes (except /cena.php) when search results DOM is absent
    const isNonSearchRoute =
      /^\/(?:veikals|veikali|katalogs|akcijas|jaunumi|palidziba|kontakti|par-mums|noteikumi|privatums|reklama)(?:\/|$)/i.test(
        path
      ) ||
      (/\.php$/i.test(path) && !/^\/cena\.php$/i.test(path));

    if (isNonSearchRoute && !hasResultsDom) {
      return 'other';
    }

    // Require actual search-results DOM or /cena(.php) path — never hijack arbitrary subpages
    if (hasResultsDom || /^\/cena(?:\.php)?(?:\/|$)/i.test(path)) {
      return 'results';
    }
    return 'other';
  },

  getCurrentQuery(doc, urlObj) {
    const input = doc.querySelector('input#q');
    if (input && input.value && input.value.trim()) return input.value.trim();
    const qParam = urlObj.searchParams.get('q');
    if (qParam) return qParam.trim();
    const path = (urlObj.pathname || '/').replace(/^\/+|\/+$/g, '');
    if (path && !/^cena(?:\.php)?$/i.test(path)) {
      return decodeSlugQuery(path);
    }
    return '';
  },

  getCurrentPageNumber(doc, urlObj) {
    const offset = Number(urlObj.searchParams.get('offset') || '0');
    if (Number.isFinite(offset) && offset > 0) {
      return Math.floor(offset / PAGE_SIZE) + 1;
    }
    return 1;
  },

  getServerMinPrice(urlObj) {
    const raw = (urlObj.searchParams.get('cn') || '').trim().replace(',', '.');
    if (!raw) return null;
    const cn = Number(raw);
    return Number.isFinite(cn) && cn > 0 ? cn : null;
  },

  buildSearchUrl(query, hashPayload = '', serverMinPrice = null) {
    const cleanQuery = String(query ?? '').trim();
    if (!cleanQuery) return '/';
    let url = `/cena?q=${encodeURIComponent(cleanQuery)}`;
    const floor = validMinPrice(serverMinPrice);
    if (floor != null) {
      url += `&cn=${encodeURIComponent(floor)}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  buildServerMinPriceUrl(minPrice, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    u.searchParams.delete('offset');
    stripCfChallengeParams(u);
    const floor = validMinPrice(minPrice);
    if (floor != null) {
      u.searchParams.set('cn', String(floor));
    } else {
      u.searchParams.delete('cn');
    }
    return u.toString();
  },

  buildPageUrl(pageNumber, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    stripCfChallengeParams(u);
    if (pageNumber <= 1) {
      u.searchParams.delete('offset');
    } else {
      u.searchParams.set('offset', String((pageNumber - 1) * PAGE_SIZE));
    }
    return u.toString();
  },

  buildVariantSearchUrl(variantQuery, origin = 'https://www.salidzini.lv', serverMinPrice = null) {
    const cleanQuery = String(variantQuery ?? '').trim();
    if (!cleanQuery) return `${origin}/`;
    let url = `${origin}/cena?q=${encodeURIComponent(cleanQuery)}`;
    const floor = validMinPrice(serverMinPrice);
    if (floor != null) {
      url += `&cn=${encodeURIComponent(floor)}`;
    }
    return url;
  },

  buildCrossSiteUrl(query, hashPayload = '', serverMinPrice = null) {
    const cleanQuery = String(query ?? '').trim();
    if (!cleanQuery) return 'https://www.kurpirkt.lv/';
    let url = `https://www.kurpirkt.lv/cena.php?q=${encodeURIComponent(cleanQuery)}`;
    const floor = validMinPrice(serverMinPrice);
    if (floor != null) {
      url += `&p1=${encodeURIComponent(floor)}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  parseDocument(doc, sourceUrl = window.location.href) {
    const urlObj = new URL(sourceUrl);
    const origin = urlObj.origin;
    const currentPageNum = this.getCurrentPageNumber(doc, urlObj);
    const queryWords = new Set(
      this.getCurrentQuery(doc, urlObj)
        .toLowerCase()
        .split(/[^a-zа-яёāčēģīķļņšūž0-9]+/i)
        .filter(Boolean)
    );
    const articles = doc.querySelectorAll('main > article');
    const items = [];

    articles.forEach((article) => {
      const shopLink = article.querySelector('a.shop');
      const productLink = article.querySelector('a.product');
      if (!productLink) return;

      const href = productLink.getAttribute('href') || '';
      const titleEl = productLink.querySelector('h2');
      const title = (titleEl?.textContent || '').replace(/\s+/g, ' ').trim();
      if (!title) return;

      let isSponsored = /^\/re[a-z0-9]/i.test(href);
      if (!isSponsored) {
        const directDivs = productLink.querySelectorAll(':scope > div');
        for (const d of directDivs) {
          if ((d.textContent || '').trim().toLowerCase() === 'reklama') {
            isSponsored = true;
            break;
          }
        }
      }

      const shopNameEl = shopLink?.querySelector('strong');
      const shop = (shopNameEl?.textContent || '').trim() || 'Nezināms';
      const shopUrl = absUrl(shopLink?.getAttribute('href') || '', origin, false);
      const { rating, reviews } = parseRating(shopLink);

      let category = '';
      for (const child of productLink.children) {
        if (child.tagName === 'SPAN') {
          category = (child.textContent || '').replace(/\s+/g, ' ').trim();
          break;
        }
      }

      const dataEl = productLink.querySelector('data');
      const { price, serviceFee, badges, isVatZero, nativeUnitPrice } = parsePriceElement(dataEl);
      const imgEl = productLink.querySelector('img.main');
      const { image, fullImage } = extractHighResImage(imgEl, origin);
      const delivery = parseDelivery(productLink.querySelector('div.delivery'));

      const isRecommended = productLink.classList.contains('recommended');
      const hasUsedBadge = Array.from(titleEl?.querySelectorAll('b, span') || []).some((el) => {
        const txt = (el.textContent || '').trim();
        if (!USED_BADGE_RE.test(txt)) return false;
        if (el.tagName === 'B' && queryWords.has(txt.toLowerCase())) return false;
        return true;
      });
      const isUsed = hasUsedBadge || USED_TITLE_RE.test(title);
      if (isUsed && !badges.some((b) => b.label === 'Lietots')) {
        badges.push({ label: 'Lietots', title: 'Lietota prece (б/у)', tone: 'danger' });
      }

      // Unique stable ID: separate ad namespace + hashed fallback (no cross-page idx collision!)
      const itemIdMatch = href.match(/[?&](?:itemid|id)=([^&]+)/i);
      const id = itemIdMatch
        ? `${isSponsored ? 's_ad_' : 's_'}${itemIdMatch[1]}`
        : `s_${stableHash(`${shop}|${href}|${title}|${price}`)}`;

      items.push({
        id,
        source: 'salidzini',
        title,
        url: absUrl(href, origin, false),
        shop,
        shopUrl,
        canonicalShop: canonicalShop(shop, shopUrl),
        rating,
        reviews,
        price,
        serviceFee,
        isVatZero,
        nativeUnitPrice,
        badges,
        category,
        image,
        fullImage,
        isSponsored,
        isRecommended,
        isUsed,
        skus: extractSkus(title),
        ...delivery,
      });
    });

    let totalItems = items.length;
    let totalPages = currentPageNum;

    const statsEl = doc.querySelector('main > .search-stats');
    if (statsEl) {
      const text = statsEl.textContent || '';
      const precesMatch = text.match(/(\d+(?:\s+\d+)*)\s+prece/i);
      if (precesMatch) {
        const parsedTotal = Number(precesMatch[1].replace(/\s+/g, ''));
        if (Number.isFinite(parsedTotal) && parsedTotal >= 0) {
          totalItems = parsedTotal;
        }
      }
    }

    const pagingEl = doc.querySelector('main > div.paging');
    if (pagingEl) {
      const pagingText = pagingEl.textContent || '';
      const pagesMatch = pagingText.match(/\((\d+)\s*lapa/i);
      if (pagesMatch) {
        totalPages = Math.max(currentPageNum, Number(pagesMatch[1]));
      } else {
        let maxOffset = 0;
        pagingEl.querySelectorAll('a.page[href*="offset="]').forEach((a) => {
          const m = (a.getAttribute('href') || '').match(/offset=(\d+)/);
          if (m) maxOffset = Math.max(maxOffset, Number(m[1]));
        });
        if (maxOffset > 0) totalPages = Math.max(currentPageNum, Math.floor(maxOffset / PAGE_SIZE) + 1);
      }
      const noMatch = pagingText.match(/no\s+(\d+(?:\s+\d+)*)/i);
      if (noMatch) {
        const parsedTotal = Number(noMatch[1].replace(/\s+/g, ''));
        if (Number.isFinite(parsedTotal) && parsedTotal >= 0) {
          totalItems = parsedTotal;
        }
      }
    }

    const relatedSearches = [];
    doc.querySelectorAll('main > div.related-search > a').forEach((a) => {
      const label = (a.textContent || '').trim();
      const href = absUrl(a.getAttribute('href') || '', origin, false);
      if (label && href) relatedSearches.push({ label, href });
    });

    const nativeToggles = [];
    if (statsEl) {
      statsEl.querySelectorAll('a[href*="acc="], a[href*="su="]').forEach((a) => {
        const label = (a.textContent || '').trim();
        const href = absUrl(a.getAttribute('href') || '', origin, false);
        if (label && href) nativeToggles.push({ label, href });
      });
    }

    return {
      items,
      totalItems,
      totalPages,
      relatedSearches: relatedSearches.slice(0, 12),
      nativeToggles,
    };
  },
};
