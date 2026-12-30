// Same-origin lazy legal entity resolver (Reģ.nr. + SIA/AS/UAB/OÜ name) with 30-day LRU cache.
// - Zero host_permissions (same-origin fetch on /veikals/* and /veikals.php?shop=*)
// - Minimum 650ms polite gap between network requests
// - Immediate session halt on HTTP 403 / 429 or Cloudflare challenge
// - Zero ES2018 lookbehinds (Safari iOS 15+ safe)

import { classifyResponseError } from './safety.js';

export const SHOP_LEGAL_STORAGE_KEY = 'lv_price_pro_shop_legal_v1';

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const MIN_REQUEST_GAP_MS = 650;

const REVIEW_CONTAINER_CLASS_RE =
  /^(?:reviews?|shop-reviews?|user-reviews?|review-(?:item|list|card|block|body|text|section|wrap|container)|comments?|comment-(?:item|list|body|text|section|wrap)|atsauksm[a-z]*)$/i;

const IBAN_RE = /\bLV\d{2}\s*[A-Z]{4}[\s0-9]{13,19}(?=$|[^0-9])/gi;
const PHONE_INTL_RE = /(?:\+|00)\s*371[\s-]?\d{2,4}[\s-]?\d{2,4}[\s-]?\d{0,4}/g;
const PHONE_LABEL_RE =
  /(?:^|[^a-zа-яёāčēģīķļņšūž])(?:t[aā]lr(?:unis)?|tel\.?|phone|mob\.?|fakss|fax)[:\s-]{0,6}(?:\+?\d[\d\s()-]{6,16})/gi;
const POSTAL_RE = /\bLV[\s-]?\d{4}\b/gi;

// Contextual 11-digit LV legal entity registration number (^[45]\d{10}$), lookbehind-free
const REGNR_CONTEXT_RE =
  /(?:^|[^a-zа-яёāčēģīķļņšūž0-9])(?:re[gģ](?:istr[aā]cijas)?\.?\s*(?:nr\.?|numurs|kods)|pvn\s*(?:re[gģ]\.?\s*)?(?:nr\.?|numurs|kods)|registration\s*(?:no\.?|number)|рег\.?\s*(?:№|номер|нр\.?))[^0-9\n]{0,25}(?:lv\s*)?([45]\d{10})(?=$|[^0-9])/i;

// Secondary PVN VAT ID fallback: "LV40103661189" (after IBANs & postal codes have been stripped!)
const PVN_LV_RE = /(?:^|[^a-z0-9])LV\s*([45]\d{10})(?=$|[^0-9])/i;

// Legal entity name patterns (lookbehind-free)
const FULL_LEGAL_NAME_RE =
  /(?:^|[\s:;,«„"'(])((?:Sabiedr[iī]ba\s+ar\s+ierobe[zž]otu\s+atbild[iī]bu|Akciju\s+sabiedr[iī]ba)\s+["«„]?[^"\n\r,»”;()]{2,60}["»”]?)/i;

