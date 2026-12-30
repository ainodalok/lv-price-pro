// Hardened toolbar popup quick launcher for Firefox (browser.* Promise API) & Chromium (chrome.*)
// Shares queryParser.js & storage.js directly — zero duplicated regexes, zero Firefox callback TypeErrors!

import { HASH_PREFIX } from '../core/constants.js';
import { extractMinPriceFromQuery, extractUpstreamQuery, parseQuery } from '../core/queryParser.js';
import { loadSettings, saveSettings } from '../core/storage.js';

function createTab(url, active = true) {
  try {
    if (typeof browser !== 'undefined' && browser?.tabs?.create) {
      return browser.tabs.create({ url, active });
    }
    if (typeof chrome !== 'undefined' && chrome?.tabs?.create) {
      return new Promise((resolve) => {
        chrome.tabs.create({ url, active }, () => resolve());
      });
    }
  } catch {
    // ignore
  }
  window.open(url, '_blank', 'noopener,noreferrer');
  return Promise.resolve();
}

function buildTargetUrl(site, rawQuery) {
  const raw = String(rawQuery || '').trim();
  if (!raw) {
    return site === 'kurpirkt' ? 'https://www.kurpirkt.lv/' : 'https://www.salidzini.lv/';
  }

  const parsed = parseQuery(raw);
  const upstream = extractUpstreamQuery(raw) || raw;
  const minP = extractMinPriceFromQuery(raw);
  const hash = parsed.hasOperators ? `#${HASH_PREFIX}${encodeURIComponent(raw.slice(0, 512))}` : '';

  if (site === 'kurpirkt') {
    const p1 = minP ? `&p1=${encodeURIComponent(minP)}` : '';
    return `https://www.kurpirkt.lv/cena.php?q=${encodeURIComponent(upstream)}${p1}${hash}`;
  }
  const cn = minP ? `&cn=${encodeURIComponent(minP)}` : '';
  return `https://www.salidzini.lv/cena?q=${encodeURIComponent(upstream)}${cn}${hash}`;
}

document.addEventListener('DOMContentLoaded', async () => {
  let settings = await loadSettings();

  const chk = document.getElementById('enabled-chk');
  const notice = document.getElementById('disabled-notice');
  const viewNames = { table: 'Таблица', list: 'Список', grid: 'Сетка' };

  const renderState = () => {
    chk.checked = settings.enabled !== false;
    notice.classList.toggle('is-show', !chk.checked);
    document.getElementById('bl-count').textContent = String((settings.blacklistedShops || []).length);
    document.getElementById('pin-count').textContent = String((settings.pinnedItems || []).length);
    document.getElementById('view-mode').textContent = viewNames[settings.viewMode] || 'Таблица';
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
  document.getElementById('quick-form').addEventListener('submit', (e) => {
    e.preventDefault();
    createTab(buildTargetUrl('salidzini', qInput.value), true);
  });
  document.getElementById('btn-k').addEventListener('click', () => {
    createTab(buildTargetUrl('kurpirkt', qInput.value), true);
  });
  document.getElementById('btn-both').addEventListener('click', async () => {
    // Create background tab first so popup doesn't close before both tabs are opened!
    await createTab(buildTargetUrl('kurpirkt', qInput.value), false);
    await createTab(buildTargetUrl('salidzini', qInput.value), true);
  });
});
