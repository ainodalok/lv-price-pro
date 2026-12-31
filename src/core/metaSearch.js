// Opt-in Cross-Site Meta-Search Engine & Deterministic Offer Merger (Salidzini + KurPirkt)
// - Routes secondary aggregator HTML fetches through background MV3 proxy + Polite Fetch Gate v2
// - Zero external dependencies, zero ES2018 lookbehinds, zero circular imports

import { parseWithFallback } from '../adapters/fallbackParser.js';
import { kurpirktAdapter } from '../adapters/kurpirkt.js';
import { salidziniAdapter } from '../adapters/salidzini.js';
import { checkVariantVeto, normalizeSku } from './entityResolver.js';
import { canonicalCacheKey, runGatedFetch } from './fetchGate.js';
import { classifyResponseError } from './safety.js';
import { canonicalShop } from './shopNormalizer.js';
import { extractSkus, stripDiacritics } from './tokenizer.js';

const SECONDARY_CACHE_TTL_MS = 10 * 60 * 1000;
const SOURCE_ORDER = { salidzini: 0, kurpirkt: 1 };
const UNIT_COLLAPSE_RE =
  /(\d+(?:\.\d+)?)\s+(gb|tb|mb|mhz|ghz|hz|w|mm|cm|mah|ah|kg|ml|inch)(?=$|[^a-zа-я0-9])/g;
const NUMERIC_TOKEN_RE =
  /^\d+(?:\.\d+)?(?:gb|tb|mb|mhz|ghz|hz|w|mm|cm|mah|ah|kg|ml|inch)?$/;
const LAPTOP_DOMAIN_RE =
  /(?:^|[^a-zа-я0-9])(?:macbook|thinkpad|ideapad|legion|yoga|probook|elitebook|pavilion|victus|omen|zenbook|vivobook|aspire|nitro|latitude|inspiron|xps|laptop|notebook|portativais|klepjdator|keyboard|klaviatur|ноутбук|клавиатур)(?=$|[^a-zа-я0-9])/i;

function sendRuntimeMessage(payload) {
  if (typeof browser !== 'undefined' && typeof browser?.runtime?.sendMessage === 'function') {
    return Promise.resolve(browser.runtime.sendMessage(payload));
  }
  if (typeof chrome !== 'undefined' && typeof chrome?.runtime?.sendMessage === 'function') {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime?.lastError) {
            reject(new Error(chrome.runtime.lastError.message || 'Ошибка канала расширения'));
          } else {
            resolve(response);
          }
        });
      } catch (err) {
        reject(err);
      }
    });
  }
  return Promise.reject(new Error('Фоновый сервис расширения недоступен'));
}

export function getMetaSearchCapabilities() {
  const isUserscript = typeof GM !== 'undefined' || typeof GM_getValue === 'function';
  if (isUserscript) {
    return { canCrossOriginMetaFetch: false, isUserscript: true };
  }
  const hasRuntime =
    (typeof browser !== 'undefined' && typeof browser?.runtime?.sendMessage === 'function') ||
    (typeof chrome !== 'undefined' && typeof chrome?.runtime?.sendMessage === 'function');
  if (hasRuntime) {
    return { canCrossOriginMetaFetch: true, isUserscript: false };
  }
  return { canCrossOriginMetaFetch: false, isUserscript: false };
}

export function getSecondaryAdapter(primaryAdapter) {
  return primaryAdapter?.id === 'salidzini' ? kurpirktAdapter : salidziniAdapter;
}

export async function checkMetaSearchStatus() {
  const caps = getMetaSearchCapabilities();
  if (!caps.canCrossOriginMetaFetch) {
    return { supported: false, granted: false, incognito: false };
  }
  try {
    const res = await sendRuntimeMessage({ type: 'LVPP_META_STATUS' });
    return {
      supported: Boolean(res?.supported),
      granted: Boolean(res?.granted),
      incognito: Boolean(res?.incognito),
    };
  } catch {
    return { supported: false, granted: false, incognito: false };
  }
}

export async function openMetaPermissionsTab() {
  const caps = getMetaSearchCapabilities();
  if (!caps.canCrossOriginMetaFetch) {
    return { ok: false };
  }
  try {
    const res = await sendRuntimeMessage({ type: 'LVPP_OPEN_PERMS_TAB' });
    return { ok: Boolean(res?.ok) };
  } catch {
    return { ok: false };
  }
}

