// Polite Fetch Gate v2 + Tier-2 Origin-Local IndexedDB Page Cache
// - Cross-tab global serialization (concurrency = 1 per host) via navigator.locks + in-tab fallback
// - Latency-aware EWMA pacing + AWS Full Jitter + Retry-After + visibilityState pause + Gentle Mode
// - Tier-2 IndexedDB cache (lvpp_cache_db/parsed_cache, LRU max 80, default TTL 20 min) with RAM fallback
// - BFCache safe: zero unload listeners; closeFetchGateResources() closes IDB & BroadcastChannel on pagehide

const CACHE_DB_NAME = 'lvpp_cache_db';
const CACHE_DB_VERSION = 2;
const CACHE_STORE_NAME = 'parsed_cache';
const CACHE_INDEX_ACCESS = 'by_access';
const IDB_MAX_ENTRIES = 80;
const MEM_MAX_ENTRIES = 25;
const DEFAULT_TTL_MS = 20 * 60 * 1000;
const CHALLENGE_WINDOW_MS = 10 * 60 * 1000;
const GENTLE_MODE_MS = 15 * 60 * 1000;
const CHALLENGE_COOLDOWN_MS = 15000;
const GATE_CHANNEL_NAME = 'lvpp_gate_v2';

const hostStates = new Map();
const statusSubscribers = new Set();
const memCache = new Map();
const fallbackLocks = new Map();

let idbInstance = null;
let idbOpenPromise = null;
let idbDisabled = false;

let gateChannel = null;
let gateChannelDisabled = false;
let webLocksDisabled = false;
const LEASE_PREFIX = 'lvpp_gate_lease_v1_';
const LEASE_TTL_MS = 15000;
const TAB_OWNER_ID = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

export function isFirefoxContentSandbox() {
  try {
    if (typeof exportFunction === 'function' || typeof cloneInto === 'function') return true;
    if (typeof window !== 'undefined' && 'wrappedJSObject' in window) return true;
  } catch {
    return true;
  }
  return false;
}

