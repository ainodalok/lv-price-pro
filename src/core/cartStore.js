// Tier-1 sharded cross-site ISOP shopping cart store (shared across salidzini.lv & kurpirkt.lv).
// Strict schema sanitization, https?:// URL allowlist, <= 64 KB budget, max 8 slots x 15 offers,
// serialized writes, and cross-tab sync via storage.onChanged / GM_addValueChangeListener.
// Zero external deps, zero ES2018 lookbehinds, zero unload/beforeunload listeners.

import { checkVariantVeto, normalizeSku } from './entityResolver.js';
import { canonicalShop } from './shopNormalizer.js';
import { resolveStorageBackend } from './storage.js';
import { extractSkus, stripDiacritics } from './tokenizer.js';

export const CART_STORAGE_KEY = 'lvpp_cart_v1';
export const MAX_CART_SLOTS = 8;
export const MAX_OFFERS_PER_SLOT = 15;

const MAX_CART_BYTES = 64 * 1024;
const MAX_PRICE_CENTS = 100000000;
const MAX_FEE_CENTS = 1000000;

const LAPTOP_KB_DOMAIN_RE =
  /(?:^|[^a-zа-я0-9])(?:macbook|thinkpad|ideapad|legion|yoga|probook|elitebook|pavilion|victus|omen|zenbook|vivobook|aspire|swift|nitro|predator|latitude|inspiron|xps|vostro|katana|stealth|laptop|notebook|portativais|klepjdator|keyboard|klaviatur|ноутбук|клавиатур)(?=$|[^a-zа-я0-9])/i;

const TEXT_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function utf8ByteLength(str) {
  if (TEXT_ENCODER) return TEXT_ENCODER.encode(str).length;
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function safeJsonParse(raw) {
  if (raw == null) return undefined;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function sanitizeHttpUrlStrict(url) {
  if (typeof url !== 'string') return '';
  const cleaned = url.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 1024);
  if (!cleaned) return '';
  return /^https?:\/\//i.test(cleaned) ? cleaned : '';
}

function resolveItemUrl(url, source) {
  if (typeof url !== 'string') return '';
  const cleaned = url.replace(/[\u0000-\u001f]/g, '').trim();
  if (!cleaned) return '';
  if (/^https?:\/\//i.test(cleaned)) return sanitizeHttpUrlStrict(cleaned);
  if (cleaned.startsWith('/') && !cleaned.startsWith('//') && !cleaned.startsWith('/\\')) {
    const origin = source === 'kurpirkt' ? 'https://www.kurpirkt.lv' : 'https://www.salidzini.lv';
    return sanitizeHttpUrlStrict(`${origin}${cleaned}`);
  }
  return '';
}

function clampNullableInt(val, minVal, maxVal) {
  if (val == null || val === '') return null;
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || n < minVal) return null;
  return Math.min(maxVal, n);
}

function clampInt(val, minVal, maxVal, fallback = 0) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(maxVal, Math.max(minVal, n));
}

function resolveSkuPair(item) {
  if (!item || typeof item !== 'object') {
    return { entitySkuKey: '', historySkuKey: '', rawSku: '' };
  }
  const rawSku =
    (Array.isArray(item.skus) && item.skus.length > 0 ? item.skus[0] : '') ||
    extractSkus(item.title || '')[0] ||
    '';
  if (typeof item._entityKey === 'string' && typeof item._historyKey === 'string') {
    if (item._entityKey || item._historyKey) {
      return {
        entitySkuKey: item._entityKey.trim().toUpperCase().slice(0, 64),
        historySkuKey: item._historyKey.trim().toUpperCase().slice(0, 64),
        rawSku,
      };
    }
  }
  if (!rawSku) return { entitySkuKey: '', historySkuKey: '', rawSku: '' };
  const domainNorm = stripDiacritics(`${item.title || ''} ${item.category || ''}`);
  const domain = LAPTOP_KB_DOMAIN_RE.test(domainNorm) ? 'laptop' : item._specs?.profile || 'generic';
  const norm = normalizeSku(rawSku, domain);
  return {
    entitySkuKey: String(norm.entitySkuKey || '').trim().toUpperCase().slice(0, 64),
    historySkuKey: String(norm.historySkuKey || '').trim().toUpperCase().slice(0, 64),
    rawSku,
  };
}

