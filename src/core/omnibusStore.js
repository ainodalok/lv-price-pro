// Tier-1 sharded 30-day Omnibus price history store (cross-domain, ITP-immune).
// Compact delta-day tuple encoding with shop interning, 500-SKU cap, 512 KB hard budget,
// coalesced 5s debounced persistence, and pagehide-safe immediate flush.
// Zero external deps, zero ES2018 lookbehinds, zero unload/beforeunload listeners.

import { normalizeSku } from './entityResolver.js';
import { getEffectivePrice } from './filterEngine.js';
import { canonicalShop } from './shopNormalizer.js';
import { resolveStorageBackend } from './storage.js';
import { extractSkus, stripDiacritics } from './tokenizer.js';

export const OMNIBUS_STORAGE_KEY = 'lvpp_omnibus_v1';

const MAX_DAYS = 30;
const MAX_SKUS = 500;
const SOFT_MAX_BYTES = 480 * 1024;
const HARD_MAX_BYTES = 512 * 1024;
const SAVE_DEBOUNCE_MS = 5000;
const MAX_PRICE_CENTS = 100000000;
const MIN_EPOCH_DAY = 10000;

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

function createEmptyStore() {
  return { v: 1, shops: [], skus: Object.create(null) };
}

function cloneToPlainStore(store) {
  const skusOut = {};
  const srcSkus = store?.skus || {};
  for (const key of Object.keys(srcSkus)) {
    const entry = srcSkus[key];
    if (!entry || !Array.isArray(entry.p) || entry.p.length === 0) continue;
    skusOut[key] = {
      l: entry.l,
      p: entry.p.map((t) => [t[0], t[1], t[2], t[3], t[4]]),
    };
  }
  return {
    v: 1,
    shops: Array.isArray(store?.shops) ? [...store.shops] : [],
    skus: skusOut,
  };
}

export function getEpochDay(ts = Date.now()) {
  const n = Number(ts);
  return Math.floor((Number.isFinite(n) ? n : Date.now()) / 86400000);
}

export function getHistorySkuKeyForItem(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item._historyKey === 'string') {
    const existing = item._historyKey.trim().toUpperCase();
    if (existing.length >= 4) return existing.slice(0, 64);
  }
  const rawSku =
    (Array.isArray(item.skus) && item.skus.length > 0 ? item.skus[0] : '') ||
    extractSkus(item.title || '')[0] ||
    '';
  if (!rawSku) return '';
  const domainNorm = stripDiacritics(`${item.title || ''} ${item.category || ''}`);
  const skuDomain = LAPTOP_KB_DOMAIN_RE.test(domainNorm)
    ? 'laptop'
    : item._specs?.profile || 'generic';
  const norm = normalizeSku(rawSku, skuDomain);
  const key = String(norm.historySkuKey || '').trim().toUpperCase();
  return key.length >= 4 ? key.slice(0, 64) : '';
}

function internShop(store, shopMap, shopName) {
  if (!shopName) return -1;
  const clean = String(shopName).trim().toLowerCase().slice(0, 100);
  if (!clean) return -1;
  const existing = shopMap.get(clean);
  if (existing !== undefined) return existing;
  const idx = store.shops.length;
  store.shops.push(clean);
  shopMap.set(clean, idx);
  return idx;
}

function buildShopIndexMap(shops) {
  const map = new Map();
  for (let i = 0; i < shops.length; i++) {
    if (typeof shops[i] === 'string' && shops[i] && !map.has(shops[i])) {
      map.set(shops[i], i);
    }
  }
  return map;
}