export function isXrayLockError(err) {
  const msg = String(err?.message || err || '');
  const name = String(err?.name || '');
  return (
    /permission denied/i.test(msg) ||
    /access property\s+["']?then["']?/i.test(msg) ||
    name === 'SecurityError'
  );
}

export function shouldUseWebLocks() {
  if (webLocksDisabled || isFirefoxContentSandbox()) return false;
  try {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
    return Boolean(locks && typeof locks.request === 'function');
  } catch {
    return false;
  }
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function makeAbortError() {
  try {
    return new DOMException('The operation was aborted.', 'AbortError');
  } catch {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    return err;
  }
}

function abortableSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  const wait = Math.max(0, Math.round(Number(ms) || 0));
  if (wait === 0) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, wait);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitUntilVisible(signal) {
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      document.removeEventListener('visibilitychange', onVis);
      signal?.removeEventListener('abort', onAbort);
    };
    const onVis = () => {
      if (document.visibilityState !== 'hidden') {
        cleanup();
        abortableSleep(250, signal).then(resolve, reject);
      }
    };
    const onAbort = () => {
      cleanup();
      reject(makeAbortError());
    };
    document.addEventListener('visibilitychange', onVis);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeHostKey(hostKey) {
  if (hostKey && typeof hostKey === 'string') {
    return hostKey.trim().toLowerCase() || 'default';
  }
  if (typeof window !== 'undefined' && window.location?.hostname) {
    return window.location.hostname.toLowerCase();
  }
  return 'default';
}

function getOrCreateHostState(rawHostKey) {
  const hostKey = normalizeHostKey(rawHostKey);
  let st = hostStates.get(hostKey);
  if (!st) {
    st = {
      ewmaRttMs: 400,
      lastRequestEndTs: 0,
      cooldownUntilTs: 0,
      gentleModeUntilTs: 0,
      challengeTimestamps: [],
      consecutiveErrors: 0,
      slowRttStreak: 0,
    };
    hostStates.set(hostKey, st);
  }
  return { hostKey, st };
}

function pruneChallenges(st, now) {
  if (!Array.isArray(st.challengeTimestamps)) {
    st.challengeTimestamps = [];
    return;
  }
  st.challengeTimestamps = st.challengeTimestamps.filter((ts) => now - ts <= CHALLENGE_WINDOW_MS);
}

function buildStatusSnapshot(st, now = Date.now()) {
  return {
    gentleMode: now < st.gentleModeUntilTs,
    gentleUntilTs: st.gentleModeUntilTs,
    cooldownUntilTs: st.cooldownUntilTs,
    ewmaRttMs: Math.round(st.ewmaRttMs),
  };
}

function notifyStatusSubscribers(hostKey, st) {
  if (statusSubscribers.size === 0) return;
  const snapshot = buildStatusSnapshot(st);
  for (const cb of statusSubscribers) {
    try {
      cb(hostKey, snapshot);
    } catch {
      // isolate subscriber errors
    }
  }
}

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

function ensureGateChannel() {
  if (gateChannel || gateChannelDisabled) return gateChannel;
  if (typeof BroadcastChannel !== 'function') {
    gateChannelDisabled = true;
    return null;
  }
  try {
    gateChannel = new BroadcastChannel(GATE_CHANNEL_NAME);
    gateChannel.onmessage = (event) => {
      const msg = parseChannelMessage(event?.data);
      if (!msg || !msg.hostKey) return;
      if (msg.type === 'clear_cooldown') {
        const { hostKey, st } = getOrCreateHostState(msg.hostKey);
        st.cooldownUntilTs = 0;
        notifyStatusSubscribers(hostKey, st);
        return;
      }
      if (msg.type !== 'gate_state' || !msg.state) return;
      mergeRemoteHostState(msg.hostKey, msg.state);
    };
  } catch {
    gateChannelDisabled = true;
    gateChannel = null;
  }
  return gateChannel;
}

function mergeRemoteHostState(rawHostKey, remote) {
  const { hostKey, st } = getOrCreateHostState(rawHostKey);
  const now = Date.now();
  const remoteEnd = Number(remote.lastRequestEndTs) || 0;
  const isNewer = remoteEnd >= st.lastRequestEndTs;

  st.lastRequestEndTs = Math.max(st.lastRequestEndTs, remoteEnd);
  st.cooldownUntilTs = Math.max(st.cooldownUntilTs, Number(remote.cooldownUntilTs) || 0);
  st.gentleModeUntilTs = Math.max(st.gentleModeUntilTs, Number(remote.gentleModeUntilTs) || 0);

  if (isNewer && Number.isFinite(Number(remote.ewmaRttMs)) && Number(remote.ewmaRttMs) > 0) {
    st.ewmaRttMs = Number(remote.ewmaRttMs);
  }
  if (isNewer && Number.isFinite(Number(remote.consecutiveErrors))) {
    st.consecutiveErrors = Math.max(0, Math.floor(Number(remote.consecutiveErrors)));
  }
  if (Array.isArray(remote.challengeTimestamps)) {
    const merged = new Set([...st.challengeTimestamps, ...remote.challengeTimestamps]);
    st.challengeTimestamps = [...merged].filter((ts) => Number.isFinite(ts) && now - ts <= CHALLENGE_WINDOW_MS);
  } else {
    pruneChallenges(st, now);
  }

  notifyStatusSubscribers(hostKey, st);
}

function broadcastHostState(hostKey, st) {
  const ch = ensureGateChannel();
  if (!ch) return;
  try {
    ch.postMessage(
      JSON.stringify({
        type: 'gate_state',
        hostKey,
        state: {
          ewmaRttMs: st.ewmaRttMs,
          lastRequestEndTs: st.lastRequestEndTs,
          cooldownUntilTs: st.cooldownUntilTs,
          gentleModeUntilTs: st.gentleModeUntilTs,
          challengeTimestamps: st.challengeTimestamps.slice(-10),
          consecutiveErrors: st.consecutiveErrors,
        },
      })
    );
  } catch {
    // ignore channel closed / serialization errors
  }
}

// ==================== TIER-2 INDEXEDDB + RAM FALLBACK CACHE ====================

function memGet(cacheKey, maxAgeMs) {
  const rec = memCache.get(cacheKey);
  if (!rec) return null;
  if (Date.now() - rec.ts > maxAgeMs) {
    memCache.delete(cacheKey);
    return null;
  }
  // Touch LRU order
  memCache.delete(cacheKey);
  rec.lastAccessTs = Date.now();
  memCache.set(cacheKey, rec);
  return rec.value;
}

function memPut(cacheKey, value) {
  const now = Date.now();
  if (memCache.has(cacheKey)) {
    memCache.delete(cacheKey);
  }
  memCache.set(cacheKey, { key: cacheKey, ts: now, lastAccessTs: now, value });
  while (memCache.size > MEM_MAX_ENTRIES) {
    const oldestKey = memCache.keys().next().value;
    if (oldestKey === undefined) break;
    memCache.delete(oldestKey);
  }
}

function openCacheDb() {
  if (idbDisabled) return Promise.resolve(null);
  if (idbInstance) return Promise.resolve(idbInstance);
  if (idbOpenPromise) return idbOpenPromise;

  if (typeof indexedDB === 'undefined' || !indexedDB?.open) {
    idbDisabled = true;
    return Promise.resolve(null);
  }

  idbOpenPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db) => {
      if (settled) return;
      settled = true;
      if (!db) idbOpenPromise = null;
      resolve(db);
    };
    try {
      const req = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);
      req.onupgradeneeded = (ev) => {
        try {
          const db = req.result;
          let store;
          if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) {
            store = db.createObjectStore(CACHE_STORE_NAME, { keyPath: 'key' });
            store.createIndex(CACHE_INDEX_ACCESS, 'lastAccessTs', { unique: false });
          } else {
            store = req.transaction.objectStore(CACHE_STORE_NAME);
            // Clear legacy v1 structured-cloned objects that become Firefox XrayWrappers on read
            if ((ev?.oldVersion || 0) < 2) {
              store.clear();
            }
          }
        } catch {
          // ignore
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        idbInstance = db;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore
          }
          if (idbInstance === db) idbInstance = null;
          idbOpenPromise = null;
        };
        db.onclose = () => {
          if (idbInstance === db) idbInstance = null;
          idbOpenPromise = null;
        };
        finish(db);
      };
      req.onerror = () => {
        idbDisabled = true;
        finish(null);
      };
      req.onblocked = () => {
        finish(null);
      };
    } catch {
      idbDisabled = true;
      finish(null);
    }
  });

  return idbOpenPromise;
}

