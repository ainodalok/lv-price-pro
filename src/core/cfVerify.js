// Zero-Iframe Security Verification Controller
// - Desktop: synchronous same-origin window.open() + BroadcastChannel('lvpp_cf_v1')
// - Mobile / popup-blocked: Same-Tab navigation + IndexedDB snapshot (lvpp_runtime_db/cf_snapshots)
//   + lightweight sessionStorage pointer (lvpp_cf_ptr_v2 < 300B) + legacy lvpp_cf_resume_v1 fallback
// - 100% safe DOM APIs (zero innerHTML), zero unload listeners, BFCache-safe closeCfResources()

import { isChallengeDocument } from './safety.js';

const VERIFY_WINDOW_PREFIX = 'lvpp_cf_verify_';
const CF_CHANNEL_NAME = 'lvpp_cf_v1';
const RUNTIME_DB_NAME = 'lvpp_runtime_db';
const RUNTIME_DB_VERSION = 2;
const SNAPSHOT_STORE_NAME = 'cf_snapshots';
const SNAPSHOT_TTL_MS = 15 * 60 * 1000;
const CF_PTR_KEY = 'lvpp_cf_ptr_v2';
const CF_LEGACY_KEY = 'lvpp_cf_resume_v1';

const activeChannels = new Set();
let runtimeDb = null;
let runtimeDbPromise = null;
let runtimeDbDisabled = false;

function toPageRecord(obj) {
  if (typeof cloneInto === 'function' && typeof window !== 'undefined') {
    try {
      return cloneInto(obj, window);
    } catch {
      // fall through
    }
  }
  return obj;
}

function parseChannelMessage(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    try {
      return JSON.parse(JSON.stringify(raw));
    } catch {
      return null;
    }
  }
  return null;
}

function generateNonce() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function normPath(pathname) {
  try {
    return decodeURIComponent(pathname || '').replace(/\/+$/, '').toLowerCase();
  } catch {
    return String(pathname || '').replace(/\/+$/, '').toLowerCase();
  }
}

function squashText(str) {
  return String(str || '').replace(/[^a-z0-9а-яёāčēģīķļņšūž]+/gi, '').toLowerCase();
}

export function canUseDesktopVerifyPopup() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  try {
    const fineHover = Boolean(window.matchMedia?.('(pointer: fine) and (hover: hover)').matches);
    const isMobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
    return fineHover && !isMobileUa;
  } catch {
    return false;
  }
}

export function openVerifyPopup(targetUrl, siteId, { onCleared, onManualClose, onPopupBlocked } = {}) {
  const nonce = generateNonce();
  const windowName = `${VERIFY_WINDOW_PREFIX}${nonce}`;
  let win = null;
  try {
    // MUST execute synchronously inside caller's click gesture (no await before window.open, no noopener!)
    win = window.open(targetUrl, windowName, 'popup=yes,width=520,height=680');
  } catch {
    win = null;
  }

  let blocked = false;
  try {
    blocked = !win || Boolean(win.closed);
  } catch {
    blocked = true;
  }
  if (blocked) {
    onPopupBlocked?.();
    return null;
  }

  const openedAt = Date.now();
  let settled = false;
  let pollTimer = null;
  let graceTimer = null;
  let bc = null;

  const cleanup = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (bc) {
      activeChannels.delete(bc);
      try {
        bc.close();
      } catch {
        // ignore
      }
      bc = null;
    }
  };

  if (typeof BroadcastChannel === 'function') {
    try {
      bc = new BroadcastChannel(CF_CHANNEL_NAME);
      activeChannels.add(bc);
      bc.onmessage = (event) => {
        if (settled) return;
        const msg = parseChannelMessage(event?.data);
        if (!msg || msg.type !== 'cf_cleared' || msg.nonce !== nonce) return;
        if (siteId && msg.site && msg.site !== siteId) return;
        settled = true;
        cleanup();
        try {
          if (win && !win.closed) win.close();
        } catch {
          // ignore
        }
        onCleared?.({
          finalUrl: msg.finalUrl || targetUrl,
          parsed: msg.parsed || null,
          site: msg.site || siteId || '',
          nonce,
        });
      };
    } catch {
      bc = null;
    }
  }

  pollTimer = setInterval(() => {
    if (settled) {
      cleanup();
      return;
    }
    let isClosed = false;
    try {
      isClosed = !win || Boolean(win.closed);
    } catch {
      isClosed = true;
    }
    if (isClosed && graceTimer === null) {
      clearInterval(pollTimer);
      pollTimer = null;
      // 350ms grace window so an in-flight BroadcastChannel cf_cleared message can land first
      graceTimer = setTimeout(() => {
        graceTimer = null;
        if (settled) return;
        settled = true;
        const elapsedMs = Date.now() - openedAt;
        cleanup();
        onManualClose?.({ elapsedMs });
      }, 350);
    }
  }, 700);

  return {
    cancel() {
      if (settled) return;
      settled = true;
      cleanup();
    },
    close() {
      settled = true;
      cleanup();
      try {
        if (win && !win.closed) win.close();
      } catch {
        // ignore
      }
    },
  };
}

