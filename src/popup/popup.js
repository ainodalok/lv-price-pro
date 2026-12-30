// Toolbar popup quick launcher for Chromium & Firefox

const STORAGE_KEY = 'lv_price_pro_v1';
const HASH_PREFIX = 'lvpp=';
const api = typeof browser !== 'undefined' ? browser : chrome;

function getStorage() {
  return new Promise((resolve) => {
    try {
      const maybe = api.storage.local.get(STORAGE_KEY, (res) => resolve(res?.[STORAGE_KEY] || null));
      if (maybe && typeof maybe.then === 'function') {
        maybe.then((res) => resolve(res?.[STORAGE_KEY] || null)).catch(() => resolve(null));
      }
    } catch {
      resolve(null);
    }
  });
}

function setStorage(val) {
  return new Promise((resolve) => {
    try {
      const maybe = api.storage.local.set({ [STORAGE_KEY]: val }, () => resolve());
      if (maybe && typeof maybe.then === 'function') {
        maybe.then(() => resolve()).catch(() => resolve());
      }
    } catch {
      resolve();
    }
  });
}

function extractSimpleUpstream(raw) {
  return String(raw || '')
    .replace(/\/[^/]+\/[gimsuy]*/g, ' ')
    .replace(/-\([^)]*\)/g, ' ')
    .replace(/-(?:"[^"]*"|\S+)/g, ' ')
    .replace(/\b(?:price|cena|цена|shop|store|veikals|магаз|rating|reitings|рейтинг|cat|category|kat|stock|in|fast|deliv|delivery):[^\s)]+/gi, ' ')
    .replace(/(?:>=|<=|>|<)\d+(?:[.,]\d+)?€?/g, ' ')
    .replace(/[()|"]/g, ' ')
    .replace(/\b(?:OR|AND)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasOperators(raw) {
  return /(?:^|\s)-|"|\||\bOR\b|price:|cena:|shop:|rating|cat:|\/[^/]+\/|[<>]=?\d/i.test(raw);
}

function extractMinPrice(raw) {
  const s = String(raw || '');
  let minP = null;
  const rangeRe = /(?:price|cena|цена):(\d+(?:[.,]\d+)?)(?:\.\.|-)/gi;
  let m;
  while ((m = rangeRe.exec(s)) !== null) {
    const v = Number(m[1].replace(',', '.'));
    if (Number.isFinite(v) && v > 0) minP = minP == null ? v : Math.max(minP, v);
  }
  const gtRe = /(?:^|\s)(?:price:|cena:|цена:)?(?:>=|>)(\d+(?:[.,]\d+)?)/gi;
  while ((m = gtRe.exec(s)) !== null) {
    const v = Number(m[1].replace(',', '.'));
    if (Number.isFinite(v) && v > 0) minP = minP == null ? v : Math.max(minP, v);
  }
  return minP != null ? Math.floor(minP) : null;
}

function openSite(site, rawQuery) {
  const raw = String(rawQuery || '').trim();
  const upstream = extractSimpleUpstream(raw) || raw;
  const minP = extractMinPrice(raw);
  const hash = raw && hasOperators(raw) ? `#${HASH_PREFIX}${encodeURIComponent(raw)}` : '';

  let url;
  if (site === 'kurpirkt') {
    const p1 = minP ? `&p1=${encodeURIComponent(minP)}` : '';
    url = raw ? `https://www.kurpirkt.lv/cena.php?q=${encodeURIComponent(upstream)}${p1}${hash}` : 'https://www.kurpirkt.lv/';
  } else {
    const cn = minP ? `&cn=${encodeURIComponent(minP)}` : '';
    url = raw ? `https://www.salidzini.lv/cena?q=${encodeURIComponent(upstream)}${cn}${hash}` : 'https://www.salidzini.lv/';
  }
  api.tabs.create({ url });
}

document.addEventListener('DOMContentLoaded', async () => {
  const settings = (await getStorage()) || {
    enabled: true,
    blacklistedShops: ['joom.com', 'anete.lv'],
    pinnedItems: [],
    viewMode: 'table',
  };

  const chk = document.getElementById('enabled-chk');
  chk.checked = settings.enabled !== false;

  document.getElementById('bl-count').textContent = String((settings.blacklistedShops || []).length);
  document.getElementById('pin-count').textContent = String((settings.pinnedItems || []).length);
  const viewNames = { table: 'Таблица', list: 'Список', grid: 'Сетка' };
  document.getElementById('view-mode').textContent = viewNames[settings.viewMode] || 'Таблица';

  chk.addEventListener('change', async () => {
    settings.enabled = chk.checked;
    await setStorage(settings);
    // Reload active tab if it's salidzini or kurpirkt
    try {
      const tabs = await new Promise((resolve) => {
        const p = api.tabs.query({ active: true, currentWindow: true }, resolve);
        if (p && typeof p.then === 'function') p.then(resolve);
      });
      const tab = tabs?.[0];
      if (tab?.id && /salidzini\.lv|kurpirkt\.lv/i.test(tab.url || '')) {
        api.tabs.reload(tab.id);
      }
    } catch {
      // ignore
    }
  });

  const qInput = document.getElementById('quick-q');
  document.getElementById('quick-form').addEventListener('submit', (e) => {
    e.preventDefault();
    openSite('salidzini', qInput.value);
  });
  document.getElementById('btn-k').addEventListener('click', () => {
    openSite('kurpirkt', qInput.value);
  });
  document.getElementById('btn-both').addEventListener('click', () => {
    openSite('salidzini', qInput.value);
    openSite('kurpirkt', qInput.value);
  });
});
