// Exact & bounded Branch-and-Bound Internet Shopping Optimization Problem (ISOP) solver.
// Operates in integer eurocents on flat TypedArrays (zero heap allocations inside DFS recursion).
// Handles free-shipping thresholds, pickup mode/fees, non-waivable service fees (Apkalpošanas maksa),
// unknown delivery propagation, 1-opt / 2-opt / shop-consolidation warm-starts, and 3 checkout presets.
// Zero external deps, zero ES2018 lookbehinds.

import { canonicalShop } from './shopNormalizer.js';

const INF = 1e15;
const DEFAULT_MAX_CANDS_PER_SLOT = 15;
const DEFAULT_MIN_TOTAL_BUDGET = 25000;
const DEFAULT_TRUSTED_BUDGET = 15000;
const DEFAULT_TIME_BUDGET_MS = 12;

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function normalizeShopSet(list) {
  const out = new Set();
  if (!list) return out;
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const canon = canonicalShop(raw) || raw.toLowerCase().trim();
    if (canon) out.add(canon);
  }
  return out;
}

function extractOfferPriceCents(offer) {
  if (!offer || typeof offer !== 'object') return -1;
  if (offer.priceCents != null) {
    const n = Math.round(Number(offer.priceCents));
    return Number.isFinite(n) && n > 0 ? n : -1;
  }
  if (offer.price != null) {
    const p = Number(offer.price);
    return Number.isFinite(p) && p > 0 ? Math.round(p * 100) : -1;
  }
  return -1;
}

function extractNullableCents(centsVal, eurVal, minVal = 0) {
  if (centsVal != null) {
    const n = Math.round(Number(centsVal));
    if (Number.isFinite(n) && n >= minVal) return n;
  }
  if (eurVal != null) {
    const e = Number(eurVal);
    if (Number.isFinite(e) && e >= minVal / 100) return Math.round(e * 100);
  }
  return -1;
}

function filterAndNormalizeSlots(slots, filterOpts) {
  const {
    blacklistSet,
    trustedSet,
    hideUsed,
    onlyInStock,
    minRating,
    trustedOnly,
    maxCandidatesPerSlot,
  } = filterOpts;

  const trustedMinRating = Math.max(minRating || 0, 4.0);
  const K = slots.length;
  const perSlotBest = new Array(K);
  const shopCoverage = new Map();

  for (let k = 0; k < K; k++) {
    const slot = slots[k];
    const offers = Array.isArray(slot?.offers) ? slot.offers : [];
    const byShop = new Map();

    for (let i = 0; i < offers.length; i++) {
      const raw = offers[i];
      if (!raw || raw.isSponsored) continue;
      if (hideUsed && raw.isUsed) continue;
      if (onlyInStock && raw.inStock === false) continue;

      const priceCents = extractOfferPriceCents(raw);
      if (priceCents <= 0) continue;

      const shop =
        canonicalShop(raw.shop || '', raw.shopUrl || '') ||
        String(raw.shop || '').toLowerCase().trim();
      if (!shop || blacklistSet.has(shop)) continue;

      const rating =
        raw.rating != null && Number.isFinite(Number(raw.rating)) ? Number(raw.rating) : null;
      if (minRating > 0 && rating != null && rating < minRating) continue;

      if (trustedOnly) {
        const isTrusted = trustedSet.has(shop);
        const meetsRating = rating != null && rating >= trustedMinRating;
        if (!isTrusted && !meetsRating) continue;
      }

      const normOffer = {
        slotId: slot.id || `slot_${k}`,
        slotLabel: slot.label || '',
        shop,
        shopLabel: (typeof raw.shopLabel === 'string' && raw.shopLabel.trim()) || raw.shop || shop,
        title: raw.title || slot.label || '',
        url: typeof raw.url === 'string' ? raw.url : '',
        source: raw.source === 'kurpirkt' ? 'kurpirkt' : 'salidzini',
        priceCents,
        deliveryCents: extractNullableCents(raw.deliveryCents, raw.deliveryCost, 0),
        serviceFeeCents: Math.max(0, extractNullableCents(raw.serviceFeeCents, raw.serviceFee, 0)),
        freeThresholdCents: extractNullableCents(
          raw.freeThresholdCents,
          raw.freeShippingThreshold,
          1
        ),
        pickupAvailable: Boolean(raw.pickupAvailable),
        pickupFeeCents: extractNullableCents(raw.pickupFeeCents, raw.pickupFee, 0),
        rating,
        inStock: raw.inStock !== false,
      };

      const prev = byShop.get(shop);
      if (
        !prev ||
        normOffer.priceCents < prev.priceCents ||
        (normOffer.priceCents === prev.priceCents &&
          normOffer.deliveryCents >= 0 &&
          prev.deliveryCents < 0)
      ) {
        byShop.set(shop, normOffer);
      }
    }

    for (const shop of byShop.keys()) {
      shopCoverage.set(shop, (shopCoverage.get(shop) || 0) + 1);
    }
    perSlotBest[k] = [...byShop.values()];
  }

  // Cap at <= 15 shops per slot (union of top-10 cheapest + top-5 widest cross-slot coverage)
  const cap = Math.max(1, maxCandidatesPerSlot || DEFAULT_MAX_CANDS_PER_SLOT);
  const topCheapest = Math.min(10, cap);
  const cappedSlots = new Array(K);
  let coveredSlots = 0;

  for (let k = 0; k < K; k++) {
    const list = perSlotBest[k];
    if (list.length > 0) coveredSlots++;
    list.sort((a, b) => a.priceCents - b.priceCents || a.shop.localeCompare(b.shop));
    if (list.length <= cap) {
      cappedSlots[k] = list;
      continue;
    }
    const cheap = list.slice(0, topCheapest);
    const rest = list.slice(topCheapest);
    rest.sort((a, b) => {
      const covDiff = (shopCoverage.get(b.shop) || 0) - (shopCoverage.get(a.shop) || 0);
      if (covDiff !== 0) return covDiff;
      const trDiff = (trustedSet.has(b.shop) ? 1 : 0) - (trustedSet.has(a.shop) ? 1 : 0);
      if (trDiff !== 0) return trDiff;
      return a.priceCents - b.priceCents;
    });
    cappedSlots[k] = [...cheap, ...rest.slice(0, cap - topCheapest)];
  }

  return { cappedSlots, coveredSlots };
}

