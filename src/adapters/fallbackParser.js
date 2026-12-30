// 4-Level Fail-Open Fallback Parser & Parsing Canary
// Level 1: Primary site adapter (salidzini.js / kurpirkt.js)
// Level 2: JSON-LD (<script type="application/ld+json">)
// Level 3: Schema.org Microdata ([itemscope][itemtype*="Product"|"Offer"])
// Level 4: Structural Price-Card Heuristics (repeated sibling blocks >= 3)
// Fail-Open Canary: if all 4 levels return 0 items while expectedOffersSignal is true,
// returns { parserTier: 'canary_fail_open', canaryTriggered: true } so main.js leaves original site usable!

import { extractSkus } from '../core/tokenizer.js';
import { parseEuroNumber, USED_TITLE_RE } from './salidzini.js';

const EMPTY_RESULTS_RE =
  /(?:netika\s+atrasta\s+neviena\s+prece|nekas\s+netika\s+atrasts|nav\s+atrasta|neviena\s+prece\s+netika\s+atrasta|0\s+preces\s+atrastas|no\s+results\s+found)/i;

const EURO_PRICE_GLOBAL_RE = /(?:\d[\d\s.,]*\s*(?:€|eur\b)|€\s*\d[\d\s.,]*)/gi;
const UNIT_PRICE_RE = /\(?\s*\d[\d\s.,]*\s*(?:€|eur\b)\s*\/\s*[a-zāčēģīķļņšūž0-9²³.]+\s*\)?/gi;
const SKIP_CONTAINER_TAGS = new Set([
  'HEADER',
  'NAV',
  'FOOTER',
  'ASIDE',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'FORM',
  'HEAD',
]);

function stableHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function absUrl(href, origin, allowDataImage = false) {
  const s = String(href || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (allowDataImage && /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);/i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/') && !s.startsWith('/\\')) return `${origin}${s}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return '';
  return `${origin}/${s}`;
}

function extractBodyVisibleText(doc) {
  try {
    if (!doc?.body) return '';
    const clone = doc.body.cloneNode(true);
    clone.querySelectorAll('script, style, noscript, svg').forEach((el) => el.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
  } catch {
    return (doc?.body?.textContent || '').replace(/\s+/g, ' ').trim();
  }
}

function isValidBatch(items, minCount = 1, minPriceRatio = 0.5, minTitleRatio = 0.8) {
  if (!Array.isArray(items) || items.length < minCount) return false;
  let validPrices = 0;
  let validTitles = 0;
  for (const it of items) {
    if (it && it.price != null && Number.isFinite(Number(it.price)) && Number(it.price) > 0) {
      validPrices++;
    }
    if (it && typeof it.title === 'string' && it.title.trim().length >= 2) {
      validTitles++;
    }
  }
  return validPrices / items.length >= minPriceRatio && validTitles / items.length >= minTitleRatio;
}

function buildFallbackItem(adapterId, origin, raw) {
  const title = String(raw.title || '').replace(/\s+/g, ' ').trim();
  if (!title) return null;

  const price =
    typeof raw.price === 'number' && Number.isFinite(raw.price) && raw.price >= 0
      ? raw.price
      : parseEuroNumber(raw.price);
  const url = absUrl(raw.url || '', origin, false);
  const shop = String(raw.shop || '').replace(/\s+/g, ' ').trim() || 'Nezināms';
  const shopUrl = absUrl(raw.shopUrl || '', origin, false);
  const image = absUrl(raw.image || '', origin, true);
  const category = String(raw.category || '').replace(/\s+/g, ' ').trim();
  const isUsed = USED_TITLE_RE.test(title);
  const badges = isUsed
    ? [{ label: 'Lietots', title: 'Lietota prece (б/у)', tone: 'danger' }]
    : [];
  const prefix = adapterId ? adapterId[0] : 'f';
  const id = `fb_${prefix}_${stableHash(`${shop}|${url}|${title}|${price}`)}`;

  return {
    id,
    source: adapterId || 'salidzini',
    title,
    url,
    shop,
    shopUrl,
    rating: null,
    reviews: '',
    price,
    serviceFee: null,
    badges,
    category,
    image,
    fullImage: image,
    isSponsored: false,
    isRecommended: false,
    isUsed,
    skus: extractSkus(title),
    deliveryCost: null,
    stockText: raw.inStock ? 'Ir' : '',
    inStock: Boolean(raw.inStock),
    deliverySpeed: null,
    deliverySummary: '',
  };
}

export function expectedOffersSignal(doc, urlObj, adapter = null) {
  if (!doc || !urlObj) return false;
  try {
    let query = '';
    if (adapter && typeof adapter.getCurrentQuery === 'function') {
      query = String(adapter.getCurrentQuery(doc, urlObj) || '').trim();
    }
    if (!query) {
      query = String(urlObj.searchParams?.get('q') || '').trim();
    }
    if (!query) {
      const path = String(urlObj.pathname || '/').replace(/^\/+|\/+$/g, '');
      if (path && !/^(?:cena(?:\.php)?|index\.php)$/i.test(path)) {
        query = path;
      }
    }
    if (!query) return false;

    const visibleText = extractBodyVisibleText(doc);
    if (!visibleText) return false;
    if (EMPTY_RESULTS_RE.test(visibleText)) return false;

    const matches = visibleText.match(EURO_PRICE_GLOBAL_RE);
    return Boolean(matches && matches.length >= 5);
  } catch {
    return false;
  }
}

// ==================== TIER 2: JSON-LD ====================

function hasSchemaType(node, targetType) {
  const t = node?.['@type'];
  if (!t) return false;
  if (Array.isArray(t)) {
    return t.some((x) => String(x || '').toLowerCase().includes(targetType));
  }
  return String(t).toLowerCase().includes(targetType);
}

function extractImageFromLd(img) {
  if (!img) return '';
  if (typeof img === 'string') return img;
  if (Array.isArray(img)) return extractImageFromLd(img[0]);
  if (typeof img === 'object') return String(img.url || img.contentUrl || '');
  return '';
}

function extractPriceFromLd(offer) {
  if (!offer || typeof offer !== 'object') return null;
  const candidates = [offer.price, offer.lowPrice, offer.priceSpecification?.price];
  for (const cand of candidates) {
    if (typeof cand === 'number' && Number.isFinite(cand) && cand > 0) return cand;
    if (typeof cand === 'string' && cand.trim()) {
      const parsed = parseEuroNumber(cand);
      if (parsed != null && parsed > 0) return parsed;
    }
  }
  return null;
}

function parseJsonLd(doc, adapterId, origin) {
  const scripts = doc.querySelectorAll('script[type="application/ld+json"]');
  if (!scripts.length) return [];

  const items = [];
  const seenIds = new Set();
  const visited = new WeakSet();

  const pushItem = (raw) => {
    const it = buildFallbackItem(adapterId, origin, raw);
    if (!it || seenIds.has(it.id)) return;
    seenIds.add(it.id);
    items.push(it);
  };

  const walk = (node, depth, parentProduct) => {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const entry of node) walk(entry, depth + 1, parentProduct);
      return;
    }

    if (Array.isArray(node['@graph'])) {
      walk(node['@graph'], depth + 1, parentProduct);
    }

    if (hasSchemaType(node, 'itemlist') && node.itemListElement) {
      walk(node.itemListElement, depth + 1, parentProduct);
      return;
    }

    if (hasSchemaType(node, 'listitem') && node.item) {
      walk(node.item, depth + 1, parentProduct);
      return;
    }

    if (hasSchemaType(node, 'product')) {
      const offers = node.offers;
      if (offers) {
        const offerList = Array.isArray(offers) ? offers : [offers];
        let addedFromOffers = false;
        for (const off of offerList) {
          if (!off || typeof off !== 'object') continue;
          if (Array.isArray(off.offers)) {
            walk(off.offers, depth + 1, node);
            addedFromOffers = true;
            continue;
          }
          const price = extractPriceFromLd(off);
          if (price != null) {
            const seller = off.seller || off.offeredBy;
            pushItem({
              title: node.name || off.name || '',
              price,
              url: off.url || node.url || '',
              shop: typeof seller === 'string' ? seller : seller?.name || node.brand?.name || '',
              shopUrl: typeof seller === 'object' ? seller?.url || '' : '',
              image: extractImageFromLd(off.image || node.image),
              category: typeof node.category === 'string' ? node.category : '',
              inStock: /instock/i.test(String(off.availability || '')),
            });
            addedFromOffers = true;
          }
        }
        if (addedFromOffers) return;
      }
      const directPrice = extractPriceFromLd(node);
      if (directPrice != null && node.name) {
        pushItem({
          title: node.name,
          price: directPrice,
          url: node.url || '',
          shop: node.brand?.name || '',
          image: extractImageFromLd(node.image),
          category: typeof node.category === 'string' ? node.category : '',
          inStock: false,
        });
      }
      return;
    }

    if (hasSchemaType(node, 'offer')) {
      if (Array.isArray(node.offers)) {
        walk(node.offers, depth + 1, parentProduct);
        return;
      }
      const price = extractPriceFromLd(node);
      const offered = node.itemOffered && typeof node.itemOffered === 'object' ? node.itemOffered : null;
      const title = node.name || offered?.name || parentProduct?.name || '';
      if (price != null && title) {
        const seller = node.seller || node.offeredBy;
        pushItem({
          title,
          price,
          url: node.url || offered?.url || parentProduct?.url || '',
          shop: typeof seller === 'string' ? seller : seller?.name || offered?.brand?.name || '',
          shopUrl: typeof seller === 'object' ? seller?.url || '' : '',
          image: extractImageFromLd(node.image || offered?.image || parentProduct?.image),
          category: typeof (offered?.category || parentProduct?.category) === 'string'
            ? (offered?.category || parentProduct?.category)
            : '',
          inStock: /instock/i.test(String(node.availability || '')),
        });
      }
    }
  };

  for (const script of scripts) {
    const rawText = (script.textContent || '').trim();
    if (!rawText) continue;
    try {
      const parsed = JSON.parse(rawText);
      walk(parsed, 0, null);
    } catch {
      // skip invalid JSON-LD block
    }
  }

  return items;
}