function sanitizeOffer(raw) {
  if (!isPlainObject(raw)) return null;
  const source = raw.source === 'kurpirkt' ? 'kurpirkt' : 'salidzini';
  const shop =
    canonicalShop(raw.shop || '', raw.shopUrl || '') ||
    (typeof raw.shop === 'string' ? raw.shop.toLowerCase().trim() : '');
  if (!shop) return null;

  let priceCents = clampNullableInt(raw.priceCents, 1, MAX_PRICE_CENTS);
  if (priceCents == null && raw.price != null) {
    const p = Number(raw.price);
    if (Number.isFinite(p) && p > 0) {
      priceCents = clampNullableInt(Math.round(p * 100), 1, MAX_PRICE_CENTS);
    }
  }
  if (priceCents == null) return null;

  const shopLabel =
    typeof raw.shopLabel === 'string' && raw.shopLabel.trim()
      ? raw.shopLabel.trim().slice(0, 80)
      : (typeof raw.shop === 'string' && raw.shop.trim() ? raw.shop.trim().slice(0, 80) : shop);

  const ratingRaw = raw.rating == null || raw.rating === '' ? null : Number(raw.rating);
  const rating =
    ratingRaw != null && Number.isFinite(ratingRaw) && ratingRaw >= 0 && ratingRaw <= 5
      ? Math.round(ratingRaw * 10) / 10
      : null;

  const idStr =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim().slice(0, 100)
      : `${source === 'kurpirkt' ? 'k' : 's'}_${shop}_${priceCents}`;

  return {
    id: idStr,
    source,
    shop: shop.slice(0, 100),
    shopLabel,
    title: typeof raw.title === 'string' ? raw.title.trim().slice(0, 220) : '',
    url: sanitizeHttpUrlStrict(raw.url),
    priceCents,
    deliveryCents: clampNullableInt(raw.deliveryCents, 0, MAX_FEE_CENTS),
    serviceFeeCents: clampInt(raw.serviceFeeCents, 0, MAX_FEE_CENTS, 0),
    freeThresholdCents: clampNullableInt(raw.freeThresholdCents, 1, MAX_PRICE_CENTS),
    pickupAvailable: Boolean(raw.pickupAvailable),
    pickupFeeCents: clampNullableInt(raw.pickupFeeCents, 0, MAX_FEE_CENTS),
    rating,
    inStock: raw.inStock !== false,
    isUsed: Boolean(raw.isUsed),
  };
}

function itemToOffer(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.priceCents != null) {
    const rawWithUrl = {
      ...item,
      url: resolveItemUrl(item.url || '', item.source),
    };
    return sanitizeOffer(rawWithUrl);
  }
  const price = Number(item.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const source = item.source === 'kurpirkt' ? 'kurpirkt' : 'salidzini';
  const shop =
    item.canonicalShop ||
    canonicalShop(item.shop || '', item.shopUrl || '') ||
    String(item.shop || '').toLowerCase().trim();
  if (!shop) return null;

  return sanitizeOffer({
    id: item.id,
    source,
    shop,
    shopLabel: item.shop || shop,
    title: item.title || '',
    url: resolveItemUrl(item.url || '', source),
    priceCents: Math.round(price * 100),
    deliveryCents:
      item.deliveryCost != null && Number.isFinite(Number(item.deliveryCost)) && Number(item.deliveryCost) >= 0
        ? Math.round(Number(item.deliveryCost) * 100)
        : null,
    serviceFeeCents:
      item.serviceFee != null && Number.isFinite(Number(item.serviceFee)) && Number(item.serviceFee) > 0
        ? Math.round(Number(item.serviceFee) * 100)
        : 0,
    freeThresholdCents:
      item.freeShippingThreshold != null &&
      Number.isFinite(Number(item.freeShippingThreshold)) &&
      Number(item.freeShippingThreshold) > 0
        ? Math.round(Number(item.freeShippingThreshold) * 100)
        : null,
    pickupAvailable: Boolean(item.pickupAvailable),
    pickupFeeCents:
      item.pickupFee != null && Number.isFinite(Number(item.pickupFee)) && Number(item.pickupFee) >= 0
        ? Math.round(Number(item.pickupFee) * 100)
        : null,
    rating: item.rating ?? null,
    inStock: item.inStock !== false,
    isUsed: Boolean(item.isUsed),
  });
}