function buildProblemModel(slots, cappedSlots, pickupMode) {
  const K = slots.length;
  const shopIndexByKey = new Map();
  const shopMeta = [];

  for (let k = 0; k < K; k++) {
    const list = cappedSlots[k];
    for (let i = 0; i < list.length; i++) {
      const off = list[i];
      let sIdx = shopIndexByKey.get(off.shop);
      if (sIdx === undefined) {
        sIdx = shopMeta.length;
        shopIndexByKey.set(off.shop, sIdx);
        shopMeta.push({
          shop: off.shop,
          shopLabel: off.shopLabel,
          deliveryCents: off.deliveryCents,
          serviceFeeCents: off.serviceFeeCents,
          freeThresholdCents: off.freeThresholdCents,
          pickupAvailable: off.pickupAvailable,
          pickupFeeCents: off.pickupFeeCents,
        });
      } else {
        const meta = shopMeta[sIdx];
        if (off.deliveryCents >= 0) {
          meta.deliveryCents =
            meta.deliveryCents < 0
              ? off.deliveryCents
              : Math.max(meta.deliveryCents, off.deliveryCents);
        }
        if (off.serviceFeeCents > meta.serviceFeeCents) {
          meta.serviceFeeCents = off.serviceFeeCents;
        }
        if (off.freeThresholdCents > 0) {
          meta.freeThresholdCents =
            meta.freeThresholdCents <= 0
              ? off.freeThresholdCents
              : Math.min(meta.freeThresholdCents, off.freeThresholdCents);
        }
        if (off.pickupAvailable) {
          meta.pickupAvailable = true;
        }
        if (off.pickupFeeCents >= 0) {
          meta.pickupFeeCents =
            meta.pickupFeeCents < 0
              ? off.pickupFeeCents
              : Math.max(meta.pickupFeeCents, off.pickupFeeCents);
        }
      }
    }
  }

  const S = shopMeta.length;

  // Fail-First slot ordering: fewest candidates first, then highest price spread first
  const order = new Int32Array(K);
  const spreads = new Float64Array(K);
  for (let k = 0; k < K; k++) {
    order[k] = k;
    const list = cappedSlots[k];
    if (list.length > 1) {
      let minP = INF;
      let maxP = 0;
      for (let i = 0; i < list.length; i++) {
        if (list[i].priceCents < minP) minP = list[i].priceCents;
        if (list[i].priceCents > maxP) maxP = list[i].priceCents;
      }
      spreads[k] = maxP - minP;
    }
  }
  const orderArr = Array.from(order);
  orderArr.sort((a, b) => {
    const lenDiff = cappedSlots[a].length - cappedSlots[b].length;
    if (lenDiff !== 0) return lenDiff;
    return spreads[b] - spreads[a];
  });
  for (let d = 0; d < K; d++) order[d] = orderArr[d];

  // Build flat solver arrays indexed by solver depth d = 0..K-1
  const priceMat = new Float64Array(K * S);
  priceMat.fill(-1);
  const offerMat = new Array(K * S).fill(null);

  let totalCands = 0;
  let maxDeg = 0;
  for (let d = 0; d < K; d++) {
    const deg = cappedSlots[order[d]].length;
    totalCands += deg;
    if (deg > maxDeg) maxDeg = deg;
  }

  const candOffset = new Int32Array(K + 1);
  const candList = new Int32Array(totalCands);
  const slotMinPrice = new Float64Array(K);

  let cursor = 0;
  for (let d = 0; d < K; d++) {
    candOffset[d] = cursor;
    const origK = order[d];
    const list = cappedSlots[origK];
    let minP = INF;
    for (let i = 0; i < list.length; i++) {
      const off = list[i];
      const s = shopIndexByKey.get(off.shop);
      priceMat[d * S + s] = off.priceCents;
      offerMat[d * S + s] = off;
      candList[cursor++] = s;
      if (off.priceCents < minP) minP = off.priceCents;
    }
    slotMinPrice[d] = minP < INF ? minP : 0;
  }
  candOffset[K] = cursor;

  // Unified per-shop cost model:
  // overhead(s, U_s) = baseFixed[s] + (effThreshold[s] > 0 && U_s >= effThreshold[s] ? 0 : baseShip[s])
  const baseFixed = new Float64Array(S);
  const baseShip = new Float64Array(S);
  const effThreshold = new Float64Array(S);

  for (let s = 0; s < S; s++) {
    const m = shopMeta[s];
    baseFixed[s] = m.serviceFeeCents;
    if (pickupMode && m.pickupAvailable) {
      baseShip[s] = m.pickupFeeCents >= 0 ? m.pickupFeeCents : 0;
      effThreshold[s] = 0;
    } else {
      baseShip[s] = m.deliveryCents >= 0 ? m.deliveryCents : 0;
      effThreshold[s] = m.freeThresholdCents > 0 && baseShip[s] > 0 ? m.freeThresholdCents : 0;
    }
  }

  // Precompute suffix tables for O(1) admissible lower bounds
  const remMinItemCost = new Float64Array(K + 1);
  for (let d = K - 1; d >= 0; d--) {
    remMinItemCost[d] = remMinItemCost[d + 1] + slotMinPrice[d];
  }

  const remMaxSub = new Float64Array((K + 1) * S);
  const minRegret = new Float64Array((K + 1) * S);
  for (let s = 0; s < S; s++) {
    minRegret[K * S + s] = INF;
  }
  for (let d = K - 1; d >= 0; d--) {
    const rowOff = d * S;
    const nextOff = (d + 1) * S;
    const minP = slotMinPrice[d];
    for (let s = 0; s < S; s++) {
      const p = priceMat[rowOff + s];
      remMaxSub[rowOff + s] = remMaxSub[nextOff + s] + (p >= 0 ? p : 0);
      const reg = p >= 0 ? p - minP : INF;
      const nxt = minRegret[nextOff + s];
      minRegret[rowOff + s] = reg < nxt ? reg : nxt;
    }
  }

  return {
    K,
    S,
    pickupMode: Boolean(pickupMode),
    order,
    shopMeta,
    priceMat,
    offerMat,
    candOffset,
    candList,
    maxDeg,
    slotMinPrice,
    baseFixed,
    baseShip,
    effThreshold,
    remMinItemCost,
    remMaxSub,
    minRegret,
  };
}