const SHORT_LEGAL_QUOTED_RE =
  /(?:^|[\s:;,(\[])((?:SIA|AS|UAB|O[ÜU])\s+["«„][^"\n\r»”]{2,60}["»”])/;

const SHORT_LEGAL_UNQUOTED_RE =
  /(?:^|[\s:;,(\[])((?:SIA|UAB|O[ÜU])\s+[A-ZĀČĒĢĪĶĻŅŠŪŽ0-9][A-Za-zĀČĒĢĪĶĻŅŠŪŽāčēģīķļņšūž0-9.&'’\- ]{1,50})/;

const TRAILING_LEGAL_NAME_RE =
  /(?:^|[\s:;,(\[])(["«„][^"\n\r»”]{2,60}["»”]\s*,?\s*(?:SIA|AS|UAB|O[ÜU]))(?=$|[\s.,;)\n\r])/;

const LEGAL_NAME_TAIL_CUT_RE =
  /\s*(?:re[gģ](?:istr[aā]cijas)?\.?\s*(?:nr\.?|numurs)?|pvn\b|juridisk[aā]|adrese\b|tel\.?\b|t[aā]lr|e-?pasts\b|banka\b|konts\b).*$/i;

function safeJsonParse(raw) {
  if (raw == null) return undefined;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function getStorageBackend() {
  try {
    if (typeof GM !== 'undefined' && typeof GM.getValue === 'function' && typeof GM.setValue === 'function') {
      return {
        async get(key) {
          try {
            return safeJsonParse(await GM.getValue(key, null));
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
        async get(key) {
          try {
            return safeJsonParse(await Promise.resolve(GM_getValue(key, null)));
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
    if (typeof browser !== 'undefined' && browser?.storage?.local) {
      return {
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
    if (typeof window !== 'undefined' && window.localStorage) {
      return {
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
            // ignore
          }
        },
      };
    }
  } catch {
    // ignore
  }
  return {
    async get() {
      return undefined;
    },
    async set() {},
  };
}

function stripReviewsAndNonContent(rootEl) {
  if (!rootEl || typeof rootEl.cloneNode !== 'function') return '';
  const clone = rootEl.cloneNode(true);
  if (typeof clone.querySelectorAll === 'function') {
    clone
      .querySelectorAll(
        'script, style, noscript, svg, iframe, [itemprop="review"], [data-review], #reviews, #comments, #atsauksmes'
      )
      .forEach((el) => el.remove());

    // Carefully remove review/comment containers without touching general containers
    const allEls = Array.from(clone.querySelectorAll('[class], [id]'));
    for (const el of allEls) {
      if (!el.parentNode) continue;
      const id = (el.getAttribute('id') || '').trim();
      const clsStr = typeof el.className === 'string' ? el.className : '';
      const classes = clsStr.split(/\s+/).filter(Boolean);
      const isReviewBlock =
        REVIEW_CONTAINER_CLASS_RE.test(id) ||
        classes.some((c) => REVIEW_CONTAINER_CLASS_RE.test(c));
      if (isReviewBlock) {
        el.remove();
      }
    }
  }

  // Insert newlines around block elements so adjacent fields don't glue together
  if (typeof clone.querySelectorAll === 'function') {
    clone.querySelectorAll('br, p, div, li, tr, td, th, dt, dd, h1, h2, h3, h4').forEach((el) => {
      try {
        el.appendChild(clone.ownerDocument.createTextNode('\n'));
      } catch {
        // ignore
      }
    });
  }

  return String(clone.textContent || '');
}

function cleanLegalName(raw) {
  if (!raw) return null;
  let name = String(raw)
    .replace(/\u00a0/g, ' ')
    .replace(LEGAL_NAME_TAIL_CUT_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[,;:.]+$/, '')
    .trim();
  if (name.length < 4 || name.length > 90) return null;
  return name;
}

/**
 * Extract 11-digit LV legal entity Reģ.nr. (^[45]\d{10}$) and legal entity name
 * (SIA / AS / UAB / OÜ) from a shop profile Document (/veikals/* or /veikals.php?shop=*).
 * Strictly ignores reviews/comments, IBANs, phone numbers, and postal codes.
 */
export function extractShopLegalInfo(doc) {
  if (!doc) return { regNr: null, legalName: null };
  const root = doc.body || doc.documentElement || doc;
  let text = stripReviewsAndNonContent(root);
  if (!text) return { regNr: null, legalName: null };

  // Scrub non-registration numeric sequences first
  text = text
    .replace(/\u00a0/g, ' ')
    .replace(IBAN_RE, ' ')
    .replace(PHONE_INTL_RE, ' ')
    .replace(PHONE_LABEL_RE, ' ')
    .replace(POSTAL_RE, ' ')
    .replace(/[ \t]+/g, ' ');

  let regNr = null;
  const ctxMatch = text.match(REGNR_CONTEXT_RE);
  if (ctxMatch && /^[45]\d{10}$/.test(ctxMatch[1])) {
    regNr = ctxMatch[1];
  } else {
    const pvnMatch = text.match(PVN_LV_RE);
    if (pvnMatch && /^[45]\d{10}$/.test(pvnMatch[1])) {
      regNr = pvnMatch[1];
    }
  }

  let legalName = null;
  const nameMatch =
    text.match(FULL_LEGAL_NAME_RE) ||
    text.match(SHORT_LEGAL_QUOTED_RE) ||
    text.match(TRAILING_LEGAL_NAME_RE) ||
    text.match(SHORT_LEGAL_UNQUOTED_RE);
  if (nameMatch && nameMatch[1]) {
    legalName = cleanLegalName(nameMatch[1]);
  }

  return { regNr, legalName };
}

// In-memory LRU cache state
const cacheMap = new Map();
const inFlight = new Map();
let cacheLoaded = false;
let writeQueue = Promise.resolve();
let requestQueue = Promise.resolve();
let lastRequestAt = 0;
let sessionHalted = false;

function pruneCache(now = Date.now()) {
  for (const [domain, entry] of cacheMap) {
    if (!entry || typeof entry !== 'object' || now - (entry.fetchedAt || 0) > CACHE_TTL_MS) {
      cacheMap.delete(domain);
    }
  }
  if (cacheMap.size > MAX_CACHE_ENTRIES) {
    const sorted = [...cacheMap.entries()].sort(
      (a, b) => (a[1].accessedAt || a[1].fetchedAt || 0) - (b[1].accessedAt || b[1].fetchedAt || 0)
    );
    const excess = cacheMap.size - MAX_CACHE_ENTRIES;
    for (let i = 0; i < excess; i++) {
      cacheMap.delete(sorted[i][0]);
    }
  }
}

function serializeCache() {
  const out = {};
  for (const [domain, entry] of cacheMap) {
    out[domain] = {
      regNr: entry.regNr || null,
      legalName: entry.legalName || null,
      fetchedAt: entry.fetchedAt || 0,
      accessedAt: entry.accessedAt || entry.fetchedAt || 0,
    };
  }
  return out;
}

function persistCache() {
  const snapshot = serializeCache();
  const backend = getStorageBackend();
  writeQueue = writeQueue
    .then(() => backend.set(SHOP_LEGAL_STORAGE_KEY, snapshot))
    .catch(() => {});
  return writeQueue;
}

function normalizeDomainKey(canonicalDomain) {
  return typeof canonicalDomain === 'string' ? canonicalDomain.toLowerCase().trim() : '';
}

/**
 * Load persisted shop legal cache from storage into memory (pruning >30-day TTL & >500 LRU entries).
 * Returns a Map of canonicalDomain -> { regNr, legalName }.
 */
export async function loadShopLegalCache() {
  const backend = getStorageBackend();
  const raw = await backend.get(SHOP_LEGAL_STORAGE_KEY);
  const now = Date.now();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [domain, entry] of Object.entries(raw)) {
      const key = normalizeDomainKey(domain);
      if (!key || !entry || typeof entry !== 'object') continue;
      const fetchedAt = Number(entry.fetchedAt);
      if (!Number.isFinite(fetchedAt) || now - fetchedAt > CACHE_TTL_MS) continue;
      const regNr =
        typeof entry.regNr === 'string' && /^[45]\d{10}$/.test(entry.regNr) ? entry.regNr : null;
      const legalName = typeof entry.legalName === 'string' ? entry.legalName.slice(0, 120) : null;
      const accessedAt = Number.isFinite(Number(entry.accessedAt)) ? Number(entry.accessedAt) : fetchedAt;
      cacheMap.set(key, { regNr, legalName, fetchedAt, accessedAt });
    }
  }
  pruneCache(now);
  cacheLoaded = true;

  const result = new Map();
  for (const [domain, entry] of cacheMap) {
    result.set(domain, { regNr: entry.regNr, legalName: entry.legalName });
  }
  return result;
}

/**
 * Synchronously read cached legal info for a canonical shop domain, or null if missing/expired.
 */
export function getCachedShopLegal(canonicalDomain) {
  const key = normalizeDomainKey(canonicalDomain);
  if (!key) return null;
  const entry = cacheMap.get(key);
  if (!entry) return null;
  const now = Date.now();
  if (now - (entry.fetchedAt || 0) > CACHE_TTL_MS) {
    cacheMap.delete(key);
    return null;
  }
  entry.accessedAt = now;
  return { regNr: entry.regNr, legalName: entry.legalName };
}

function validateSameOriginShopUrl(shopUrl) {
  if (!shopUrl || typeof shopUrl !== 'string') return '';
  if (/\/out\.php(?:[?#]|$)/i.test(shopUrl)) return '';
  try {
    const baseHref = typeof window !== 'undefined' && window.location?.href ? window.location.href : null;
    const u = baseHref ? new URL(shopUrl, baseHref) : new URL(shopUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (baseHref && u.origin !== new URL(baseHref).origin) return '';
    return u.toString();
  } catch {
    return '';
  }
}

function delayMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Same-origin lazy resolver for a shop's legal info (/veikals/* or /veikals.php?shop=*).
 * Enforces >= 650ms gap between network requests, halts on HTTP 403/429 or challenge,
 * and caches results for 30 days (max 500 LRU entries).
 */
export async function resolveShopLegalInfo(canonicalDomain, shopUrl) {
  const key = normalizeDomainKey(canonicalDomain);
  if (!key) return null;

  if (!cacheLoaded) {
    await loadShopLegalCache();
  }

  const cached = getCachedShopLegal(key);
  if (cached) return cached;

  if (sessionHalted) return null;

  const safeShopUrl = validateSameOriginShopUrl(shopUrl);
  if (!safeShopUrl) return null;

  if (inFlight.has(key)) {
    return inFlight.get(key);
  }

  const promise = new Promise((resolve) => {
    requestQueue = requestQueue.then(async () => {
      if (sessionHalted) {
        resolve(null);
        return;
      }

      // Re-check cache in case another call resolved it while queued
      const rechecked = getCachedShopLegal(key);
      if (rechecked) {
        resolve(rechecked);
        return;
      }

      const wait = Math.max(0, MIN_REQUEST_GAP_MS - (Date.now() - lastRequestAt));
      if (wait > 0) {
        await delayMs(wait);
      }

      if (sessionHalted) {
        resolve(null);
        return;
      }

      lastRequestAt = Date.now();
      try {
        const res = await fetch(safeShopUrl, { credentials: 'same-origin' });
        if (res.status === 403 || res.status === 429) {
          sessionHalted = true;
          resolve(null);
          return;
        }
        if (!res.ok) {
          resolve(null);
          return;
        }
        const html = await res.text();
        if (typeof DOMParser === 'undefined') {
          resolve(null);
          return;
        }
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const errClass = classifyResponseError(res, doc);
        if (errClass.isChallenge || errClass.isRateLimit) {
          sessionHalted = true;
          resolve(null);
          return;
        }

        const info = extractShopLegalInfo(doc);
        const now = Date.now();
        cacheMap.set(key, {
          regNr: info.regNr,
          legalName: info.legalName,
          fetchedAt: now,
          accessedAt: now,
        });
        pruneCache(now);
        persistCache();
        resolve(info);
      } catch {
        resolve(null);
      }
    });
  });

  inFlight.set(key, promise);
  promise.finally(() => {
    inFlight.delete(key);
  });
  return promise;
}