export function buildSecondarySearchUrl(primaryAdapter, query, serverMinPrice = null) {
  const adapter = primaryAdapter || salidziniAdapter;
  return adapter.buildCrossSiteUrl(query, '', serverMinPrice);
}

export async function fetchSecondaryAggregatorPage({
  primaryAdapter,
  query,
  serverMinPrice = null,
  pageNum = 1,
  signal,
  isUserInitiated = false,
  forceRefresh = false,
} = {}) {
  const secondaryAdapter = getSecondaryAdapter(primaryAdapter);
  const secondarySiteId = secondaryAdapter.id;
  const secondarySiteName = secondaryAdapter.name;

  const caps = getMetaSearchCapabilities();
  if (!caps.canCrossOriginMetaFetch) {
    return {
      ok: false,
      items: [],
      parsed: null,
      finalUrl: '',
      fromCache: false,
      secondarySiteId,
      secondarySiteName,
      isChallenge: false,
      isRateLimit: false,
      retryAfterMs: null,
      errorCode: 'UNSUPPORTED',
      message: 'Общий поиск S+K в одной вкладке доступен только в расширении для браузера',
    };
  }

  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    return {
      ok: false,
      items: [],
      parsed: null,
      finalUrl: '',
      fromCache: false,
      secondarySiteId,
      secondarySiteName,
      isChallenge: false,
      isRateLimit: false,
      retryAfterMs: null,
      errorCode: 'EMPTY_QUERY',
      message: 'Пустой поисковый запрос',
    };
  }

  const secondaryOrigin =
    secondarySiteId === 'kurpirkt' ? 'https://www.kurpirkt.lv' : 'https://www.salidzini.lv';
  const relSearch = secondaryAdapter.buildSearchUrl(cleanQuery, '', serverMinPrice);
  const baseUrlObj = new URL(relSearch, secondaryOrigin);
  const page = Number.isFinite(Number(pageNum)) && Number(pageNum) >= 1 ? Math.floor(Number(pageNum)) : 1;
  const targetUrl = secondaryAdapter.buildPageUrl(page, baseUrlObj);
  const targetUrlObj = new URL(targetUrl);

  let softError = null;

  try {
    const { fromCache, data } = await runGatedFetch({
      hostKey: targetUrlObj.hostname.toLowerCase(),
      cacheKey: canonicalCacheKey(targetUrl),
      ttlMs: SECONDARY_CACHE_TTL_MS,
      signal,
      isUserInitiated: Boolean(isUserInitiated),
      forceRefresh: Boolean(forceRefresh),
      fetchFn: async (sig) => {
        if (sig?.aborted) {
          const abortErr = new Error('Операция отменена');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        let bgRes;
        try {
          bgRes = await sendRuntimeMessage({
            type: 'LVPP_CROSS_FETCH',
            url: targetUrl,
          });
        } catch (err) {
          softError = {
            errorCode: 'NETWORK_ERROR',
            message: String(err?.message || err),
            finalUrl: targetUrl,
          };
          return null;
        }

        if (sig?.aborted) {
          const abortErr = new Error('Операция отменена');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        if (!bgRes || typeof bgRes !== 'object') {
          softError = {
            errorCode: 'NETWORK_ERROR',
            message: 'Не получен ответ от фонового сервиса расширения',
            finalUrl: targetUrl,
          };
          return null;
        }

        if (bgRes.errorCode) {
          softError = {
            errorCode: bgRes.errorCode,
            message: bgRes.message || `Ошибка фонового запроса (${bgRes.errorCode})`,
            finalUrl: bgRes.finalUrl || targetUrl,
          };
          return null;
        }

        const finalUrl = bgRes.finalUrl || targetUrl;
        const html = typeof bgRes.html === 'string' ? bgRes.html : '';
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');

        const headerLookup = {
          get(name) {
            const key = String(name || '').toLowerCase();
            if (key === 'cf-mitigated') return bgRes.cfMitigated || '';
            if (key === 'retry-after') return bgRes.retryAfter || '';
            return '';
          },
        };

        const status = Number(bgRes.status || 0);
        const { isChallenge, isRateLimit, retryAfterMs } = classifyResponseError(
          { status, headers: headerLookup },
          doc
        );

        if (isChallenge) {
          const err = new Error(`Проверка безопасности ${secondarySiteName} (HTTP ${status})`);
          err.isChallenge = true;
          err.isRateLimit = false;
          err.status = status;
          err.url = finalUrl;
          err.retryAfterMs = retryAfterMs;
          throw err;
        }

        if (isRateLimit) {
          const err = new Error(`${secondarySiteName} временно ограничил частоту запросов (HTTP ${status})`);
          err.isChallenge = false;
          err.isRateLimit = true;
          err.status = status;
          err.url = finalUrl;
          err.retryAfterMs = retryAfterMs;
          throw err;
        }

        if (!bgRes.ok) {
          softError = {
            errorCode: 'HTTP_ERROR',
            message: `${secondarySiteName}: ошибка HTTP ${status}`,
            finalUrl,
          };
          return null;
        }

        const parsed = parseWithFallback(secondaryAdapter, doc, finalUrl);
        if (parsed?.canaryTriggered) {
          softError = {
            errorCode: 'PARSE_FAILED',
            message: `Не удалось разобрать выдачу ${secondarySiteName} (вёрстка изменилась)`,
            finalUrl,
          };
          return null;
        }

        const taggedItems = (parsed?.items || []).map((it) => ({
          ...it,
          source: it.source || secondarySiteId,
          canonicalShop: it.canonicalShop || canonicalShop(it.shop || '', it.shopUrl || ''),
          mergedSources: [secondarySiteId],
        }));

        return {
          parsed: { ...parsed, items: taggedItems },
          items: taggedItems,
          finalUrl,
        };
      },
    });

    if (softError) {
      return {
        ok: false,
        items: [],
        parsed: null,
        finalUrl: softError.finalUrl || targetUrl,
        fromCache: false,
        secondarySiteId,
        secondarySiteName,
        isChallenge: false,
        isRateLimit: false,
        retryAfterMs: null,
        errorCode: softError.errorCode,
        message: softError.message,
      };
    }

    const items = Array.isArray(data?.items)
      ? data.items.map((it) => ({
          ...it,
          mergedSources: Array.isArray(it.mergedSources) && it.mergedSources.length
            ? [...it.mergedSources]
            : [secondarySiteId],
        }))
      : [];

    return {
      ok: true,
      items,
      parsed: data?.parsed || null,
      finalUrl: data?.finalUrl || targetUrl,
      fromCache: Boolean(fromCache),
      secondarySiteId,
      secondarySiteName,
      isChallenge: false,
      isRateLimit: false,
      retryAfterMs: null,
      errorCode: null,
      message: '',
    };
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      return {
        ok: false,
        aborted: true,
        items: [],
        parsed: null,
        finalUrl: targetUrl,
        fromCache: false,
        secondarySiteId,
        secondarySiteName,
        isChallenge: false,
        isRateLimit: false,
        retryAfterMs: null,
        errorCode: 'ABORTED',
        message: 'Запрос отменён',
      };
    }

    const isChallenge = Boolean(err?.isChallenge);
    const isRateLimit = Boolean(err?.isRateLimit);
    return {
      ok: false,
      items: [],
      parsed: null,
      finalUrl: err?.url || targetUrl,
      fromCache: false,
      secondarySiteId,
      secondarySiteName,
      isChallenge,
      isRateLimit,
      retryAfterMs: err?.retryAfterMs ?? null,
      errorCode: isChallenge ? 'CHALLENGE' : isRateLimit ? 'RATE_LIMIT' : 'NETWORK_ERROR',
      message: String(err?.message || err),
    };
  }
}

