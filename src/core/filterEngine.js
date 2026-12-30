// Filtering, relevance scoring, deduplication, shop limits, and price histogram calculation

import {
  ACCESSORY_BRANDS,
  ACCESSORY_CATEGORY_LEAVES,
  ACCESSORY_STOPWORDS,
} from './constants.js';
import { evaluateQuery, parseQuery } from './queryParser.js';
import { buildSearchIndex, stripDiacritics } from './tokenizer.js';

function compilePatterns(list) {
  return (list || [])
    .map((raw) => stripDiacritics(String(raw || '').trim()))
    .filter(Boolean)
    .map((p) => {
      if (p.endsWith('*') && p.length > 2) {
        return { kind: 'prefix', value: p.slice(0, -1) };
      }
      if (p.includes(' ') || p.includes('-')) {
        return { kind: 'phrase', value: p.replace(/-/g, ' ').replace(/\s+/g, ' ').trim(), raw: p };
      }
      return { kind: 'token', value: p };
    });
}

const DEFAULT_STOPWORD_PATTERNS = compilePatterns(ACCESSORY_STOPWORDS);
const DEFAULT_BRAND_PATTERNS = compilePatterns(ACCESSORY_BRANDS);
const CATEGORY_LEAF_PATTERNS = compilePatterns(ACCESSORY_CATEGORY_LEAVES);

function matchPatternsInIndex(patterns, tokens, phraseText, qNorm) {
  const padded = ` ${phraseText} `;
  for (const pat of patterns) {
    // Never block if user explicitly searched for this term/brand
    if (qNorm && (qNorm.includes(pat.value) || (pat.raw && qNorm.includes(pat.raw)))) continue;
    if (pat.kind === 'phrase') {
      if (padded.includes(` ${pat.value} `) || (pat.raw && padded.includes(` ${pat.raw} `))) {
        return true;
      }
    } else if (pat.kind === 'prefix') {
      for (const t of tokens) {
        if (t.startsWith(pat.value)) return true;
      }
    } else {
      if (tokens.has(pat.value)) return true;
    }
  }
  return false;
}

/**
 * Extract only the most specific (leaf) segment of a category breadcrumb:
 * - Salidzini.lv uses reversed breadcrumbs with `«`: "Vāciņi « Aksesuāri « Telefoni" -> leaf is FIRST ("Vāciņi")
 * - KurPirkt.lv uses forward breadcrumbs with `>`: "Telefoni un aksesuāri > Viedtālruņi > Apple" -> leaf is LAST ("Apple")
 */
function getCategoryLeaf(category) {
  if (!category) return '';
  if (category.includes('«')) {
    return category.split('«')[0].trim();
  }
  if (category.includes('>')) {
    const parts = category.split('>').map((s) => s.trim()).filter(Boolean);
    return parts[parts.length - 1] || '';
  }
  return category.trim();
}

/**
 * Check if title uses an explicit compatibility preposition right before a search keyword:
 * e.g. "Case for iPhone 18", "Magmat do iPhone 18", "rám na iPhone 18", "stikls priekš iPhone 18".
 */
function hasCompatibilityPreposition(phraseText, queryContext) {
  const qWords = stripDiacritics(queryContext || '')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w));
  if (qWords.length === 0) return false;

  const escaped = qWords
    .slice(0, 4)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const re = new RegExp(`\\b(?:for|prieks|do|na|fur|для|skirtas)\\s+(?:apple\\s+|samsung\\s+|xiaomi\\s+)?(?:${escaped})\\b`);
  return re.test(phraseText);
}

export function indexItem(item) {
  if (!item._index) {
    // Index ONLY the product title (not category breadcrumbs, which on kurpirkt.lv list
    // unrelated sibling types like "DDR2, DDR3, DDR4, DDR5" on a DDR4 stick!).
    item._index = buildSearchIndex(item.title || '');
  }
  return item;
}

export function getEffectivePrice(item, includeDelivery) {
  if (item.price == null || !Number.isFinite(item.price)) return null;
  if (includeDelivery && item.deliveryCost != null && Number.isFinite(item.deliveryCost)) {
    return Math.round((item.price + item.deliveryCost) * 100) / 100;
  }
  return item.price;
}