function dedupeAndCapOffers(offers, shopCoverage = null, anchorShop = '') {
  const bestByShop = new Map();
  for (let i = 0; i < offers.length; i++) {
    const off = offers[i];
    if (!off) continue;
    const prev = bestByShop.get(off.shop);
    if (
      !prev ||
      off.priceCents < prev.priceCents ||
      (off.priceCents === prev.priceCents && off.inStock && !prev.inStock) ||
      (off.priceCents === prev.priceCents && off.deliveryCents != null && prev.deliveryCents == null)
    ) {
      bestByShop.set(off.shop, off);
    }
  }

  const unique = [...bestByShop.values()];
  unique.sort((a, b) => a.priceCents - b.priceCents || a.shop.localeCompare(b.shop));
  if (unique.length <= MAX_OFFERS_PER_SLOT) return unique;

  const topCheapestCount = Math.min(10, MAX_OFFERS_PER_SLOT);
  const selected = unique.slice(0, topCheapestCount);
  const rest = unique.slice(topCheapestCount);

  rest.sort((a, b) => {
    const covA = shopCoverage ? shopCoverage.get(a.shop) || 0 : 0;
    const covB = shopCoverage ? shopCoverage.get(b.shop) || 0 : 0;
    if (covB !== covA) return covB - covA;
    const rA = a.rating ?? 0;
    const rB = b.rating ?? 0;
    if (rB !== rA) return rB - rA;
    if (a.inStock !== b.inStock) return a.inStock ? -1 : 1;
    return a.priceCents - b.priceCents;
  });

  const combined = [...selected, ...rest.slice(0, MAX_OFFERS_PER_SLOT - topCheapestCount)];
  if (anchorShop && !combined.some((o) => o.shop === anchorShop)) {
    const anchorOff = bestByShop.get(anchorShop);
    if (anchorOff) {
      combined[combined.length - 1] = anchorOff;
    }
  }
  combined.sort((a, b) => a.priceCents - b.priceCents || a.shop.localeCompare(b.shop));
  return combined;
}

function sanitizeSlot(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 100) : '';
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 180) : '';
  if (!id || !label) return null;

  const rawOffers = Array.isArray(raw.offers) ? raw.offers : [];
  const cleanOffers = [];
  for (let i = 0; i < rawOffers.length; i++) {
    const off = sanitizeOffer(rawOffers[i]);
    if (off) cleanOffers.push(off);
  }
  const offers = dedupeAndCapOffers(cleanOffers);

  const anchorNum = Number(raw.anchorPrice);
  const anchorPrice =
    Number.isFinite(anchorNum) && anchorNum > 0
      ? Math.round(anchorNum * 100) / 100
      : offers.length > 0
        ? Math.round(offers[0].priceCents) / 100
        : null;

  const updatedNum = Number(raw.updatedAt);
  const updatedAt = Number.isFinite(updatedNum) && updatedNum > 0 ? Math.floor(updatedNum) : Date.now();
  const historySkuKey =
    typeof raw.historySkuKey === 'string' ? raw.historySkuKey.trim().toUpperCase().slice(0, 64) : '';
  const query = typeof raw.query === 'string' ? raw.query.trim().slice(0, 120) : label.slice(0, 120);

  return {
    id,
    label,
    query,
    historySkuKey,
    anchorPrice,
    image: sanitizeHttpUrlStrict(raw.image),
    updatedAt,
    offers,
  };
}

function enforceCartByteBudget(cart) {
  let bytes = utf8ByteLength(JSON.stringify(cart));
  if (bytes <= MAX_CART_BYTES) return cart;

  // Step 1: Trim excess offers from largest slots down to 3 offers per slot
  while (bytes > MAX_CART_BYTES) {
    let maxIdx = -1;
    let maxLen = 3;
    for (let i = 0; i < cart.slots.length; i++) {
      if (cart.slots[i].offers.length > maxLen) {
        maxLen = cart.slots[i].offers.length;
        maxIdx = i;
      }
    }
    if (maxIdx === -1) break;
    cart.slots[maxIdx].offers.pop();
    bytes = utf8ByteLength(JSON.stringify(cart));
  }

  // Step 2: Trim long titles/URLs if still over budget
  if (bytes > MAX_CART_BYTES) {
    for (const slot of cart.slots) {
      slot.label = slot.label.slice(0, 100);
      for (const off of slot.offers) {
        off.title = off.title.slice(0, 100);
      }
    }
    bytes = utf8ByteLength(JSON.stringify(cart));
  }

  // Step 3: Drop oldest slots until <= 64 KB
  while (bytes > MAX_CART_BYTES && cart.slots.length > 0) {
    cart.slots.pop();
    bytes = utf8ByteLength(JSON.stringify(cart));
  }

  return cart;
}