function evaluateAssignment(model, assign, shopCntBuf, shopSubBuf) {
  const { K, S, priceMat, baseFixed, baseShip, effThreshold } = model;
  shopCntBuf.fill(0);
  shopSubBuf.fill(0);
  let itemCost = 0;
  for (let d = 0; d < K; d++) {
    const s = assign[d];
    const p = priceMat[d * S + s];
    if (p < 0) return { cost: INF, shopCount: S + 1 };
    itemCost += p;
    shopCntBuf[s]++;
    shopSubBuf[s] += p;
  }
  let overhead = 0;
  let shopCount = 0;
  for (let s = 0; s < S; s++) {
    if (shopCntBuf[s] === 0) continue;
    shopCount++;
    overhead += baseFixed[s];
    const thresh = effThreshold[s];
    if (!(thresh > 0 && shopSubBuf[s] >= thresh)) {
      overhead += baseShip[s];
    }
  }
  return { cost: itemCost + overhead, shopCount };
}

function materializeSolution(model, assign, isExactOptimal) {
  const { K, S, pickupMode, order, shopMeta, offerMat } = model;
  const shopBuckets = new Map();

  for (let d = 0; d < K; d++) {
    const s = assign[d];
    const off = offerMat[d * S + s];
    let bucket = shopBuckets.get(s);
    if (!bucket) {
      bucket = { s, items: [], subtotalCents: 0 };
      shopBuckets.set(s, bucket);
    }
    bucket.items.push({
      slotIndex: order[d],
      slotId: off.slotId,
      slotLabel: off.slotLabel,
      title: off.title,
      url: off.url,
      priceCents: off.priceCents,
      source: off.source,
    });
    bucket.subtotalCents += off.priceCents;
  }

  let itemsCents = 0;
  let shippingCents = 0;
  let serviceFeeCents = 0;
  let anyUnknownDelivery = false;
  const shops = [];

  for (const bucket of shopBuckets.values()) {
    const m = shopMeta[bucket.s];
    bucket.items.sort((a, b) => a.slotIndex - b.slotIndex);
    const itemsClean = bucket.items.map(({ slotId, slotLabel, title, url, priceCents, source }) => ({
      slotId,
      slotLabel,
      title,
      url,
      priceCents,
      source,
    }));

    const usedPickup = Boolean(pickupMode && m.pickupAvailable);
    const freeThresholdCents = m.freeThresholdCents > 0 ? m.freeThresholdCents : null;
    let shopShip = 0;
    let freeThresholdMet = false;
    let hasUnknownDelivery = false;

    if (usedPickup) {
      if (m.pickupFeeCents >= 0) {
        shopShip = m.pickupFeeCents;
      } else {
        shopShip = 0;
        hasUnknownDelivery = true;
      }
    } else if (freeThresholdCents != null && bucket.subtotalCents >= freeThresholdCents) {
      shopShip = 0;
      freeThresholdMet = true;
      hasUnknownDelivery = false;
    } else if (m.deliveryCents >= 0) {
      shopShip = m.deliveryCents;
    } else {
      shopShip = 0;
      hasUnknownDelivery = true;
    }

    const shopServiceFee = m.serviceFeeCents;
    itemsCents += bucket.subtotalCents;
    shippingCents += shopShip;
    serviceFeeCents += shopServiceFee;
    if (hasUnknownDelivery) anyUnknownDelivery = true;

    shops.push({
      shop: m.shop,
      shopLabel: m.shopLabel,
      items: itemsClean,
      subtotalCents: bucket.subtotalCents,
      shippingCents: shopShip,
      serviceFeeCents: shopServiceFee,
      freeThresholdCents,
      freeThresholdMet,
      usedPickup,
      hasUnknownDelivery,
    });
  }

  shops.sort((a, b) => b.subtotalCents - a.subtotalCents || a.shop.localeCompare(b.shop));

  return {
    feasible: true,
    isExactOptimal: Boolean(isExactOptimal),
    totalCents: itemsCents + shippingCents + serviceFeeCents,
    itemsCents,
    shippingCents,
    serviceFeeCents,
    shopCount: shops.length,
    hasUnknownDelivery: anyUnknownDelivery,
    coveredCount: K,
    totalSlots: K,
    shops,
  };
}