function decodePoints(p, shopsLen) {
  if (!Array.isArray(p) || p.length === 0) return [];
  const out = [];
  let day = 0;
  for (let i = 0; i < p.length; i++) {
    const tuple = p[i];
    if (!Array.isArray(tuple) || tuple.length < 5) continue;
    const dVal = Math.floor(Number(tuple[0]));
    const allCents = Math.round(Number(tuple[1]));
    const allShopIdx = Math.floor(Number(tuple[2]));
    const trCents = Math.round(Number(tuple[3]));
    const trShopIdx = Math.floor(Number(tuple[4]));
    if (!Number.isFinite(dVal) || !Number.isFinite(allCents) || allCents <= 0 || allCents > MAX_PRICE_CENTS) {
      continue;
    }
    if (out.length === 0) {
      if (dVal < MIN_EPOCH_DAY) continue;
      day = dVal;
    } else {
      if (dVal < 1) continue;
      day += dVal;
    }
    const cleanAllShop =
      Number.isFinite(allShopIdx) && allShopIdx >= 0 && allShopIdx < shopsLen ? allShopIdx : -1;
    const validTr = Number.isFinite(trCents) && trCents > 0 && trCents <= MAX_PRICE_CENTS ? trCents : 0;
    const cleanTrShop =
      validTr > 0 && Number.isFinite(trShopIdx) && trShopIdx >= 0 && trShopIdx < shopsLen
        ? trShopIdx
        : -1;
    out.push({
      day,
      allCents,
      allShopIdx: cleanAllShop,
      trCents: validTr,
      trShopIdx: cleanTrShop,
    });
  }
  return out;
}

function encodePoints(points) {
  if (!points || points.length === 0) return [];
  const out = new Array(points.length);
  let prevDay = 0;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const dField = i === 0 ? pt.day : Math.max(1, pt.day - prevDay);
    prevDay = pt.day;
    out[i] = [dField, pt.allCents, pt.allShopIdx, pt.trCents, pt.trShopIdx];
  }
  return out;
}

function compactShops(store) {
  const used = new Set();
  const keys = Object.keys(store.skus);
  for (let k = 0; k < keys.length; k++) {
    const p = store.skus[keys[k]].p;
    for (let i = 0; i < p.length; i++) {
      if (p[i][2] >= 0 && p[i][2] < store.shops.length) used.add(p[i][2]);
      if (p[i][4] >= 0 && p[i][4] < store.shops.length) used.add(p[i][4]);
    }
  }
  if (used.size === store.shops.length) return;
  const newShops = [];
  const remap = new Int32Array(store.shops.length);
  remap.fill(-1);
  for (let i = 0; i < store.shops.length; i++) {
    if (used.has(i)) {
      remap[i] = newShops.length;
      newShops.push(store.shops[i]);
    }
  }
  for (let k = 0; k < keys.length; k++) {
    const p = store.skus[keys[k]].p;
    for (let i = 0; i < p.length; i++) {
      const aIdx = p[i][2];
      const tIdx = p[i][4];
      p[i][2] = aIdx >= 0 && aIdx < remap.length ? remap[aIdx] : -1;
      p[i][4] = tIdx >= 0 && tIdx < remap.length ? remap[tIdx] : -1;
    }
  }
  store.shops = newShops;
}

function normalizeProtectedSet(protectedSkus) {
  const out = new Set();
  if (!protectedSkus) return out;
  if (protectedSkus instanceof Set || Array.isArray(protectedSkus)) {
    for (const raw of protectedSkus) {
      if (typeof raw !== 'string') continue;
      const key = raw.trim().toUpperCase();
      if (key.length >= 4) out.add(key);
    }
  }
  return out;
}