function pruneIdbCache(db) {
  try {
    const tx = db.transaction(CACHE_STORE_NAME, 'readwrite');
    const store = tx.objectStore(CACHE_STORE_NAME);
    const countReq = store.count();
    countReq.onsuccess = () => {
      const total = Number(countReq.result) || 0;
      if (total <= IDB_MAX_ENTRIES) return;
      let toDelete = total - IDB_MAX_ENTRIES;
      const source = store.indexNames.contains(CACHE_INDEX_ACCESS)
        ? store.index(CACHE_INDEX_ACCESS)
        : store;
      const curReq = source.openCursor();
      curReq.onsuccess = () => {
        const cursor = curReq.result;
        if (!cursor || toDelete <= 0) return;
        cursor.delete();
        toDelete--;
        cursor.continue();
      };
    };
  } catch {
    // ignore cleanup errors
  }
}

export function canonicalCacheKey(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const base = typeof window !== 'undefined' && window.location?.href ? window.location.href : 'https://localhost/';
    const u = new URL(raw, base);
    u.hash = '';
    const toDelete = [];
    u.searchParams.forEach((_val, key) => {
      if (/^__cf_chl_/i.test(key)) toDelete.push(key);
    });
    for (const key of toDelete) {
      u.searchParams.delete(key);
    }
    u.searchParams.sort();
    return u.toString();
  } catch {
    return raw.split('#')[0];
  }
}