// ==================== DETERMINISTIC CROSS-SITE OFFER MERGER ====================

function sortSources(sources) {
  const uniq = [...new Set(sources.filter(Boolean))];
  uniq.sort((a, b) => {
    const oa = SOURCE_ORDER[a] ?? 99;
    const ob = SOURCE_ORDER[b] ?? 99;
    if (oa !== ob) return oa - ob;
    return String(a).localeCompare(String(b));
  });
  return uniq;
}

function getShopBucketKey(item) {
  const key = (
    item?.canonicalShop ||
    canonicalShop(item?.shop || '', item?.shopUrl || '') ||
    ''
  )
    .toLowerCase()
    .trim();
  if (!key || key === 'nezinams' || key === 'nezināms') return '';
  return key;
}

function extractEntitySkuKeys(item) {
  const keys = new Set();
  if (item?._entityKey) {
    keys.add(String(item._entityKey).toUpperCase());
  }
  const domain = LAPTOP_DOMAIN_RE.test(stripDiacritics(`${item?.title || ''} ${item?.category || ''}`))
    ? 'laptop'
    : 'generic';
  const rawSkus = Array.isArray(item?.skus) && item.skus.length ? item.skus : extractSkus(item?.title || '');
  for (const raw of rawSkus) {
    const norm = normalizeSku(raw, domain);
    if (norm.entitySkuKey) keys.add(norm.entitySkuKey);
  }
  return keys;
}