export function sanitizeCart(raw) {
  const slots = [];
  const seenIds = new Set();
  if (isPlainObject(raw) && Array.isArray(raw.slots)) {
    for (let i = 0; i < raw.slots.length; i++) {
      const clean = sanitizeSlot(raw.slots[i]);
      if (!clean || seenIds.has(clean.id)) continue;
      seenIds.add(clean.id);
      slots.push(clean);
      if (slots.length >= MAX_CART_SLOTS) break;
    }
  }
  return enforceCartByteBudget({ v: 1, slots });
}

export function buildCartSlotFromItem(anchorItem, poolItems = []) {
  if (!anchorItem || typeof anchorItem !== 'object') return null;
  const anchorOffer = itemToOffer(anchorItem);
  if (!anchorOffer) return null;

  const anchorSku = resolveSkuPair(anchorItem);
  const candidates = [];
  const seenItemIds = new Set();

  const pushCand = (cand) => {
    if (!cand || typeof cand !== 'object') return;
    if (cand.isSponsored) return;
    const key = cand.id || `${cand.shop}|${cand.price}|${cand.title}`;
    if (seenItemIds.has(key)) return;
    seenItemIds.add(key);
    candidates.push(cand);
  };

  if (Array.isArray(anchorItem._modelOffers) && anchorItem._modelOffers.length > 1) {
    for (let i = 0; i < anchorItem._modelOffers.length; i++) {
      pushCand(anchorItem._modelOffers[i]);
    }
  }

  const shopCoverage = new Map();
  if (Array.isArray(poolItems) && poolItems.length > 0) {
    for (let i = 0; i < poolItems.length; i++) {
      const p = poolItems[i];
      if (!p || p.isSponsored) continue;
      const sk = p.canonicalShop || canonicalShop(p.shop || '', p.shopUrl || '');
      if (sk) shopCoverage.set(sk, (shopCoverage.get(sk) || 0) + 1);
    }

    if (anchorSku.entitySkuKey || anchorSku.historySkuKey) {
      for (let i = 0; i < poolItems.length; i++) {
        const cand = poolItems[i];
        if (!cand || cand.isSponsored || cand.price == null || cand.price <= 0) continue;
        if (Boolean(cand.isUsed) !== Boolean(anchorItem.isUsed)) continue;
        const candSku = resolveSkuPair(cand);
        const matchesSku =
          (anchorSku.entitySkuKey && candSku.entitySkuKey && candSku.entitySkuKey === anchorSku.entitySkuKey) ||
          (anchorSku.historySkuKey && candSku.historySkuKey && candSku.historySkuKey === anchorSku.historySkuKey);
        if (!matchesSku) continue;
        if (checkVariantVeto(anchorItem, cand).veto) continue;
        pushCand(cand);
      }
    }
  }

  pushCand(anchorItem);

  const rawOffers = [];
  for (let i = 0; i < candidates.length; i++) {
    const off = itemToOffer(candidates[i]);
    if (off) rawOffers.push(off);
  }
  const offers = dedupeAndCapOffers(rawOffers, shopCoverage, anchorOffer.shop);

  const baseIdPart = (anchorSku.historySkuKey || anchorSku.entitySkuKey || String(anchorItem.id || Date.now()))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  const slotId = `slot_${baseIdPart || Date.now()}`;

  const titleClean = String(anchorItem.title || '').trim();
  const query =
    anchorSku.rawSku ||
    titleClean
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .slice(0, 6)
      .join(' ');

  return sanitizeSlot({
    id: slotId,
    label: titleClean.slice(0, 140) || anchorOffer.shopLabel,
    query: query.slice(0, 120),
    historySkuKey: anchorSku.historySkuKey,
    anchorPrice: Math.round(anchorOffer.priceCents) / 100,
    image: resolveItemUrl(anchorItem.image || anchorItem.fullImage || '', anchorItem.source),
    updatedAt: Date.now(),
    offers,
  });
}

