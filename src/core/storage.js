// Cross-platform persistent storage:
// - Chrome/Firefox extension: chrome.storage.local / browser.storage.local (shared across salidzini.lv & kurpirkt.lv)
// - Userscript (Tampermonkey/Violentmonkey/Safari Userscripts): GM.getValue / GM_getValue
// - Fallback: localStorage

import { DEFAULT_SETTINGS, STORAGE_KEY } from './constants.js';

function getBrowserStorage() {
  try {
    if (typeof browser !== 'undefined' && browser?.storage?.local) {
      return {
        async get(key) {
          const res = await browser.storage.local.get(key);
          return res ? res[key] : undefined;
        },
        async set(key, value) {
          await browser.storage.local.set({ [key]: value });
        },
      };
    }
    if (typeof chrome !== 'undefined' && chrome?.storage?.local) {
      return {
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

function getGMStorage() {
  try {
    if (typeof GM !== 'undefined' && typeof GM.getValue === 'function' && typeof GM.setValue === 'function') {
      return {
        async get(key) {
          const raw = await GM.getValue(key, null);
          if (raw == null) return undefined;
          return typeof raw === 'string' ? JSON.parse(raw) : raw;
        },
        async set(key, value) {
          await GM.setValue(key, JSON.stringify(value));
        },
      };
    }
    if (typeof GM_getValue === 'function' && typeof GM_setValue === 'function') {
      return {
        async get(key) {
          const raw = GM_getValue(key, null);
          if (raw == null) return undefined;
          return typeof raw === 'string' ? JSON.parse(raw) : raw;
        },
        async set(key, value) {
          GM_setValue(key, JSON.stringify(value));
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
    async get(key) {
      try {
        const raw = window.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : undefined;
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
  return getBrowserStorage() || getGMStorage() || getLocalStorageAdapter();
}

export function mergeSettings(loaded) {
  if (!loaded || typeof loaded !== 'object') {
    return { ...DEFAULT_SETTINGS, blacklistedShops: [...DEFAULT_SETTINGS.blacklistedShops], trustedShops: [...DEFAULT_SETTINGS.trustedShops], pinnedItems: [], savedSearches: [] };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...loaded,
    blacklistedShops: Array.isArray(loaded.blacklistedShops)
      ? [...new Set(loaded.blacklistedShops.map((s) => String(s).toLowerCase().trim()).filter(Boolean))]
      : [...DEFAULT_SETTINGS.blacklistedShops],
    whitelistedShops: Array.isArray(loaded.whitelistedShops)
      ? [...new Set(loaded.whitelistedShops.map((s) => String(s).toLowerCase().trim()).filter(Boolean))]
      : [],
    trustedShops: Array.isArray(loaded.trustedShops) && loaded.trustedShops.length > 0
      ? [...new Set(loaded.trustedShops.map((s) => String(s).toLowerCase().trim()).filter(Boolean))]
      : [...DEFAULT_SETTINGS.trustedShops],
    pinnedItems: Array.isArray(loaded.pinnedItems) ? loaded.pinnedItems.slice(0, 50) : [],
    savedSearches: Array.isArray(loaded.savedSearches) ? loaded.savedSearches.slice(0, 30) : [],
  };
}

export async function loadSettings() {
  const backend = resolveBackend();
  const data = await backend.get(STORAGE_KEY);
  return mergeSettings(data);
}

export async function saveSettings(settings) {
  const backend = resolveBackend();
  const clean = mergeSettings(settings);
  await backend.set(STORAGE_KEY, clean);
  return clean;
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
  const parsed = JSON.parse(jsonText);
  if (parsed && parsed._format === 'lv-price-pro-settings' && parsed.settings) {
    return mergeSettings(parsed.settings);
  }
  if (parsed && typeof parsed === 'object' && ('blacklistedShops' in parsed || 'viewMode' in parsed)) {
    return mergeSettings(parsed);
  }
  throw new Error('Неверный формат файла настроек');
}
