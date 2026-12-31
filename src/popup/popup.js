// Hardened toolbar popup quick launcher for Firefox (browser.* Promise API) & Chromium (chrome.*)
// Shares queryParser.js & storage.js directly — zero duplicated regexes, zero Firefox callback TypeErrors!

import { HASH_PREFIX, META_PERM_PENDING_KEY, META_SEARCH_ORIGINS } from '../core/constants.js';
import { extractMinPriceFromQuery, extractUpstreamQuery, parseQuery } from '../core/queryParser.js';
import { loadSettings, saveSettings } from '../core/storage.js';

const extApi =
  typeof browser !== 'undefined' && browser?.runtime
    ? browser
    : typeof chrome !== 'undefined'
      ? chrome
      : null;

const isBrowserApi = typeof browser !== 'undefined' && Boolean(browser?.runtime);

function isMobileBrowser() {
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  return /Android|Mobile/i.test(ua);
}

function getPermissionsPageUrl() {
  try {
    if (extApi?.runtime?.getURL) {
      return extApi.runtime.getURL('popup/permissions.html');
    }
  } catch {
    // ignore
  }
  return 'permissions.html';
}

async function containsPermissions(origins) {
  if (!extApi?.permissions?.contains) return false;
  const req = { origins };
  try {
    if (isBrowserApi) {
      return Boolean(await extApi.permissions.contains(req));
    }
    return await new Promise((resolve) => {
      try {
        extApi.permissions.contains(req, (res) => {
          if (extApi.runtime?.lastError) resolve(false);
          else resolve(Boolean(res));
        });
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}

function requestPermissionsSync(origins) {
  const req = { origins };
  if (isBrowserApi && extApi?.permissions?.request) {
    return extApi.permissions.request(req);
  }
  if (extApi?.permissions?.request) {
    return new Promise((resolve) => {
      try {
        extApi.permissions.request(req, (granted) => {
          if (extApi.runtime?.lastError) resolve(false);
          else resolve(Boolean(granted));
        });
      } catch {
        resolve(false);
      }
    });
  }
  return Promise.resolve(false);
}

function setPendingPermFlag() {
  if (!extApi?.storage?.local?.set) return;
  const payload = { [META_PERM_PENDING_KEY]: Date.now() };
  try {
    if (isBrowserApi) {
      extApi.storage.local.set(payload).catch(() => {});
    } else {
      extApi.storage.local.set(payload, () => {});
    }
  } catch {
    // ignore
  }
}

function clearPendingPermFlag() {
  if (!extApi?.storage?.local?.remove) return;
  try {
    if (isBrowserApi) {
      extApi.storage.local.remove(META_PERM_PENDING_KEY).catch(() => {});
    } else {
      extApi.storage.local.remove(META_PERM_PENDING_KEY, () => {});
    }
  } catch {
    // ignore
  }
}

async function createTab(url, active = true) {
  try {
    if (typeof browser !== 'undefined' && browser?.tabs?.create) {
      await browser.tabs.create({ url, active });
      return true;
    }
    if (typeof chrome !== 'undefined' && chrome?.tabs?.create) {
      const ok = await new Promise((resolve) => {
        chrome.tabs.create({ url, active }, () => {
          resolve(!chrome.runtime?.lastError);
        });
      });
      if (ok) return true;
    }
  } catch {
    // Fall through to window.open fallback
  }
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch {
    // ignore
  }
  return false;
}

function buildTargetUrl(site, rawQuery) {
  const raw = String(rawQuery || '').trim();
  if (!raw) {
    return site === 'kurpirkt' ? 'https://www.kurpirkt.lv/' : 'https://www.salidzini.lv/';
  }

  const parsed = parseQuery(raw);
  const upstream = extractUpstreamQuery(raw);
  if (!upstream) return null;
  const minP = extractMinPriceFromQuery(raw);
  const hash = parsed.hasOperators ? `#${HASH_PREFIX}${encodeURIComponent(raw.slice(0, 512))}` : '';

  if (site === 'kurpirkt') {
    const p1 = minP ? `&p1=${encodeURIComponent(minP)}` : '';
    return `https://www.kurpirkt.lv/cena.php?q=${encodeURIComponent(upstream)}${p1}${hash}`;
  }
  const cn = minP ? `&cn=${encodeURIComponent(minP)}` : '';
  return `https://www.salidzini.lv/cena?q=${encodeURIComponent(upstream)}${cn}${hash}`;
}

function closePopupSafely() {
  try {
    window.close();
  } catch {
    // ignore
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  let [settings, permGranted] = await Promise.all([
    loadSettings(),
    containsPermissions(META_SEARCH_ORIGINS),
  ]);

  const chk = document.getElementById('enabled-chk');
  const metaChk = document.getElementById('meta-search-chk');
  const metaPermsLink = document.getElementById('meta-perms-link');
  const notice = document.getElementById('disabled-notice');
  const queryNotice = document.getElementById('query-notice');
  const viewNames = { table: 'Таблица', list: 'Список', grid: 'Сетка' };

  const renderState = () => {
    document.documentElement.setAttribute('data-theme', settings.theme === 'light' ? 'light' : 'dark');
    chk.checked = settings.enabled !== false;
    if (metaChk) {
      metaChk.checked = Boolean(settings.metaSearchEnabled && permGranted);
    }
    notice.classList.toggle('is-show', !chk.checked);
    document.getElementById('bl-count').textContent = String((settings.blacklistedShops || []).length);
    document.getElementById('pin-count').textContent = String((settings.pinnedItems || []).length);
    document.getElementById('view-mode').textContent = viewNames[settings.viewMode] || 'Таблица';
  };

  const showQueryError = (msg) => {
    if (!queryNotice) return;
    queryNotice.textContent = msg;
    queryNotice.classList.add('is-show');
  };

  const clearQueryError = () => {
    if (!queryNotice) return;
    queryNotice.textContent = '';
    queryNotice.classList.remove('is-show');
  };

  renderState();

  chk.addEventListener('change', async () => {
    // Re-read latest storage before writing so we never overwrite blacklist/pins changed in an open tab
    const latest = await loadSettings();
    latest.enabled = chk.checked;
    settings = await saveSettings(latest);
    renderState();
    // Content scripts listen to storage.onChanged and toggle live without needing host_permissions or tab reload!
  });

  if (metaPermsLink) {
    metaPermsLink.addEventListener('click', async () => {
      await createTab(getPermissionsPageUrl(), true);
      closePopupSafely();
    });
  }

  if (metaChk) {
    const persistMetaSearch = async (enabled) => {
      const latest = await loadSettings();
      latest.metaSearchEnabled = Boolean(enabled);
      settings = await saveSettings(latest);
      renderState();
    };

    const handlePermissionResult = async (reqPromise) => {
      let granted = false;
      try {
        granted = Boolean(await reqPromise);
      } catch {
        granted = false;
      }
      permGranted = granted;
      if (granted) {
        clearPendingPermFlag();
        await persistMetaSearch(true);
      } else {
        metaChk.checked = false;
        renderState();
      }
    };

    // Synchronous handler: call permissions.request() BEFORE any await to preserve user gesture!
    metaChk.addEventListener('change', () => {
      if (!metaChk.checked) {
        persistMetaSearch(false);
        return;
      }

      if (permGranted) {
        persistMetaSearch(true);
        return;
      }

      // On Firefox Android / Mobile, open the dedicated Fenix-safe permissions tab directly
      if (isMobileBrowser()) {
        metaChk.checked = false;
        setPendingPermFlag();
        createTab(getPermissionsPageUrl(), true).then(() => {
          closePopupSafely();
        });
        return;
      }

      const reqPromise = requestPermissionsSync(META_SEARCH_ORIGINS);
      setPendingPermFlag();
      handlePermissionResult(reqPromise);
    });
  }

  const qInput = document.getElementById('quick-q');
  qInput.addEventListener('input', clearQueryError);

  const openSingle = async (site) => {
    const url = buildTargetUrl(site, qInput.value);
    if (!url) {
      showQueryError('Введите хотя бы одно слово товара, а не только операторы фильтра.');
      qInput.focus();
      return;
    }
    clearQueryError();
    await createTab(url, true);
    closePopupSafely();
  };

  const openBoth = async () => {
    const urlK = buildTargetUrl('kurpirkt', qInput.value);
    const urlS = buildTargetUrl('salidzini', qInput.value);
    if (!urlK || !urlS) {
      showQueryError('Введите хотя бы одно слово товара, а не только операторы фильтра.');
      qInput.focus();
      return;
    }
    clearQueryError();
    await Promise.allSettled([
      createTab(urlK, false),
      createTab(urlS, true),
    ]);
    closePopupSafely();
  };

  // Enter submits the primary full-width blue button ("Открыть оба сайта")
  document.getElementById('quick-form').addEventListener('submit', (e) => {
    e.preventDefault();
    openBoth();
  });
  document.getElementById('btn-s').addEventListener('click', () => {
    openSingle('salidzini');
  });
  document.getElementById('btn-k').addEventListener('click', () => {
    openSingle('kurpirkt');
  });
});