export function upsertCartSlot(cart, slot) {
  const cleanCart = sanitizeCart(cart);
  const cleanSlot = sanitizeSlot(slot);
  if (!cleanSlot) return cleanCart;

  const nextSlots = [...cleanCart.slots];
  const existingIdx = nextSlots.findIndex(
    (s) =>
      s.id === cleanSlot.id ||
      (cleanSlot.historySkuKey && s.historySkuKey && s.historySkuKey === cleanSlot.historySkuKey)
  );

  if (existingIdx !== -1) {
    nextSlots[existingIdx] = cleanSlot;
  } else if (nextSlots.length < MAX_CART_SLOTS) {
    nextSlots.push(cleanSlot);
  } else {
    return cleanCart;
  }

  return sanitizeCart({ v: 1, slots: nextSlots });
}

export function removeCartSlot(cart, slotId) {
  const cleanCart = sanitizeCart(cart);
  const target = String(slotId || '').trim();
  if (!target) return cleanCart;
  return sanitizeCart({
    v: 1,
    slots: cleanCart.slots.filter((s) => s.id !== target),
  });
}

export function updateCartSlotOffers(cart, slotId, freshOffers, updatedAt = Date.now()) {
  const cleanCart = sanitizeCart(cart);
  const target = String(slotId || '').trim();
  const idx = cleanCart.slots.findIndex((s) => s.id === target);
  if (idx === -1) return cleanCart;

  const converted = [];
  if (Array.isArray(freshOffers)) {
    for (let i = 0; i < freshOffers.length; i++) {
      const off = itemToOffer(freshOffers[i]);
      if (off) converted.push(off);
    }
  }
  const offers = dedupeAndCapOffers(converted);
  const prev = cleanCart.slots[idx];
  const nextSlots = [...cleanCart.slots];
  nextSlots[idx] = {
    ...prev,
    anchorPrice: offers.length > 0 ? Math.round(offers[0].priceCents) / 100 : prev.anchorPrice,
    updatedAt: Number.isFinite(Number(updatedAt)) && Number(updatedAt) > 0 ? Math.floor(Number(updatedAt)) : Date.now(),
    offers,
  };
  return sanitizeCart({ v: 1, slots: nextSlots });
}

let writeQueue = Promise.resolve();
let lastSavedSnapshotJson = '';
let lastSavedAt = 0;
let localWriteInFlight = 0;
let lastKnownJson = '';
const recentLocalSnapshots = new Map();

function pruneRecentSnapshots(now) {
  for (const [snap, entry] of recentLocalSnapshots) {
    if (now - entry.ts > 1500) recentLocalSnapshots.delete(snap);
  }
}

function recordLocalSnapshot(snapshotJson) {
  const now = Date.now();
  pruneRecentSnapshots(now);
  const existing = recentLocalSnapshots.get(snapshotJson);
  recentLocalSnapshots.set(snapshotJson, {
    count: (existing ? existing.count : 0) + 1,
    ts: now,
  });
}

function consumeSelfEcho(nextJson) {
  const now = Date.now();
  pruneRecentSnapshots(now);
  const entry = recentLocalSnapshots.get(nextJson);
  if (entry) {
    if (entry.count <= 1) recentLocalSnapshots.delete(nextJson);
    else entry.count--;
    return true;
  }
  if (nextJson === lastSavedSnapshotJson && (localWriteInFlight > 0 || now - lastSavedAt <= 1500)) {
    return true;
  }
  return false;
}

export async function loadCart() {
  const backend = resolveStorageBackend();
  const raw = await backend.get(CART_STORAGE_KEY);
  const clean = sanitizeCart(raw);
  lastKnownJson = JSON.stringify(clean);
  return clean;
}