function makeInfeasiblePreset(coveredCount, totalSlots, extra = null) {
  return {
    feasible: false,
    isExactOptimal: true,
    totalCents: null,
    itemsCents: 0,
    shippingCents: 0,
    serviceFeeCents: 0,
    shopCount: 0,
    hasUnknownDelivery: false,
    coveredCount,
    totalSlots,
    shops: [],
    ...(extra || {}),
  };
}

function solveOneShopExact(model) {
  const { K, S, priceMat, baseFixed, baseShip, effThreshold, shopMeta } = model;
  if (K === 0 || S === 0) {
    return { preset: makeInfeasiblePreset(0, K), bestAssign: null, bestCost: INF };
  }

  let bestShop = -1;
  let bestCost = INF;
  let bestPartialCount = 0;
  let bestPartialShop = null;

  for (let s = 0; s < S; s++) {
    let covered = 0;
    let sub = 0;
    for (let d = 0; d < K; d++) {
      const p = priceMat[d * S + s];
      if (p >= 0) {
        covered++;
        sub += p;
      }
    }
    if (covered > bestPartialCount) {
      bestPartialCount = covered;
      bestPartialShop = shopMeta[s].shop;
    }
    if (covered === K) {
      const thresh = effThreshold[s];
      const ship = thresh > 0 && sub >= thresh ? 0 : baseShip[s];
      const total = sub + baseFixed[s] + ship;
      if (total < bestCost) {
        bestCost = total;
        bestShop = s;
      }
    }
  }

  if (bestShop === -1) {
    return {
      preset: makeInfeasiblePreset(bestPartialCount, K, { bestPartialShop }),
      bestAssign: null,
      bestCost: INF,
    };
  }

  const assign = new Int32Array(K);
  assign.fill(bestShop);
  return {
    preset: materializeSolution(model, assign, true),
    bestAssign: assign,
    bestCost,
  };
}