export async function getCachedPage(cacheKey, maxAgeMs = DEFAULT_TTL_MS) {
  if (!cacheKey) return null;
  const ttl = Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) > 0 ? Number(maxAgeMs) : DEFAULT_TTL_MS;

  const db = await openCacheDb();
  if (!db) {
    return memGet(cacheKey, ttl);
  }

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(CACHE_STORE_NAME, 'readonly');
      const store = tx.objectStore(CACHE_STORE_NAME);
      const req = store.get(cacheKey);
      req.onsuccess = () => {
        const rec = req.result;
        if (!rec) {
          resolve(memGet(cacheKey, ttl));
          return;
        }
        const now = Date.now();
        if (now - Number(rec.ts || 0) > ttl || typeof rec.json !== 'string') {
          // Remove expired or legacy non-JSON entry (prevents Firefox XrayWrapper leaks)
          try {
            const delTx = db.transaction(CACHE_STORE_NAME, 'readwrite');
            delTx.objectStore(CACHE_STORE_NAME).delete(cacheKey);
          } catch {
            // ignore
          }
          memCache.delete(cacheKey);
          resolve(null);
          return;
        }
        let parsedVal = null;
        try {
          parsedVal = JSON.parse(rec.json);
        } catch {
          resolve(memGet(cacheKey, ttl));
          return;
        }
        // Lazily refresh LRU timestamp using a primitive-only record (never spread XrayWrapper)
        try {
          const touchTx = db.transaction(CACHE_STORE_NAME, 'readwrite');
          touchTx.objectStore(CACHE_STORE_NAME).put(
            toPageRecord({
              key: cacheKey,
              ts: Number(rec.ts) || now,
              lastAccessTs: now,
              json: rec.json,
            })
          );
        } catch {
          // ignore
        }
        resolve(parsedVal);
      };
      req.onerror = () => {
        resolve(memGet(cacheKey, ttl));
      };
    } catch {
      idbDisabled = true;
      resolve(memGet(cacheKey, ttl));
    }
  });
}

export async function putCachedPage(cacheKey, value) {
  if (!cacheKey) return;
  const db = await openCacheDb();
  if (!db) {
    memPut(cacheKey, value);
    return;
  }

  return new Promise((resolve) => {
    try {
      const now = Date.now();
      const json = JSON.stringify(value);
      const tx = db.transaction(CACHE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(CACHE_STORE_NAME);
      store.put(toPageRecord({ key: cacheKey, ts: now, lastAccessTs: now, json }));
      tx.oncomplete = () => {
        pruneIdbCache(db);
        resolve();
      };
      tx.onerror = () => {
        memPut(cacheKey, value);
        resolve();
      };
      tx.onabort = () => {
        memPut(cacheKey, value);
        resolve();
      };
    } catch {
      idbDisabled = true;
      memPut(cacheKey, value);
      resolve();
    }
  });
}

// ==================== PER-HOST CROSS-TAB LOCK ====================

function withFallbackHostLock(hostKey, signal, fn) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  const prev = fallbackLocks.get(hostKey) || Promise.resolve();
  let releaseCurrent;
  const current = new Promise((res) => {
    releaseCurrent = res;
  });
  const tail = prev.then(() => current);
  fallbackLocks.set(hostKey, tail);

  const waitTurn = new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(makeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    prev.then(() => {
      signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (signal?.aborted) reject(makeAbortError());
      else resolve();
    });
  });

  return waitTurn
    .then(() => fn())
    .finally(() => {
      releaseCurrent();
      if (fallbackLocks.get(hostKey) === tail) {
        fallbackLocks.delete(hostKey);
      }
    });
}

function tryAcquireStorageLease(leaseKey, token) {
  if (typeof window === 'undefined' || !window.localStorage) return true;
  try {
    const now = Date.now();
    const raw = window.localStorage.getItem(leaseKey);
    if (raw) {
      const sep = raw.indexOf(':');
      const exp = sep > 0 ? Number(raw.slice(0, sep)) : 0;
      const owner = sep > 0 ? raw.slice(sep + 1) : '';
      if (owner !== token && Number.isFinite(exp) && exp > now) {
        return false;
      }
    }
    window.localStorage.setItem(leaseKey, `${now + LEASE_TTL_MS}:${token}`);
    const verify = window.localStorage.getItem(leaseKey);
    return verify === `${now + LEASE_TTL_MS}:${token}` || !verify;
  } catch {
    // Private mode / quota errors: degrade cleanly to in-tab lock
    return true;
  }
}

function releaseStorageLease(leaseKey, token) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const raw = window.localStorage.getItem(leaseKey);
    if (raw && raw.endsWith(`:${token}`)) {
      window.localStorage.removeItem(leaseKey);
    }
  } catch {
    // ignore
  }
}