function pruneAndEnforceBudget(store, today, protectedSet) {
  const minDay = today - MAX_DAYS;
  const keys = Object.keys(store.skus);
  let mutated = false;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const entry = store.skus[key];
    const pts = decodePoints(entry.p, store.shops.length);
    const kept = [];
    for (let j = 0; j < pts.length; j++) {
      if (pts[j].day >= minDay) kept.push(pts[j]);
    }
    if (kept.length === 0) {
      delete store.skus[key];
      mutated = true;
    } else if (kept.length !== pts.length) {
      entry.p = encodePoints(kept);
      entry.l = Math.max(Number(entry.l) || 0, kept[kept.length - 1].day);
      mutated = true;
    }
  }

  let remainingKeys = Object.keys(store.skus);
  const sortEvictOrder = (list) =>
    list.sort((a, b) => {
      const pa = protectedSet && protectedSet.has(a) ? 1 : 0;
      const pb = protectedSet && protectedSet.has(b) ? 1 : 0;
      if (pa !== pb) return pa - pb;
      const la = store.skus[a]?.l || 0;
      const lb = store.skus[b]?.l || 0;
      if (la !== lb) return la - lb;
      return a < b ? -1 : a > b ? 1 : 0;
    });

  if (remainingKeys.length > MAX_SKUS) {
    sortEvictOrder(remainingKeys);
    const dropCount = remainingKeys.length - MAX_SKUS;
    for (let i = 0; i < dropCount; i++) {
      delete store.skus[remainingKeys[i]];
    }
    mutated = true;
    remainingKeys = Object.keys(store.skus);
  }

  if (mutated) compactShops(store);

  let bytes = utf8ByteLength(JSON.stringify(store));
  if (bytes > SOFT_MAX_BYTES && remainingKeys.length > 0) {
    sortEvictOrder(remainingKeys);
    let cursor = 0;
    while (bytes > SOFT_MAX_BYTES && cursor < remainingKeys.length) {
      const key = remainingKeys[cursor];
      if (protectedSet && protectedSet.has(key) && bytes <= HARD_MAX_BYTES) {
        break;
      }
      const step = Math.max(1, Math.min(10, Math.ceil((bytes - SOFT_MAX_BYTES) / 700)));
      for (let s = 0; s < step && cursor < remainingKeys.length; s++) {
        const k = remainingKeys[cursor];
        if (protectedSet && protectedSet.has(k) && bytes <= HARD_MAX_BYTES) break;
        delete store.skus[k];
        cursor++;
      }
      compactShops(store);
      bytes = utf8ByteLength(JSON.stringify(store));
      mutated = true;
    }
    while (bytes > HARD_MAX_BYTES && cursor < remainingKeys.length) {
      delete store.skus[remainingKeys[cursor++]];
      compactShops(store);
      bytes = utf8ByteLength(JSON.stringify(store));
      mutated = true;
    }
  }

  return mutated;
}

