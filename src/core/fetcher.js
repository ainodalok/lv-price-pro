// Polite multi-page same-origin HTML loader + smart query variant expander
// Immediately halts and reports if Cloudflare / CAPTCHA / rate-limit is encountered.

import { isChallengeResponse } from './safety.js';
import { generateQueryVariants } from './tokenizer.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class PageLoader {
  constructor(adapter, baseUrlObj) {
    this.adapter = adapter;
    this.baseUrlObj = new URL(baseUrlObj.href);
    this.loadedPages = new Set();
    this.loadedVariants = new Set();
    this.controller = null;
    this.isLoading = false;
    this.lastError = null;
  }

  markPageLoaded(pageNum) {
    this.loadedPages.add(pageNum);
  }

  /**
   * Switch loader to a new upstream URL (e.g., server-side min price ?p1=500 / ?cn=500)
   * and reset tracked page numbers for that URL.
   */
  setBaseUrl(newUrl) {
    this.abort();
    this.baseUrlObj = new URL(newUrl, this.baseUrlObj.origin);
    this.loadedPages.clear();
    this.lastError = null;
  }

  abort() {
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
    this.isLoading = false;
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

    if (isChallengeResponse(res, doc)) {
      const err = new Error(`Проверка безопасности / лимит сайта (HTTP ${res.status})`);
      err.isChallenge = true;
      err.status = res.status;
      err.url = res.url || url;
      throw err;
    }

    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      err.url = res.url || url;
      throw err;
    }

    return { doc, finalUrl: res.url || url };
  }

  /**
   * Fetch a range of upstream pages sequentially with a polite delay (320ms)
   * so we never hammer salidzini.lv or kurpirkt.lv. Immediately stops on challenge/rate-limit.
   */
  async loadPages(pageNumbers, onPageData, onProgress, onError) {
    const toFetch = pageNumbers.filter((p) => p >= 1 && !this.loadedPages.has(p));
    if (toFetch.length === 0) return { stoppedByError: false, reachedEnd: false };

    this.abort();
    this.controller = new AbortController();
    this.isLoading = true;
    this.lastError = null;

    let done = 0;
    let stoppedByError = false;
    let reachedEnd = false;

    try {
      for (const pageNum of toFetch) {
        if (this.controller.signal.aborted) break;
        const url = this.adapter.buildPageUrl(pageNum, this.baseUrlObj);
        onProgress?.({ current: done, total: toFetch.length, pageNum, status: `Загрузка стр. ${pageNum}...` });

        try {
          const { doc, finalUrl } = await this.fetchHtml(url, this.controller.signal);
          const parsed = this.adapter.parseDocument(doc, finalUrl);

          // If a higher page returns 0 organic items (e.g. server-side pagination cap), stop cleanly
          const organicCount = (parsed.items || []).filter((i) => !i.isSponsored).length;
          if (pageNum > 1 && organicCount === 0) {
            reachedEnd = true;
            this.lastError = {
              isChallenge: false,
              isPageCap: true,
              pageNum,
              url,
              message: `Стр. ${pageNum} не вернула новых товаров (достигнут лимит выдачи сайта)`,
            };
            onError?.(this.lastError);
            break;
          }

          this.loadedPages.add(pageNum);
          done++;
          onPageData?.(parsed, pageNum);
          onProgress?.({ current: done, total: toFetch.length, pageNum, status: `Загружено ${done}/${toFetch.length}` });
        } catch (err) {
          if (err?.name === 'AbortError') break;
          stoppedByError = true;
          this.lastError = {
            isChallenge: Boolean(err?.isChallenge),
            isPageCap: false,
            status: err?.status || null,
            pageNum,
            url: err?.url || url,
            message: String(err?.message || err),
          };
          onError?.(this.lastError);
          break; // Immediately halt — never hammer on 403/429/503/Cloudflare/error!
        }

        if (done < toFetch.length && !this.controller.signal.aborted) {
          await sleep(320);
        }
      }
    } finally {
      this.isLoading = false;
    }

    return { stoppedByError, reachedEnd };
  }

  /**
   * Fetch smart joined/split query variants (e.g., "rtx 4070" <-> "rtx4070", "8 gb" <-> "8gb")
   * and feed their first page into the results pool!
   */
  async loadQueryVariants(baseQuery, onVariantData, onProgress, onError) {
    const allVariants = generateQueryVariants(baseQuery);
    const baseNorm = (baseQuery || '').trim().toLowerCase();
    const extras = allVariants.filter(
      (v) => v.toLowerCase() !== baseNorm && !this.loadedVariants.has(v.toLowerCase())
    );
    if (extras.length === 0) return { fetched: 0, variants: [] };

    this.abort();
    this.controller = new AbortController();
    this.isLoading = true;
    this.lastError = null;

    let done = 0;
    const fetchedVariants = [];
    try {
      for (const variant of extras) {
        if (this.controller.signal.aborted) break;
        const url = this.adapter.buildVariantSearchUrl(variant, this.baseUrlObj.origin);
        onProgress?.({ current: done, total: extras.length, status: `Добор варианта «${variant}»...` });
        try {
          const { doc, finalUrl } = await this.fetchHtml(url, this.controller.signal);
          const parsed = this.adapter.parseDocument(doc, finalUrl);
          this.loadedVariants.add(variant.toLowerCase());
          fetchedVariants.push(variant);
          done++;
          onVariantData?.(parsed, variant);
          onProgress?.({ current: done, total: extras.length, status: `Вариант «${variant}» загружен` });
        } catch (err) {
          if (err?.name === 'AbortError') break;
          this.lastError = {
            isChallenge: Boolean(err?.isChallenge),
            status: err?.status || null,
            url: err?.url || url,
            message: String(err?.message || err),
          };
          onError?.(this.lastError);
          if (err?.isChallenge) break;
          done++;
        }
        if (done < extras.length && !this.controller.signal.aborted) {
          await sleep(360);
        }
      }
    } finally {
      this.isLoading = false;
    }
    return { fetched: fetchedVariants.length, variants: fetchedVariants };
  }
}