function renderVerifyClearedBanner(doc) {
  try {
    if (!doc || doc.getElementById('lvpp-verify-done-banner')) return;
    const mountParent = doc.body || doc.documentElement;
    if (!mountParent) return;

    const banner = doc.createElement('div');
    banner.id = 'lvpp-verify-done-banner';
    banner.style.position = 'fixed';
    banner.style.top = '14px';
    banner.style.left = '50%';
    banner.style.transform = 'translateX(-50%)';
    banner.style.zIndex = '2147483647';
    banner.style.display = 'flex';
    banner.style.alignItems = 'center';
    banner.style.gap = '10px';
    banner.style.padding = '10px 16px';
    banner.style.borderRadius = '10px';
    banner.style.background = '#14532d';
    banner.style.color = '#f0fdf4';
    banner.style.border = '1px solid #22c55e';
    banner.style.boxShadow = '0 10px 28px rgba(0,0,0,0.35)';
    banner.style.fontFamily = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    banner.style.fontSize = '13px';
    banner.style.fontWeight = '600';
    banner.style.maxWidth = 'calc(100vw - 24px)';

    const msg = doc.createElement('span');
    msg.textContent = '✓ Проверка пройдена — это окно можно закрыть';
    banner.appendChild(msg);

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = 'Закрыть';
    closeBtn.style.padding = '4px 10px';
    closeBtn.style.borderRadius = '6px';
    closeBtn.style.border = '1px solid rgba(255,255,255,0.3)';
    closeBtn.style.background = 'rgba(255,255,255,0.14)';
    closeBtn.style.color = '#ffffff';
    closeBtn.style.cursor = 'pointer';
    closeBtn.style.fontSize = '12px';
    closeBtn.style.fontWeight = '600';
    closeBtn.addEventListener('click', () => {
      try {
        window.close();
      } catch {
        // ignore
      }
      banner.remove();
    });
    banner.appendChild(closeBtn);

    mountParent.appendChild(banner);
  } catch {
    // ignore DOM errors
  }
}

export function tryHandleVerifyPopupReturn(adapter, doc, urlObj) {
  if (typeof window === 'undefined') return false;
  const winName = typeof window.name === 'string' ? window.name : '';
  if (!winName.startsWith(VERIFY_WINDOW_PREFIX)) return false;

  // Hands-off while Cloudflare / hCaptcha / Turnstile challenge is active
  if (isChallengeDocument(doc)) {
    return true;
  }

  // Wait silently if intermediate redirect page has not rendered real site DOM yet
  const hasRealSiteDom = Boolean(
    doc?.querySelector?.(
      'main, form#search_form, form#headsearchform, .main_container, .precebloks, input#q'
    )
  );
  if (!hasRealSiteDom) {
    return true;
  }

  const nonce = winName.slice(VERIFY_WINDOW_PREFIX.length);
  const finalHref = urlObj?.href || window.location.href;
  let parsed = null;
  if (adapter && typeof adapter.parseDocument === 'function') {
    try {
      parsed = adapter.parseDocument(doc, finalHref);
    } catch {
      parsed = null;
    }
  }

  if (typeof BroadcastChannel === 'function') {
    let bc = null;
    try {
      bc = new BroadcastChannel(CF_CHANNEL_NAME);
      bc.postMessage(
        JSON.stringify({
          type: 'cf_cleared',
          nonce,
          site: adapter?.id || '',
          finalUrl: finalHref,
          parsed,
        })
      );
    } catch {
      // ignore
    } finally {
      if (bc) {
        try {
          bc.close();
        } catch {
          // ignore
        }
      }
    }
  }

  try {
    window.close();
  } catch {
    // ignore
  }

  renderVerifyClearedBanner(doc);
  return true;
}

// ==================== INDEXEDDB SNAPSHOT + SESSION POINTER ====================