// ==================== TIER 3: SCHEMA.ORG MICRODATA ====================

function readPropValue(el) {
  if (!el) return '';
  const tag = el.tagName;
  if (tag === 'META') return (el.getAttribute('content') || '').trim();
  if (tag === 'LINK' || tag === 'A') {
    return (el.getAttribute('href') || el.getAttribute('content') || el.textContent || '').trim();
  }
  if (tag === 'IMG') {
    return (el.getAttribute('data-src') || el.getAttribute('src') || '').trim();
  }
  return (el.getAttribute('content') || el.textContent || '').replace(/\s+/g, ' ').trim();
}

function parseMicrodataNode(node, fallbackProduct, adapterId, origin) {
  const priceEl = node.querySelector('[itemprop="price"]');
  const priceRaw = priceEl ? (priceEl.getAttribute('content') || priceEl.textContent || '') : '';
  const price = parseEuroNumber(priceRaw);
  if (price == null || price <= 0) return null;

  const nameEl =
    node.querySelector('[itemprop="name"]') ||
    node.querySelector('h1, h2, h3') ||
    node.querySelector('a[href]');
  const title =
    (nameEl ? (nameEl.getAttribute('content') || nameEl.textContent || '').replace(/\s+/g, ' ').trim() : '') ||
    fallbackProduct?.title ||
    '';
  if (!title) return null;

  const sellerEl =
    node.querySelector('[itemprop="seller"] [itemprop="name"]') ||
    node.querySelector('[itemprop="seller"]');
  const shop =
    (sellerEl ? (sellerEl.getAttribute('content') || sellerEl.textContent || '').replace(/\s+/g, ' ').trim() : '') ||
    fallbackProduct?.shop ||
    'Nezināms';

  const sellerAnchor = sellerEl?.closest?.('a[href]') || sellerEl?.querySelector?.('a[href]');
  const shopUrl = sellerAnchor?.getAttribute('href') || '';

  const urlEl = node.querySelector('a[itemprop="url"], [itemprop="url"], a[href]');
  const url = readPropValue(urlEl) || fallbackProduct?.url || '';

  const imgEl = node.querySelector('img[itemprop="image"], img');
  const image = readPropValue(imgEl) || fallbackProduct?.image || '';

  const availEl = node.querySelector('[itemprop="availability"]');
  const availStr = readPropValue(availEl);
  const inStock = /instock/i.test(availStr);

  return buildFallbackItem(adapterId, origin, {
    title,
    price,
    url,
    shop,
    shopUrl,
    image,
    inStock,
  });
}

