// Hardened polite multi-page same-origin HTML loader + smart query variant expander
// - Routed through Polite Fetch Gate v2 (cross-tab lock, EWMA latency pacing, AWS Full Jitter, Tier-2 IDB cache)
// - Zero null-deref on abort(), monotonic requestId ownership prevents stale clobbering
// - Immediately halts and reports on Cloudflare / CAPTCHA / 403 / 429 / 503 with retryAfterMs

import { parseWithFallback } from '../adapters/fallbackParser.js';
import { canonicalCacheKey, runGatedFetch } from './fetchGate.js';
import { classifyResponseError } from './safety.js';
import { generateQueryVariants } from './tokenizer.js';

const DEFAULT_CACHE_TTL_MS = 20 * 60 * 1000;

export class PageLoader {
  constructor(adapter, baseUrlObj) {
    this.adapter = adapter;
    this.baseUrlObj = new URL(baseUrlObj.href);
    this.loadedPages = new Set();
    this.loadedVariants = new Set();
    this.controller = null;
    this.requestId = 0;
    this.isLoading = false;
    this.lastError = null;
  }

  markPageLoaded(pageNum) {
    this.loadedPages.add(pageNum);
  }

  setBaseUrl(newUrl) {
    this.abort();
    this.baseUrlObj = new URL(newUrl, this.baseUrlObj.origin);
    this.loadedPages.clear();
    this.loadedVariants.clear();
    this.lastError = null;
  }

  abort() {
    this.requestId++;
    const ctrl = this.controller;
    this.controller = null;
    this.isLoading = false;
    if (ctrl) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
  }