function sanitizeOmnibusStore(raw, today, protectedSet = null) {
  const store = createEmptyStore();
  if (!isPlainObject(raw) || raw.v !== 1 || !isPlainObject(raw.skus)) {
    return store;
  }

  const rawShops = Array.isArray(raw.shops) ? raw.shops : [];
  const cleanShops = rawShops
    .slice(0, 2000)
    .map((s) => (typeof s === 'string' ? s.trim().toLowerCase().slice(0, 100) : ''));

  const maxAllowedDay = today + 1;
  const shopMap = new Map();
  const skuKeys = Object.keys(raw.skus);
  for (let i = 0; i < skuKeys.length; i++) {
    const rawKey = skuKeys[i];
    if (rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') continue;
    const key = String(rawKey).trim().toUpperCase().slice(0, 64);
    if (key.length < 4) continue;
    const entry = raw.skus[rawKey];
    if (!isPlainObject(entry) || !Array.isArray(entry.p)) continue;

    const decoded = decodePoints(entry.p, cleanShops.length);
    if (decoded.length === 0) continue;

    const byDay = new Map();
    for (let j = 0; j < decoded.length; j++) {
      const pt = decoded[j];
      if (pt.day > maxAllowedDay) continue;
      const allShopName = pt.allShopIdx >= 0 ? cleanShops[pt.allShopIdx] : '';
      const trShopName = pt.trShopIdx >= 0 ? cleanShops[pt.trShopIdx] : '';
      const mappedAllIdx = allShopName ? internShop(store, shopMap, allShopName) : -1;
      const mappedTrIdx = pt.trCents > 0 && trShopName ? internShop(store, shopMap, trShopName) : -1;

      const cur = byDay.get(pt.day);
      if (!cur) {
        byDay.set(pt.day, {
          day: pt.day,
          allCents: pt.allCents,
          allShopIdx: mappedAllIdx,
          trCents: pt.trCents,
          trShopIdx: mappedTrIdx,
        });
      } else {
        if (pt.allCents < cur.allCents) {
          cur.allCents = pt.allCents;
          cur.allShopIdx = mappedAllIdx;
        }
        if (pt.trCents > 0 && (cur.trCents === 0 || pt.trCents < cur.trCents)) {
          cur.trCents = pt.trCents;
          cur.trShopIdx = mappedTrIdx;
        }
      }
    }

    const sortedPts = [...byDay.values()].sort((a, b) => a.day - b.day);
    if (sortedPts.length === 0) continue;
    const rawL = Math.floor(Number(entry.l));
    const maxPtDay = sortedPts[sortedPts.length - 1].day;
    const clampedL = Number.isFinite(rawL) ? Math.min(rawL, maxAllowedDay) : maxPtDay;
    store.skus[key] = {
      l: clampedL >= maxPtDay ? clampedL : maxPtDay,
      p: encodePoints(sortedPts),
    };
  }

  pruneAndEnforceBudget(store, today, protectedSet);
  return store;
}

function mergeStores(baseStore, overlayStore, today, protectedSet) {
  const shopMap = buildShopIndexMap(baseStore.shops);
  const overlayKeys = Object.keys(overlayStore.skus);
  for (let i = 0; i < overlayKeys.length; i++) {
    const key = overlayKeys[i];
    const ovEntry = overlayStore.skus[key];
    const ovPts = decodePoints(ovEntry.p, overlayStore.shops.length);
    if (ovPts.length === 0) continue;

    const baseEntry = baseStore.skus[key];
    const byDay = new Map();
    if (baseEntry) {
      const basePts = decodePoints(baseEntry.p, baseStore.shops.length);
      for (let j = 0; j < basePts.length; j++) {
        byDay.set(basePts[j].day, basePts[j]);
      }
    }
    for (let j = 0; j < ovPts.length; j++) {
      const pt = ovPts[j];
      const allShop = pt.allShopIdx >= 0 ? overlayStore.shops[pt.allShopIdx] : '';
      const trShop = pt.trShopIdx >= 0 ? overlayStore.shops[pt.trShopIdx] : '';
      const mappedAll = allShop ? internShop(baseStore, shopMap, allShop) : -1;
      const mappedTr = pt.trCents > 0 && trShop ? internShop(baseStore, shopMap, trShop) : -1;

      const cur = byDay.get(pt.day);
      if (!cur) {
        byDay.set(pt.day, {
          day: pt.day,
          allCents: pt.allCents,
          allShopIdx: mappedAll,
          trCents: pt.trCents,
          trShopIdx: mappedTr,
        });
      } else {
        if (pt.allCents < cur.allCents) {
          cur.allCents = pt.allCents;
          cur.allShopIdx = mappedAll;
        }
        if (pt.trCents > 0 && (cur.trCents === 0 || pt.trCents < cur.trCents)) {
          cur.trCents = pt.trCents;
          cur.trShopIdx = mappedTr;
        }
      }
    }
    const sorted = [...byDay.values()].sort((a, b) => a.day - b.day);
    const maxDay = sorted[sorted.length - 1].day;
    baseStore.skus[key] = {
      l: Math.max(baseEntry?.l || 0, ovEntry.l || 0, maxDay),
      p: encodePoints(sorted),
    };
  }
  pruneAndEnforceBudget(baseStore, today, protectedSet);
  return baseStore;
}

export function mergeOmnibusStores(baseRaw, incomingRaw, today = getEpochDay(), protectedSkus = null) {
  const day = Number.isFinite(Number(today)) ? Math.floor(Number(today)) : getEpochDay();
  const protectedSet = normalizeProtectedSet(protectedSkus);
  const base = sanitizeOmnibusStore(baseRaw, day, protectedSet);
  const incoming = sanitizeOmnibusStore(incomingRaw, day, protectedSet);
  const merged = mergeStores(base, incoming, day, protectedSet);
  return cloneToPlainStore(merged);
}

let omnibusCache = createEmptyStore();
let isDirty = false;
let saveTimer = null;
let writeChain = Promise.resolve();
let lastProtectedSet = new Set();
let lastRecordDay = null;
let lastSavedSnapshotJson = '';
let lastSavedAt = 0;
let localWriteInFlight = 0;
const recentLocalSnapshots = new Map();
let omnibusUnsub = null;
let omnibusSyncBackendKind = null;

function safeJsonParse(raw) {
  if (raw == null) return undefined;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function resolveEffectiveToday() {
  return lastRecordDay !== null ? lastRecordDay : getEpochDay();
}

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

function handleRemoteOmnibusUpdate(rawRemote) {
  const parsed = safeJsonParse(rawRemote);
  if (!isPlainObject(parsed)) return;
  const today = resolveEffectiveToday();
  const sanitizedRemote = sanitizeOmnibusStore(parsed, today, lastProtectedSet);
  const remoteJson = JSON.stringify(cloneToPlainStore(sanitizedRemote));
  if (consumeSelfEcho(remoteJson)) return;
  if (localWriteInFlight === 0) {
    lastSavedSnapshotJson = '';
    recentLocalSnapshots.clear();
  }
  omnibusCache = mergeStores(sanitizedRemote, omnibusCache, today, lastProtectedSet);
}

function ensureOmnibusSyncSubscribed(backend) {
  if (omnibusUnsub && omnibusSyncBackendKind === backend.kind) return;
  if (omnibusUnsub) {
    try {
      omnibusUnsub();
    } catch {
      // ignore
    }
    omnibusUnsub = null;
    omnibusSyncBackendKind = null;
  }

  const unsubs = [];

  if (backend.kind === 'gm') {
    try {
      if (typeof GM_addValueChangeListener === 'function') {
        const listenerId = GM_addValueChangeListener(OMNIBUS_STORAGE_KEY, (_name, _oldVal, newVal, remote) => {
          if (!remote || newVal == null) return;
          handleRemoteOmnibusUpdate(newVal);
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
          const raw = await backend.get(OMNIBUS_STORAGE_KEY);
          if (raw != null) handleRemoteOmnibusUpdate(raw);
        } catch {
          // ignore
        } finally {
          syncing = false;
        }
      };
      const onVis = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') resync();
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
  } else if (backend.kind === 'browser' || backend.kind === 'chrome') {
    try {
      const extApi = backend.kind === 'browser' ? browser : chrome;
      if (extApi?.storage?.onChanged) {
        const handler = (changes, area) => {
          if (area !== 'local' || !changes?.[OMNIBUS_STORAGE_KEY]?.newValue) return;
          handleRemoteOmnibusUpdate(changes[OMNIBUS_STORAGE_KEY].newValue);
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
  } else {
    try {
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        const storageHandler = (e) => {
          if (e.key === OMNIBUS_STORAGE_KEY && e.newValue) {
            handleRemoteOmnibusUpdate(e.newValue);
          }
        };
        window.addEventListener('storage', storageHandler);
        unsubs.push(() => window.removeEventListener('storage', storageHandler));
      }
    } catch {
      // ignore
    }
  }

  omnibusSyncBackendKind = backend.kind;
  omnibusUnsub = () => {
    for (let i = 0; i < unsubs.length; i++) {
      try {
        unsubs[i]();
      } catch {
        // ignore
      }
    }
  };
}

function persistOmnibusMerged() {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!isDirty) return Promise.resolve(false);
  isDirty = false;
  localWriteInFlight++;

  const backend = resolveStorageBackend();
  const task = writeChain
    .then(async () => {
      const today = resolveEffectiveToday();
      const latestRaw = await backend.get(OMNIBUS_STORAGE_KEY);
      const latestRemote = sanitizeOmnibusStore(latestRaw, today, lastProtectedSet);
      const merged = mergeStores(latestRemote, omnibusCache, today, lastProtectedSet);
      omnibusCache = merged;
      const snapshot = cloneToPlainStore(merged);
      const snapshotJson = JSON.stringify(snapshot);
      lastSavedSnapshotJson = snapshotJson;
      lastSavedAt = Date.now();
      recordLocalSnapshot(snapshotJson);
      await backend.set(OMNIBUS_STORAGE_KEY, snapshot);
      lastSavedAt = Date.now();
      return true;
    })
    .finally(() => {
      localWriteInFlight = Math.max(0, localWriteInFlight - 1);
    });
  writeChain = task.catch(() => {});
  return task;
}

function scheduleSave() {
  if (saveTimer !== null) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistOmnibusMerged();
  }, SAVE_DEBOUNCE_MS);
}

export async function loadOmnibus() {
  const backend = resolveStorageBackend();
  ensureOmnibusSyncSubscribed(backend);
  const raw = await backend.get(OMNIBUS_STORAGE_KEY);
  const today = resolveEffectiveToday();
  const loaded = sanitizeOmnibusStore(raw, today, lastProtectedSet);
  if (isDirty && Object.keys(omnibusCache.skus).length > 0) {
    omnibusCache = mergeStores(loaded, omnibusCache, today, lastProtectedSet);
    scheduleSave();
  } else {
    omnibusCache = loaded;
  }
  return omnibusCache;
}

export function getOmnibusCache() {
  return omnibusCache;
}

export function recordItemsToOmnibus(items, opts = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { recordedCount: 0, dirty: false };
  }
  const {
    trustedShops = [],
    blacklistedShops = [],
    includeDelivery = false,
    deliveryMode = 'courier',
    protectedSkus = null,
    nowTs = Date.now(),
  } = opts || {};

  const today = getEpochDay(nowTs);
  lastRecordDay = opts && opts.nowTs != null ? today : null;
  const trustedSet = new Set();
  for (const rawShop of trustedShops || []) {
    if (typeof rawShop !== 'string') continue;
    const canon = canonicalShop(rawShop) || rawShop.toLowerCase().trim();
    if (canon) trustedSet.add(canon);
  }
  const blacklistSet = new Set();
  if (blacklistedShops instanceof Set || Array.isArray(blacklistedShops)) {
    for (const rawShop of blacklistedShops) {
      if (typeof rawShop !== 'string') continue;
      const canon = canonicalShop(rawShop) || rawShop.toLowerCase().trim();
      if (canon) blacklistSet.add(canon);
    }
  }
  const protectedSet = normalizeProtectedSet(protectedSkus);
  if (protectedSet.size > 0) {
    lastProtectedSet = protectedSet;
  }

  const batch = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || item.isSponsored || item.isUsed || item.isVatZero || item._isAccessory || item.isAccessory) continue;

    const shop =
      (typeof item.canonicalShop === 'string' && item.canonicalShop
        ? canonicalShop(item.canonicalShop) || item.canonicalShop.toLowerCase().trim()
        : '') ||
      canonicalShop(item.shop || '', item.shopUrl || '') ||
      String(item.shop || '').toLowerCase().trim();
    if (shop && blacklistSet.has(shop)) continue;

    const effPrice = getEffectivePrice(item, Boolean(includeDelivery), deliveryMode || 'courier');
    if (effPrice == null || !Number.isFinite(effPrice) || effPrice <= 0) continue;
    const cents = Math.round(effPrice * 100);
    if (cents <= 0 || cents > MAX_PRICE_CENTS) continue;

    const key = getHistorySkuKeyForItem(item);
    if (!key || key.length < 4) continue;

    const isTrusted = Boolean(shop && trustedSet.has(shop));

    let obs = batch.get(key);
    if (!obs) {
      obs = {
        allCents: cents,
        allShop: shop,
        trCents: isTrusted ? cents : 0,
        trShop: isTrusted ? shop : '',
      };
      batch.set(key, obs);
    } else {
      if (cents < obs.allCents) {
        obs.allCents = cents;
        obs.allShop = shop;
      }
      if (isTrusted && (obs.trCents === 0 || cents < obs.trCents)) {
        obs.trCents = cents;
        obs.trShop = shop;
      }
    }
  }

  if (batch.size === 0) {
    return { recordedCount: 0, dirty: false };
  }

  const shopMap = buildShopIndexMap(omnibusCache.shops);
  let recordedCount = 0;
  let changed = false;

  for (const [key, obs] of batch) {
    const allShopIdx = obs.allShop ? internShop(omnibusCache, shopMap, obs.allShop) : -1;
    const trShopIdx = obs.trCents > 0 && obs.trShop ? internShop(omnibusCache, shopMap, obs.trShop) : -1;
    const existing = omnibusCache.skus[key];

    if (!existing) {
      omnibusCache.skus[key] = {
        l: today,
        p: [[today, obs.allCents, allShopIdx, obs.trCents, trShopIdx]],
      };
      recordedCount++;
      changed = true;
      continue;
    }

    const pts = decodePoints(existing.p, omnibusCache.shops.length);
    let foundIdx = -1;
    for (let j = pts.length - 1; j >= 0; j--) {
      if (pts[j].day === today) {
        foundIdx = j;
        break;
      }
      if (pts[j].day < today) break;
    }

    if (foundIdx !== -1) {
      const pt = pts[foundIdx];
      let ptChanged = false;
      if (obs.allCents < pt.allCents) {
        pt.allCents = obs.allCents;
        pt.allShopIdx = allShopIdx;
        ptChanged = true;
      }
      if (obs.trCents > 0 && (pt.trCents === 0 || obs.trCents < pt.trCents)) {
        pt.trCents = obs.trCents;
        pt.trShopIdx = trShopIdx;
        ptChanged = true;
      }
      if (ptChanged) {
        existing.p = encodePoints(pts);
        existing.l = Math.max(existing.l || 0, today);
        recordedCount++;
        changed = true;
      }
    } else {
      pts.push({
        day: today,
        allCents: obs.allCents,
        allShopIdx,
        trCents: obs.trCents,
        trShopIdx,
      });
      pts.sort((a, b) => a.day - b.day);
      const minDay = today - MAX_DAYS;
      const trimmed = pts.filter((p) => p.day >= minDay);
      existing.p = encodePoints(trimmed);
      existing.l = Math.max(existing.l || 0, today);
      recordedCount++;
      changed = true;
    }
  }

  if (changed) {
    pruneAndEnforceBudget(omnibusCache, today, protectedSet);
    isDirty = true;
    scheduleSave();
  }

  return { recordedCount, dirty: changed };
}

