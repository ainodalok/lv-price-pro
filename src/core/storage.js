// Hardened cross-platform persistent storage:
// - Userscript (Tampermonkey/Violentmonkey/Safari Userscripts): GM.getValue / GM_getValue (checked FIRST to prevent host-page spoofing)
// - Firefox/Chrome extension: browser.storage.local / chrome.storage.local (shared across salidzini.lv & kurpirkt.lv)
// - Fallback: localStorage
// Features: strict schema allowlist, prototype-pollution immunity, serialized writes, cross-tab sync via storage.onChanged.

import {
  DEFAULT_SETTINGS,
  RULES_VERSION,
  STORAGE_KEY,
  V2_ADDED_BRANDS,
  V2_ADDED_STOPWORDS,
  V3_ADDED_BRANDS,
  V3_ADDED_CATEGORIES,
  V3_ADDED_STOPWORDS,
  V3_REMOVED_BRANDS,
  V3_REMOVED_CATEGORIES,
  V3_REMOVED_STOPWORDS,
  V4_REMOVED_TRUSTED,
  VALID_DELIVERY_MODES,
  VALID_PER_PAGE,
  VALID_SORT_MODES,
  VALID_THEMES,
  VALID_VIEW_MODES,
} from './constants.js';

function safeJsonParse(raw) {
  if (raw == null) return undefined;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function getGMStorage() {
  try {
    if (typeof GM !== 'undefined' && typeof GM.getValue === 'function' && typeof GM.setValue === 'function') {
      return {
        kind: 'gm',
        async get(key) {
          try {
            const raw = await GM.getValue(key, null);
            return safeJsonParse(raw);
          } catch {
            return undefined;
          }
        },
        async set(key, value) {
          try {
            await GM.setValue(key, JSON.stringify(value));
          } catch {
            // ignore
          }
        },
      };
    }
    if (typeof GM_getValue === 'function' && typeof GM_setValue === 'function') {
      return {
        kind: 'gm',
        async get(key) {
          try {
            // Await in case iOS Safari Userscripts or similar manager returns a Promise
            const raw = await Promise.resolve(GM_getValue(key, null));
            return safeJsonParse(raw);
          } catch {
            return undefined;
          }
        },
        async set(key, value) {
          try {
            await Promise.resolve(GM_setValue(key, JSON.stringify(value)));
          } catch {
            // ignore
          }
        },
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function getBrowserStorage() {
  try {
    if (typeof browser !== 'undefined' && browser?.storage?.local) {
      return {
        kind: 'browser',
        async get(key) {
          try {
            const res = await browser.storage.local.get(key);
            return res ? res[key] : undefined;
          } catch {
            return undefined;
          }
        },
        async set(key, value) {
          try {
            await browser.storage.local.set({ [key]: value });
          } catch {
            // ignore
          }
        },
      };
    }
    if (typeof chrome !== 'undefined' && chrome?.storage?.local) {
      return {
        kind: 'chrome',
        get(key) {
          return new Promise((resolve) => {
            try {
              chrome.storage.local.get([key], (res) => {
                if (chrome.runtime?.lastError) resolve(undefined);
                else resolve(res ? res[key] : undefined);
              });
            } catch {
              resolve(undefined);
            }
          });
        },
        set(key, value) {
          return new Promise((resolve) => {
            try {
              chrome.storage.local.set({ [key]: value }, () => resolve());
            } catch {
              resolve();
            }
          });
        },
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function getLocalStorageAdapter() {
  return {
    kind: 'local',
    async get(key) {
      try {
        return safeJsonParse(window.localStorage.getItem(key));
      } catch {
        return undefined;
      }
    },
    async set(key, value) {
      try {
        window.localStorage.setItem(key, JSON.stringify(value));
      } catch {
        // ignore quota/private mode errors
      }
    },
  };
}

export function resolveStorageBackend() {
  // Check GM first so a malicious/noisy page script cannot spoof window.browser/window.chrome in userscript mode
  return getGMStorage() || getBrowserStorage() || getLocalStorageAdapter();
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cleanStringList(arr, fallback, maxLen = 200, maxItemLen = 80) {
  if (!Array.isArray(arr)) return [...fallback];
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    if (typeof raw !== 'string') continue;
    const s = raw.toLowerCase().trim().slice(0, maxItemLen);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxLen) break;
  }
  return out;
}

function sanitizeHttpUrl(url, allowRelative = false) {
  if (typeof url !== 'string') return '';
  // Strip ASCII tab/CR/LF before URL checks (browsers ignore [\t\n\r] in URLs, so "/\t/evil.com" becomes "//evil.com")
  const s = url.replace(/[\t\n\r]/g, '').trim().slice(0, 1024);
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (allowRelative && s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) return s;
  return '';
}

function sanitizePinnedItems(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    if (!isPlainObject(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
    const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 300) : '';
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const price = Number(raw.price);
    const deliv = raw.deliveryCost == null ? null : Number(raw.deliveryCost);
    const svcFee = raw.serviceFee == null ? null : Number(raw.serviceFee);
    const freeThresh = raw.freeShippingThreshold == null ? null : Number(raw.freeShippingThreshold);
    const pFee = raw.pickupFee == null ? null : Number(raw.pickupFee);
    out.push({
      id,
      source: raw.source === 'kurpirkt' ? 'kurpirkt' : 'salidzini',
      title,
      shop: typeof raw.shop === 'string' ? raw.shop.trim().slice(0, 100) : '',
      price: Number.isFinite(price) && price >= 0 ? price : null,
      deliveryCost: deliv != null && Number.isFinite(deliv) && deliv >= 0 ? deliv : null,
      serviceFee: svcFee != null && Number.isFinite(svcFee) && svcFee >= 0 ? svcFee : null,
      freeShippingThreshold: freeThresh != null && Number.isFinite(freeThresh) && freeThresh > 0 ? freeThresh : null,
      pickupAvailable: Boolean(raw.pickupAvailable),
      pickupFee: pFee != null && Number.isFinite(pFee) && pFee >= 0 ? pFee : null,
      isUsed: Boolean(raw.isUsed),
      isVatZero: Boolean(raw.isVatZero),
      url: sanitizeHttpUrl(raw.url, true),
      image: sanitizeHttpUrl(raw.image, true),
      savedAt: Number.isFinite(Number(raw.savedAt)) ? Number(raw.savedAt) : Date.now(),
    });
    if (out.length >= 50) break;
  }
  return out;
}

function sanitizeSavedSearches(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    if (typeof raw !== 'string') continue;
    const q = raw.trim().slice(0, 200);
    if (!q || seen.has(q)) continue;
    seen.add(q);
    out.push(q);
    if (out.length >= 30) break;
  }
  return out;
}

function boolOr(val, fallback) {
  return typeof val === 'boolean' ? val : fallback;
}

/**
 * Strict allowlist schema merger — prevents prototype pollution, DoS via invalid perPage/autoLoadPages,
 * and crashes from malformed pinnedItems/savedSearches.
 */
export function mergeSettings(loaded) {
  const src = isPlainObject(loaded) ? loaded : {};
  const perPageNum = Number(src.perPage);
  const autoLoadNum = Number(src.autoLoadPages);
  const maxPerShopNum = Number(src.maxPerShop);
  const minRatingNum = Number(src.minRating);

  const savedRulesVer = Number.isFinite(Number(src.rulesVersion)) ? Number(src.rulesVersion) : 1;
  const isCustomRules = boolOr(src.accessoryRulesCustom, false);
  let accStopwords = cleanStringList(src.accessoryStopwords, DEFAULT_SETTINGS.accessoryStopwords, 300, 80);
  let accBrands = cleanStringList(src.accessoryBrands, DEFAULT_SETTINGS.accessoryBrands, 250, 80);
  const accPreps = cleanStringList(src.accessoryPrepositions, DEFAULT_SETTINGS.accessoryPrepositions, 80, 40);
  let accCats = cleanStringList(src.accessoryCategories, DEFAULT_SETTINGS.accessoryCategories, 150, 80);

  // Seamless one-time migrations for non-custom accessory rules:
  // - < 2: union-merge v1.2 additions without discarding custom words
  // - < 3: prune obsolete v3-removed entries and union-merge v1.3 additions
  if (savedRulesVer < RULES_VERSION && !isCustomRules) {
    if (savedRulesVer < 2) {
      const v2Stop = Array.isArray(V2_ADDED_STOPWORDS) ? V2_ADDED_STOPWORDS : [];
      const v2Brands = Array.isArray(V2_ADDED_BRANDS) ? V2_ADDED_BRANDS : [];
      accStopwords = cleanStringList([...accStopwords, ...v2Stop], DEFAULT_SETTINGS.accessoryStopwords, 300, 80);
      accBrands = cleanStringList([...accBrands, ...v2Brands], DEFAULT_SETTINGS.accessoryBrands, 250, 80);
    }
    if (savedRulesVer < 3 && RULES_VERSION >= 3) {
      const removedStop = new Set(
        (Array.isArray(V3_REMOVED_STOPWORDS) ? V3_REMOVED_STOPWORDS : []).map((s) => String(s).toLowerCase().trim())
      );
      const removedBrands = new Set(
        (Array.isArray(V3_REMOVED_BRANDS) ? V3_REMOVED_BRANDS : []).map((s) => String(s).toLowerCase().trim())
      );
      const removedCats = new Set(
        (Array.isArray(V3_REMOVED_CATEGORIES) ? V3_REMOVED_CATEGORIES : []).map((c) => String(c).toLowerCase().trim())
      );
      const addedStop = Array.isArray(V3_ADDED_STOPWORDS) ? V3_ADDED_STOPWORDS : [];
      const addedBrands = Array.isArray(V3_ADDED_BRANDS) ? V3_ADDED_BRANDS : [];
      const addedCats = Array.isArray(V3_ADDED_CATEGORIES) ? V3_ADDED_CATEGORIES : [];
      accStopwords = cleanStringList(
        [...accStopwords.filter((w) => !removedStop.has(w)), ...addedStop],
        DEFAULT_SETTINGS.accessoryStopwords,
        300,
        80
      );
      accBrands = cleanStringList(
        [...accBrands.filter((b) => !removedBrands.has(b)), ...addedBrands],
        DEFAULT_SETTINGS.accessoryBrands,
        250,
        80
      );
      accCats = cleanStringList(
        [...accCats.filter((c) => !removedCats.has(c)), ...addedCats],
        DEFAULT_SETTINGS.accessoryCategories,
        150,
        80
      );
    }
  }

  // v4 shop hygiene migration: remove dead/closed shops and moved hybrid marketplaces from trustedShops
  let trustedShops =
    Array.isArray(src.trustedShops) && src.trustedShops.length > 0
      ? cleanStringList(src.trustedShops, DEFAULT_SETTINGS.trustedShops, 200, 100)
      : [...DEFAULT_SETTINGS.trustedShops];

  if (savedRulesVer < 4 && RULES_VERSION >= 4) {
    const removedTrusted = new Set(
      (Array.isArray(V4_REMOVED_TRUSTED) ? V4_REMOVED_TRUSTED : []).map((s) => String(s).toLowerCase().trim())
    );
    const cleanedTrusted = trustedShops.filter((s) => !removedTrusted.has(s));
    trustedShops = cleanedTrusted.length > 0 ? cleanedTrusted : [...DEFAULT_SETTINGS.trustedShops];
  }

  return {
    enabled: boolOr(src.enabled, DEFAULT_SETTINGS.enabled),
    theme: VALID_THEMES.includes(src.theme) ? src.theme : DEFAULT_SETTINGS.theme,
    viewMode: VALID_VIEW_MODES.includes(src.viewMode) ? src.viewMode : DEFAULT_SETTINGS.viewMode,
    perPage: VALID_PER_PAGE.includes(perPageNum) ? perPageNum : DEFAULT_SETTINGS.perPage,
    autoLoadPages:
      Number.isFinite(autoLoadNum) && autoLoadNum >= 1
        ? Math.min(10, Math.max(1, Math.floor(autoLoadNum)))
        : DEFAULT_SETTINGS.autoLoadPages,
    hideSponsored: boolOr(src.hideSponsored, DEFAULT_SETTINGS.hideSponsored),
    hideAccessories: boolOr(src.hideAccessories, DEFAULT_SETTINGS.hideAccessories),
    hideUsed: boolOr(src.hideUsed, DEFAULT_SETTINGS.hideUsed),
    deduplicate: boolOr(src.deduplicate, DEFAULT_SETTINGS.deduplicate),
    groupByModel: boolOr(src.groupByModel, DEFAULT_SETTINGS.groupByModel),
    maxPerShop:
      Number.isFinite(maxPerShopNum) && maxPerShopNum >= 0 && maxPerShopNum <= 3
        ? Math.floor(maxPerShopNum)
        : DEFAULT_SETTINGS.maxPerShop,
    includeDeliveryInPrice: boolOr(src.includeDeliveryInPrice, DEFAULT_SETTINGS.includeDeliveryInPrice),
    deliveryMode: VALID_DELIVERY_MODES.includes(src.deliveryMode)
      ? src.deliveryMode
      : DEFAULT_SETTINGS.deliveryMode,
    hideVatZero: boolOr(src.hideVatZero, DEFAULT_SETTINGS.hideVatZero),
    hidePtacListed: boolOr(src.hidePtacListed, DEFAULT_SETTINGS.hidePtacListed),
    onlyPickup: boolOr(src.onlyPickup, DEFAULT_SETTINGS.onlyPickup),
    hoverZoom: boolOr(src.hoverZoom, DEFAULT_SETTINGS.hoverZoom),
    metaSearchEnabled: boolOr(src.metaSearchEnabled, DEFAULT_SETTINGS.metaSearchEnabled ?? false),
    onlyTrustedShops: boolOr(src.onlyTrustedShops, DEFAULT_SETTINGS.onlyTrustedShops),
    onlyInStock: boolOr(src.onlyInStock, DEFAULT_SETTINGS.onlyInStock),
    minRating:
      Number.isFinite(minRatingNum) && minRatingNum >= 0 && minRatingNum <= 5
        ? Math.round(minRatingNum * 10) / 10
        : DEFAULT_SETTINGS.minRating,
    sortBy: VALID_SORT_MODES.includes(src.sortBy) ? src.sortBy : DEFAULT_SETTINGS.sortBy,
    blacklistedShops: cleanStringList(src.blacklistedShops, DEFAULT_SETTINGS.blacklistedShops, 300, 100),
    trustedShops,
    rulesVersion: RULES_VERSION,
    accessoryRulesCustom: isCustomRules,
    accessoryStopwords: accStopwords,
    accessoryBrands: accBrands,
    accessoryPrepositions: accPreps,
    accessoryCategories: accCats,
    accessoryCheckPrepositions: boolOr(src.accessoryCheckPrepositions, DEFAULT_SETTINGS.accessoryCheckPrepositions),
    accessoryCheckCategory: boolOr(src.accessoryCheckCategory, DEFAULT_SETTINGS.accessoryCheckCategory),
    pinnedItems: sanitizePinnedItems(src.pinnedItems),
    savedSearches: sanitizeSavedSearches(src.savedSearches),
  };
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

export async function loadSettings() {
  const backend = resolveStorageBackend();
  const data = await backend.get(STORAGE_KEY);
  const merged = mergeSettings(data);
  lastKnownJson = JSON.stringify(merged);
  return merged;
}

/**
 * Serialized save: prevents rapid clicks from clobbering newer updates.
 */
export function saveSettings(settings) {
  const clean = mergeSettings(settings);
  const snapshotJson = JSON.stringify(clean);
  lastSavedSnapshotJson = snapshotJson;
  lastSavedAt = Date.now();
  lastKnownJson = snapshotJson;
  recordLocalSnapshot(snapshotJson);
  localWriteInFlight++;

  const backend = resolveStorageBackend();
  const task = writeQueue
    .then(() => backend.set(STORAGE_KEY, clean))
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

/**
 * Subscribe to cross-tab / popup settings changes (isolated strictly by active backend:
 * GM value-change listener + focus/visibility fallback for userscripts, browser/chrome storage.onChanged
 * with self-echo suppression for extensions, or localStorage storage event for fallback mode).
 */
export function onSettingsChanged(callback) {
  const unsubs = [];
  const backend = resolveStorageBackend();

  if (backend.kind === 'gm') {
    try {
      if (typeof GM_addValueChangeListener === 'function') {
        const listenerId = GM_addValueChangeListener(STORAGE_KEY, (_name, _oldVal, newVal, remote) => {
          if (!remote || newVal == null) return;
          const parsed = safeJsonParse(newVal);
          if (!parsed) return;
          const merged = mergeSettings(parsed);
          const nextJson = JSON.stringify(merged);
          if (nextJson === lastKnownJson) return;
          lastKnownJson = nextJson;
          callback(merged);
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

    // Re-read fallback on tab visibility/focus (enables cross-tab sync in Safari iOS Userscripts)
    try {
      let syncing = false;
      const resyncFromGm = async () => {
        if (syncing || localWriteInFlight > 0) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        syncing = true;
        try {
          const raw = await backend.get(STORAGE_KEY);
          if (raw == null) return;
          const merged = mergeSettings(raw);
          const nextJson = JSON.stringify(merged);
          if (nextJson !== lastKnownJson) {
            lastKnownJson = nextJson;
            callback(merged);
          }
        } catch {
          // ignore
        } finally {
          syncing = false;
        }
      };
      const onVisibility = () => {
        if (document.visibilityState === 'visible') resyncFromGm();
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility);
        unsubs.push(() => document.removeEventListener('visibilitychange', onVisibility));
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', resyncFromGm);
        unsubs.push(() => window.removeEventListener('focus', resyncFromGm));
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
          if (area !== 'local' || !changes?.[STORAGE_KEY]?.newValue) return;
          const merged = mergeSettings(changes[STORAGE_KEY].newValue);
          const nextJson = JSON.stringify(merged);
          if (consumeSelfEcho(nextJson)) return;
          if (localWriteInFlight === 0) {
            lastSavedSnapshotJson = '';
            recentLocalSnapshots.clear();
          }
          lastKnownJson = nextJson;
          callback(merged);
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

  // Fallback localStorage backend ONLY
  try {
    const storageHandler = (e) => {
      if (e.key === STORAGE_KEY && e.newValue) {
        const parsed = safeJsonParse(e.newValue);
        if (!parsed) return;
        const merged = mergeSettings(parsed);
        const nextJson = JSON.stringify(merged);
        if (nextJson === lastKnownJson) return;
        lastKnownJson = nextJson;
        callback(merged);
      }
    };
    window.addEventListener('storage', storageHandler);
    unsubs.push(() => window.removeEventListener('storage', storageHandler));
  } catch {
    // ignore
  }

  return () => unsubs.forEach((fn) => fn());
}

export function exportSettingsJson(settings, extra = null) {
  const hasExtra = isPlainObject(extra);
  const payload = {
    _format: 'lv-price-pro-backup',
    _version: 2,
    exportedAt: new Date().toISOString(),
    settings: mergeSettings(settings),
    cart: hasExtra && isPlainObject(extra.cart) ? extra.cart : null,
    omnibus: hasExtra && isPlainObject(extra.omnibus) ? extra.omnibus : null,
  };
  return JSON.stringify(payload, null, 2);
}

export function parseImportedBackupJson(jsonText) {
  if (typeof jsonText !== 'string' || jsonText.length > 1536 * 1024) {
    throw new Error('Файл настроек слишком большой или повреждён');
  }
  const parsed = JSON.parse(jsonText);
  if (
    isPlainObject(parsed) &&
    parsed._format === 'lv-price-pro-backup' &&
    isPlainObject(parsed.settings)
  ) {
    const version = parsed._version === 2 ? 2 : 1;
    return {
      version,
      settings: mergeSettings(parsed.settings),
      cart: isPlainObject(parsed.cart) ? parsed.cart : null,
      omnibus: isPlainObject(parsed.omnibus) ? parsed.omnibus : null,
    };
  }
  if (
    isPlainObject(parsed) &&
    parsed._format === 'lv-price-pro-settings' &&
    isPlainObject(parsed.settings)
  ) {
    return {
      version: 1,
      settings: mergeSettings(parsed.settings),
      cart: null,
      omnibus: null,
    };
  }
  if (isPlainObject(parsed) && ('blacklistedShops' in parsed || 'viewMode' in parsed || 'accessoryStopwords' in parsed)) {
    return {
      version: 1,
      settings: mergeSettings(parsed),
      cart: null,
      omnibus: null,
    };
  }
  throw new Error('Неверный формат файла настроек');
}

export function parseImportedSettingsJson(jsonText) {
  return parseImportedBackupJson(jsonText).settings;
}
