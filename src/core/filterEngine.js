// Hardened filtering, relevance scoring, deduplication, shop limits, and price histogram
// - Memoized accessory patterns & hoisted compatibility RegExp (1 compile per pipeline, not per item!)
// - Zero false positives on cross-site minRating (KurPirkt), negated query words (-case), or long titles
// - Single _shopExtras spoiler attached only to the last shown item per shop

import {
  ACCESSORY_BRANDS,
  ACCESSORY_CATEGORY_LEAVES,
  ACCESSORY_PREPOSITIONS,
  ACCESSORY_STOPWORDS,
  HYBRID_MARKETPLACE_SHOPS,
} from './constants.js';
import { groupItemsByModel, normalizeSku } from './entityResolver.js';
import { matchPtacShop } from './ptacMatcher.js';
import { evaluateQuery, extractUpstreamQuery, parseQuery } from './queryParser.js';
import { canonicalShop } from './shopNormalizer.js';
import { buildFacetGroups, computeUnitPrice, extractSpecs, matchesSelectedFacets } from './specExtractor.js';
import { isFuzzySafePair, isOsaLe1 } from './stemmer.js';
import { buildSearchIndex, extractSkus, stripDiacritics } from './tokenizer.js';

const HYBRID_MARKETPLACE_SET = new Set(
  HYBRID_MARKETPLACE_SHOPS.map((s) => canonicalShop(s) || s.toLowerCase().trim()).filter(Boolean)
);

function getItemShopKey(item) {
  if (item.canonicalShop) return item.canonicalShop;
  const canon = canonicalShop(item.shop || '', item.shopUrl || '');
  if (canon) {
    item.canonicalShop = canon;
    return canon;
  }
  return (item.shop || 'unknown').toLowerCase().trim() || 'unknown';
}

function normalizeShopSet(list) {
  const out = new Set();
  for (const raw of list || []) {
    if (typeof raw !== 'string') continue;
    const canon = canonicalShop(raw) || raw.toLowerCase().trim();
    if (canon) out.add(canon);
  }
  return out;
}

function parseReviewCount(reviewsCount) {
  if (typeof reviewsCount === 'number') {
    return Number.isFinite(reviewsCount) && reviewsCount > 0 ? reviewsCount : 0;
  }
  if (typeof reviewsCount !== 'string') return 0;
  const cleaned = reviewsCount.replace(/\u00a0/g, ' ').replace(/(\d)\s+(?=\d{3}\b)/g, '$1').trim();
  if (!cleaned) return 0;
  const m = cleaned.match(/(\d+(?:[.,]\d+)?)\s*([km])?/i);
  if (!m) return 0;
  let val = Number(m[1].replace(',', '.'));
  if (!Number.isFinite(val) || val < 0) return 0;
  const suffix = (m[2] || '').toLowerCase();
  if (suffix === 'k') val *= 1000;
  else if (suffix === 'm') val *= 1000000;
  return val;
}

/**
 * Bayesian damped shop rating: (R * v + 3.8 * 25) / (v + 25).
 * Prevents 2-review 5.0★ shops from outranking 9.3K-review 4.8★ shops.
 */
export function computeBayesianRating(rating, reviewsCount) {
  const R = Number(rating);
  if (rating == null || !Number.isFinite(R) || R <= 0) return 0;
  const v = parseReviewCount(reviewsCount);
  return (R * v + 3.8 * 25) / (v + 25);
}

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

// Spare-part / consumable head nouns: when user explicitly searches these, disable accessory brand/prep/cat/price penalties
const SPARE_PART_PREFIXES = [
  'akumulator', 'baterij', 'filtr', 'ekran', 'displej', 'kabel', 'ladetaj',
  'termopast', 'microsd', 'pult', 'rezerv', 'siksn', 'adapter',
  'аккумулятор', 'батаре', 'фильтр', 'кабел', 'термопаст', 'экран', 'диспле', 'пульт', 'зарядк', 'зарядн',
  'battery', 'filter', 'cable', 'charger', 'thermal', 'remote', 'spare', 'replacement', 'strap',
];

// Soft stopwords (can appear incidentally on main products at upper-cluster prices -> +0.45 in cohort vs +0.70 strong)
const SOFT_STOPWORD_VALUES = new Set([
  'case', 'cover', 'kabelis', 'kabeli', 'vads', 'cable', 'charger', 'ladetaj', 'turetaj',
  'holder', 'siksn', 'stativ', 'rezerves', 'detala', 'replacement', 'spare part',
  'power adapter', 'wall mount', 'sticker', 'skin',
  'кабель', 'зарядк', 'зарядное', 'ремеш', 'держател', 'стекло', 'ladowark',
]);

// Compatibility prepositions must NEVER include possession words ("with" / "ar" / "с")
const FORBIDDEN_PREPOSITIONS = new Set(['with', 'ar', 'с', 'c']);

// Marketing phrases preceding "for" that must NOT trigger compatibility-preposition penalty
const MARKETING_PREP_LEFT_RE =
  /(?:built|made|designed|engineered|ready|need|optimized|ideal|perfect|best|created|compatible\s+with|izstradat[a-z]*|radit[a-z]*)\s*$/i;