export function isLikelyAccessory(item, queryContext = '', options = null) {
  const idx = indexItem(item)._index;
  const qNorm = stripDiacritics(queryContext).replace(/-/g, ' ');
  const titlePhrase = idx.phraseText.replace(/-/g, ' ').replace(/\s+/g, ' ').trim();

  const stopPatterns = options?._stopPatterns || DEFAULT_STOPWORD_PATTERNS;
  const brandPatterns = options?._brandPatterns || DEFAULT_BRAND_PATTERNS;
  const checkPrepositions = options?.accessoryCheckPrepositions !== false;
  const checkCategory = options?.accessoryCheckCategory !== false;

  // 1. Multilingual stop-words & prefixes (customizable)
  if (matchPatternsInIndex(stopPatterns, idx.tokens, titlePhrase, qNorm)) {
    return true;
  }

  // 2. Pure accessory-only brands (customizable)
  if (matchPatternsInIndex(brandPatterns, idx.tokens, titlePhrase, qNorm)) {
    return true;
  }

  // 3. Explicit compatibility prepositions before searched product ("for/priekš/do/na/для iPhone")
  if (checkPrepositions && hasCompatibilityPreposition(titlePhrase, queryContext)) {
    return true;
  }

  // 4. Most-specific category leaf check (never fooled by root "Mobilie telefoni un aksesuāri")
  if (checkCategory && item.category) {
    const leaf = stripDiacritics(getCategoryLeaf(item.category));
    if (leaf) {
      const leafTokens = new Set(leaf.replace(/[^a-zа-я0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean));
      if (matchPatternsInIndex(CATEGORY_LEAF_PATTERNS, leafTokens, leaf, qNorm)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Compute shop statistics BEFORE shop blacklist/whitelist filters (but after text/ad/accessory filters)
 * so the user can see exactly which shops spammed the current search and toggle/ban them in 1 click.
 */
export function applyPipeline(rawItems, state) {
  const {
    localQuery = '',
    baseQuery = '',
    hideSponsored = true,
    hideAccessories = false,
    hideUsed = false,
    deduplicate = true,
    maxPerShop = 0,
    includeDeliveryInPrice = false,
    onlyTrustedShops = false,
    onlyInStock = false,
    minRating = 0,
    priceMin = null,
    priceMax = null,
    blacklistedShops = [],
    trustedShops = [],
    sessionHiddenShops = [],
    sessionOnlyShops = [],
    accessoryStopwords = null,
    accessoryBrands = null,
    accessoryCheckPrepositions = true,
    accessoryCheckCategory = true,
    sortBy = 'price_asc',
  } = state;

  const accessoryOptions = {
    _stopPatterns: Array.isArray(accessoryStopwords) ? compilePatterns(accessoryStopwords) : DEFAULT_STOPWORD_PATTERNS,
    _brandPatterns: Array.isArray(accessoryBrands) ? compilePatterns(accessoryBrands) : DEFAULT_BRAND_PATTERNS,
    accessoryCheckPrepositions,
    accessoryCheckCategory,
  };

  const parsedLocal = parseQuery(localQuery);
  const parsedBase = parseQuery(baseQuery);
  const blacklistSet = new Set(blacklistedShops.map((s) => s.toLowerCase()));
  const trustedSet = new Set(trustedShops.map((s) => s.toLowerCase()));
  const hiddenSet = new Set(sessionHiddenShops.map((s) => s.toLowerCase()));
  const onlySet = new Set(sessionOnlyShops.map((s) => s.toLowerCase()));

  let sponsoredCount = 0;
  let accessoryCount = 0;
  let usedCount = 0;
  let blacklistedCount = 0;
  let localQueryFilteredCount = 0;
  let loadedMinPrice = Infinity;
  let loadedMaxPrice = 0;

  // Step 1: Index + filter ads, accessories, used, local query operators, stock, rating
  const preShopItems = [];
  for (const raw of rawItems) {
    const item = indexItem(raw);
    const effPrice = getEffectivePrice(item, includeDeliveryInPrice);

    if (!item.isSponsored && effPrice != null && effPrice > 0) {
      if (effPrice < loadedMinPrice) loadedMinPrice = effPrice;
      if (effPrice > loadedMaxPrice) loadedMaxPrice = effPrice;
    }

    if (hideSponsored && item.isSponsored) {
      sponsoredCount++;
      continue;
    }
    if (hideUsed && item.isUsed) {
      usedCount++;
      continue;
    }
    if (hideAccessories && isLikelyAccessory(item, `${baseQuery} ${localQuery}`, accessoryOptions)) {
      accessoryCount++;
      continue;
    }
    if (onlyInStock && !item.inStock) {
      continue;
    }
    if (minRating > 0 && (item.rating ?? 0) < minRating) {
      continue;
    }
    if (parsedLocal.ast && !evaluateQuery(parsedLocal, item, effPrice)) {
      localQueryFilteredCount++;
      continue;
    }

    preShopItems.push(item);
  }

  // Step 2: Deduplicate exact same shop + normalized title + price (e.g., from overlapping pages or query variants)
  let dedupedItems = preShopItems;
  let duplicatesRemoved = 0;
  if (deduplicate) {
    const seen = new Map();
    const result = [];
    for (const item of preShopItems) {
      const key = makeDedupKey(item);
      if (seen.has(key)) {
        duplicatesRemoved++;
        // Merge source badges if item appears on both sites
        const existing = seen.get(key);
        if (item.source && existing.sources && !existing.sources.includes(item.source)) {
          existing.sources.push(item.source);
        }
        continue;
      }
      const clone = { ...item, sources: item.sources ? [...item.sources] : [item.source] };
      seen.set(key, clone);
      result.push(clone);
    }
    dedupedItems = result;
  }

  // Step 3: Collect shop counts across current filtered set (so banned shops still show their count & can be unbanned!)
  const shopMap = new Map();
  for (const item of dedupedItems) {
    const shopKey = (item.shop || 'unknown').toLowerCase();
    let entry = shopMap.get(shopKey);
    if (!entry) {
      entry = {
        shop: item.shop || 'unknown',
        shopKey,
        count: 0,
        minPrice: Infinity,
        rating: item.rating ?? null,
        isBlacklisted: blacklistSet.has(shopKey),
        isTrusted: trustedSet.has(shopKey),
        isSessionHidden: hiddenSet.has(shopKey),
        isSessionOnly: onlySet.has(shopKey),
      };
      shopMap.set(shopKey, entry);
    }
    entry.count++;
    const eff = getEffectivePrice(item, includeDeliveryInPrice);
    if (eff != null && eff < entry.minPrice) entry.minPrice = eff;
    if (item.rating != null && (entry.rating == null || item.rating > entry.rating)) {
      entry.rating = item.rating;
    }
  }

  // Step 4: Apply shop filters (blacklist, trusted, session hide/only)
  const postShopItems = [];
  for (const item of dedupedItems) {
    const shopKey = (item.shop || 'unknown').toLowerCase();
    if (blacklistSet.has(shopKey)) {
      blacklistedCount++;
      continue;
    }
    if (hiddenSet.has(shopKey)) continue;
    if (onlySet.size > 0 && !onlySet.has(shopKey)) continue;
    if (onlyTrustedShops && !trustedSet.has(shopKey)) continue;
    postShopItems.push(item);
  }

  // Step 5: Compute price histogram BEFORE manual price slider filter (so slider stays contextual!)
  const histogram = buildPriceHistogram(postShopItems, includeDeliveryInPrice);

  // Step 6: Apply price range filter
  const pricedItems = postShopItems.filter((item) => {
    const eff = getEffectivePrice(item, includeDeliveryInPrice);
    if (priceMin != null && (eff == null || eff < priceMin)) return false;
    if (priceMax != null && (eff == null || eff > priceMax)) return false;
    return true;
  });

  // Step 7: Score & sort
  const queryForScore = parsedLocal.ast ? parsedLocal : parsedBase;
  for (const item of pricedItems) {
    item._score = computeRelevanceScore(item, queryForScore);
    item._effPrice = getEffectivePrice(item, includeDeliveryInPrice);
  }

  pricedItems.sort((a, b) => compareItems(a, b, sortBy));

  // Step 8: Optional max-per-shop collapsing ("anti-spam limit")
  let finalItems = pricedItems;
  let collapsedByShopLimit = 0;
  if (maxPerShop > 0) {
    const perShop = new Map();
    const visible = [];
    for (const item of pricedItems) {
      const shopKey = (item.shop || 'unknown').toLowerCase();
      let bucket = perShop.get(shopKey);
      if (!bucket) {
        bucket = { shown: [], extras: [] };
        perShop.set(shopKey, bucket);
      }
      if (bucket.shown.length < maxPerShop) {
        const wrapped = { ...item, _shopExtras: bucket.extras };
        bucket.shown.push(wrapped);
        visible.push(wrapped);
      } else {
        bucket.extras.push(item);
        collapsedByShopLimit++;
      }
    }
    finalItems = visible;
  }

  const shops = [...shopMap.values()].sort((a, b) => b.count - a.count || a.shop.localeCompare(b.shop));

  return {
    items: finalItems,
    shops,
    histogram,
    stats: {
      totalRaw: rawItems.length,
      totalVisible: finalItems.length,
      sponsoredCount,
      accessoryCount,
      usedCount,
      blacklistedCount,
      localQueryFilteredCount,
      duplicatesRemoved,
      collapsedByShopLimit,
      uniqueShops: shops.length,
      loadedMinPrice: Number.isFinite(loadedMinPrice) ? loadedMinPrice : null,
      loadedMaxPrice: loadedMaxPrice > 0 ? loadedMaxPrice : null,
    },
  };
}

function makeDedupKey(item) {
  const shop = (item.shop || '').toLowerCase().trim();
  const titleKey = (item._index?.phraseText || stripDiacritics(item.title || ''))
    .replace(/[^a-z0-9а-я]+/g, '')
    .slice(0, 80);
  const priceKey = item.price != null ? Math.round(item.price * 100) : 'na';
  return `${shop}|${titleKey}|${priceKey}`;
}

function computeRelevanceScore(item, parsed) {
  let score = 0;
  if (parsed && parsed.tokens) {
    const idx = item._index;
    for (const tok of parsed.tokens) {
      if (tok.negated) continue;
      if (tok.type === 'UNIT_WORD' && idx.tokens.has(tok.value)) {
        score += 18;
      } else if (tok.type === 'WORD') {
        const clean = stripDiacritics(tok.value).replace(/[^a-zа-я0-9.]+/g, '');
        if (idx.tokens.has(clean)) score += 12;
        else if (clean.length >= 3 && idx.phraseText.includes(clean)) score += 6;
      } else if (tok.type === 'PHRASE') {
        if (idx.phraseText.includes(stripDiacritics(tok.value))) score += 25;
      }
    }
  }
  if (item.isRecommended) score += 4;
  if (item.rating) score += item.rating;
  if (item.inStock) score += 3;
  if (item.deliverySpeed === 'fast') score += 2;
  return score;
}

function compareItems(a, b, sortBy) {
  const pa = a._effPrice ?? Infinity;
  const pb = b._effPrice ?? Infinity;
  switch (sortBy) {
    case 'price_asc':
      return pa - pb || (b._score || 0) - (a._score || 0);
    case 'price_desc':
      return (b._effPrice ?? -1) - (a._effPrice ?? -1) || (b._score || 0) - (a._score || 0);
    case 'relevance':
      return (b._score || 0) - (a._score || 0) || pa - pb;
    case 'rating_desc':
      return (b.rating ?? -1) - (a.rating ?? -1) || pa - pb;
    case 'shop_asc':
      return (a.shop || '').localeCompare(b.shop || '') || pa - pb;
    default:
      return pa - pb;
  }
}

/**
 * Build a 20-bucket price distribution histogram + detect main price cluster / cheap accessory floor.
 */
export function buildPriceHistogram(items, includeDelivery) {
  const prices = items
    .map((it) => getEffectivePrice(it, includeDelivery))
    .filter((p) => p != null && Number.isFinite(p) && p > 0)
    .sort((a, b) => a - b);

  if (prices.length === 0) {
    return { min: 0, max: 0, median: 0, suggestedMin: null, buckets: [] };
  }

  const min = prices[0];
  const max = prices[prices.length - 1];
  const median = prices[Math.floor(prices.length / 2)];
  const p25 = prices[Math.floor(prices.length * 0.25)];
  const p75 = prices[Math.floor(prices.length * 0.75)];

  // Outlier floor detection ("accessory killer"):
  // If minimum price is < 25% of median AND median > 30€, suggest cutting cheap accessories
  let suggestedMin = null;
  if (prices.length >= 6 && median >= 30 && min < median * 0.25) {
    // Round down nicely to a clean threshold ~35% of median or p25*0.6
    const rawCut = Math.min(median * 0.35, p25 * 0.75);
    suggestedMin = Math.max(10, Math.floor(rawCut / 5) * 5);
    if (suggestedMin <= min) suggestedMin = null;
  }

  const bucketCount = 20;
  // Cap visual upper range at 95th percentile if extreme outlier exists so chart isn't squashed
  const p95 = prices[Math.min(prices.length - 1, Math.floor(prices.length * 0.95))];
  const chartMax = max > p95 * 2.5 && p95 > min ? p95 * 1.15 : max;
  const span = Math.max(chartMax - min, 0.01);
  const step = span / bucketCount;

  const buckets = Array.from({ length: bucketCount }, (_, idx) => ({
    from: min + idx * step,
    to: idx === bucketCount - 1 ? max : min + (idx + 1) * step,
    count: 0,
  }));

  for (const p of prices) {
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((p - min) / step)));
    buckets[idx].count++;
  }

  const maxCount = Math.max(1, ...buckets.map((b) => b.count));

  return {
    min,
    max,
    median,
    p25,
    p75,
    suggestedMin,
    maxCount,
    buckets,
    totalCount: prices.length,
  };
}