function runLocalSearch(model, assign, shopCntBuf, shopSubBuf) {
  const { K, S, priceMat, candOffset, candList } = model;
  let cur = evaluateAssignment(model, assign, shopCntBuf, shopSubBuf);

  const isBetter = (cand) =>
    cand.cost < cur.cost || (cand.cost === cur.cost && cand.shopCount < cur.shopCount);

  let improved = true;
  let guard = 0;
  while (improved && guard++ < 24) {
    improved = false;

    // 1-opt: move single slot to another shop
    for (let d = 0; d < K; d++) {
      const origS = assign[d];
      let bestS = origS;
      const start = candOffset[d];
      const end = candOffset[d + 1];
      for (let ci = start; ci < end; ci++) {
        const s = candList[ci];
        if (s === origS) continue;
        assign[d] = s;
        const ev = evaluateAssignment(model, assign, shopCntBuf, shopSubBuf);
        if (isBetter(ev)) {
          cur = ev;
          bestS = s;
          improved = true;
        }
      }
      assign[d] = bestS;
    }

    // 2-opt: move pair of slots simultaneously to the same shop (breaks free-shipping thresholds!)
    if (!improved && K >= 2) {
      outer2: for (let d1 = 0; d1 < K - 1; d1++) {
        const s1Orig = assign[d1];
        const start1 = candOffset[d1];
        const end1 = candOffset[d1 + 1];
        for (let d2 = d1 + 1; d2 < K; d2++) {
          const s2Orig = assign[d2];
          for (let ci = start1; ci < end1; ci++) {
            const targetS = candList[ci];
            if (targetS === s1Orig && targetS === s2Orig) continue;
            if (priceMat[d2 * S + targetS] < 0) continue;
            assign[d1] = targetS;
            assign[d2] = targetS;
            const ev = evaluateAssignment(model, assign, shopCntBuf, shopSubBuf);
            if (isBetter(ev)) {
              cur = ev;
              improved = true;
              break outer2;
            }
            assign[d1] = s1Orig;
            assign[d2] = s2Orig;
          }
        }
      }
    }

    // Shop-Consolidation: merge all slots of open shop A into shop B
    if (!improved && cur.shopCount >= 2) {
      const openList = [];
      for (let s = 0; s < S; s++) {
        if (shopCntBuf[s] > 0) openList.push(s);
      }
      const backup = new Int32Array(assign);
      outerMerge: for (let i = 0; i < openList.length; i++) {
        const sA = openList[i];
        for (let sB = 0; sB < S; sB++) {
          if (sB === sA) continue;
          let feasible = true;
          for (let d = 0; d < K; d++) {
            if (backup[d] === sA && priceMat[d * S + sB] < 0) {
              feasible = false;
              break;
            }
          }
          if (!feasible) continue;
          for (let d = 0; d < K; d++) {
            assign[d] = backup[d] === sA ? sB : backup[d];
          }
          const ev = evaluateAssignment(model, assign, shopCntBuf, shopSubBuf);
          if (isBetter(ev)) {
            cur = ev;
            improved = true;
            break outerMerge;
          }
          assign.set(backup);
        }
      }
    }
  }

  return cur;
}

