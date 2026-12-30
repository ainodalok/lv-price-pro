// Polite multi-page same-origin HTML loader + smart query variant expander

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
  }

  markPageLoaded(pageNum) {
    this.loadedPages.add(pageNum);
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
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const html = await res.text();
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    return { doc, finalUrl: res.url || url };
  }

  /**
   * Fetch a range of upstream pages sequentially with a tiny polite delay (180ms)
   * so we never hammer salidzini.lv or kurpirkt.lv while still loading 4-5 pages in ~1.2s.
   */
  async loadPages(pageNumbers, onPageData, onProgress) {
    const toFetch = pageNumbers.filter((p) => p >= 1 && !this.loadedPages.has(p));
    if (toFetch.length === 0) return;

    this.abort();
    this.controller = new AbortController();
    this.isLoading = true;

    let done = 0;
    try {
      for (const pageNum of toFetch) {
        if (this.controller.signal.aborted) break;
        const url = this.adapter.buildPageUrl(pageNum, this.baseUrlObj);
        onProgress?.({ current: done, total: toFetch.length, pageNum, status: `Загрузка стр. ${pageNum}...` });

        try {
          const { doc, finalUrl } = await this.fetchHtml(url, this.controller.signal);
          const parsed = this.adapter.parseDocument(doc, finalUrl);
          this.loadedPages.add(pageNum);
          done++;
          onPageData?.(parsed, pageNum);
          onProgress?.({ current: done, total: toFetch.length, pageNum, status: `Загружено ${done}/${toFetch.length}` });
        } catch (err) {
          if (err?.name === 'AbortError') break;
          done++;
          onProgress?.({ current: done, total: toFetch.length, pageNum, error: String(err.message || err) });
        }

        if (done < toFetch.length && !this.controller.signal.aborted) {
          await sleep(180);
        }
      }
    } finally {
      this.isLoading = false;
    }
  }

  /**
   * Fetch smart joined/split query variants (e.g., "rtx 4070" <-> "rtx4070", "8 gb" <-> "8gb")
   * and feed their first page into the results pool!
   */
  async loadQueryVariants(baseQuery, onVariantData, onProgress) {
    const allVariants = generateQueryVariants(baseQuery);
    const baseNorm = (baseQuery || '').trim().toLowerCase();
    const extras = allVariants.filter(
      (v) => v.toLowerCase() !== baseNorm && !this.loadedVariants.has(v.toLowerCase())
    );
    if (extras.length === 0) return { fetched: 0, variants: [] };

    this.abort();
    this.controller = new AbortController();
    this.isLoading = true;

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
          done++;
        }
        if (done < extras.length && !this.controller.signal.aborted) {
          await sleep(220);
        }
      }
    } finally {
      this.isLoading = false;
    }
    return { fetched: fetchedVariants.length, variants: fetchedVariants };
  }
}