function tokenizeTitleForMerge(title) {
  const norm = stripDiacritics(title || '').replace(UNIT_COLLAPSE_RE, '$1$2');
  const rawTokens = norm.match(/[a-zа-я0-9]+(?:\.[0-9]+)?/g) || [];
  const jaccardTokens = new Set();
  const numericTokens = new Set();
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    if (tok.length >= 2) jaccardTokens.add(tok);
    if (NUMERIC_TOKEN_RE.test(tok)) numericTokens.add(tok);
  }
  return { jaccardTokens, numericTokens };
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const val of a) {
    if (!b.has(val)) return false;
  }
  return true;
}

function hasSharedKey(a, b) {
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const val of small) {
    if (large.has(val)) return true;
  }
  return false;
}

function jaccardSimilarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const val of small) {
    if (large.has(val)) inter++;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

function pricesMatch(pa, pb) {
  if (typeof pa !== 'number' || typeof pb !== 'number') return false;
  if (!Number.isFinite(pa) || !Number.isFinite(pb) || pa <= 0 || pb <= 0) return false;
  const tolerance = Math.max(0.5, 0.02 * Math.min(pa, pb));
  return Math.abs(pa - pb) <= tolerance;
}

function mergeBadges(salBadges, kpBadges) {
  const out = [];
  const seen = new Set();
  for (const list of [salBadges, kpBadges]) {
    if (!Array.isArray(list)) continue;
    for (const badge of list) {
      if (!badge || !badge.label) continue;
      if (seen.has(badge.label)) continue;
      seen.add(badge.label);
      out.push(badge);
    }
  }
  return out;
}

function mergeSkus(salSkus, kpSkus) {
  const out = [];
  const seen = new Set();
  for (const list of [salSkus, kpSkus]) {
    if (!Array.isArray(list)) continue;
    for (const sku of list) {
      const s = String(sku || '').trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function pickRicherStockText(kpStock, salStock) {
  const kp = String(kpStock || '').trim();
  const sal = String(salStock || '').trim();
  if (kp && (!sal || sal.toLowerCase() === 'ir')) return kp;
  if (sal && !kp) return sal;
  return kp.length >= sal.length ? kp : sal;
}

function mergeDeliverySummary(salSummary, kpSummary, mergedStockText) {
  const sal = String(salSummary || '').trim();
  const kp = String(kpSummary || '').trim();
  if (!sal) return kp;
  if (!kp) return sal;

  let base = sal.length >= kp.length ? sal : kp;
  if (mergedStockText && !base.includes('📦')) {
    base = `${base}  📦 ${mergedStockText}`;
  }
  return base;
}

function combineOfferPair(pri, sec) {
  const priSource = pri.source || 'salidzini';
  const secSource = sec.source || 'kurpirkt';
  const sal = priSource === 'salidzini' ? pri : secSource === 'salidzini' ? sec : null;
  const kp = priSource === 'kurpirkt' ? pri : secSource === 'kurpirkt' ? sec : null;

  const mergedSources = sortSources([
    ...(Array.isArray(pri.mergedSources) ? pri.mergedSources : [priSource]),
    ...(Array.isArray(sec.mergedSources) ? sec.mergedSources : [secSource]),
  ]);

  let primaryOffer = sal || pri;
  let secondaryOffer = primaryOffer === pri ? sec : pri;
  if (
    sal &&
    kp &&
    typeof kp.price === 'number' &&
    Number.isFinite(kp.price) &&
    typeof sal.price === 'number' &&
    Number.isFinite(sal.price) &&
    kp.price < sal.price
  ) {
    primaryOffer = kp;
    secondaryOffer = sal;
  }

  const primaryUrl = primaryOffer.url || secondaryOffer.url || '';
  const secondaryUrl =
    secondaryOffer.url && secondaryOffer.url !== primaryUrl ? secondaryOffer.url : '';

  const stockText = pickRicherStockText(kp?.stockText, sal?.stockText);
  const inStock = Boolean(kp?.inStock || sal?.inStock || pri.inStock || sec.inStock);
  const deliveryCost =
    sal?.deliveryCost != null
      ? sal.deliveryCost
      : kp?.deliveryCost != null
        ? kp.deliveryCost
        : pri.deliveryCost ?? sec.deliveryCost ?? null;
  const deliveryDaysMin =
    sal?.deliveryDaysMin != null
      ? sal.deliveryDaysMin
      : kp?.deliveryDaysMin != null
        ? kp.deliveryDaysMin
        : pri.deliveryDaysMin ?? sec.deliveryDaysMin ?? null;
  const deliveryDaysMax =
    sal?.deliveryDaysMax != null
      ? sal.deliveryDaysMax
      : kp?.deliveryDaysMax != null
        ? kp.deliveryDaysMax
        : pri.deliveryDaysMax ?? sec.deliveryDaysMax ?? null;
  const deliverySummary = mergeDeliverySummary(
    sal?.deliverySummary ?? pri.deliverySummary,
    kp?.deliverySummary ?? sec.deliverySummary,
    stockText
  );

  const image = sal?.image || kp?.image || pri.image || sec.image || '';
  const fullImage = sal?.fullImage || kp?.fullImage || pri.fullImage || sec.fullImage || image;

  return {
    ...pri,
    source: primaryOffer.source || priSource,
    price: primaryOffer.price ?? secondaryOffer.price ?? pri.price,
    url: primaryUrl,
    secondaryUrl,
    secondarySource: secondaryUrl
      ? secondaryOffer.source || (primaryOffer === pri ? secSource : priSource)
      : '',
    canonicalShop: getShopBucketKey(pri) || getShopBucketKey(sec) || pri.canonicalShop || '',
    shopUrl: sal?.shopUrl || pri.shopUrl || kp?.shopUrl || sec.shopUrl || '',
    category: pri.category || sec.category || '',
    rating: sal?.rating ?? kp?.rating ?? pri.rating ?? null,
    reviews: sal?.reviews || kp?.reviews || pri.reviews || '',
    serviceFee: sal?.serviceFee ?? kp?.serviceFee ?? pri.serviceFee ?? null,
    freeShippingThreshold:
      sal?.freeShippingThreshold ?? kp?.freeShippingThreshold ?? pri.freeShippingThreshold ?? null,
    pickupAvailable: Boolean(sal?.pickupAvailable || kp?.pickupAvailable || pri.pickupAvailable || sec.pickupAvailable),
    pickupFee: sal?.pickupFee ?? kp?.pickupFee ?? pri.pickupFee ?? null,
    pickupDaysMin: sal?.pickupDaysMin ?? kp?.pickupDaysMin ?? pri.pickupDaysMin ?? null,
    pickupDaysMax: sal?.pickupDaysMax ?? kp?.pickupDaysMax ?? pri.pickupDaysMax ?? null,
    nativeUnitPrice: sal?.nativeUnitPrice ?? kp?.nativeUnitPrice ?? pri.nativeUnitPrice ?? null,
    isRecommended: Boolean(sal?.isRecommended || kp?.isRecommended || pri.isRecommended || sec.isRecommended),
    isVatZero: Boolean(sal?.isVatZero || kp?.isVatZero || pri.isVatZero || sec.isVatZero),
    image,
    fullImage,
    stockText,
    inStock,
    deliveryCost,
    deliveryDaysMin,
    deliveryDaysMax,
    deliverySpeed: sal?.deliverySpeed ?? kp?.deliverySpeed ?? pri.deliverySpeed ?? null,
    deliverySummary,
    badges: mergeBadges(sal?.badges ?? pri.badges, kp?.badges ?? sec.badges),
    skus: mergeSkus(sal?.skus ?? pri.skus, kp?.skus ?? sec.skus),
    mergedSources,
    _indexed: false,
    _index: undefined,
    _dedupKey: undefined,
    _entityKey: undefined,
    _historyKey: undefined,
    _specs: undefined,
    _unitPrice: undefined,
    _effPrice: undefined,
    _priceAnomaly: undefined,
    _ptacMatch: undefined,
    _isAccessory: undefined,
    _isHybridMarketplace: undefined,
    _isMarketplace: undefined,
    _modelOffers: undefined,
    _shopExtras: undefined,
  };
}

export function mergeCrossSiteOffers(primaryItems, secondaryItems) {
  const primaries = Array.isArray(primaryItems) ? primaryItems : [];
  const secondaries = Array.isArray(secondaryItems) ? secondaryItems : [];

  const result = [];
  const usedIds = new Set();
  const buckets = new Map();

  for (let i = 0; i < primaries.length; i++) {
    const raw = primaries[i];
    if (!raw || typeof raw !== 'object') continue;
    const src = raw.source || 'salidzini';
    const shopKey = getShopBucketKey(raw);
    const normalized = {
      ...raw,
      canonicalShop: raw.canonicalShop || shopKey,
      mergedSources: sortSources(
        Array.isArray(raw.mergedSources) && raw.mergedSources.length ? raw.mergedSources : [src]
      ),
    };
    const outIdx = result.length;
    result.push(normalized);
    if (normalized.id) usedIds.add(normalized.id);

    if (shopKey) {
      let list = buckets.get(shopKey);
      if (!list) {
        list = [];
        buckets.set(shopKey, list);
      }
      list.push({
        outIdx,
        matched: false,
        skuKeys: null,
        titleMeta: null,
      });
    }
  }

  let collisionSeq = 0;
  for (let j = 0; j < secondaries.length; j++) {
    const sec = secondaries[j];
    if (!sec || typeof sec !== 'object') continue;

    const secSource = sec.source || 'kurpirkt';
    const shopKey = getShopBucketKey(sec);
    const candidates = shopKey ? buckets.get(shopKey) : null;

    let bestEntry = null;
    let bestScore = -1;

    if (candidates && candidates.length > 0) {
      let secSkuKeys = null;
      let secTitleMeta = null;

      for (let c = 0; c < candidates.length; c++) {
        const entry = candidates[c];
        if (entry.matched) continue;

        const pri = result[entry.outIdx];
        if (Boolean(pri.isUsed) !== Boolean(sec.isUsed)) continue;
        if (Boolean(pri.isSponsored) !== Boolean(sec.isSponsored)) continue;
        if (!pricesMatch(pri.price, sec.price)) continue;
        if (checkVariantVeto(pri, sec).veto) continue;

        if (secSkuKeys === null) secSkuKeys = extractEntitySkuKeys(sec);
        if (entry.skuKeys === null) entry.skuKeys = extractEntitySkuKeys(pri);

        const skuMatched = hasSharedKey(entry.skuKeys, secSkuKeys);
        let score = -1;

        if (skuMatched) {
          score = 2.0 - Math.abs(pri.price - sec.price) / Math.max(1, Math.min(pri.price, sec.price));
        } else {
          if (entry.skuKeys.size > 0 && secSkuKeys.size > 0 && !skuMatched) continue;
          if (secTitleMeta === null) secTitleMeta = tokenizeTitleForMerge(sec.title);
          if (entry.titleMeta === null) entry.titleMeta = tokenizeTitleForMerge(pri.title);

          if (setsEqual(entry.titleMeta.numericTokens, secTitleMeta.numericTokens)) {
            const sim = jaccardSimilarity(entry.titleMeta.jaccardTokens, secTitleMeta.jaccardTokens);
            if (sim >= 0.72) {
              score = sim;
            }
          }
        }

        if (score > bestScore) {
          bestScore = score;
          bestEntry = entry;
        }
      }
    }

    if (bestEntry) {
      bestEntry.matched = true;
      result[bestEntry.outIdx] = combineOfferPair(result[bestEntry.outIdx], sec);
    } else {
      let id = sec.id || `meta_${secSource}_${++collisionSeq}`;
      while (usedIds.has(id)) {
        id = `meta_${secSource}_${++collisionSeq}_${sec.id || ''}`;
      }
      usedIds.add(id);
      result.push({
        ...sec,
        id,
        canonicalShop: sec.canonicalShop || shopKey,
        mergedSources: sortSources(
          Array.isArray(sec.mergedSources) && sec.mergedSources.length
            ? sec.mergedSources
            : [secSource]
        ),
      });
    }
  }

  return result;
}