  async fetchHtml(url, signal) {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      signal,
    });
    const html = await res.text();
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');

    const { isChallenge, isRateLimit, retryAfterMs } = classifyResponseError(res, doc);

    if (isChallenge) {
      const xfo = (res.headers?.get?.('x-frame-options') || '').toLowerCase();
      const csp = (res.headers?.get?.('content-security-policy') || '').toLowerCase();
      const frameBlocked = xfo.includes('deny') || /frame-ancestors\s+[^;]*'none'/i.test(csp);
      const err = new Error(`Проверка безопасности сайта (HTTP ${res.status})`);
      err.isChallenge = true;
      err.isRateLimit = false;
      err.frameBlocked = frameBlocked;
      err.status = res.status;
      err.url = res.url || url;
      err.retryAfterMs = retryAfterMs;
      throw err;
    }

    if (isRateLimit) {
      const err = new Error(`Сайт временно ограничил частоту запросов (HTTP ${res.status})`);
      err.isChallenge = false;
      err.isRateLimit = true;
      err.frameBlocked = false;
      err.status = res.status;
      err.url = res.url || url;
      err.retryAfterMs = retryAfterMs;
      throw err;
    }

    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.isChallenge = false;
      err.isRateLimit = false;
      err.frameBlocked = false;
      err.status = res.status;
      err.url = res.url || url;
      err.retryAfterMs = retryAfterMs;
      throw err;
    }

    return { doc, finalUrl: res.url || url };
  }

  async _fetchParsedGated(url, signal, { isUserInitiated = false, forceRefresh = false, ttlMs = DEFAULT_CACHE_TTL_MS } = {}) {
    let hostKey = this.baseUrlObj.hostname.toLowerCase();
    try {
      hostKey = new URL(url, this.baseUrlObj.origin).hostname.toLowerCase();
    } catch {
      // keep baseUrlObj hostname
    }
    const cacheKey = canonicalCacheKey(url);
    const { fromCache, data } = await runGatedFetch({
      hostKey,
      cacheKey,
      ttlMs,
      signal,
      isUserInitiated,
      forceRefresh,
      fetchFn: async (sig) => {
        const { doc, finalUrl } = await this.fetchHtml(url, sig);
        const parsed = parseWithFallback(this.adapter, doc, finalUrl);
        return { parsed, finalUrl };
      },
    });
    return {
      parsed: data?.parsed || null,
      finalUrl: data?.finalUrl || url,
      fromCache,
    };
  }

  /**
   * Fetch a single URL safely without mutating `loadedPages` or `baseUrlObj` (used by atomic server jumps).
   */
  async fetchSingleUrl(url, onProgress, onError, options = {}) {
    this.abort();
    const ctrl = new AbortController();
    const myReqId = ++this.requestId;
    this.controller = ctrl;
    this.isLoading = true;
    this.lastError = null;

    try {
      onProgress?.({ current: 0, total: 1, pageNum: 1, status: 'Загрузка с сервера...' });
      const { parsed, finalUrl } = await this._fetchParsedGated(url, ctrl.signal, {
        isUserInitiated: options.isUserInitiated ?? true,
        forceRefresh: Boolean(options.forceRefresh),
        ttlMs: options.ttlMs ?? DEFAULT_CACHE_TTL_MS,
      });
      if (ctrl.signal.aborted || this.requestId !== myReqId) {
        return { parsed: null, finalUrl: url, aborted: true, stoppedByError: false };
      }
      onProgress?.({ current: 1, total: 1, pageNum: 1, status: 'Загружено' });
      return { parsed, finalUrl, aborted: false, stoppedByError: false };
    } catch (err) {
      if (err?.name === 'AbortError' || ctrl.signal.aborted || this.requestId !== myReqId) {
        return { parsed: null, finalUrl: url, aborted: true, stoppedByError: false };
      }
      this.lastError = {
        isChallenge: Boolean(err?.isChallenge),
        isRateLimit: Boolean(err?.isRateLimit),
        frameBlocked: Boolean(err?.frameBlocked),
        isPageCap: false,
        status: err?.status || null,
        retryAfterMs: err?.retryAfterMs ?? null,
        pageNum: 1,
        url: err?.url || url,
        message: String(err?.message || err),
      };
      onError?.(this.lastError);
      return { parsed: null, finalUrl: url, aborted: false, stoppedByError: true };
    } finally {
      if (this.requestId === myReqId) {
        this.isLoading = false;
        this.controller = null;
      }
    }
  }

  /**
   * Fetch a range of upstream pages sequentially via Polite Fetch Gate v2.
   * Immediately halts on abort, challenge, rate-limit, or empty server page cap.
   */
  async loadPages(pageNumbers, onPageData, onProgress, onError, options = {}) {
    const toFetch = pageNumbers.filter((p) => p >= 1 && !this.loadedPages.has(p));
    if (toFetch.length === 0) return { stoppedByError: false, reachedEnd: false, aborted: false };

    this.abort();
    const ctrl = new AbortController();
    const myReqId = ++this.requestId;
    this.controller = ctrl;
    this.isLoading = true;
    this.lastError = null;

    let done = 0;
    let stoppedByError = false;
    let reachedEnd = false;
    let aborted = false;
    let remainingPages = [];
    const isUserInitiated = Boolean(options.isUserInitiated ?? options.userInitiated);
    const forceRefresh = Boolean(options.forceRefresh);
    const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;

    try {
      for (let i = 0; i < toFetch.length; i++) {
        const pageNum = toFetch[i];
        if (ctrl.signal.aborted || this.requestId !== myReqId) {
          aborted = true;
          remainingPages = toFetch.slice(i);
          break;
        }
        const url = this.adapter.buildPageUrl(pageNum, this.baseUrlObj);
        onProgress?.({ current: done, total: toFetch.length, pageNum, status: `Загрузка стр. ${pageNum}...` });

        try {
          const { parsed } = await this._fetchParsedGated(url, ctrl.signal, {
            isUserInitiated,
            forceRefresh,
            ttlMs,
          });
          if (ctrl.signal.aborted || this.requestId !== myReqId) {
            aborted = true;
            remainingPages = toFetch.slice(i);
            break;
          }

          const organicCount = (parsed?.items || []).filter((it) => !it.isSponsored).length;
          if (pageNum > 1 && organicCount === 0) {
            reachedEnd = true;
            this.lastError = {
              isChallenge: false,
              isRateLimit: false,
              frameBlocked: false,
              isPageCap: true,
              retryAfterMs: null,
              pageNum,
              url,
              message: `Стр. ${pageNum} не вернула новых товаров (достигнут лимит выдачи сайта)`,
            };
            onError?.(this.lastError);
            break;
          }

          this.loadedPages.add(pageNum);
          done++;
          const shouldStop = onPageData?.(parsed, pageNum);
          onProgress?.({ current: done, total: toFetch.length, pageNum, status: `Загружено ${done}/${toFetch.length}` });
          if (shouldStop === true) break;
        } catch (err) {
          if (err?.name === 'AbortError' || ctrl.signal.aborted || this.requestId !== myReqId) {
            aborted = true;
            remainingPages = toFetch.slice(i);
            break;
          }
          stoppedByError = true;
          remainingPages = toFetch.slice(i);
          this.lastError = {
            isChallenge: Boolean(err?.isChallenge),
            isRateLimit: Boolean(err?.isRateLimit),
            frameBlocked: Boolean(err?.frameBlocked),
            isPageCap: false,
            status: err?.status || null,
            retryAfterMs: err?.retryAfterMs ?? null,
            pageNum,
            url: err?.url || url,
            message: String(err?.message || err),
          };
          onError?.(this.lastError);
          break;
        }
      }
    } finally {
      if (this.requestId === myReqId) {
        this.isLoading = false;
        this.controller = null;
      }
    }

    return { stoppedByError, reachedEnd, aborted: aborted || ctrl.signal.aborted, remainingPages };
  }

  /**
   * Fetch smart joined/split query variants (e.g., "rtx 4070" <-> "rtx4070", "8 gb" <-> "8gb"),
   * preserving active serverMinPrice (`cn=` / `p1=`).
   */
  async loadQueryVariants(baseQuery, onVariantData, onProgress, onError, serverMinPrice = null, options = {}) {
    const allVariants = generateQueryVariants(baseQuery);
    const baseNorm = (baseQuery || '').trim().toLowerCase();
    const extras = allVariants.filter(
      (v) => v.toLowerCase() !== baseNorm && !this.loadedVariants.has(v.toLowerCase())
    );
    if (extras.length === 0) return { fetched: 0, variants: [], stoppedByError: false, aborted: false };

    this.abort();
    const ctrl = new AbortController();
    const myReqId = ++this.requestId;
    this.controller = ctrl;
    this.isLoading = true;
    this.lastError = null;

    let done = 0;
    let stoppedByError = false;
    let aborted = false;
    const fetchedVariants = [];
    const isUserInitiated = options.isUserInitiated ?? true;
    const forceRefresh = Boolean(options.forceRefresh);
    const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;

    try {
      for (const variant of extras) {
        if (ctrl.signal.aborted || this.requestId !== myReqId) {
          aborted = true;
          break;
        }
        const url = this.adapter.buildVariantSearchUrl(variant, this.baseUrlObj.origin, serverMinPrice);
        onProgress?.({ current: done, total: extras.length, status: `Добор варианта «${variant}»...` });
        try {
          const { parsed } = await this._fetchParsedGated(url, ctrl.signal, {
            isUserInitiated,
            forceRefresh,
            ttlMs,
          });
          if (ctrl.signal.aborted || this.requestId !== myReqId) {
            aborted = true;
            break;
          }
          this.loadedVariants.add(variant.toLowerCase());
          fetchedVariants.push(variant);
          done++;
          onVariantData?.(parsed, variant);
          onProgress?.({ current: done, total: extras.length, status: `Вариант «${variant}» загружен` });
        } catch (err) {
          if (err?.name === 'AbortError' || ctrl.signal.aborted || this.requestId !== myReqId) {
            aborted = true;
            break;
          }
          stoppedByError = true;
          this.lastError = {
            isChallenge: Boolean(err?.isChallenge),
            isRateLimit: Boolean(err?.isRateLimit),
            frameBlocked: Boolean(err?.frameBlocked),
            status: err?.status || null,
            retryAfterMs: err?.retryAfterMs ?? null,
            url: err?.url || url,
            message: String(err?.message || err),
          };
          onError?.(this.lastError);
          break;
        }
      }
    } finally {
      if (this.requestId === myReqId) {
        this.isLoading = false;
        this.controller = null;
      }
    }
    return { fetched: fetchedVariants.length, variants: fetchedVariants, stoppedByError, aborted };
  }
}