export function flushOmnibusNow() {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!isDirty) return Promise.resolve(false);
  isDirty = false;
  localWriteInFlight++;

  // Dispatch backend.set synchronously on pagehide (no prior await backend.get IPC round-trip)
  // so quick navigations/tab closes never drop pending observations; live storage.onChanged
  // continuously merges remote tab updates into omnibusCache while the tab is open.
  const backend = resolveStorageBackend();
  const snapshot = cloneToPlainStore(omnibusCache);
  const snapshotJson = JSON.stringify(snapshot);
  lastSavedSnapshotJson = snapshotJson;
  lastSavedAt = Date.now();
  recordLocalSnapshot(snapshotJson);

  let setPromise;
  try {
    setPromise = Promise.resolve(backend.set(OMNIBUS_STORAGE_KEY, snapshot));
  } catch {
    setPromise = Promise.resolve();
  }

  const task = setPromise
    .then(() => {
      lastSavedAt = Date.now();
      return true;
    })
    .finally(() => {
      localWriteInFlight = Math.max(0, localWriteInFlight - 1);
    });
  writeChain = writeChain.then(() => task).catch(() => {});
  return task;
}

export function getOmnibusSeries(historySkuKey, currentEffPrice = null) {
  const key = String(historySkuKey || '').trim().toUpperCase();
  if (!key || key.length < 4) return null;
  const entry = omnibusCache.skus[key];
  if (!entry || !Array.isArray(entry.p) || entry.p.length === 0) return null;

  const shops = omnibusCache.shops;
  const decoded = decodePoints(entry.p, shops.length);
  if (decoded.length === 0) return null;

  const pointsAll = [];
  const pointsTrusted = [];
  let minAllCents = Infinity;
  let maxAllCents = -Infinity;
  let minTrustedCents = Infinity;

  for (let i = 0; i < decoded.length; i++) {
    const pt = decoded[i];
    const allPrice = Math.round(pt.allCents) / 100;
    pointsAll.push({
      day: pt.day,
      price: allPrice,
      shop: pt.allShopIdx >= 0 ? shops[pt.allShopIdx] || '' : '',
    });
    if (pt.allCents < minAllCents) minAllCents = pt.allCents;
    if (pt.allCents > maxAllCents) maxAllCents = pt.allCents;

    if (pt.trCents > 0) {
      const trPrice = Math.round(pt.trCents) / 100;
      pointsTrusted.push({
        day: pt.day,
        price: trPrice,
        shop: pt.trShopIdx >= 0 ? shops[pt.trShopIdx] || '' : '',
      });
      if (pt.trCents < minTrustedCents) minTrustedCents = pt.trCents;
    }
  }

  const daysCount = pointsAll.length;
  const min30All = Math.round(minAllCents) / 100;
  const max30All = Math.round(maxAllCents) / 100;
  const min30Trusted = Number.isFinite(minTrustedCents) ? Math.round(minTrustedCents) / 100 : null;
  const currentPrice =
    Number.isFinite(currentEffPrice) && currentEffPrice > 0
      ? Math.round(currentEffPrice * 100) / 100
      : pointsAll[pointsAll.length - 1].price;
  const deltaVsMin30Pct =
    min30All > 0 && Number.isFinite(currentPrice)
      ? Math.round(((currentPrice - min30All) / min30All) * 1000) / 10
      : 0;
  const isNewLow30d = Boolean(
    daysCount >= 2 && Number.isFinite(currentPrice) && min30All > 0 && currentPrice <= min30All * 1.005
  );
  const isAboveMin30Pct = Boolean(
    daysCount >= 2 && Number.isFinite(currentPrice) && min30All > 0 && currentPrice >= min30All * 1.15
  );

  return {
    historySkuKey: key,
    daysCount,
    min30All,
    max30All,
    min30Trusted,
    currentPrice,
    deltaVsMin30Pct,
    isNewLow30d,
    isAboveMin30Pct,
    pointsAll,
    pointsTrusted,
  };
}