// Main-product bundle/gift connectors ("+ silikona vāciņš dāvanā", "komplektā ar ...", "в подарок", "with free")
const EXPLICIT_BUNDLE_CONNECTOR_RE =
  /(?:\s+komplekta\s+ar\s+|\s+в\s+комплекте\s+с\s+|\s+в\s+подарок\b|\s+с\s+подарком\b|\s+with\s+free\s+|\s+ar\s+davanu\s+)/i;
const GIFT_WORD_RE = /(?:^|[^a-zа-я0-9])(?:davana|davanu|davanam|подарок|подарк|free|bonus|bezmaksas)(?=$|[^a-zа-я0-9])/i;
const LAPTOP_KB_DOMAIN_RE =
  /(?:^|[^a-zа-я0-9])(?:macbook|thinkpad|ideapad|legion|yoga|probook|elitebook|pavilion|victus|omen|zenbook|vivobook|aspire|swift|nitro|predator|latitude|inspiron|xps|vostro|katana|stealth|laptop|notebook|portativais|klepjdator|keyboard|klaviatur|ноутбук|клавиатур)(?=$|[^a-zа-я0-9])/i;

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

function matchPatternsDetailed(patterns, tokens, phrasePadded, qTokens, qNormPadded) {
  let matched = false;
  let strong = false;
  let nonUmbrella = false;
  for (const pat of patterns) {
    if (isPatternExemptedByQuery(pat, qTokens, qNormPadded)) continue;
    let hit = false;
    if (pat.kind === 'phrase_regex') {
      hit = pat.regex.test(phrasePadded);
    } else if (pat.kind === 'phrase') {
      hit = phrasePadded.includes(` ${pat.value} `);
    } else if (pat.kind === 'prefix') {
      for (const t of tokens) {
        if (t.startsWith(pat.value)) { hit = true; break; }
      }
    } else if (tokens.has(pat.value)) {
      hit = true;
    }
    if (hit) {
      matched = true;
      if (!SOFT_STOPWORD_VALUES.has(pat.value)) strong = true;
      if (!GENERIC_UMBRELLA_CATEGORIES.has(pat.value)) nonUmbrella = true;
      if (strong && nonUmbrella) break;
    }
  }
  return { matched, strong, nonUmbrella };
}

function matchPatternsInIndex(patterns, tokens, phrasePadded, qTokens, qNormPadded) {
  return matchPatternsDetailed(patterns, tokens, phrasePadded, qTokens, qNormPadded).matched;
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
        .filter((p) => p.length >= 2 && !FORBIDDEN_PREPOSITIONS.has(p))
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
    `(?:^|[^a-zа-я0-9])(?:${escapedPreps})\\s+(?:[a-zа-я0-9-]+\\s+){0,2}(?:${escapedWords})(?=$|[^a-zа-я0-9])`,
    'g'
  );
}

function matchesCompatibilityPrep(phraseText, compatRegex) {
  if (!compatRegex || !phraseText) return false;
  compatRegex.lastIndex = 0;
  let m;
  let hit = false;
  while ((m = compatRegex.exec(phraseText)) !== null) {
    const left = phraseText.slice(Math.max(0, m.index - 24), m.index + 1);
    if (!MARKETING_PREP_LEFT_RE.test(left)) {
      hit = true;
      break;
    }
  }
  compatRegex.lastIndex = 0;
  return hit;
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
    item._catLeafNorm = leaf;
    item._catLeafPadded = leaf ? ` ${leaf} ` : '';
    item._catLeafTokens = leaf
      ? new Set(leaf.replace(/[^a-zа-я0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean))
      : null;
    const shopKey = getItemShopKey(item);
    // Preserve decimal dots in dedup key so "1.5m" != "15m"
    const titleKey = item._index.phraseText.replace(/[^a-z0-9а-я.]+/g, '');
    const priceKey = item.price != null ? Math.round(item.price * 100) : 'na';
    item._dedupKey = `${shopKey}|${titleKey}|${priceKey}|${item.isUsed ? 1 : 0}`;
  }
  return item;
}

function resolveEffectiveShipping(item, deliveryMode = 'courier') {
  if (deliveryMode === 'pickup' && item.pickupAvailable) {
    if (item.pickupFee != null && Number.isFinite(item.pickupFee) && item.pickupFee >= 0) {
      return item.pickupFee;
    }
    return null;
  }
  if (
    item.freeShippingThreshold != null &&
    Number.isFinite(item.freeShippingThreshold) &&
    item.price != null &&
    Number.isFinite(item.price) &&
    item.price >= item.freeShippingThreshold
  ) {
    return 0;
  }
  if (item.deliveryCost != null && Number.isFinite(item.deliveryCost) && item.deliveryCost >= 0) {
    return item.deliveryCost;
  }
  return null;
}

export function isDeliveryCostUnknown(item, includeDelivery, deliveryMode = 'courier') {
  if (!includeDelivery) return false;
  return resolveEffectiveShipping(item, deliveryMode) === null;
}

