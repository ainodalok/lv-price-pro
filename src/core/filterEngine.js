// Hardened filtering, relevance scoring, deduplication, shop limits, and price histogram
// - Memoized accessory patterns & hoisted compatibility RegExp (1 compile per pipeline, not per item!)
// - Zero false positives on cross-site minRating (KurPirkt), negated query words (-case), or long titles
// - Single _shopExtras spoiler attached only to the last shown item per shop

import {
  ACCESSORY_BRANDS,
  ACCESSORY_CATEGORY_LEAVES,
  ACCESSORY_PREPOSITIONS,
  ACCESSORY_STOPWORDS,
} from './constants.js';
import { evaluateQuery, extractUpstreamQuery, parseQuery } from './queryParser.js';
import { buildSearchIndex, normalizeForPhrase, stripDiacritics } from './tokenizer.js';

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
const DEFAULT_CATEGORY_PATTERNS = compilePatterns(ACCESSORY_CATEGORY_LEAVES);

// Memoize compiled user pattern lists across renders/keystrokes
let cachedStopKey = null;
let cachedStopPatterns = DEFAULT_STOPWORD_PATTERNS;
let cachedBrandKey = null;
let cachedBrandPatterns = DEFAULT_BRAND_PATTERNS;
let cachedCatKey = null;
let cachedCatPatterns = DEFAULT_CATEGORY_PATTERNS;

function getMemoizedPatterns(list, kind) {
  if (!Array.isArray(list)) {
    if (kind === 'brand') return DEFAULT_BRAND_PATTERNS;
    if (kind === 'category') return DEFAULT_CATEGORY_PATTERNS;
    return DEFAULT_STOPWORD_PATTERNS;
  }
  const key = list.join('\u0001');
  if (kind === 'brand') {
    if (key !== cachedBrandKey) {
      cachedBrandKey = key;
      cachedBrandPatterns = compilePatterns(list);
    }
    return cachedBrandPatterns;
  }
  if (kind === 'category') {
    if (key !== cachedCatKey) {
      cachedCatKey = key;
      cachedCatPatterns = compilePatterns(list);
    }
    return cachedCatPatterns;
  }
  if (key !== cachedStopKey) {
    cachedStopKey = key;
    cachedStopPatterns = compilePatterns(list);
  }
  return cachedStopPatterns;
}

// Generic words that frequently follow "for" in legitimate product names ("Need for Speed", "Built for Gaming", "MX Master for Mac")
const GENERIC_PREPOSITION_TARGETS = new Set([
  'gaming', 'speed', 'pro', 'home', 'office', 'business', 'work', 'study',
  'amd', 'intel', 'mac', 'macos', 'windows', 'linux', 'android', 'ios',
  'ps4', 'ps5', 'xbox', 'pc', 'switch', 'kids', 'men', 'women', 'travel',
]);

// Context exemptions where an accessory-looking word belongs to a real main product
const ACCESSORY_EXEMPTION_PHRASES = [
  'charging case',
  'magsafe charging case',
  'gorilla glass',
  'sapphire glass',
  'ceramic shield',
  'dual band',
  'tri band',
  'quad band',
];

