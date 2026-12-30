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
import { buildSearchIndex, stripDiacritics } from './tokenizer.js';

function compilePatterns(list) {
  return (list || [])
    .map((raw) => stripDiacritics(String(raw || '').trim()))
    .filter(Boolean)
    .map((p) => {
      if (p.includes(' ') || p.includes('-')) {
        const norm = p.replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
        if (norm.includes('*')) {
          const body = norm
            .split(' ')
            .filter(Boolean)
            .map((part) => {
              if (part.endsWith('*') && part.length > 2) {
                return `${part.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[a-zа-я0-9]*`;
              }
              return part.replace(/\*/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            })
            .filter(Boolean)
            .join('\\s+');
          if (!body) return null;
          return { kind: 'phrase_regex', value: norm, regex: new RegExp(` ${body}(?= )`) };
        }
        return { kind: 'phrase', value: norm, raw: p };
      }
      if (p.endsWith('*') && p.length > 2) {
        return { kind: 'prefix', value: p.slice(0, -1) };
      }
      return { kind: 'token', value: p };
    })
    .filter(Boolean);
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

// Generic words & brand names that frequently follow "for" in legitimate product names
// ("Need for Speed", "Built for Gaming", "Built for Apple Intelligence", "MX Master for Mac")
const GENERIC_PREPOSITION_TARGETS = new Set([
  'gaming', 'speed', 'pro', 'home', 'office', 'business', 'work', 'study',
  'amd', 'intel', 'mac', 'macos', 'windows', 'linux', 'android', 'ios',
  'ps4', 'ps5', 'xbox', 'pc', 'switch', 'kids', 'men', 'women', 'travel',
  'apple', 'samsung', 'asus', 'lenovo', 'xiaomi', 'sony', 'lg', 'hp',
  'dell', 'msi', 'acer', 'google', 'huawei', 'canon', 'nikon',
]);

// Context exemptions where an accessory-looking phrase belongs to a genuine main product.
// Stripped individually from a working copy of the title (longest-first) rather than disabling all stopwords,
// so "AirPods Pro 2 Silicone Cover Charging Case" is STILL caught by "cover"!
const ACCESSORY_EXEMPTION_PHRASES = [
  'magsafe charging case',
  'ar silikona siksn*',
  'udens aizsargat*',
  'uzlades futral*',
  'uzlades macin*',
  'sapphire glass',
  'ceramic shield',
  'charging case',
  'gorilla glass',
  'gorilla stikl*',
  'safira stikl*',
  'bez ladetaja',
  'ar ladetaju',
  'dual band',
  'quad band',
  'tri band',
];

const ACCESSORY_EXEMPTION_REGEXES = ACCESSORY_EXEMPTION_PHRASES.map((phrase) => {
  const body = phrase
    .split(/\s+/)
    .map((part) => {
      if (part.endsWith('*')) {
        return `${part.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[a-zа-я0-9]*`;
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('\\s+');
  return new RegExp(` ${body}(?= )`, 'g');
});

// Generic umbrella category patterns ignored when an item has a genuine main-product exemption
// (protects AirPods with MagSafe Charging Case miscategorized under "Piederumi" / "Aksesuāri")
const GENERIC_UMBRELLA_CATEGORIES = new Set(['piederum', 'aksesuar', 'accessories']);

function extractPositiveQueryTokens(rawQueryContext) {
  const positiveText = extractUpstreamQuery(rawQueryContext || '');
  const norm = stripDiacritics(positiveText).replace(/-/g, ' ');
  const tokens = new Set(norm.replace(/[^a-zа-я0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean));
  return { norm, tokens };
}

function isPatternExemptedByQuery(pat, qTokens, qNormPadded) {
  if (!qTokens || qTokens.size === 0) return false;
  if (pat.kind === 'phrase_regex') {
    return pat.regex.test(qNormPadded);
  }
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
    if (pat.kind === 'phrase_regex') {
      if (pat.regex.test(phrasePadded)) return true;
    } else if (pat.kind === 'phrase') {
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
 * - Forward `»` / `>` ("Telefoni un aksesuāri » Viedtālruņi > Apple") -> LAST segment
 * - Single-segment root ("Mobilie telefoni un aksesuāri") -> ignored (contains "un aksesuāri")
 */
function getCategoryLeaf(category) {
  if (!category) return '';
  if (category.includes('«')) {
    const parts = category.split('«').map((s) => s.trim()).filter(Boolean);
    return parts[0] || '';
  }
  if (category.includes('»') || category.includes('>')) {
    const parts = category.split(/[»>]/).map((s) => s.trim()).filter(Boolean);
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
    // Preserve decimal dots in dedup key so "1.5m" != "15m"
    const titleKey = item._index.phraseText.replace(/[^a-z0-9а-я.]+/g, '');
    const priceKey = item.price != null ? Math.round(item.price * 100) : 'na';
    item._dedupKey = `${shop}|${titleKey}|${priceKey}|${item.isUsed ? 1 : 0}`;
  }
  return item;
}

export function getEffectivePrice(item, includeDelivery) {
  if (item.price == null || !Number.isFinite(item.price)) return null;
  if (!includeDelivery) return item.price;
  let total = item.price;
  if (item.deliveryCost != null && Number.isFinite(item.deliveryCost) && item.deliveryCost > 0) {
    total += item.deliveryCost;
  }
  if (item.serviceFee != null && Number.isFinite(item.serviceFee) && item.serviceFee > 0) {
    total += item.serviceFee;
  }
  return Math.round(total * 100) / 100;
}

function buildAccessoryContext(queryContext, options = null) {
  const { norm, tokens } = extractPositiveQueryTokens(queryContext);
  const qNormPadded = ` ${norm} `;
  const stopPatterns = options?._stopPatterns || getMemoizedPatterns(options?.accessoryStopwords, 'stop');
  const brandPatterns = options?._brandPatterns || getMemoizedPatterns(options?.accessoryBrands, 'brand');
  const categoryPatterns = options?._categoryPatterns || getMemoizedPatterns(options?.accessoryCategories, 'category');
  // If user explicitly searched for an accessory stopword or accessory brand (e.g. "iphone 17 vāciņš", "usb-c kabelis"),
  // bypass Steps 2-4 so accessory brands, prepositions, and categories don't hide what they asked for!
  const queryTargetsAccessory =
    stopPatterns.some((pat) => isPatternExemptedByQuery(pat, tokens, qNormPadded)) ||
    brandPatterns.some((pat) => isPatternExemptedByQuery(pat, tokens, qNormPadded));
  return {
    qTokens: tokens,
    qNormPadded,
    stopPatterns,
    brandPatterns,
    categoryPatterns,
    queryTargetsAccessory,
    checkPrepositions: options?.accessoryCheckPrepositions !== false,
    checkCategory: options?.accessoryCheckCategory !== false,
    compatRegex:
      options?.accessoryCheckPrepositions === false || queryTargetsAccessory
        ? null
        : buildCompatibilityRegex(tokens, options?.accessoryPrepositions),
  };
}

function stripExemptedPhrases(phrasePadded) {
  let work = phrasePadded;
  let matched = false;
  for (const re of ACCESSORY_EXEMPTION_REGEXES) {
    re.lastIndex = 0;
    if (re.test(work)) {
      matched = true;
      re.lastIndex = 0;
      work = work.replace(re, '');
    }
    re.lastIndex = 0;
  }
  if (!matched) return { matched: false, phrasePadded, tokens: null };
  const cleaned = work.replace(/\s+/g, ' ').trim();
  return {
    matched: true,
    phrasePadded: cleaned ? ` ${cleaned} ` : ' ',
    tokens: new Set(cleaned ? cleaned.split(' ') : []),
  };
}

export function isLikelyAccessory(item, queryContext = '', options = null) {
  const ctx = options?._compiledCtx || buildAccessoryContext(queryContext, options);
  const indexed = indexItem(item);
  const { tokens } = indexed._index;
  const phrasePadded = indexed._phrasePadded;

  // Strip ONLY exempted genuine-product phrases (e.g. "magsafe charging case", "uzlades macin*", "gorilla glass")
  // from a working copy before checking stopwords, so remaining stopwords like "cover" STILL trigger!
  const exemption = stripExemptedPhrases(phrasePadded);
  const stopTokens = exemption.matched ? exemption.tokens : tokens;
  const stopPhrase = exemption.matched ? exemption.phrasePadded : phrasePadded;

  // 1. Multilingual stop-words & prefixes (customizable)
  if (matchPatternsInIndex(ctx.stopPatterns, stopTokens, stopPhrase, ctx.qTokens, ctx.qNormPadded)) {
    return true;
  }

  // If user's positive query explicitly asks for an accessory (e.g. "iphone 17 vāciņš", "usb-c kabelis"),
  // skip Steps 2-4 so brands/prepositions/category leaves don't hide requested accessories
  if (ctx.queryTargetsAccessory) {
    return false;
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
  // Protect genuine AirPods/earbuds/phones matching an exemption from generic "Piederumi"/"Aksesuāri" category leaf
  if (ctx.checkCategory && indexed._catLeafTokens) {
    const catPatterns = exemption.matched
      ? ctx.categoryPatterns.filter((pat) => !GENERIC_UMBRELLA_CATEGORIES.has(pat.value))
      : ctx.categoryPatterns;
    if (matchPatternsInIndex(catPatterns, indexed._catLeafTokens, indexed._catLeafPadded, ctx.qTokens, ctx.qNormPadded)) {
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

  // Always compile accessory rules ONCE per pipeline pass so live accessoryCount is available even when OFF
  const accessoryCtx = {
    _compiledCtx: buildAccessoryContext(`${baseQuery} ${localQuery}`, {
      accessoryStopwords,
      accessoryBrands,
      accessoryPrepositions,
      accessoryCategories,
      accessoryCheckPrepositions,
      accessoryCheckCategory,
    }),
  };

  let sponsoredCount = 0;
  let accessoryCount = 0;
  let accessoryHiddenCount = 0;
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

    // Always count likely accessories across non-sponsored/non-used items even when hideAccessories === false
    const isNonSponsoredNonUsed = !item.isSponsored && !item.isUsed;
    const isAcc = (isNonSponsoredNonUsed || hideAccessories) && isLikelyAccessory(item, '', accessoryCtx);
    if (isAcc) {
      if (isNonSponsoredNonUsed) accessoryCount++;
      if (hideAccessories) {
        accessoryHiddenCount++;
        continue;
      }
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
  // Prefer organic items over sponsored ads when deduplicating with hideSponsored === false
  let dedupedItems = preShopItems;
  let duplicatesRemoved = 0;
  if (deduplicate) {
    const seenIdx = new Map();
    const result = [];
    for (const item of preShopItems) {
      const existingIdx = seenIdx.get(item._dedupKey);
      if (existingIdx !== undefined) {
        if (result[existingIdx].isSponsored && !item.isSponsored) {
          result[existingIdx] = item;
        }
        duplicatesRemoved++;
        continue;
      }
      seenIdx.set(item._dedupKey, result.length);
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
  const scoreLeaves = buildScoreLeaves(parsedLocal, parsedBase);
  for (const item of pricedItems) {
    item._score = computeRelevanceScore(item, scoreLeaves);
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
      accessoryHiddenCount,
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

function collectPositiveScoreLeaves(node, out) {
  if (!node) return;
  switch (node.type) {
    case 'AND':
    case 'OR':
      for (const c of node.children) collectPositiveScoreLeaves(c, out);
      break;
    case 'NOT':
      break;
    case 'WORD':
    case 'UNIT_WORD':
    case 'SLASH_SPEC':
    case 'PHRASE':
    case 'REGEX':
      out.push(node);
      break;
    default:
      break;
  }
}

function leafDedupKey(leaf) {
  if (leaf.type === 'SLASH_SPEC') return `SLASH:${leaf.slashToken}`;
  if (leaf.type === 'REGEX') return `REGEX:${leaf.regex.source}/${leaf.regex.flags}`;
  return `${leaf.type}:${leaf.value}`;
}

function buildScoreLeaves(parsedLocal, parsedBase) {
  const localLeaves = [];
  if (parsedLocal && parsedLocal.ast) {
    collectPositiveScoreLeaves(parsedLocal.ast, localLeaves);
  }
  const baseLeaves = [];
  if (parsedBase && parsedBase.ast) {
    collectPositiveScoreLeaves(parsedBase.ast, baseLeaves);
  }
  // Fall back to parsedBase when parsedLocal has no positive text terms (e.g. "price:>500" or "-17e")
  if (localLeaves.length === 0) {
    return baseLeaves.map((leaf) => ({ leaf, weight: 1 }));
  }
  const seen = new Set();
  const combined = [];
  for (const leaf of localLeaves) {
    const key = leafDedupKey(leaf);
    if (!seen.has(key)) {
      seen.add(key);
      combined.push({ leaf, weight: 1 });
    }
  }
  for (const leaf of baseLeaves) {
    const key = leafDedupKey(leaf);
    if (!seen.has(key)) {
      seen.add(key);
      combined.push({ leaf, weight: 0.8 });
    }
  }
  return combined;
}

function computeRelevanceScore(item, scoreLeaves) {
  let score = 0;
  if (Array.isArray(scoreLeaves) && scoreLeaves.length > 0) {
    const idx = item._index;
    const phrasePadded = item._phrasePadded;
    for (const { leaf, weight } of scoreLeaves) {
      let pts = 0;
      if (leaf.type === 'UNIT_WORD') {
        if (
          idx.tokens.has(leaf.value) ||
          (leaf.fallbackPair &&
            idx.tokens.has(leaf.fallbackPair[0]) &&
            idx.tokens.has(leaf.fallbackPair[1]))
        ) {
          pts = 35;
        }
      } else if (leaf.type === 'SLASH_SPEC') {
        if (
          idx.tokens.has(leaf.slashToken) ||
          (idx.tokens.has(leaf.firstCap) && idx.tokens.has(leaf.secondCap))
        ) {
          pts = 40;
        }
      } else if (leaf.type === 'WORD') {
        const exactMatch =
          idx.tokens.has(leaf.value) ||
          (leaf.compact && idx.tokens.has(leaf.compact)) ||
          (leaf.parts && leaf.parts.length > 1 && leaf.parts.every((p) => idx.tokens.has(p)));
        if (exactMatch) {
          pts = 30;
          // Tiebreaker for standalone token vs split compound (e.g. "17" vs "17e")
          if (leaf.value && phrasePadded.includes(` ${leaf.value} `)) {
            pts += 8;
          }
        } else if (leaf.compact && leaf.compact.length >= 3 && !/^\d+(?:\.\d+)?$/.test(leaf.compact)) {
          let prefixHit = false;
          for (const t of idx.tokens) {
            if (t.startsWith(leaf.compact)) {
              prefixHit = true;
              break;
            }
          }
          if (prefixHit || (leaf.compact.length >= 4 && /\d/.test(leaf.compact) && idx.phraseText.includes(leaf.compact))) {
            pts = 12;
          }
        }
      } else if (leaf.type === 'PHRASE') {
        if (leaf.value && phrasePadded.includes(` ${leaf.value} `)) {
          pts = 50;
        }
      } else if (leaf.type === 'REGEX') {
        if (leaf.regex.test(`${item.title} ${item.category || ''} ${item.shop || ''}`)) {
          pts = 30;
        }
      }
      score += pts * weight;
    }
  }
  // Metadata bonuses capped at <= 14 total so missing a model token (>= 24-30 pts) can NEVER be outranked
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
  const p25 = prices[Math.floor((prices.length - 1) * 0.25)];
  const p75 = prices[Math.floor((prices.length - 1) * 0.75)];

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
  if (prices.length >= 6 && max >= 30) {
    // 1. Bimodal cluster-split detector: finds largest relative price gap even when >50% of items are cheap accessories!
    const minUpperCluster = Math.max(2, Math.min(4, Math.ceil(prices.length * 0.1)));
    let bestScore = 0;
    let bestIdx = -1;
    for (let i = 1; i <= prices.length - minUpperCluster; i++) {
      const lowEnd = prices[i - 1];
      const highStart = prices[i];
      if (highStart < 30 || lowEnd <= 0) continue;
      const ratio = highStart / lowEnd;
      const diff = highStart - lowEnd;
      if (ratio >= 2.2 && diff >= 15) {
        const gapScore = Math.log(ratio) * Math.log(highStart);
        if (gapScore > bestScore) {
          bestScore = gapScore;
          bestIdx = i;
        }
      }
    }
    if (bestIdx !== -1) {
      const lowEnd = prices[bestIdx - 1];
      const highStart = prices[bestIdx];
      const rawCut = Math.min(highStart * 0.85, Math.max(lowEnd * 1.2, Math.sqrt(lowEnd * highStart)));
      let cut = rawCut >= 50 ? Math.floor(rawCut / 5) * 5 : Math.floor(rawCut);
      if (cut <= lowEnd || cut >= highStart) {
        cut = Math.floor((lowEnd + highStart) / 2);
      }
      if (cut > min && cut < highStart) {
        suggestedMin = cut;
      }
    }

    // 2. Fallback for smooth/gradual cheap tails when no sharp 2.2x gap exists
    if (suggestedMin == null && median >= 30 && min < median * 0.25) {
      const rawCut = Math.min(median * 0.35, p25 * 0.75);
      const cand = Math.max(10, Math.floor(rawCut / 5) * 5);
      if (cand > min && cand < median) suggestedMin = cand;
    }
  }

  const bucketCount = 20;
  // Accurate upper-tail clipping even for small samples (n <= 20) so 1 extreme outlier never collapses all items into 1 bucket
  const pHighRatio = prices.length <= 20 ? 0.9 : 0.95;
  const pHigh = prices[Math.min(prices.length - 1, Math.floor((prices.length - 1) * pHighRatio))];
  const iqr = Math.max(0, p75 - p25);
  const outlierFence = iqr > 0 ? Math.max(pHigh * 2.5, p75 + iqr * 3) : pHigh * 2.5;
  let chartMax = max;
  if (prices.length >= 4 && pHigh > 0 && max > outlierFence) {
    chartMax = pHigh > min ? pHigh * 1.15 : Math.max(min * 1.15, min + 1);
  }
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
