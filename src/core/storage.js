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

function resolveBackend() {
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
  const s = url.trim().slice(0, 1024);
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
    out.push({
      id,
      source: raw.source === 'kurpirkt' ? 'kurpirkt' : 'salidzini',
      title,
      shop: typeof raw.shop === 'string' ? raw.shop.trim().slice(0, 100) : '',
      price: Number.isFinite(price) && price >= 0 ? price : null,
      deliveryCost: deliv != null && Number.isFinite(deliv) && deliv >= 0 ? deliv : null,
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
  const accCats = cleanStringList(src.accessoryCategories, DEFAULT_SETTINGS.accessoryCategories, 150, 80);

  // Seamless one-time migration from v1.0/v1.1: append newly added v1.2 stopwords & brands
  // without discarding any custom words the user previously saved.
  if (savedRulesVer < RULES_VERSION && !isCustomRules) {
    accStopwords = cleanStringList([...accStopwords, ...V2_ADDED_STOPWORDS], DEFAULT_SETTINGS.accessoryStopwords, 300, 80);
    accBrands = cleanStringList([...accBrands, ...V2_ADDED_BRANDS], DEFAULT_SETTINGS.accessoryBrands, 250, 80);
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
    maxPerShop:
      Number.isFinite(maxPerShopNum) && maxPerShopNum >= 0 && maxPerShopNum <= 3
        ? Math.floor(maxPerShopNum)
        : DEFAULT_SETTINGS.maxPerShop,
    includeDeliveryInPrice: boolOr(src.includeDeliveryInPrice, DEFAULT_SETTINGS.includeDeliveryInPrice),
    hoverZoom: boolOr(src.hoverZoom, DEFAULT_SETTINGS.hoverZoom),
    onlyTrustedShops: boolOr(src.onlyTrustedShops, DEFAULT_SETTINGS.onlyTrustedShops),
    onlyInStock: boolOr(src.onlyInStock, DEFAULT_SETTINGS.onlyInStock),
    minRating:
      Number.isFinite(minRatingNum) && minRatingNum >= 0 && minRatingNum <= 5
        ? Math.round(minRatingNum * 10) / 10
        : DEFAULT_SETTINGS.minRating,
    sortBy: VALID_SORT_MODES.includes(src.sortBy) ? src.sortBy : DEFAULT_SETTINGS.sortBy,
    blacklistedShops: cleanStringList(src.blacklistedShops, DEFAULT_SETTINGS.blacklistedShops, 300, 100),
    trustedShops:
      Array.isArray(src.trustedShops) && src.trustedShops.length > 0
        ? cleanStringList(src.trustedShops, DEFAULT_SETTINGS.trustedShops, 200, 100)
        : [...DEFAULT_SETTINGS.trustedShops],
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

export async function loadSettings() {
  const backend = resolveBackend();
  const data = await backend.get(STORAGE_KEY);
  return mergeSettings(data);
}

/**
 * Serialized save: prevents rapid clicks from clobbering newer updates.
 */
export function saveSettings(settings) {
  const clean = mergeSettings(settings);
  const backend = resolveBackend();
  const task = writeQueue.then(() => backend.set(STORAGE_KEY, clean)).then(() => clean);
  writeQueue = task.catch(() => {});
  return task;
}

/**
 * Subscribe to cross-tab / popup settings changes (works in Chrome, Firefox, and localStorage tabs).
 */
export function onSettingsChanged(callback) {
  const unsubs = [];
  try {
    const extApi = typeof browser !== 'undefined' && browser?.storage?.onChanged
      ? browser
      : typeof chrome !== 'undefined' && chrome?.storage?.onChanged
        ? chrome
        : null;
    if (extApi) {
      const handler = (changes, area) => {
        if (area === 'local' && changes[STORAGE_KEY]?.newValue) {
          callback(mergeSettings(changes[STORAGE_KEY].newValue));
        }
      };
      extApi.storage.onChanged.addListener(handler);
      unsubs.push(() => extApi.storage.onChanged.removeListener(handler));
    }
  } catch {
    // ignore
  }

  try {
    const storageHandler = (e) => {
      if (e.key === STORAGE_KEY && e.newValue) {
        const parsed = safeJsonParse(e.newValue);
        if (parsed) callback(mergeSettings(parsed));
      }
    };
    window.addEventListener('storage', storageHandler);
    unsubs.push(() => window.removeEventListener('storage', storageHandler));
  } catch {
    // ignore
  }

  return () => unsubs.forEach((fn) => fn());
}

export function exportSettingsJson(settings) {
  const payload = {
    _format: 'lv-price-pro-settings',
    _version: 1,
    exportedAt: new Date().toISOString(),
    settings: mergeSettings(settings),
  };
  return JSON.stringify(payload, null, 2);
}

export function parseImportedSettingsJson(jsonText) {
  if (typeof jsonText !== 'string' || jsonText.length > 512 * 1024) {
    throw new Error('Файл настроек слишком большой или повреждён');
  }
  const parsed = JSON.parse(jsonText);
  if (isPlainObject(parsed) && parsed._format === 'lv-price-pro-settings' && isPlainObject(parsed.settings)) {
    return mergeSettings(parsed.settings);
  }
  if (isPlainObject(parsed) && ('blacklistedShops' in parsed || 'viewMode' in parsed || 'accessoryStopwords' in parsed)) {
    return mergeSettings(parsed);
  }
  throw new Error('Неверный формат файла настроек');
}