function withCrossTabFallbackLock(hostKey, signal, fn) {
  return withFallbackHostLock(hostKey, signal, async () => {
    if (signal?.aborted) throw makeAbortError();
    const leaseKey = `${LEASE_PREFIX}${hostKey}`;
    const token = `${TAB_OWNER_ID}_${Math.random().toString(36).slice(2, 6)}`;
    const waitStart = Date.now();
    while (!tryAcquireStorageLease(leaseKey, token)) {
      if (signal?.aborted) throw makeAbortError();
      if (Date.now() - waitStart > LEASE_TTL_MS) break;
      await abortableSleep(120, signal);
    }
    try {
      return await fn();
    } finally {
      releaseStorageLease(leaseKey, token);
    }
  });
}

function withHostLock(hostKey, signal, fn) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  // Never invoke navigator.locks.request inside Firefox content script sandbox:
  // Gecko Xray Vision rejects page-compartment LockManager accessing `.then` on a content-script Promise!
  if (!shouldUseWebLocks()) {
    return withCrossTabFallbackLock(hostKey, signal, fn);
  }
  const locks = navigator.locks;
  const lockName = `lvpp_fetch_gate_${hostKey}`;
  let callbackInvoked = false;
  try {
    const opts = signal ? { signal } : {};
    const lockPromise = locks.request(lockName, opts, () => {
      callbackInvoked = true;
      return fn();
    });
    return Promise.resolve(lockPromise).catch((err) => {
      if (err?.name === 'AbortError') throw err;
      if (isXrayLockError(err)) {
        webLocksDisabled = true;
        if (!callbackInvoked) {
          return withCrossTabFallbackLock(hostKey, signal, fn);
        }
      }
      throw err;
    });
  } catch (err) {
    if (err?.name === 'AbortError') return Promise.reject(err);
    if (isXrayLockError(err)) webLocksDisabled = true;
    return withCrossTabFallbackLock(hostKey, signal, fn);
  }
}

// ==================== PUBLIC GATE API ====================

export function getGateStatus(hostKey) {
  ensureGateChannel();
  const { st } = getOrCreateHostState(hostKey);
  return buildStatusSnapshot(st);
}

export function subscribeGateStatus(cb) {
  if (typeof cb !== 'function') return () => {};
  ensureGateChannel();
  statusSubscribers.add(cb);
  return () => {
    statusSubscribers.delete(cb);
  };
}