export function getOmnibusStats() {
  const plain = cloneToPlainStore(omnibusCache);
  return {
    skuCount: Object.keys(plain.skus).length,
    shopCount: plain.shops.length,
    approxBytes: utf8ByteLength(JSON.stringify(plain)),
  };
}

export function exportOmnibusSnapshot() {
  return cloneToPlainStore(omnibusCache);
}

export async function importOmnibusSnapshot(raw, nowTs = Date.now()) {
  if (!isPlainObject(raw)) {
    throw new Error('Неверный формат истории цен Omnibus');
  }
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const sanitized = sanitizeOmnibusStore(raw, getEpochDay(nowTs), lastProtectedSet);
  omnibusCache = sanitized;
  isDirty = false;
  const plain = cloneToPlainStore(sanitized);
  const snapshotJson = JSON.stringify(plain);
  lastSavedSnapshotJson = snapshotJson;
  lastSavedAt = Date.now();
  recordLocalSnapshot(snapshotJson);
  localWriteInFlight++;

  const backend = resolveStorageBackend();
  const task = writeChain
    .then(() => backend.set(OMNIBUS_STORAGE_KEY, plain))
    .then(() => {
      lastSavedAt = Date.now();
      return plain;
    })
    .finally(() => {
      localWriteInFlight = Math.max(0, localWriteInFlight - 1);
    });
  writeChain = task.catch(() => {});
  return task;
}

export function resetOmnibusForTests() {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (omnibusUnsub) {
    try {
      omnibusUnsub();
    } catch {
      // ignore
    }
    omnibusUnsub = null;
    omnibusSyncBackendKind = null;
  }
  omnibusCache = createEmptyStore();
  isDirty = false;
  lastProtectedSet = new Set();
  lastRecordDay = null;
  lastSavedSnapshotJson = '';
  lastSavedAt = 0;
  localWriteInFlight = 0;
  recentLocalSnapshots.clear();
}