function parseMicrodata(doc, adapterId, origin) {
  const nodes = doc.querySelectorAll('[itemscope][itemtype*="Product"], [itemscope][itemtype*="Offer"]');
  if (!nodes.length) return [];

  const items = [];
  const seenIds = new Set();
  const processedOffers = new WeakSet();

  for (const node of nodes) {
    if (processedOffers.has(node)) continue;
    const itemType = (node.getAttribute('itemtype') || '').toLowerCase();
    const isProduct = itemType.includes('product');

    if (isProduct) {
      const nestedOffers = node.querySelectorAll('[itemscope][itemtype*="Offer"]');
      const prodTitleEl = node.querySelector('[itemprop="name"], h1, h2, h3');
      const prodTitle = (prodTitleEl?.getAttribute?.('content') || prodTitleEl?.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      const prodUrl = readPropValue(node.querySelector('a[itemprop="url"], a[href]'));
      const prodImg = readPropValue(node.querySelector('img[itemprop="image"], img'));
      const fallbackProd = { title: prodTitle, url: prodUrl, image: prodImg, shop: '' };

      if (nestedOffers.length > 0) {
        for (const offerEl of nestedOffers) {
          processedOffers.add(offerEl);
          const it = parseMicrodataNode(offerEl, fallbackProd, adapterId, origin);
          if (it && !seenIds.has(it.id)) {
            seenIds.add(it.id);
            items.push(it);
          }
        }
        continue;
      }
    }

    const it = parseMicrodataNode(node, null, adapterId, origin);
    if (it && !seenIds.has(it.id)) {
      seenIds.add(it.id);
      items.push(it);
    }
  }

  return items;
}

// ==================== TIER 4: STRUCTURAL PRICE-CARD HEURISTICS ====================

function extractCardPrice(card) {
  // Prefer dedicated price-like elements first so delivery fees don't shadow product price
  const priceCandidates = card.querySelectorAll(
    'data, [class*="price"], [class*="cena"], strong, b, span, div'
  );
  for (const el of priceCandidates) {
    if (el.children.length > 3) continue;
    const raw = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 64) continue;
    if (/pieg[aā]d|delivery|apkalpo/i.test(raw)) continue;
    const cleaned = raw.replace(UNIT_PRICE_RE, ' ').trim();
    if (!/(?:€|eur\b)/i.test(cleaned)) continue;
    const val = parseEuroNumber(cleaned);
    if (val != null && val > 0) return val;
  }

  const fallbackText = (card.textContent || '')
    .replace(/\s+/g, ' ')
    .replace(UNIT_PRICE_RE, ' ')
    .trim();
  const euroMatch = fallbackText.match(/(?:\d[\d\s.,]*\s*(?:€|eur\b)|€\s*\d[\d\s.,]*)/i);
  if (!euroMatch) return null;
  const val = parseEuroNumber(euroMatch[0]);
  return val != null && val > 0 ? val : null;
}

function extractHeuristicCard(card, adapterId, origin) {
  const fullText = (card.textContent || '').replace(/\s+/g, ' ').trim();
  if (fullText.length < 15 || fullText.length > 1500) return null;

  const price = extractCardPrice(card);
  if (price == null) return null;

  const links = card.querySelectorAll('a[href]');
  let bestLink = null;
  let bestTitle = '';

  for (const a of links) {
    const href = (a.getAttribute('href') || '').trim();
    if (!href || href === '#' || /^javascript:/i.test(href)) continue;
    // Prefer heading inside link if present
    const heading = a.querySelector('h1, h2, h3, h4');
    const txt = (heading?.textContent || a.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt.length < 10 || txt.length > 260) continue;
    if (/^\d[\d\s.,]*(?:€|eur)?$/i.test(txt)) continue;
    if (txt.length > bestTitle.length) {
      bestTitle = txt;
      bestLink = a;
    }
  }

  if (!bestLink || !bestTitle) return null;

  // Attempt to pick a shop name from secondary short link / strong / domain pattern
  let shop = 'Nezināms';
  let shopUrl = '';
  for (const a of links) {
    if (a === bestLink) continue;
    const href = (a.getAttribute('href') || '').trim();
    const txt = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt.length >= 2 && txt.length <= 50 && (/veikal|shop|store/i.test(href) || /\.[a-z]{2,4}$/i.test(txt))) {
      shop = txt;
      shopUrl = href;
      break;
    }
  }
  if (shop === 'Nezināms') {
    const domainMatch = fullText.match(/\b([a-z0-9][a-z0-9-]{1,30}\.(?:lv|eu|com|ee|lt))\b/i);
    if (domainMatch) shop = domainMatch[1];
  }

  const imgEl = card.querySelector('img');
  const image = imgEl ? (imgEl.getAttribute('data-src') || imgEl.getAttribute('src') || '') : '';

  return buildFallbackItem(adapterId, origin, {
    title: bestTitle,
    price,
    url: bestLink.getAttribute('href') || '',
    shop,
    shopUrl,
    image,
    inStock: false,
  });
}