export function getEffectivePrice(item, includeDelivery, deliveryMode = 'courier') {
  if (item.price == null || !Number.isFinite(item.price)) return null;
  if (!includeDelivery) return item.price;
  let total = item.price;
  const shipping = resolveEffectiveShipping(item, deliveryMode);
  if (shipping != null && shipping > 0) {
    total += shipping;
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
  // If user explicitly searched for an accessory stopword, accessory brand, or spare-part head noun
  // (e.g. "iphone 17 vāciņš", "usb-c kabelis", "akumulators", "filtrs", "termopasta", "microsd 64gb"),
  // disable brand/preposition/category/price penalties so we never hide what they asked for!
  const queryHitsSparePart = [...tokens].some((qt) =>
    SPARE_PART_PREFIXES.some((pref) => qt === pref || qt.startsWith(pref))
  );
  const queryTargetsAccessory =
    queryHitsSparePart ||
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

function extractHeadSpan(indexed, ctx) {
  const normRaw = stripDiacritics(indexed.title || '').replace(/\s+/g, ' ').trim();
  let leftCut = null;

  const connM = EXPLICIT_BUNDLE_CONNECTOR_RE.exec(normRaw);
  if (connM && connM.index > 3) {
    leftCut = normRaw.slice(0, connM.index).trim();
  } else {
    const plusIdx = normRaw.indexOf('+');
    if (plusIdx > 3) {
      const leftPart = normRaw.slice(0, plusIdx).trim();
      const rightPart = normRaw.slice(plusIdx + 1).trim();
      if (GIFT_WORD_RE.test(rightPart)) {
        leftCut = leftPart;
      }
    }
  }

  if (leftCut) {
    const headClean = leftCut.replace(/[^a-zа-я0-9.]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (headClean) {
      const headPadded = ` ${headClean} `;
      const headTokens = new Set(headClean.split(' '));
      // Only treat as main-product bundle if the headSpan itself is NOT already an accessory!
      const headHasStop = matchPatternsInIndex(ctx.stopPatterns, headTokens, headPadded, ctx.qTokens, ctx.qNormPadded);
      const headHasBrand = matchPatternsInIndex(ctx.brandPatterns, headTokens, headPadded, ctx.qTokens, ctx.qNormPadded);
      if (!headHasStop && !headHasBrand) {
        return { isMainBundle: true, phraseText: headClean, phrasePadded: headPadded, tokens: headTokens };
      }
    }
  }

  return {
    isMainBundle: false,
    phraseText: indexed._index.phraseText,
    phrasePadded: indexed._phrasePadded,
    tokens: indexed._index.tokens,
  };
}

function hasLexicalAccessorySignal(indexed, ctx) {
  const head = extractHeadSpan(indexed, ctx);
  const ex = stripExemptedPhrases(head.phrasePadded);
  const stopTokens = ex.matched ? ex.tokens : head.tokens;
  const stopPhrase = ex.matched ? ex.phrasePadded : head.phrasePadded;
  if (matchPatternsInIndex(ctx.stopPatterns, stopTokens, stopPhrase, ctx.qTokens, ctx.qNormPadded)) return true;
  if (ctx.queryTargetsAccessory) return false;
  if (matchPatternsInIndex(ctx.brandPatterns, head.tokens, head.phrasePadded, ctx.qTokens, ctx.qNormPadded)) return true;
  if (ctx.checkPrepositions && matchesCompatibilityPrep(head.phraseText, ctx.compatRegex)) return true;
  if (ctx.checkCategory && indexed._catLeafTokens) {
    const catHit = matchPatternsDetailed(ctx.categoryPatterns, indexed._catLeafTokens, indexed._catLeafPadded, ctx.qTokens, ctx.qNormPadded);
    if (catHit.matched && catHit.nonUmbrella) return true;
  }
  return false;
}

function medianSorted(arr) {
  const n = arr.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

/**
 * Pass 1 of Accessory Classifier v4: compute category entropy H(C) & asymmetric bimodal price split
 * (requires ruleHitRate_L >= 0.35 && ruleHitRate_L >= ruleHitRate_U + 0.25 so cheap genuine kettles/watches
 * vs luxury Smeg/Garmin NEVER trigger a false bimodal accessory split!).
 */
function computeCohortStats(items, ctx, includeDelivery, deliveryMode) {
  const pool = [];
  const catCounts = new Map();
  let categorizedCount = 0;

  for (let i = 0; i < items.length; i++) {
    const it = indexItem(items[i]);
    if (it.isSponsored || it.isUsed) continue;
    const p = getEffectivePrice(it, includeDelivery, deliveryMode);
    if (p == null || !Number.isFinite(p) || p <= 0) continue;
    pool.push({ item: it, price: p });
    if (it._catLeafNorm) {
      categorizedCount++;
      catCounts.set(it._catLeafNorm, (catCounts.get(it._catLeafNorm) || 0) + 1);
    }
  }

  let entropy = 1;
  if (categorizedCount >= 4) {
    entropy = 0;
    for (const c of catCounts.values()) {
      const prob = c / categorizedCount;
      entropy -= prob * Math.log2(prob);
    }
  }
  const lowEntropy = categorizedCount >= 4 && entropy < 0.75;

  const n = pool.length;
  let hasAccessoryBimodalSplit = false;
  let bimodalCut = 0;
  let upperAnchor = 0;
  const mainCategories = new Set();

  if (n >= 6) {
    pool.sort((a, b) => a.price - b.price);
    const prices = pool.map((e) => e.price);

    let bestIdx = -1;
    let bestGapScore = 0;
    if (!ctx.queryTargetsAccessory) {
      const minUpper = Math.max(2, Math.min(4, Math.ceil(n * 0.1)));
      const minLower = Math.max(2, Math.floor(n * 0.1));
      for (let i = minLower; i <= n - minUpper; i++) {
        const pPrev = prices[i - 1];
        const pCur = prices[i];
        if (pPrev <= 0 || pCur < 35) continue;
        const ratio = pCur / pPrev;
        const diff = pCur - pPrev;
        if (ratio < 2.5 || diff < 20) continue;
        const medL = medianSorted(prices.slice(0, i));
        const medU = medianSorted(prices.slice(i));
        if (medL <= 0 || medU / medL < 4.0) continue;
        const gapScore = Math.log(ratio) * Math.log(pCur);
        if (gapScore > bestGapScore) {
          bestGapScore = gapScore;
          bestIdx = i;
        }
      }
    }

    if (bestIdx !== -1) {
      const lower = pool.slice(0, bestIdx);
      const upper = pool.slice(bestIdx);
      let hitsL = 0;
      let hitsU = 0;
      for (const e of lower) if (hasLexicalAccessorySignal(e.item, ctx)) hitsL++;
      for (const e of upper) if (hasLexicalAccessorySignal(e.item, ctx)) hitsU++;
      const rateL = hitsL / lower.length;
      const rateU = hitsU / upper.length;
      if (rateL >= 0.35 && rateL >= rateU + 0.25) {
        hasAccessoryBimodalSplit = true;
        bimodalCut = Math.sqrt(prices[bestIdx - 1] * prices[bestIdx]);
        upperAnchor = medianSorted(prices.slice(bestIdx));
        const uCats = new Map();
        for (const e of upper) {
          const leaf = e.item._catLeafNorm;
          if (!leaf) continue;
          const isAccLeaf = matchPatternsDetailed(ctx.categoryPatterns, e.item._catLeafTokens, e.item._catLeafPadded, ctx.qTokens, ctx.qNormPadded).matched;
          if (!isAccLeaf) uCats.set(leaf, (uCats.get(leaf) || 0) + 1);
        }
        for (const [leaf, cnt] of uCats) {
          if (cnt / upper.length >= 0.25) mainCategories.add(leaf);
        }
      }
    }

    if (!hasAccessoryBimodalSplit) {
      upperAnchor = medianSorted(prices.slice(Math.floor(n / 2)));
      for (const [leaf, cnt] of catCounts) {
        if (cnt / categorizedCount >= 0.3) {
          const leafTokens = new Set(leaf.replace(/[^a-zа-я0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean));
          const isAccLeaf = matchPatternsDetailed(ctx.categoryPatterns, leafTokens, ` ${leaf} `, ctx.qTokens, ctx.qNormPadded).matched;
          if (!isAccLeaf) mainCategories.add(leaf);
        }
      }
    }
  }

  return {
    hasStats: n >= 6,
    sampleCount: n,
    hasAccessoryBimodalSplit,
    bimodalCut,
    upperAnchor,
    entropy,
    lowEntropy,
    mainCategories,
  };
}

/**
 * Pass 2 additive scorer (S = w_stop + w_brand + w_prep + w_cat + w_price + w_guard, threshold >= 0.65).
 * Works both standalone (unit tests) and with full Pass-1 cohort stats inside applyPipeline().
 */
export function isLikelyAccessory(item, queryContext = '', options = null) {
  const ctx = options?._compiledCtx || buildAccessoryContext(queryContext, options);
  const cohort = options?._cohort || null;
  const hasCohort = Boolean(cohort && cohort.hasStats);
  const indexed = indexItem(item);

  const head = extractHeadSpan(indexed, ctx);
  const exemption = stripExemptedPhrases(head.phrasePadded);
  const stopTokens = exemption.matched ? exemption.tokens : head.tokens;
  const stopPhrase = exemption.matched ? exemption.phrasePadded : head.phrasePadded;

  // 1. Stopwords in headSpan (after stripping exemptions & main-product bundle tails)
  const stopRes = matchPatternsDetailed(ctx.stopPatterns, stopTokens, stopPhrase, ctx.qTokens, ctx.qNormPadded);
  const price = indexed._effPrice ?? indexed.price;
  const isUpperPriceItem =
    hasCohort &&
    price != null &&
    Number.isFinite(price) &&
    price > 0 &&
    ((cohort.hasAccessoryBimodalSplit && price >= cohort.bimodalCut) ||
      (cohort.upperAnchor >= 100 && price >= 0.5 * cohort.upperAnchor));
  const wStop = stopRes.matched ? (stopRes.strong || !isUpperPriceItem ? 0.7 : 0.45) : 0;

  if (ctx.queryTargetsAccessory) {
    return wStop >= 0.65;
  }

  // 2. Pure accessory-only brands in headSpan
  const wBrand = matchPatternsInIndex(ctx.brandPatterns, head.tokens, head.phrasePadded, ctx.qTokens, ctx.qNormPadded)
    ? 0.65
    : 0;

  // 3. Compatibility prepositions in headSpan ("for/priekš/do/na/для" — never "with/ar/с")
  const wPrep =
    ctx.checkPrepositions && matchesCompatibilityPrep(head.phraseText, ctx.compatRegex)
      ? (hasCohort ? 0.55 : 0.65)
      : 0;

  // 4. Category leaf check (umbrella "Piederumi"/"Aksesuāri" disabled on exemptions or low entropy)
  let wCat = 0;
  if (ctx.checkCategory && indexed._catLeafTokens) {
    const catRes = matchPatternsDetailed(
      ctx.categoryPatterns,
      indexed._catLeafTokens,
      indexed._catLeafPadded,
      ctx.qTokens,
      ctx.qNormPadded
    );
    if (catRes.matched) {
      if (catRes.nonUmbrella) {
        wCat = hasCohort ? 0.5 : 0.65;
      } else if (!exemption.matched && !cohort?.lowEntropy) {
        wCat = 0.25;
      }
    }
  }

  // 5. Bimodal cohort price signal & upper-cluster damper
  let wPrice = 0;
  const inMainCat = Boolean(indexed._catLeafNorm && cohort?.mainCategories?.has(indexed._catLeafNorm));
  if (hasCohort && price != null && Number.isFinite(price) && price > 0 && cohort.upperAnchor > 0) {
    const ratio = price / cohort.upperAnchor;
    if (cohort.hasAccessoryBimodalSplit && !cohort.lowEntropy) {
      if (price < cohort.bimodalCut && ratio < 0.18) {
        wPrice = cohort.upperAnchor >= 300 && ratio < 0.04 && !inMainCat ? 0.65 : 0.4;
      } else if (ratio < 0.3) {
        wPrice = 0.2;
      } else if (price >= 0.65 * cohort.upperAnchor) {
        wPrice = -0.45;
      }
    } else if (!cohort.lowEntropy && cohort.upperAnchor >= 100 && price >= 0.65 * cohort.upperAnchor) {
      wPrice = -0.45;
    }
  }

  // 6. Protective guards (main bundle, genuine exemption without remaining stopword, main category upper item)
  let wGuard = 0;
  if (head.isMainBundle) wGuard -= 0.55;
  if (exemption.matched && !stopRes.matched) wGuard -= 0.4;
  if (inMainCat && cohort?.upperAnchor > 0 && price != null && price >= 0.5 * cohort.upperAnchor) {
    wGuard -= 0.3;
  }

  return wStop + wBrand + wPrep + wCat + wPrice + wGuard >= 0.65;
}

export function applyPipeline(rawItems, state) {
  const {
    localQuery = '',
    baseQuery = '',
    siteSupportsRatings = true,
    siteSupportsPickup = true,
    allowRegexInLocalQuery = true,
    hideSponsored = true,
    hideAccessories = false,
    hideUsed = false,
    deduplicate = true,
    groupByModel = false,
    selectedFacets = null,
    maxPerShop = 0,
    includeDeliveryInPrice = false,
    deliveryMode = 'courier',
    hideVatZero = false,
    onlyPickup = false,
    hidePtacListed = false,
    shopLegalMap = null,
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
  const effectiveOnlyPickup = siteSupportsPickup ? onlyPickup : false;
  const effectiveDeliveryMode = siteSupportsPickup ? deliveryMode : 'courier';

  const parsedLocal = parseQuery(localQuery, { allowRegex: allowRegexInLocalQuery });
  const parsedBase = parseQuery(baseQuery, { allowRegex: false });
  const blacklistSet = normalizeShopSet(blacklistedShops);
  const trustedSet = normalizeShopSet(trustedShops);
  const hiddenSet = normalizeShopSet(sessionHiddenShops);
  const onlySet = normalizeShopSet(sessionOnlyShops);

  // Pass 1: Compile accessory rules ONCE + compute cohort stats (entropy H(C) & bimodal split)
  const fullQueryContext = `${baseQuery} ${localQuery}`.trim();
  const compiledAccCtx = buildAccessoryContext(fullQueryContext, {
    accessoryStopwords,
    accessoryBrands,
    accessoryPrepositions,
    accessoryCategories,
    accessoryCheckPrepositions,
    accessoryCheckCategory,
  });
  const cohortStats = computeCohortStats(rawItems, compiledAccCtx, includeDeliveryInPrice, effectiveDeliveryMode);
  const accessoryCtx = { _compiledCtx: compiledAccCtx, _cohort: cohortStats };

  let sponsoredCount = 0;
  let accessoryCount = 0;
  let accessoryHiddenCount = 0;
  let usedCount = 0;
  let vatZeroCount = 0;
  let vatZeroFilteredCount = 0;
  let pickupCount = 0;
  let pickupFilteredCount = 0;
  let ptacMatchedCount = 0;
  let ptacFilteredCount = 0;
  let stockFilteredCount = 0;
  let ratingFilteredCount = 0;
  let localQueryFilteredCount = 0;
  let blacklistedCount = 0;
  let trustedFilteredCount = 0;
  let sessionShopFilteredCount = 0;
  let facetFilteredCount = 0;
  let priceFilteredCount = 0;
  let groupedCount = 0;
  let loadedMinPrice = Infinity;
  let loadedMaxPrice = 0;

  // Step 1: Index + annotate PTAC/marketplace/delivery/specs/entity + Pass 2 accessory scoring + core filters
  const preShopItems = [];
  for (const raw of rawItems) {
    const item = indexItem(raw);
    const shopKey = getItemShopKey(item);
    const legalInfo =
      shopLegalMap instanceof Map
        ? shopLegalMap.get(shopKey)
        : shopLegalMap && typeof shopLegalMap === 'object'
          ? shopLegalMap[shopKey]
          : null;

    item._ptacMatch = matchPtacShop(item.shop, item.shopUrl, legalInfo?.regNr || null);
    item._isMarketplace = HYBRID_MARKETPLACE_SET.has(shopKey);
    item._effectiveDelivery = includeDeliveryInPrice ? resolveEffectiveShipping(item, effectiveDeliveryMode) : null;
    item._hasUnknownDelivery = isDeliveryCostUnknown(item, includeDeliveryInPrice, effectiveDeliveryMode);

    const effPrice = getEffectivePrice(item, includeDeliveryInPrice, effectiveDeliveryMode);
    item._effPrice = effPrice;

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

    // Always count live facet totals across non-sponsored/non-used items even when toggles are OFF
    const isNonSponsoredNonUsed = !item.isSponsored && !item.isUsed;
    if (isNonSponsoredNonUsed) {
      if (item.isVatZero) vatZeroCount++;
      if (item.pickupAvailable) pickupCount++;
      if (item._ptacMatch) ptacMatchedCount++;
    }

    const isAcc = isLikelyAccessory(item, '', accessoryCtx);
    item._isAccessory = isAcc;
    if (isAcc) {
      accessoryCount++;
      if (hideAccessories) {
        accessoryHiddenCount++;
        continue;
      }
    }

    if (hideVatZero && item.isVatZero) {
      vatZeroFilteredCount++;
      continue;
    }
    if (effectiveOnlyPickup && !item.pickupAvailable) {
      pickupFilteredCount++;
      continue;
    }
    if (hidePtacListed && item._ptacMatch) {
      ptacFilteredCount++;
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

    // Lazy spec extraction & two-level SKU entity key
    if (!item._specs) {
      item._specs = extractSpecs(item, fullQueryContext);
    }
    if (item._entityKey === undefined) {
      const skus = Array.isArray(item.skus) && item.skus.length > 0 ? item.skus : extractSkus(item.title || '');
      if (!item.skus) item.skus = skus;
      if (skus[0]) {
        const domainNorm = stripDiacritics(`${item.title || ''} ${item.category || ''}`);
        const skuDomain = LAPTOP_KB_DOMAIN_RE.test(domainNorm) ? 'laptop' : (item._specs?.profile || 'generic');
        const normSku = normalizeSku(skus[0], skuDomain);
        item._entityKey = normSku.entitySkuKey;
        item._historyKey = normSku.historySkuKey;
      } else {
        item._entityKey = '';
        item._historyKey = '';
      }
    }

    preShopItems.push(item);
  }

  // Step 1b: Compute €/unit prices with cohort-median sanity check per unit type (rejects >10x / <0.1x outliers)
  const unitBuckets = new Map();
  for (const item of preShopItems) {
    const rawUp = computeUnitPrice(item, item._specs, null);
    item._unitPrice = rawUp;
    if (rawUp) {
      let arr = unitBuckets.get(rawUp.unit);
      if (!arr) { arr = []; unitBuckets.set(rawUp.unit, arr); }
      arr.push(rawUp.value);
    }
  }
  const cohortMedianByUnit = new Map();
  for (const [u, vals] of unitBuckets) {
    if (vals.length >= 5) {
      vals.sort((a, b) => a - b);
      cohortMedianByUnit.set(u, medianSorted(vals));
    }
  }
  if (cohortMedianByUnit.size > 0) {
    for (const item of preShopItems) {
      if (item._unitPrice && cohortMedianByUnit.has(item._unitPrice.unit)) {
        item._unitPrice = computeUnitPrice(item, item._specs, cohortMedianByUnit.get(item._unitPrice.unit));
      }
    }
  }

  // Step 2: Deduplicate exact same canonical shop + full normalized title + price + used status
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

  // Step 3: Collect canonical shop counts (and keep any active sessionOnlyShops visible even at count 0!)
  const shopMap = new Map();
  for (const item of dedupedItems) {
    const shopKey = getItemShopKey(item);
    let entry = shopMap.get(shopKey);
    if (!entry) {
      entry = {
        shop: item.shop || shopKey,
        shopKey,
        count: 0,
        minPrice: Infinity,
        rating: item.rating ?? null,
        reviews: item.reviews || '',
        isBlacklisted: blacklistSet.has(shopKey),
        isTrusted: trustedSet.has(shopKey),
        isMarketplace: HYBRID_MARKETPLACE_SET.has(shopKey),
        ptacMatch: item._ptacMatch || null,
        isSessionHidden: hiddenSet.has(shopKey),
        isSessionOnly: onlySet.has(shopKey),
      };
      shopMap.set(shopKey, entry);
    }
    entry.count++;
    const eff = getEffectivePrice(item, includeDeliveryInPrice, effectiveDeliveryMode);
    if (eff != null && eff < entry.minPrice) entry.minPrice = eff;
    if (item.rating != null && (entry.rating == null || item.rating > entry.rating)) {
      entry.rating = item.rating;
      entry.reviews = item.reviews || entry.reviews;
    }
    if (!entry.ptacMatch && item._ptacMatch) {
      entry.ptacMatch = item._ptacMatch;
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
        reviews: '',
        isBlacklisted: blacklistSet.has(selectedKey),
        isTrusted: trustedSet.has(selectedKey),
        isMarketplace: HYBRID_MARKETPLACE_SET.has(selectedKey),
        ptacMatch: matchPtacShop(selectedKey),
        isSessionHidden: hiddenSet.has(selectedKey),
        isSessionOnly: true,
      });
    }
  }

  // Step 4: Apply shop filters
  const postShopItems = [];
  for (const item of dedupedItems) {
    const shopKey = getItemShopKey(item);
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

  // Step 4b: Dynamic parametric facets with Baymard cross-filtering counts
  const facetGroups = buildFacetGroups(postShopItems, selectedFacets);
  const facetedItems = [];
  for (const item of postShopItems) {
    if (selectedFacets && !matchesSelectedFacets(item, selectedFacets)) {
      facetFilteredCount++;
      continue;
    }
    facetedItems.push(item);
  }

  // Step 5: Compute cohort price anomalies (Modified Z-score / MAD) & build price histogram BEFORE manual price slider filter
  computeCohortPriceAnomalies(facetedItems);
  const histogram = buildPriceHistogram(facetedItems, includeDeliveryInPrice, effectiveDeliveryMode);

  // Step 6: Apply price range filter
  const pricedItems = [];
  for (const item of facetedItems) {
    const eff = getEffectivePrice(item, includeDeliveryInPrice, effectiveDeliveryMode);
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
    item._effPrice = getEffectivePrice(item, includeDeliveryInPrice, effectiveDeliveryMode);
  }

  pricedItems.sort((a, b) => compareItems(a, b, effectiveSortBy, includeDeliveryInPrice));

  // Step 7b: Optional model-level grouping by exact entitySkuKey + 12-row Hard Variant Veto
  let workingItems = pricedItems;
  if (groupByModel) {
    workingItems = groupItemsByModel(pricedItems);
    groupedCount = Math.max(0, pricedItems.length - workingItems.length);
  }

  // Step 8: Optional max-per-shop collapsing — attach _shopExtras ONLY to the LAST shown card per shop!
  let finalItems = workingItems;
  let collapsedByShopLimit = 0;
  if (maxPerShop > 0) {
    const perShop = new Map();
    const visible = [];
    for (const item of workingItems) {
      if (item._modelShopCount > 1) {
        visible.push({ ...item, _shopExtras: null });
        continue;
      }
      const shopKey = getItemShopKey(item);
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
  const unitPricedCount = finalItems.reduce((acc, it) => acc + (it._unitPrice ? 1 : 0), 0);

  return {
    items: finalItems,
    shops,
    facetGroups,
    histogram,
    queryWarnings: parsedLocal.warnings || [],
    stats: {
      totalRaw: rawItems.length,
      totalVisible: finalItems.length,
      sponsoredCount,
      accessoryCount,
      accessoryHiddenCount,
      usedCount,
      vatZeroCount,
      vatZeroFilteredCount,
      pickupCount,
      pickupFilteredCount,
      ptacMatchedCount,
      ptacFilteredCount,
      stockFilteredCount,
      ratingFilteredCount,
      localQueryFilteredCount,
      blacklistedCount,
      trustedFilteredCount,
      sessionShopFilteredCount,
      facetFilteredCount,
      priceFilteredCount,
      duplicatesRemoved,
      groupedCount,
      collapsedByShopLimit,
      unitPricedCount,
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
        } else if (leaf.stem && leaf.stem.length >= 3 && idx.stems && idx.stems.has(leaf.stem)) {
          pts = 22;
        } else if (leaf.compact && leaf.compact.length >= 3 && !/^\d+(?:\.\d+)?$/.test(leaf.compact)) {
          let prefixHit = false;
          let fuzzyHit = false;
          for (const t of idx.tokens) {
            if (t.startsWith(leaf.compact)) {
              prefixHit = true;
              break;
            }
            if (!fuzzyHit && leaf.compact.length >= 5 && isFuzzySafePair(leaf.compact, t) && isOsaLe1(leaf.compact, t)) {
              fuzzyHit = true;
            }
          }
          if (prefixHit) {
            pts = 12;
          } else if (fuzzyHit) {
            pts = 18;
          } else if (leaf.compact.length >= 4 && /\d/.test(leaf.compact) && idx.phraseText.includes(leaf.compact)) {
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

function normalizedUnitSortValue(unitPrice) {
  if (!unitPrice || !Number.isFinite(unitPrice.value)) return Infinity;
  // Normalize 100GB to TB equivalent so 128GB & 1TB storage items compare fairly
  if (unitPrice.unit === '100GB') return unitPrice.value * 10;
  return unitPrice.value;
}

function compareItems(a, b, sortBy, includeDeliveryInPrice = false) {
  const pa = a._effPrice ?? Infinity;
  const pb = b._effPrice ?? Infinity;
  switch (sortBy) {
    case 'price_asc': {
      const diff = pa === pb ? 0 : pa - pb;
      if (includeDeliveryInPrice && Number.isFinite(pa) && Number.isFinite(pb) && Math.abs(diff) <= 0.01) {
        const ukA = a._hasUnknownDelivery ? 1 : 0;
        const ukB = b._hasUnknownDelivery ? 1 : 0;
        if (ukA !== ukB) return ukA - ukB;
      }
      return diff || (b._score || 0) - (a._score || 0);
    }
    case 'price_desc':
      return (b._effPrice ?? -1) - (a._effPrice ?? -1) || (b._score || 0) - (a._score || 0);
    case 'unit_price_asc': {
      const ua = normalizedUnitSortValue(a._unitPrice);
      const ub = normalizedUnitSortValue(b._unitPrice);
      if (ua !== ub) return ua - ub;
      return (pa === pb ? 0 : pa - pb) || (b._score || 0) - (a._score || 0);
    }
    case 'relevance':
      return (b._score || 0) - (a._score || 0) || (pa === pb ? 0 : pa - pb);
    case 'rating_desc': {
      const ba = computeBayesianRating(a.rating, a.reviews);
      const bb = computeBayesianRating(b.rating, b.reviews);
      return bb - ba || (b.rating ?? -1) - (a.rating ?? -1) || (pa === pb ? 0 : pa - pb);
    }
    case 'shop_asc':
      return (a.shop || '').localeCompare(b.shop || '') || (pa === pb ? 0 : pa - pb);
    default:
      return pa === pb ? 0 : pa - pb;
  }
}

/**
 * Cohort price anomaly detector (Modified Z-score using Median + MAD).
 * Flags suspiciously cheap listings (PVN 0% / used / refurb / bait traps) and strong genuine deals.
 * Requires n >= 5 eligible non-sponsored, non-used, non-accessory items.
 */
export function computeCohortPriceAnomalies(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return { eligibleCount: 0, median: null, mad: null, suspiciousCount: 0, goodDealCount: 0 };
  }

  const eligible = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    it._priceAnomaly = null;
    if (it.isSponsored || it.isUsed || it._isAccessory) continue;
    const p = it._effPrice !== undefined ? it._effPrice : it.price;
    if (p == null || !Number.isFinite(p) || p <= 0) continue;
    eligible.push({ item: it, price: p });
  }

  const n = eligible.length;
  if (n < 5) {
    return { eligibleCount: n, median: null, mad: null, suspiciousCount: 0, goodDealCount: 0 };
  }

  const sortedPrices = eligible.map((e) => e.price).sort((a, b) => a - b);
  const median = medianSorted(sortedPrices);
  if (!(median > 0)) {
    return { eligibleCount: n, median: null, mad: null, suspiciousCount: 0, goodDealCount: 0 };
  }

  const absDevs = sortedPrices.map((p) => Math.abs(p - median)).sort((a, b) => a - b);
  const mad = medianSorted(absDevs);
  const roundedMedian = Math.round(median * 100) / 100;
  const medianText = `${median.toFixed(2).replace('.', ',')} €`;

  let suspiciousCount = 0;
  let goodDealCount = 0;

  for (let i = 0; i < n; i++) {
    const { item, price: p } = eligible[i];
    const pctDiff = ((p - median) / median) * 100;
    const modZ = mad > 0 ? (0.6745 * (p - median)) / mad : (p < median ? -99 : 0);
    const roundedPct = Math.round(pctDiff);
    const roundedModZ = Math.round(modZ * 10) / 10;

    if ((mad > 0 && pctDiff <= -35 && modZ < -3.0) || (mad === 0 && pctDiff <= -40)) {
      item._priceAnomaly = {
        kind: 'suspicious_low',
        modZ: roundedModZ,
        pctDiff: roundedPct,
        median: roundedMedian,
        label: '⚠ аномально дёшево',
        tooltip: `Цена на ${Math.abs(roundedPct)}% ниже медианы (${medianText}) — проверьте PVN 0%, б/у, рефарб или сток`,
      };
      suspiciousCount++;
    } else if (!item.isVatZero && pctDiff <= -15 && pctDiff > -35 && modZ <= -1.2) {
      item._priceAnomaly = {
        kind: 'good_deal',
        modZ: roundedModZ,
        pctDiff: roundedPct,
        median: roundedMedian,
        label: `${roundedPct}% к медиане`,
        tooltip: `На ${Math.abs(roundedPct)}% выгоднее медианы выдачи (${medianText})`,
      };
      goodDealCount++;
    } else {
      item._priceAnomaly = null;
    }
  }

  return {
    eligibleCount: n,
    median: roundedMedian,
    mad: Math.round(mad * 100) / 100,
    suspiciousCount,
    goodDealCount,
  };
}

/**
 * Build a 20-bucket price distribution histogram (or single bucket when min === max)
 * + accurate even/odd median + outlier floor detection.
 */
export function buildPriceHistogram(items, includeDelivery, deliveryMode = 'courier') {
  const prices = items
    .map((it) => getEffectivePrice(it, includeDelivery, deliveryMode))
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