export function solveOptimalSubset(model, opts = {}) {
  const {
    nodeBudget = DEFAULT_MIN_TOTAL_BUDGET,
    timeBudgetMs = DEFAULT_TIME_BUDGET_MS,
    oneShopSeed = null,
  } = opts;

  const {
    K,
    S,
    priceMat,
    candOffset,
    candList,
    maxDeg,
    baseFixed,
    baseShip,
    effThreshold,
    remMinItemCost,
    remMaxSub,
    minRegret,
  } = model;

  if (K === 0 || S === 0) {
    return { preset: makeInfeasiblePreset(0, K), nodesExplored: 0 };
  }

  // Verify every slot has at least 1 candidate
  let coveredSlots = 0;
  for (let d = 0; d < K; d++) {
    if (candOffset[d + 1] > candOffset[d]) coveredSlots++;
  }
  if (coveredSlots < K) {
    return { preset: makeInfeasiblePreset(coveredSlots, K), nodesExplored: 0 };
  }

  const startMs = nowMs();
  const shopCnt = new Int32Array(S);
  const shopSub = new Float64Array(S);

  const bestAssign = new Int32Array(K);
  let bestCost = INF;
  let bestShopCount = S + 1;

  const considerSeed = (seedAssign) => {
    const ev = runLocalSearch(model, seedAssign, shopCnt, shopSub);
    if (ev.cost < bestCost || (ev.cost === bestCost && ev.shopCount < bestShopCount)) {
      bestCost = ev.cost;
      bestShopCount = ev.shopCount;
      bestAssign.set(seedAssign);
    }
  };

  // Warm-start 1: One-shop exact seed (if feasible)
  if (oneShopSeed && oneShopSeed.bestAssign) {
    const seed = new Int32Array(oneShopSeed.bestAssign);
    considerSeed(seed);
  }

  // Warm-start 2: MinMin (independent cheapest offer per slot)
  const minMinSeed = new Int32Array(K);
  for (let d = 0; d < K; d++) {
    let bestS = candList[candOffset[d]];
    let bestP = priceMat[d * S + bestS];
    for (let ci = candOffset[d] + 1; ci < candOffset[d + 1]; ci++) {
      const s = candList[ci];
      const p = priceMat[d * S + s];
      if (p < bestP) {
        bestP = p;
        bestS = s;
      }
    }
    minMinSeed[d] = bestS;
  }
  considerSeed(minMinSeed);

  // Warm-start 3: Sequential marginal greedy
  const greedySeed = new Int32Array(K);
  shopCnt.fill(0);
  shopSub.fill(0);
  for (let d = 0; d < K; d++) {
    let pickS = candList[candOffset[d]];
    let bestDelta = INF;
    for (let ci = candOffset[d]; ci < candOffset[d + 1]; ci++) {
      const s = candList[ci];
      const p = priceMat[d * S + s];
      let delta = p;
      const thresh = effThreshold[s];
      if (shopCnt[s] === 0) {
        delta += baseFixed[s] + (thresh > 0 && p >= thresh ? 0 : baseShip[s]);
      } else if (thresh > 0 && shopSub[s] < thresh && shopSub[s] + p >= thresh) {
        delta -= baseShip[s];
      }
      if (delta < bestDelta) {
        bestDelta = delta;
        pickS = s;
      }
    }
    greedySeed[d] = pickS;
    shopCnt[pickS]++;
    shopSub[pickS] += priceMat[d * S + pickS];
  }
  considerSeed(greedySeed);

  // Preallocate DFS scratch buffers (ZERO heap allocations during recursion)
  const curAssign = new Int32Array(K);
  const openShops = new Int32Array(S);
  const branchOrderBuf = new Int32Array(K * maxDeg);
  const branchDeltaBuf = new Float64Array(K * maxDeg);
  shopCnt.fill(0);
  shopSub.fill(0);

  let openCount = 0;
  let nodes = 0;
  let aborted = false;

  function dfs(depth, curItemCost, curFixedCost) {
    if (aborted) return;
    nodes++;
    if (nodes >= nodeBudget) {
      aborted = true;
      return;
    }
    if ((nodes & 1023) === 0 && nowMs() - startMs >= timeBudgetMs) {
      aborted = true;
      return;
    }

    if (depth === K) {
      let shipTotal = 0;
      for (let i = 0; i < openCount; i++) {
        const s = openShops[i];
        const thresh = effThreshold[s];
        if (!(thresh > 0 && shopSub[s] >= thresh)) {
          shipTotal += baseShip[s];
        }
      }
      const total = curItemCost + curFixedCost + shipTotal;
      if (total < bestCost || (total === bestCost && openCount < bestShopCount)) {
        bestCost = total;
        bestShopCount = openCount;
        bestAssign.set(curAssign);
      }
      return;
    }

    // Admissible lower bound LB(depth)
    let openShipLB = 0;
    const baseOff = depth * S;
    for (let i = 0; i < openCount; i++) {
      const s = openShops[i];
      const ship = baseShip[s];
      if (ship <= 0) continue;
      const thresh = effThreshold[s];
      if (thresh <= 0) {
        openShipLB += ship;
      } else if (shopSub[s] < thresh) {
        if (shopSub[s] + remMaxSub[baseOff + s] < thresh) {
          openShipLB += ship;
        } else {
          const mr = minRegret[baseOff + s];
          openShipLB += mr < ship ? mr : ship;
        }
      }
    }

    // Uncovered remaining slots require opening at least 1 currently closed shop
    let lbNewShop = 0;
    for (let j = depth; j < K; j++) {
      const st = candOffset[j];
      const en = candOffset[j + 1];
      let coveredByOpen = false;
      let minOh = INF;
      for (let ci = st; ci < en; ci++) {
        const s = candList[ci];
        if (shopCnt[s] > 0) {
          coveredByOpen = true;
          break;
        }
        const thresh = effThreshold[s];
        const canWaive = thresh > 0 && remMaxSub[baseOff + s] >= thresh;
        const oh = baseFixed[s] + (canWaive ? 0 : baseShip[s]);
        if (oh < minOh) minOh = oh;
      }
      if (!coveredByOpen && minOh < INF && minOh > lbNewShop) {
        lbNewShop = minOh;
      }
    }

    const lb = curItemCost + remMinItemCost[depth] + curFixedCost + openShipLB + lbNewShop;
    if (lb > bestCost) return;

    // Order candidate branches by ascending marginal delta (in-place insertion sort on flat scratch buffer)
    const start = candOffset[depth];
    const end = candOffset[depth + 1];
    const deg = end - start;
    const bOff = depth * maxDeg;
    const rowOff = depth * S;

    for (let i = 0; i < deg; i++) {
      const s = candList[start + i];
      const p = priceMat[rowOff + s];
      const thresh = effThreshold[s];
      let delta = p;
      if (shopCnt[s] === 0) {
        delta += baseFixed[s] + (thresh > 0 && p >= thresh ? 0 : baseShip[s]);
      } else if (thresh > 0 && shopSub[s] < thresh && shopSub[s] + p >= thresh) {
        delta -= baseShip[s];
      }
      // Insertion sort into [bOff .. bOff + i]
      let pos = i;
      while (pos > 0 && branchDeltaBuf[bOff + pos - 1] > delta) {
        branchDeltaBuf[bOff + pos] = branchDeltaBuf[bOff + pos - 1];
        branchOrderBuf[bOff + pos] = branchOrderBuf[bOff + pos - 1];
        pos--;
      }
      branchDeltaBuf[bOff + pos] = delta;
      branchOrderBuf[bOff + pos] = s;
    }

    for (let i = 0; i < deg; i++) {
      const s = branchOrderBuf[bOff + i];
      const p = priceMat[rowOff + s];
      const wasClosed = shopCnt[s] === 0;
      let nextFixed = curFixedCost;
      if (wasClosed) {
        openShops[openCount++] = s;
        nextFixed += baseFixed[s];
      }
      shopCnt[s]++;
      shopSub[s] += p;
      curAssign[depth] = s;

      dfs(depth + 1, curItemCost + p, nextFixed);

      shopSub[s] -= p;
      shopCnt[s]--;
      if (wasClosed) {
        openCount--;
      }
      if (aborted) return;
    }
  }

  dfs(0, 0, 0);

  return {
    preset: materializeSolution(model, bestAssign, !aborted),
    nodesExplored: nodes,
  };
}