function openRuntimeDb() {
  if (runtimeDbDisabled) return Promise.resolve(null);
  if (runtimeDb) return Promise.resolve(runtimeDb);
  if (runtimeDbPromise) return runtimeDbPromise;

  if (typeof indexedDB === 'undefined' || !indexedDB?.open) {
    runtimeDbDisabled = true;
    return Promise.resolve(null);
  }

  runtimeDbPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db) => {
      if (settled) return;
      settled = true;
      if (!db) runtimeDbPromise = null;
      resolve(db);
    };
    try {
      const req = indexedDB.open(RUNTIME_DB_NAME, RUNTIME_DB_VERSION);
      req.onupgradeneeded = (ev) => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(SNAPSHOT_STORE_NAME)) {
            db.createObjectStore(SNAPSHOT_STORE_NAME, { keyPath: 'id' });
          } else if ((ev?.oldVersion || 0) < 2) {
            // Clear legacy v1 structured-cloned snapshots that become Firefox XrayWrappers on read
            req.transaction.objectStore(SNAPSHOT_STORE_NAME).clear();
          }
        } catch {
          // ignore
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        runtimeDb = db;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore
          }
          if (runtimeDb === db) runtimeDb = null;
          runtimeDbPromise = null;
        };
        db.onclose = () => {
          if (runtimeDb === db) runtimeDb = null;
          runtimeDbPromise = null;
        };
        finish(db);
      };
      req.onerror = () => {
        runtimeDbDisabled = true;
        finish(null);
      };
      req.onblocked = () => {
        finish(null);
      };
    } catch {
      runtimeDbDisabled = true;
      finish(null);
    }
  });

  return runtimeDbPromise;
}

function pruneExpiredSnapshots(db) {
  try {
    const now = Date.now();
    const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readwrite');
    const store = tx.objectStore(SNAPSHOT_STORE_NAME);
    const curReq = store.openCursor();
    curReq.onsuccess = () => {
      const cursor = curReq.result;
      if (!cursor) return;
      const val = cursor.value;
      if (!val || now - Number(val.ts || 0) > SNAPSHOT_TTL_MS) {
        cursor.delete();
      }
      cursor.continue();
    };
  } catch {
    // ignore
  }
}

function writeLegacySessionSnapshot(record) {
  try {
    window.sessionStorage.setItem(CF_LEGACY_KEY, JSON.stringify(record));
    return true;
  } catch {
    try {
      const slim = { ...record, items: [], loadedPages: [] };
      window.sessionStorage.setItem(CF_LEGACY_KEY, JSON.stringify(slim));
      return true;
    } catch {
      return false;
    }
  }
}