function extractPositiveQueryTokens(rawQueryContext) {
  const positiveText = extractUpstreamQuery(rawQueryContext || '');
  const norm = stripDiacritics(positiveText).replace(/-/g, ' ');
  const tokens = new Set(norm.replace(/[^a-zа-я0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean));
  return { norm, tokens };
}

function isPatternExemptedByQuery(pat, qTokens, qNormPadded) {
  if (!qTokens || qTokens.size === 0) return false;
  if (pat.kind === 'phrase') {
    return qNormPadded.includes(` ${pat.value} `);
  }
  if (pat.kind === 'prefix') {
    for (const qt of qTokens) {
      if (qt.startsWith(pat.value)) return true;
    }
    return false;
  }
  return qTokens.has(pat.value);
}

function matchPatternsInIndex(patterns, tokens, phrasePadded, qTokens, qNormPadded) {
  for (const pat of patterns) {
    if (isPatternExemptedByQuery(pat, qTokens, qNormPadded)) continue;
    if (pat.kind === 'phrase') {
      if (phrasePadded.includes(` ${pat.value} `)) return true;
    } else if (pat.kind === 'prefix') {
      for (const t of tokens) {
        if (t.startsWith(pat.value)) return true;
      }
    } else if (tokens.has(pat.value)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract only the most specific (leaf) segment of a category breadcrumb:
 * - Salidzini.lv: reversed `«` ("Vāciņi « Aksesuāri « Telefoni") -> FIRST segment
 * - KurPirkt.lv: forward `>` ("Telefoni un aksesuāri > Viedtālruņi > Apple") -> LAST segment
 * - Single-segment root ("Mobilie telefoni un aksesuāri") -> ignored (contains "un aksesuāri")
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
  // Ignore combined parent labels like "Mobilie telefoni un aksesuāri" when no sub-category is present
  if (/\bun\s+aksesu[aā]r/i.test(category)) return '';
  return category.trim();
}

/**
 * Compile a single lookbehind-free, Cyrillic-safe compatibility preposition RegExp once per pipeline.
 */
function buildCompatibilityRegex(qTokens, prepositionsList = null) {
  const words = [...qTokens].filter(
    (w) => w.length >= 3 && !/^\d+$/.test(w) && !GENERIC_PREPOSITION_TARGETS.has(w)
  );
  if (words.length === 0) return null;

  const rawPreps = Array.isArray(prepositionsList) ? prepositionsList : ACCESSORY_PREPOSITIONS;
  const cleanPreps = [
    ...new Set(
      rawPreps
        .map((p) => stripDiacritics(String(p || '').trim()).replace(/[^a-zа-я0-9\s-]/g, '').replace(/\s+/g, ' ').trim())
        .filter((p) => p.length >= 2)
    ),
  ];
  if (cleanPreps.length === 0) return null;

  const escapedPreps = cleanPreps
    .slice(0, 40)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const escapedWords = words
    .slice(0, 5)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return new RegExp(
    `(?:^|[^a-zа-я0-9])(?:${escapedPreps})\\s+(?:apple\\s+|samsung\\s+|xiaomi\\s+|google\\s+|oneplus\\s+)?(?:${escapedWords})(?=$|[^a-zа-я0-9])`
  );
}

export function indexItem(item) {
  if (!item._index) {
    // Index ONLY the product title (never category breadcrumbs like KurPirkt's "DDR2, DDR3, DDR4, DDR5")
    item._index = buildSearchIndex(item.title || '');
  }
  if (!item._indexed) {
    item._indexed = true;
    item._phrasePadded = ` ${item._index.phraseText} `;
    const leaf = stripDiacritics(getCategoryLeaf(item.category || ''));
    item._catLeafPadded = leaf ? ` ${leaf} ` : '';
    item._catLeafTokens = leaf
      ? new Set(leaf.replace(/[^a-zа-я0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean))
      : null;
    const shop = (item.shop || '').toLowerCase().trim();
    const titleKey = item._index.phraseText.replace(/[^a-z0-9а-я]+/g, '');
    const priceKey = item.price != null ? Math.round(item.price * 100) : 'na';
    item._dedupKey = `${shop}|${titleKey}|${priceKey}|${item.isUsed ? 1 : 0}`;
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

function buildAccessoryContext(queryContext, options = null) {
  const { norm, tokens } = extractPositiveQueryTokens(queryContext);
  return {
    qTokens: tokens,
    qNormPadded: ` ${norm} `,
    stopPatterns: options?._stopPatterns || getMemoizedPatterns(options?.accessoryStopwords, 'stop'),
    brandPatterns: options?._brandPatterns || getMemoizedPatterns(options?.accessoryBrands, 'brand'),
    categoryPatterns: options?._categoryPatterns || getMemoizedPatterns(options?.accessoryCategories, 'category'),
    checkPrepositions: options?.accessoryCheckPrepositions !== false,
    checkCategory: options?.accessoryCheckCategory !== false,
    compatRegex:
      options?.accessoryCheckPrepositions === false
        ? null
        : buildCompatibilityRegex(tokens, options?.accessoryPrepositions),
  };
}

export function isLikelyAccessory(item, queryContext = '', options = null) {
  const ctx = options?._compiledCtx || buildAccessoryContext(queryContext, options);
  const indexed = indexItem(item);
  const { tokens } = indexed._index;
  const phrasePadded = indexed._phrasePadded;

  // Context exemption for genuine main products mentioning "charging case" / "gorilla glass" / "dual band"
  const hasRealProductExemption = ACCESSORY_EXEMPTION_PHRASES.some((ex) => phrasePadded.includes(` ${ex} `));

  // 1. Multilingual stop-words & prefixes (customizable)
  if (!hasRealProductExemption && matchPatternsInIndex(ctx.stopPatterns, tokens, phrasePadded, ctx.qTokens, ctx.qNormPadded)) {
    return true;
  }

  // 2. Pure accessory-only brands (customizable)
  if (matchPatternsInIndex(ctx.brandPatterns, tokens, phrasePadded, ctx.qTokens, ctx.qNormPadded)) {
    return true;
  }

  // 3. Explicit compatibility prepositions before searched product ("for/priekš/do/na/для iPhone")
  if (ctx.checkPrepositions && ctx.compatRegex && ctx.compatRegex.test(indexed._index.phraseText)) {
    return true;
  }

  // 4. Most-specific category leaf check (customizable)
  if (ctx.checkCategory && indexed._catLeafTokens) {
    if (matchPatternsInIndex(ctx.categoryPatterns, indexed._catLeafTokens, indexed._catLeafPadded, ctx.qTokens, ctx.qNormPadded)) {
      return true;
    }
  }

  return false;
}

export function applyPipeline(rawItems, state) {
  const {
    localQuery = '',
    baseQuery = '',
    siteSupportsRatings = true,
    allowRegexInLocalQuery = true,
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
    accessoryPrepositions = null,
    accessoryCategories = null,
    accessoryCheckPrepositions = true,
    accessoryCheckCategory = true,
    sortBy = 'price_asc',
  } = state;

  const effectiveMinRating = siteSupportsRatings ? minRating : 0;
  const effectiveSortBy = !siteSupportsRatings && sortBy === 'rating_desc' ? 'price_asc' : sortBy;

  const parsedLocal = parseQuery(localQuery, { allowRegex: allowRegexInLocalQuery });
  const parsedBase = parseQuery(baseQuery, { allowRegex: false });
  const blacklistSet = new Set(blacklistedShops.map((s) => s.toLowerCase()));
  const trustedSet = new Set(trustedShops.map((s) => s.toLowerCase()));
  const hiddenSet = new Set(sessionHiddenShops.map((s) => s.toLowerCase()));
  const onlySet = new Set(sessionOnlyShops.map((s) => s.toLowerCase()));

  // Compile accessory rules & compatibility RegExp ONCE per pipeline pass
  const accessoryCtx = hideAccessories
    ? {
        _compiledCtx: buildAccessoryContext(`${baseQuery} ${localQuery}`, {
          accessoryStopwords,
          accessoryBrands,
          accessoryPrepositions,
          accessoryCategories,
          accessoryCheckPrepositions,
          accessoryCheckCategory,
        }),
      }
    : null;

  let sponsoredCount = 0;
  let accessoryCount = 0;
  let usedCount = 0;
  let stockFilteredCount = 0;
  let ratingFilteredCount = 0;
  let localQueryFilteredCount = 0;
  let blacklistedCount = 0;
  let trustedFilteredCount = 0;
  let sessionShopFilteredCount = 0;
  let priceFilteredCount = 0;
  let loadedMinPrice = Infinity;
  let loadedMaxPrice = 0;

  // Step 1: Index + filter ads, used, accessories, stock, rating, local operators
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
    if (hideAccessories && isLikelyAccessory(item, '', accessoryCtx)) {
      accessoryCount++;
      continue;
    }
    if (onlyInStock && !item.inStock) {
      stockFilteredCount++;
      continue;
    }
    if (effectiveMinRating > 0 && (item.rating ?? 0) < effectiveMinRating) {
      ratingFilteredCount++;
      continue;
    }
    if (parsedLocal.ast && !evaluateQuery(parsedLocal, item, effPrice)) {
      localQueryFilteredCount++;
      continue;
    }

    preShopItems.push(item);
  }

  // Step 2: Deduplicate exact same shop + full normalized title + price + used status
  let dedupedItems = preShopItems;
  let duplicatesRemoved = 0;
  if (deduplicate) {
    const seen = new Set();
    const result = [];
    for (const item of preShopItems) {
      if (seen.has(item._dedupKey)) {
        duplicatesRemoved++;
        continue;
      }
      seen.add(item._dedupKey);
      result.push(item);
    }
    dedupedItems = result;
  }

  // Step 3: Collect shop counts (and keep any active sessionOnlyShops visible even at count 0!)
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
  for (const selectedKey of onlySet) {
    if (!shopMap.has(selectedKey)) {
      shopMap.set(selectedKey, {
        shop: selectedKey,
        shopKey: selectedKey,
        count: 0,
        minPrice: Infinity,
        rating: null,
        isBlacklisted: blacklistSet.has(selectedKey),
        isTrusted: trustedSet.has(selectedKey),
        isSessionHidden: hiddenSet.has(selectedKey),
        isSessionOnly: true,
      });
    }
  }

  // Step 4: Apply shop filters
  const postShopItems = [];
  for (const item of dedupedItems) {
    const shopKey = (item.shop || 'unknown').toLowerCase();
    if (blacklistSet.has(shopKey)) {
      blacklistedCount++;
      continue;
    }
    if (hiddenSet.has(shopKey)) {
      sessionShopFilteredCount++;
      continue;
    }
    if (onlySet.size > 0 && !onlySet.has(shopKey)) {
      sessionShopFilteredCount++;
      continue;
    }
    if (onlyTrustedShops && !trustedSet.has(shopKey)) {
      trustedFilteredCount++;
      continue;
    }
    postShopItems.push(item);
  }

  // Step 5: Build price histogram BEFORE manual price slider filter
  const histogram = buildPriceHistogram(postShopItems, includeDeliveryInPrice);

  // Step 6: Apply price range filter
  const pricedItems = [];
  for (const item of postShopItems) {
    const eff = getEffectivePrice(item, includeDeliveryInPrice);
    if (priceMin != null && (eff == null || eff < priceMin)) {
      priceFilteredCount++;
      continue;
    }
    if (priceMax != null && (eff == null || eff > priceMax)) {
      priceFilteredCount++;
      continue;
    }
    pricedItems.push(item);
  }

  // Step 7: Score & sort
  const queryForScore = parsedLocal.ast ? parsedLocal : parsedBase;
  for (const item of pricedItems) {
    item._score = computeRelevanceScore(item, queryForScore);
    item._effPrice = getEffectivePrice(item, includeDeliveryInPrice);
  }

  pricedItems.sort((a, b) => compareItems(a, b, effectiveSortBy));

  // Step 8: Optional max-per-shop collapsing — attach _shopExtras ONLY to the LAST shown card per shop!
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
        const wrapped = { ...item, _shopExtras: null };
        bucket.shown.push(wrapped);
        visible.push(wrapped);
      } else {
        bucket.extras.push(item);
        collapsedByShopLimit++;
      }
    }
    for (const bucket of perShop.values()) {
      if (bucket.extras.length > 0 && bucket.shown.length > 0) {
        bucket.shown[bucket.shown.length - 1]._shopExtras = bucket.extras;
      }
    }
    finalItems = visible;
  }

  const shops = [...shopMap.values()].sort((a, b) => b.count - a.count || a.shop.localeCompare(b.shop));

  return {
    items: finalItems,
    shops,
    histogram,
    queryWarnings: parsedLocal.warnings || [],
    stats: {
      totalRaw: rawItems.length,
      totalVisible: finalItems.length,
      sponsoredCount,
      accessoryCount,
      usedCount,
      stockFilteredCount,
      ratingFilteredCount,
      localQueryFilteredCount,
      blacklistedCount,
      trustedFilteredCount,
      sessionShopFilteredCount,
      priceFilteredCount,
      duplicatesRemoved,
      collapsedByShopLimit,
      uniqueShops: shops.length,
      loadedMinPrice: Number.isFinite(loadedMinPrice) ? loadedMinPrice : null,
      loadedMaxPrice: loadedMaxPrice > 0 ? loadedMaxPrice : null,
    },
  };
}

function computeRelevanceScore(item, parsed) {
  let score = 0;
  if (parsed && parsed.tokens) {
    const idx = item._index;
    let skipDepth = 0;
    let pendingNot = false;
    for (const tok of parsed.tokens) {
      if (tok.type === 'NOT_GROUP') { pendingNot = true; continue; }
      if (tok.type === 'LPAREN') { if (pendingNot || skipDepth > 0) { pendingNot = false; skipDepth++; } continue; }
      pendingNot = false;
      if (tok.type === 'RPAREN') { if (skipDepth > 0) skipDepth--; continue; }
      if (skipDepth > 0 || tok.negated) continue;

      if (tok.type === 'UNIT_WORD' && idx.tokens.has(tok.value)) {
        score += 18;
      } else if (tok.type === 'WORD') {
        const clean = stripDiacritics(tok.value).replace(/[^a-zа-я0-9.]+/g, '');
        if (idx.tokens.has(clean)) score += 12;
        else if (clean.length >= 3 && idx.phraseText.includes(clean)) score += 6;
      } else if (tok.type === 'PHRASE') {
        const norm = normalizeForPhrase(tok.value);
        if (norm && item._phrasePadded.includes(` ${norm} `)) score += 25;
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
 * Build a 20-bucket price distribution histogram (or single bucket when min === max)
 * + accurate even/odd median + outlier floor detection.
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
  const mid = Math.floor(prices.length / 2);
  const median =
    prices.length % 2 === 1 ? prices[mid] : Math.round(((prices[mid - 1] + prices[mid]) / 2) * 100) / 100;
  const p25 = prices[Math.floor(prices.length * 0.25)];
  const p75 = prices[Math.floor(prices.length * 0.75)];

  // Handle identical prices cleanly without inverted bucket tooltips
  if (max - min < 0.01) {
    return {
      min,
      max,
      median,
      p25,
      p75,
      suggestedMin: null,
      maxCount: prices.length,
      buckets: [{ from: min, to: max, count: prices.length }],
      totalCount: prices.length,
    };
  }

  let suggestedMin = null;
  if (prices.length >= 6 && median >= 30 && min < median * 0.25) {
    const rawCut = Math.min(median * 0.35, p25 * 0.75);
    suggestedMin = Math.max(10, Math.floor(rawCut / 5) * 5);
    if (suggestedMin <= min) suggestedMin = null;
  }

  const bucketCount = 20;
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