export function solveBasketIsop(slots, options = {}) {
  const startMs = nowMs();
  const safeSlots = Array.isArray(slots) ? slots : [];
  const K = safeSlots.length;

  if (K === 0) {
    return {
      oneShop: makeInfeasiblePreset(0, 0),
      minTotal: { ...makeInfeasiblePreset(0, 0), savingsVsOneShopCents: null },
      trustedOnly: makeInfeasiblePreset(0, 0),
      slotCount: 0,
      elapsedMs: 0,
      nodesExplored: 0,
    };
  }

  const {
    pickupMode = false,
    blacklistedShops = [],
    trustedShops = [],
    hideUsed = false,
    onlyInStock = false,
    minRating = 0,
    maxCandidatesPerSlot = DEFAULT_MAX_CANDS_PER_SLOT,
    minTotalNodeBudget = DEFAULT_MIN_TOTAL_BUDGET,
    trustedNodeBudget = DEFAULT_TRUSTED_BUDGET,
    timeBudgetMs = DEFAULT_TIME_BUDGET_MS,
  } = options || {};

  const blacklistSet = normalizeShopSet(blacklistedShops);
  const trustedSet = normalizeShopSet(trustedShops);

  // 1. All-allowed problem (for oneShop & minTotal)
  const allFiltered = filterAndNormalizeSlots(safeSlots, {
    blacklistSet,
    trustedSet,
    hideUsed: Boolean(hideUsed),
    onlyInStock: Boolean(onlyInStock),
    minRating: Number(minRating) || 0,
    trustedOnly: false,
    maxCandidatesPerSlot,
  });

  const allModel = buildProblemModel(safeSlots, allFiltered.cappedSlots, pickupMode);
  const oneShopRes = solveOneShopExact(allModel);
  const oneShop = oneShopRes.preset;

  const minTotalTimeMs = Math.max(2, Math.min(timeBudgetMs, timeBudgetMs * 0.65));
  const minTotalRes = solveOptimalSubset(allModel, {
    nodeBudget: minTotalNodeBudget,
    timeBudgetMs: minTotalTimeMs,
    oneShopSeed: oneShopRes,
  });
  const minTotal = {
    ...minTotalRes.preset,
    savingsVsOneShopCents:
      oneShop.feasible && minTotalRes.preset.feasible
        ? Math.max(0, oneShop.totalCents - minTotalRes.preset.totalCents)
        : null,
  };

  // 2. Trusted-only problem (trustedShops OR rating >= max(minRating, 4.0))
  const trustedFiltered = filterAndNormalizeSlots(safeSlots, {
    blacklistSet,
    trustedSet,
    hideUsed: Boolean(hideUsed),
    onlyInStock: Boolean(onlyInStock),
    minRating: Number(minRating) || 0,
    trustedOnly: true,
    maxCandidatesPerSlot,
  });

  const trustedModel = buildProblemModel(safeSlots, trustedFiltered.cappedSlots, pickupMode);
  const trustedOneShopSeed = solveOneShopExact(trustedModel);
  const remainingTimeMs = Math.max(2, timeBudgetMs - (nowMs() - startMs));
  const trustedRes = solveOptimalSubset(trustedModel, {
    nodeBudget: trustedNodeBudget,
    timeBudgetMs: remainingTimeMs,
    oneShopSeed: trustedOneShopSeed,
  });

  return {
    oneShop,
    minTotal,
    trustedOnly: trustedRes.preset,
    slotCount: K,
    elapsedMs: Math.round((nowMs() - startMs) * 100) / 100,
    nodesExplored: minTotalRes.nodesExplored + trustedRes.nodesExplored,
  };
}
