// Hardened toolbar popup quick launcher for Firefox (browser.* Promise API) & Chromium (chrome.*)
// Shares queryParser.js & storage.js directly — zero duplicated regexes, zero Firefox callback TypeErrors!

import { HASH_PREFIX } from '../core/constants.js';
import { extractMinPriceFromQuery, extractUpstreamQuery, parseQuery } from '../core/queryParser.js';
import { loadSettings, saveSettings } from '../core/storage.js';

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
  let settings = await loadSettings();

  const chk = document.getElementById('enabled-chk');
  const notice = document.getElementById('disabled-notice');
  const queryNotice = document.getElementById('query-notice');
  const viewNames = { table: 'Таблица', list: 'Список', grid: 'Сетка' };

  const renderState = () => {
    document.documentElement.setAttribute('data-theme', settings.theme === 'light' ? 'light' : 'dark');
    chk.checked = settings.enabled !== false;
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