function readLegacySessionSnapshot() {
  try {
    const raw = window.sessionStorage.getItem(CF_LEGACY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function buildCompactPointer(record) {
  return {
    id: String(record.id || '').slice(0, 32),
    ts: Number(record.ts) || Date.now(),
    site: String(record.site || '').slice(0, 24),
    failedUrl: String(record.job?.failedUrl || record.failedUrl || '').slice(0, 110),
    baseQuery: String(record.baseQuery || '').slice(0, 60),
    status: String(record.status || 'navigating').slice(0, 20),
    redirectHop: Math.max(0, Number(record.redirectHop) || 0),
  };
}

export async function saveCfSnapshot(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const id = payload.id || `cf_${generateNonce()}`;
  const ts = Number(payload.ts) || Date.now();
  const record = { ...payload, id, ts };
  const ptr = buildCompactPointer(record);

  let savedToIdb = false;
  const db = await openRuntimeDb();
  if (db) {
    savedToIdb = await new Promise((resolve) => {
      try {
        const json = JSON.stringify(record);
        const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readwrite');
        tx.objectStore(SNAPSHOT_STORE_NAME).put(toPageRecord({ id, ts, json }));
        tx.oncomplete = () => {
          pruneExpiredSnapshots(db);
          resolve(true);
        };
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        runtimeDbDisabled = true;
        resolve(false);
      }
    });
  }

  try {
    window.sessionStorage.setItem(CF_PTR_KEY, JSON.stringify(ptr));
  } catch {
    // ignore private-mode sessionStorage failures
  }

  if (savedToIdb) {
    // Clear legacy key so we do not duplicate megabytes in sessionStorage
    try {
      window.sessionStorage.removeItem(CF_LEGACY_KEY);
    } catch {
      // ignore
    }
  } else {
    writeLegacySessionSnapshot(record);
  }

  return id;
}

export function peekCfPointer() {
  if (typeof window === 'undefined') return null;
  const now = Date.now();

  try {
    const rawPtr = window.sessionStorage.getItem(CF_PTR_KEY);
    if (rawPtr) {
      const ptr = JSON.parse(rawPtr);
      if (ptr && typeof ptr === 'object' && now - Number(ptr.ts || 0) <= SNAPSHOT_TTL_MS) {
        return ptr;
      }
      window.sessionStorage.removeItem(CF_PTR_KEY);
    }
  } catch {
    try {
      window.sessionStorage.removeItem(CF_PTR_KEY);
    } catch {
      // ignore
    }
  }

  const legacy = readLegacySessionSnapshot();
  if (legacy) {
    if (now - Number(legacy.ts || 0) <= SNAPSHOT_TTL_MS) {
      return buildCompactPointer({ ...legacy, status: 'legacy' });
    }
    try {
      window.sessionStorage.removeItem(CF_LEGACY_KEY);
    } catch {
      // ignore
    }
  }

  return null;
}

function loadSnapshotFromIdb(id) {
  if (!id) return Promise.resolve(null);
  return openRuntimeDb().then((db) => {
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readonly');
        const req = tx.objectStore(SNAPSHOT_STORE_NAME).get(id);
        req.onsuccess = () => {
          const rec = req.result;
          if (!rec) {
            resolve(null);
            return;
          }
          if (typeof rec.json === 'string') {
            try {
              resolve(JSON.parse(rec.json));
            } catch {
              resolve(null);
            }
            return;
          }
          // Legacy v1 record: deep-clone into content-script compartment so zero Firefox XrayWrappers escape
          try {
            resolve(JSON.parse(JSON.stringify(rec)));
          } catch {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  });
}

function deleteSnapshotFromIdb(id) {
  if (!id) return Promise.resolve();
  return openRuntimeDb().then((db) => {
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(SNAPSHOT_STORE_NAME, 'readwrite');
        tx.objectStore(SNAPSHOT_STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  });
}

function matchesSnapshotTarget(snap, currentUrlObj, currentQuery) {
  const snapQuery = String(snap.baseQuery || '').trim().toLowerCase();
  const curQuery = String(currentQuery || '').trim().toLowerCase();

  if (snapQuery && curQuery && snapQuery === curQuery) {
    return true;
  }

  // Variant or slug redirect match (e.g. "rtx 4070" <-> "rtx4070" or /rtx-4070)
  const sqSnap = squashText(snapQuery);
  const sqCur = squashText(curQuery);
  if (sqSnap && sqCur && sqSnap === sqCur) {
    return true;
  }

  if (currentUrlObj) {
    const candidateUrls = [snap.job?.failedUrl, snap.failedUrl, snap.baseUrl].filter(Boolean);
    for (const candidate of candidateUrls) {
      try {
        const candObj = new URL(candidate, currentUrlObj.origin);
        if (normPath(candObj.pathname) === normPath(currentUrlObj.pathname)) {
          const candQ = (candObj.searchParams.get('q') || '').trim().toLowerCase();
          const curQ = (currentUrlObj.searchParams.get('q') || '').trim().toLowerCase();
          if (candQ || curQ) {
            if (candQ === curQ || (squashText(candQ) && squashText(candQ) === squashText(curQ))) {
              return true;
            }
          } else {
            return true;
          }
        }
      } catch {
        // ignore invalid URL
      }
    }
  }

  return false;
}

export async function peekCfSnapshot(siteId, currentUrlObj, currentQuery) {
  const ptr = peekCfPointer();
  let snap = null;

  if (ptr?.id) {
    if (siteId && ptr.site && ptr.site !== siteId) {
      return null;
    }
    snap = await loadSnapshotFromIdb(ptr.id);
  }
  if (!snap) {
    snap = readLegacySessionSnapshot();
  }
  if (!snap || typeof snap !== 'object') {
    if (ptr) await clearCfSnapshot(ptr.id);
    return null;
  }

  const age = Date.now() - Number(snap.ts || 0);
  if (age > SNAPSHOT_TTL_MS) {
    await clearCfSnapshot(snap.id || ptr?.id);
    return null;
  }
  if (siteId && snap.site && snap.site !== siteId) {
    return null;
  }

  if (!matchesSnapshotTarget(snap, currentUrlObj, currentQuery)) {
    await clearCfSnapshot(snap.id || ptr?.id);
    return null;
  }

  return snap;
}

export async function consumeCfSnapshot(siteId, currentUrlObj, currentQuery) {
  const snap = await peekCfSnapshot(siteId, currentUrlObj, currentQuery);
  if (!snap) return null;
  await clearCfSnapshot(snap.id || peekCfPointer()?.id || null);
  return snap;
}

export async function clearCfSnapshot(snapshotId = null) {
  let idToDelete = snapshotId;
  try {
    if (!idToDelete) {
      const rawPtr = window.sessionStorage.getItem(CF_PTR_KEY);
      if (rawPtr) {
        const ptr = JSON.parse(rawPtr);
        if (ptr?.id) idToDelete = ptr.id;
      }
    }
  } catch {
    // ignore
  }

  try {
    window.sessionStorage.removeItem(CF_PTR_KEY);
  } catch {
    // ignore
  }
  try {
    window.sessionStorage.removeItem(CF_LEGACY_KEY);
  } catch {
    // ignore
  }

  if (idToDelete) {
    await deleteSnapshotFromIdb(idToDelete);
  }
}

export function closeCfResources() {
  if (runtimeDb) {
    try {
      runtimeDb.close();
    } catch {
      // ignore
    }
    runtimeDb = null;
  }
  runtimeDbPromise = null;

  for (const ch of activeChannels) {
    try {
      ch.close();
    } catch {
      // ignore
    }
  }
  activeChannels.clear();
}