export function saveCart(cart) {
  const clean = sanitizeCart(cart);
  const snapshotJson = JSON.stringify(clean);
  lastSavedSnapshotJson = snapshotJson;
  lastSavedAt = Date.now();
  lastKnownJson = snapshotJson;
  recordLocalSnapshot(snapshotJson);
  localWriteInFlight++;

  const backend = resolveStorageBackend();
  const task = writeQueue
    .then(() => backend.set(CART_STORAGE_KEY, clean))
    .then(() => {
      lastSavedAt = Date.now();
      return clean;
    });
  const settled = task.finally(() => {
    localWriteInFlight = Math.max(0, localWriteInFlight - 1);
  });
  writeQueue = settled.catch(() => {});
  return settled;
}

export function clearCart() {
  return saveCart({ v: 1, slots: [] });
}

export function onCartChanged(callback) {
  const unsubs = [];
  const backend = resolveStorageBackend();

  if (backend.kind === 'gm') {
    try {
      if (typeof GM_addValueChangeListener === 'function') {
        const listenerId = GM_addValueChangeListener(CART_STORAGE_KEY, (_name, _oldVal, newVal, remote) => {
          if (!remote || newVal == null) return;
          const parsed = safeJsonParse(newVal);
          if (!parsed) return;
          const clean = sanitizeCart(parsed);
          const nextJson = JSON.stringify(clean);
          if (nextJson === lastKnownJson) return;
          lastKnownJson = nextJson;
          callback(clean);
        });
        unsubs.push(() => {
          try {
            if (typeof GM_removeValueChangeListener === 'function' && listenerId != null) {
              GM_removeValueChangeListener(listenerId);
            }
          } catch {
            // ignore
          }
        });
      }
    } catch {
      // ignore
    }

    try {
      let syncing = false;
      const resync = async () => {
        if (syncing || localWriteInFlight > 0) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        syncing = true;
        try {
          const raw = await backend.get(CART_STORAGE_KEY);
          if (raw == null) return;
          const clean = sanitizeCart(raw);
          const nextJson = JSON.stringify(clean);
          if (nextJson !== lastKnownJson) {
            lastKnownJson = nextJson;
            callback(clean);
          }
        } catch {
          // ignore
        } finally {
          syncing = false;
        }
      };
      const onVis = () => {
        if (document.visibilityState === 'visible') resync();
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVis);
        unsubs.push(() => document.removeEventListener('visibilitychange', onVis));
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', resync);
        unsubs.push(() => window.removeEventListener('focus', resync));
      }
    } catch {
      // ignore
    }

    return () => unsubs.forEach((fn) => fn());
  }

  if (backend.kind === 'browser' || backend.kind === 'chrome') {
    try {
      const extApi = backend.kind === 'browser' ? browser : chrome;
      if (extApi?.storage?.onChanged) {
        const handler = (changes, area) => {
          if (area !== 'local' || !changes?.[CART_STORAGE_KEY]?.newValue) return;
          const clean = sanitizeCart(changes[CART_STORAGE_KEY].newValue);
          const nextJson = JSON.stringify(clean);
          if (consumeSelfEcho(nextJson)) return;
          if (localWriteInFlight === 0) {
            lastSavedSnapshotJson = '';
            recentLocalSnapshots.clear();
          }
          lastKnownJson = nextJson;
          callback(clean);
        };
        extApi.storage.onChanged.addListener(handler);
        unsubs.push(() => {
          try {
            extApi.storage.onChanged.removeListener(handler);
          } catch {
            // ignore
          }
        });
      }
    } catch {
      // ignore
    }
    return () => unsubs.forEach((fn) => fn());
  }

  try {
    const storageHandler = (e) => {
      if (e.key === CART_STORAGE_KEY && e.newValue) {
        const parsed = safeJsonParse(e.newValue);
        if (!parsed) return;
        const clean = sanitizeCart(parsed);
        const nextJson = JSON.stringify(clean);
        if (nextJson === lastKnownJson) return;
        lastKnownJson = nextJson;
        callback(clean);
      }
    };
    window.addEventListener('storage', storageHandler);
    unsubs.push(() => window.removeEventListener('storage', storageHandler));
  } catch {
    // ignore
  }

  return () => unsubs.forEach((fn) => fn());
}

export function exportCartSnapshot(cart) {
  return sanitizeCart(cart);
}

export function importCartSnapshot(raw) {
  return saveCart(sanitizeCart(raw));
}