function parseStructuralHeuristics(doc, adapterId, origin) {
  const root = doc.querySelector('main, [role="main"]') || doc.body;
  if (!root) return [];

  let bestGroupItems = [];
  const queue = [root];
  let visitedCount = 0;

  while (queue.length > 0 && visitedCount < 400) {
    const parent = queue.shift();
    if (!parent || SKIP_CONTAINER_TAGS.has(parent.tagName)) continue;
    visitedCount++;

    const children = parent.children;
    if (!children || children.length === 0) continue;

    // Group direct children by tagName (and primary class when present)
    const groupsByTag = new Map();
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      if (SKIP_CONTAINER_TAGS.has(ch.tagName)) continue;
      const key = ch.tagName;
      let list = groupsByTag.get(key);
      if (!list) {
        list = [];
        groupsByTag.set(key, list);
      }
      list.push(ch);
      if (ch.children && ch.children.length > 0) {
        queue.push(ch);
      }
    }

    for (const siblings of groupsByTag.values()) {
      if (siblings.length < 3) continue;
      const extracted = [];
      const seenIds = new Set();
      for (const card of siblings) {
        const it = extractHeuristicCard(card, adapterId, origin);
        if (it && !seenIds.has(it.id)) {
          seenIds.add(it.id);
          extracted.push(it);
        }
      }
      if (extracted.length >= 3 && extracted.length > bestGroupItems.length) {
        bestGroupItems = extracted;
      }
    }
  }

  return bestGroupItems;
}

// ==================== PUBLIC ORCHESTRATOR ====================

export function parseWithFallback(adapter, doc, urlHref) {
  const href = urlHref || (typeof window !== 'undefined' ? window.location.href : 'https://www.salidzini.lv/');
  const urlObj = new URL(href);
  const origin = urlObj.origin;
  const adapterId = adapter?.id || 'salidzini';

  // Level 1: Primary site adapter
  const primary = adapter.parseDocument(doc, href);
  if (isValidBatch(primary?.items, 1, 0.5, 0.8)) {
    return {
      ...primary,
      parserTier: 'primary',
      canaryTriggered: false,
    };
  }

  const expectsOffers = expectedOffersSignal(doc, urlObj, adapter);
  if (!expectsOffers) {
    return {
      ...primary,
      parserTier: 'primary',
      canaryTriggered: false,
    };
  }

  // Primary returned 0 valid items while expectedOffersSignal === true -> run Tiers 2, 3, 4
  const primaryEmpty = !primary?.items || primary.items.length === 0;

  if (primaryEmpty || !isValidBatch(primary.items, 1, 0.5, 0.8)) {
    // Level 2: JSON-LD
    const jsonLdItems = parseJsonLd(doc, adapterId, origin);
    if (isValidBatch(jsonLdItems, 1, 0.5, 0.8)) {
      return {
        ...primary,
        items: jsonLdItems,
        totalItems: Math.max(Number(primary?.totalItems) || 0, jsonLdItems.length),
        totalPages: Math.max(Number(primary?.totalPages) || 1, 1),
        parserTier: 'jsonld',
        canaryTriggered: false,
      };
    }

    // Level 3: Schema.org Microdata
    const microdataItems = parseMicrodata(doc, adapterId, origin);
    if (isValidBatch(microdataItems, 1, 0.5, 0.8)) {
      return {
        ...primary,
        items: microdataItems,
        totalItems: Math.max(Number(primary?.totalItems) || 0, microdataItems.length),
        totalPages: Math.max(Number(primary?.totalPages) || 1, 1),
        parserTier: 'microdata',
        canaryTriggered: false,
      };
    }

    // Level 4: Structural Price-Card Heuristics
    const heuristicItems = parseStructuralHeuristics(doc, adapterId, origin);
    if (isValidBatch(heuristicItems, 3, 0.7, 0.8)) {
      return {
        ...primary,
        items: heuristicItems,
        totalItems: Math.max(Number(primary?.totalItems) || 0, heuristicItems.length),
        totalPages: Math.max(Number(primary?.totalPages) || 1, 1),
        parserTier: 'heuristic',
        canaryTriggered: false,
      };
    }
  }

  // All 4 tiers failed while expectedOffersSignal === true -> Fail-Open Canary!
  return {
    ...primary,
    parserTier: 'canary_fail_open',
    canaryTriggered: true,
  };
}