export async function runGatedFetch({
  hostKey,
  cacheKey,
  ttlMs = DEFAULT_TTL_MS,
  signal,
  isUserInitiated = false,
  forceRefresh = false,
  fetchFn,
} = {}) {
  if (typeof fetchFn !== 'function') {
    throw new TypeError('runGatedFetch requires a fetchFn');
  }
  if (signal?.aborted) {
    throw makeAbortError();
  }

  ensureGateChannel();
  const resolvedHost = normalizeHostKey(hostKey);

  // 1. Tier-2 Cache check (0 network requests, outside host lock)
  if (!forceRefresh && cacheKey) {
    const cached = await getCachedPage(cacheKey, ttlMs);
    if (signal?.aborted) throw makeAbortError();
    if (cached != null) {
      return { fromCache: true, data: cached };
    }
  }

  // 2. Pause while tab is hidden (NEVER hold host lock while hidden!)
  while (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    await waitUntilVisible(signal);
    if (signal?.aborted) throw makeAbortError();
  }

  // 3-6. Hold per-host lock ONLY during pacing sleep + single HTTP request
  const data = await withHostLock(resolvedHost, signal, async () => {
    if (signal?.aborted) throw makeAbortError();

    const { st } = getOrCreateHostState(resolvedHost);
    let now = Date.now();

    // 3. Check active cooldown
    if (st.cooldownUntilTs > now) {
      const remainingMs = st.cooldownUntilTs - now;
      if (remainingMs <= 10000 && isUserInitiated) {
        await abortableSleep(remainingMs, signal);
        now = Date.now();
      } else {
        const err = new Error(
          `Сайт временно ограничил частоту запросов — пауза ${Math.max(1, Math.ceil(remainingMs / 1000))} с`
        );
        err.isChallenge = false;
        err.isRateLimit = true;
        err.frameBlocked = false;
        err.status = 429;
        err.retryAfterMs = remainingMs;
        err.cooldownUntilTs = st.cooldownUntilTs;
        throw err;
      }
    }

    // 4. Latency-aware pacing with jitter
    const mult = now < st.gentleModeUntilTs ? 2.5 : 1.0;
    const base = clamp(Math.max(650, 0.8 * st.ewmaRttMs), 650, 3500) * mult;
    const gap = base + Math.random() * 0.5 * base;
    const sleepMs = Math.max(0, st.lastRequestEndTs + gap - now);
    if (sleepMs > 0) {
      await abortableSleep(sleepMs, signal);
    }
    if (signal?.aborted) throw makeAbortError();

    // 5. Execute single fetch and measure RTT
    const reqStart = Date.now();
    try {
      const result = await fetchFn(signal);
      const reqEnd = Date.now();
      const rtt = Math.max(1, reqEnd - reqStart);
      st.ewmaRttMs = 0.3 * rtt + 0.7 * st.ewmaRttMs;
      st.lastRequestEndTs = reqEnd;
      st.consecutiveErrors = 0;

      if (st.ewmaRttMs > 2500) {
        st.slowRttStreak += 1;
        if (st.slowRttStreak >= 3) {
          st.gentleModeUntilTs = Math.max(st.gentleModeUntilTs, reqEnd + GENTLE_MODE_MS);
          st.slowRttStreak = 0;
        }
      } else {
        st.slowRttStreak = 0;
      }

      broadcastHostState(resolvedHost, st);
      notifyStatusSubscribers(resolvedHost, st);
      return result;
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw err;
      }

      const reqEnd = Date.now();
      st.lastRequestEndTs = reqEnd;

      if (err?.isChallenge) {
        // 0 auto-retries on challenge; track within 10-min window
        pruneChallenges(st, reqEnd);
        st.challengeTimestamps.push(reqEnd);
        if (st.challengeTimestamps.length >= 2) {
          st.gentleModeUntilTs = Math.max(st.gentleModeUntilTs, reqEnd + GENTLE_MODE_MS);
        }
        st.cooldownUntilTs = Math.max(st.cooldownUntilTs, reqEnd + CHALLENGE_COOLDOWN_MS);
        broadcastHostState(resolvedHost, st);
        notifyStatusSubscribers(resolvedHost, st);
        throw err;
      }

      if (err?.isRateLimit) {
        const exp = Math.min(st.consecutiveErrors, 10);
        const fullJitter = Math.random() * Math.min(60000, 2000 * Math.pow(2, exp));
        const waitMs = Math.max(Number(err.retryAfterMs) || 0, Math.round(fullJitter));
        st.consecutiveErrors += 1;
        st.gentleModeUntilTs = Math.max(st.gentleModeUntilTs, reqEnd + GENTLE_MODE_MS);
        st.cooldownUntilTs = Math.max(st.cooldownUntilTs, reqEnd + waitMs);
        err.retryAfterMs = waitMs;
        broadcastHostState(resolvedHost, st);
        notifyStatusSubscribers(resolvedHost, st);
        throw err;
      }

      st.consecutiveErrors += 1;
      broadcastHostState(resolvedHost, st);
      notifyStatusSubscribers(resolvedHost, st);
      throw err;
    }
  });

  // 7. Store successful parsed result in Tier-2 cache (non-blocking, outside lock)
  if (cacheKey && data != null) {
    putCachedPage(cacheKey, data).catch(() => {});
  }

  return { fromCache: false, data };
}

export function clearHostCooldown(hostKey) {
  const { hostKey: resolved, st } = getOrCreateHostState(hostKey);
  st.cooldownUntilTs = 0;
  const ch = ensureGateChannel();
  if (ch) {
    try {
      ch.postMessage(JSON.stringify({ type: 'clear_cooldown', hostKey: resolved }));
    } catch {
      // ignore
    }
  }
  notifyStatusSubscribers(resolved, st);
}

export function closeFetchGateResources() {
  if (idbInstance) {
    try {
      idbInstance.close();
    } catch {
      // ignore
    }
    idbInstance = null;
  }
  idbOpenPromise = null;

  if (gateChannel) {
    try {
      gateChannel.close();
    } catch {
      // ignore
    }
    gateChannel = null;
  }
}
