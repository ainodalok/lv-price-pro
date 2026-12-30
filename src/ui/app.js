// LV Price Pro — Hardened Shadow DOM Application (Homepage + Search Results)
// - 100% safe DOM APIs (zero innerHTML -> Mozilla AMO clean)
// - Debounced local filter & hash sync, atomic server price jumps, abort-safe PageLoader integration
// - Cross-tab/popup live sync via storage.onChanged, Active Filters bar, Grid/List/Table parity

import {
  ACCESSORY_BRANDS,
  ACCESSORY_CATEGORY_LEAVES,
  ACCESSORY_PREPOSITIONS,
  ACCESSORY_STOPWORDS,
  DEFAULT_BLACKLIST_SUGGESTIONS,
  HASH_PREFIX,
  TRUSTED_LV_SHOPS,
} from '../core/constants.js';
import { PageLoader } from '../core/fetcher.js';
import { applyPipeline } from '../core/filterEngine.js';
import { extractMinPriceFromQuery, extractUpstreamQuery, parseQuery } from '../core/queryParser.js';
import { isChallengeDocument } from '../core/safety.js';
import {
  exportSettingsJson,
  loadSettings,
  onSettingsChanged,
  parseImportedSettingsJson,
  saveSettings,
} from '../core/storage.js';
import { generateQueryVariants } from '../core/tokenizer.js';
import { h, mountChildren } from './dom.js';
import { HoverZoomController } from './hoverZoom.js';
import { icon } from './icons.js';
import { renderHistogramNode } from './priceHistogram.js';

const HANDOFF_KEY = 'lvpp_pending_filter_v1';
const CF_RESUME_KEY = 'lvpp_cf_resume_v1';

function compactItemForSnapshot(it) {
  return {
    id: it.id,
    source: it.source,
    title: it.title,
    url: it.url,
    image: it.image,
    fullImage: it.fullImage,
    shop: it.shop,
    shopUrl: it.shopUrl,
    price: it.price,
    deliveryCost: it.deliveryCost,
    deliverySummary: it.deliverySummary,
    deliverySpeed: it.deliverySpeed,
    stockText: it.stockText,
    inStock: it.inStock,
    category: it.category,
    rating: it.rating,
    reviews: it.reviews,
    badges: it.badges,
    serviceFee: it.serviceFee,
    isRecommended: it.isRecommended,
    isSponsored: it.isSponsored,
    isUsed: it.isUsed,
    skus: it.skus,
  };
}

function clearCfResumeSnapshot() {
  try {
    window.sessionStorage.removeItem(CF_RESUME_KEY);
  } catch {
    // ignore
  }
}

function consumeCfResumeSnapshot(siteId, currentUrlObj, currentQuery) {
  try {
    const raw = window.sessionStorage.getItem(CF_RESUME_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      clearCfResumeSnapshot();
      return null;
    }
    const age = Date.now() - Number(parsed.ts || 0);
    if (age > 15 * 60 * 1000) {
      clearCfResumeSnapshot();
      return null;
    }
    if (parsed.site !== siteId) return null;

    const snapQuery = String(parsed.baseQuery || '').trim().toLowerCase();
    const curQuery = String(currentQuery || '').trim().toLowerCase();
    const matchesQuery = Boolean(snapQuery && curQuery && snapQuery === curQuery);

    let matchesFailedUrl = false;
    try {
      const failedUrl = parsed.job?.failedUrl;
      if (failedUrl && currentUrlObj) {
        const failedObj = new URL(failedUrl, currentUrlObj.origin);
        const normPath = (p) => {
          try {
            return decodeURIComponent(p || '').replace(/\/+$/, '').toLowerCase();
          } catch {
            return String(p || '').replace(/\/+$/, '').toLowerCase();
          }
        };
        if (normPath(failedObj.pathname) === normPath(currentUrlObj.pathname)) {
          const failedQ = (failedObj.searchParams.get('q') || '').trim().toLowerCase();
          const curQ = (currentUrlObj.searchParams.get('q') || '').trim().toLowerCase();
          if (failedQ || curQ) {
            matchesFailedUrl = failedQ === curQ;
          } else {
            matchesFailedUrl = true;
          }
        } else if (parsed.job?.kind === 'variants' && snapQuery && curQuery) {
          // Variant searches differ only by spaces/hyphens/punctuation from baseQuery even after slug redirect
          const squash = (s) => s.replace(/[^a-z0-9а-я]+/gi, '').toLowerCase();
          matchesFailedUrl = Boolean(squash(snapQuery) && squash(snapQuery) === squash(curQuery));
        }
      }
    } catch {
      matchesFailedUrl = false;
    }

    if (!matchesQuery && !matchesFailedUrl) {
      // User navigated to a different search query — discard stale snapshot instead of hijacking!
      clearCfResumeSnapshot();
      return null;
    }

    clearCfResumeSnapshot();
    return parsed;
  } catch {
    clearCfResumeSnapshot();
    return null;
  }
}

function fmtPrice(val) {
  if (val == null || !Number.isFinite(val)) return '—';
  return `${val.toFixed(2).replace('.', ',')}\u00a0€`;
}

function cleanTitleForExternal(title) {
  return String(title || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 7)
    .join(' ');
}

function buildAmazonUrl(item) {
  const q = item.skus?.[0] || cleanTitleForExternal(item.title);
  return `https://www.amazon.de/s?k=${encodeURIComponent(q)}`;
}

function buildIdealoUrl(item) {
  const q = item.skus?.[0] || cleanTitleForExternal(item.title);
  return `https://www.idealo.de/preisvergleich/MainSearchProductCategory.html?q=${encodeURIComponent(q)}`;
}

function encodeHashFilter(filterText) {
  if (!filterText || !filterText.trim()) return '';
  return `${HASH_PREFIX}${encodeURIComponent(filterText.trim().slice(0, 512))}`;
}

function readInitialLocalFilter() {
  let handoffVal = '';
  try {
    const raw = window.sessionStorage.getItem(HANDOFF_KEY);
    // Always consume & clear unconditionally so stale handoffs can NEVER leak to future searches
    if (raw) {
      window.sessionStorage.removeItem(HANDOFF_KEY);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.filter === 'string' && Date.now() - Number(parsed.ts || 0) < 15000) {
        handoffVal = parsed.filter.slice(0, 512);
      }
    }
  } catch {
    // ignore
  }

  try {
    const hash = window.location.hash || '';
    const idx = hash.indexOf(HASH_PREFIX);
    if (idx !== -1) {
      return decodeURIComponent(hash.slice(idx + HASH_PREFIX.length)).slice(0, 512);
    }
  } catch {
    // ignore
  }
  return handoffVal;
}

export class LvPriceProApp {
  constructor(adapter, pageType, initialParsed, stylesCss) {
    this.adapter = adapter;
    this.pageType = pageType; // 'home' | 'results'
    this.stylesCss = stylesCss;

    this.urlObj = new URL(window.location.href);
    this.baseQuery = adapter.getCurrentQuery(document, this.urlObj);
    const landedQuery = this.baseQuery;
    this.initialPageNum = adapter.getCurrentPageNumber(document, this.urlObj);
    const landedPageNum = this.initialPageNum;

    this.rawItems = [];
    this.seenRawIds = new Set();
    this.variantsFetched = [];

    if (pageType === 'home') {
      clearCfResumeSnapshot();
    }
    const resumeSnap =
      pageType === 'results'
        ? consumeCfResumeSnapshot(adapter.id, this.urlObj, this.baseQuery)
        : null;
    this.restoredResumeJob = null;

    if (resumeSnap && resumeSnap.job) {
      if (resumeSnap.job.kind === 'pages' || resumeSnap.job.kind === 'variants') {
        try {
          if (resumeSnap.baseUrl) this.urlObj = new URL(resumeSnap.baseUrl);
        } catch {
          // keep current urlObj
        }
        this.baseQuery = resumeSnap.baseQuery || this.baseQuery;
        this.initialPageNum = Math.max(1, Number(resumeSnap.initialPageNum) || 1);
        this.appendRawItems(resumeSnap.items || []);
        this.appendRawItems(initialParsed?.items || []);

        this.totalUpstreamItems = Math.max(
          Number(resumeSnap.totalUpstreamItems) || 0,
          initialParsed?.totalItems || 0,
          this.rawItems.length
        );
        this.totalUpstreamPages = Math.max(
          this.initialPageNum,
          Number(resumeSnap.totalUpstreamPages) || 1,
          initialParsed?.totalPages || 1
        );
        this.siteLowPrice = resumeSnap.siteLowPrice ?? initialParsed?.siteLowPrice ?? null;
        this.siteHighPrice = resumeSnap.siteHighPrice ?? initialParsed?.siteHighPrice ?? null;
        this.serverMinPrice = resumeSnap.serverMinPrice ?? (adapter.getServerMinPrice ? adapter.getServerMinPrice(this.urlObj) : null);

        // Restore clean original URL in address bar without leaving &page=19 stuck
        try {
          const hash = encodeHashFilter(resumeSnap.localQuery || '');
          const cleanBase = this.urlObj.href.split('#')[0];
          window.history.replaceState(window.history.state, '', hash ? `${cleanBase}#${hash}` : cleanBase);
        } catch {
          // ignore
        }
      } else {
        // kind === 'jump' -> we landed directly on the jumped URL
        this.appendRawItems(initialParsed?.items || []);
        this.totalUpstreamItems = initialParsed?.totalItems || this.rawItems.length;
        this.totalUpstreamPages = Math.max(this.initialPageNum, initialParsed?.totalPages || 1);
        this.siteLowPrice = initialParsed?.siteLowPrice ?? resumeSnap.siteLowPrice ?? null;
        this.siteHighPrice = initialParsed?.siteHighPrice ?? resumeSnap.siteHighPrice ?? null;
        this.serverMinPrice = adapter.getServerMinPrice ? adapter.getServerMinPrice(this.urlObj) : null;
      }

      this.relatedSearches = initialParsed?.relatedSearches || [];
      this.nativeToggles = initialParsed?.nativeToggles || [];

      this.loader = new PageLoader(adapter, this.urlObj);
      if (resumeSnap.job.kind === 'pages' || resumeSnap.job.kind === 'variants') {
        for (const p of resumeSnap.loadedPages || []) {
          if (Number.isFinite(Number(p)) && Number(p) >= 1) this.loader.markPageLoaded(Number(p));
        }
        if ((initialParsed?.items || []).some((it) => !it.isSponsored) || landedPageNum === 1) {
          this.loader.markPageLoaded(landedPageNum);
        }
        for (const v of resumeSnap.loadedVariants || []) {
          if (typeof v === 'string' && v.trim()) this.loader.loadedVariants.add(v.trim().toLowerCase());
        }
        this.variantsFetched = Array.isArray(resumeSnap.variantsFetched)
          ? resumeSnap.variantsFetched.filter((v) => typeof v === 'string' && v.trim())
          : [];
        if (
          resumeSnap.job.kind === 'variants' &&
          landedQuery &&
          landedQuery.trim().toLowerCase() !== this.baseQuery.trim().toLowerCase()
        ) {
          this.loader.loadedVariants.add(landedQuery.trim().toLowerCase());
          if (!this.variantsFetched.includes(landedQuery.trim())) {
            this.variantsFetched.push(landedQuery.trim());
          }
        }
      } else {
        this.loader.markPageLoaded(this.initialPageNum);
      }

      this.localQuery = typeof resumeSnap.localQuery === 'string' ? resumeSnap.localQuery : readInitialLocalFilter();
      this.priceMin = resumeSnap.job.kind === 'jump' ? this.serverMinPrice : (resumeSnap.priceMin ?? this.serverMinPrice);
      this.priceMax = resumeSnap.priceMax ?? null;
      this.sessionHiddenShops = Array.isArray(resumeSnap.sessionHiddenShops) ? resumeSnap.sessionHiddenShops : [];
      this.sessionOnlyShops = Array.isArray(resumeSnap.sessionOnlyShops) ? resumeSnap.sessionOnlyShops : [];
      this.restoredResumeJob = resumeSnap.job;
    } else {
      this.appendRawItems(initialParsed?.items || []);
      this.totalUpstreamItems = initialParsed?.totalItems || this.rawItems.length;
      this.totalUpstreamPages = Math.max(this.initialPageNum, initialParsed?.totalPages || 1);
      this.siteLowPrice = initialParsed?.siteLowPrice ?? null;
      this.siteHighPrice = initialParsed?.siteHighPrice ?? null;
      this.serverMinPrice = adapter.getServerMinPrice ? adapter.getServerMinPrice(this.urlObj) : null;
      this.relatedSearches = initialParsed?.relatedSearches || [];
      this.nativeToggles = initialParsed?.nativeToggles || [];

      this.loader = new PageLoader(adapter, this.urlObj);
      if (pageType === 'results') {
        this.loader.markPageLoaded(this.initialPageNum);
      }

      this.localQuery = readInitialLocalFilter();
      this.priceMin = this.serverMinPrice;
      this.priceMax = null;
      this.sessionHiddenShops = [];
      this.sessionOnlyShops = [];
    }

    this.settings = null;
    this.settingsRevision = 0;
    this.overlayActive = false;
    this.didInitialAutoPreload = false;
    this.shopSearch = '';
    this.bypassBlacklist = false;
    this.currentPage = 1;
    this.expandedShopExtras = new Set();
    this.loadStatus = '';
    this.isFetchingVariants = false;
    this.autoRescued = Boolean(this.restoredResumeJob);
    this.fetchWarning = null;
    this.serverPageCapReached = false;
    this.pendingResumeJob = null;
    this.cfPollTimer = null;
    this.cfFrameTimer = null;
    this.cfModalActive = false;
    this.autoProbedOnReturn = false;

    this.hostEl = null;
    this.shadow = null;
    this.zoom = null;
    this.toastTimer = null;
    this.filterDebounceTimer = null;
    this.hashDebounceTimer = null;
    this.visibilityResumeTimer = null;
    this.headerResizeObserver = null;
    this.lastPipeline = null;
    this.unsubSettings = null;
  }

  appendRawItems(incoming) {
    let added = 0;
    for (const it of incoming || []) {
      if (!it || !it.id) continue;
      if (this.seenRawIds.has(it.id)) continue;
      this.seenRawIds.add(it.id);
      this.rawItems.push(it);
      added++;
    }
    return added;
  }

  replaceRawItems(incoming) {
    this.rawItems = [];
    this.seenRawIds.clear();
    this.expandedShopExtras.clear();
    this.appendRawItems(incoming);
  }

  scheduleWriteHash(filterText) {
    clearTimeout(this.hashDebounceTimer);
    this.hashDebounceTimer = setTimeout(() => {
      try {
        const base = window.location.href.split('#')[0];
        const encoded = encodeHashFilter(filterText);
        const nextUrl = encoded ? `${base}#${encoded}` : base;
        if (nextUrl !== window.location.href) {
          window.history.replaceState(window.history.state, '', nextUrl);
        }
      } catch {
        // ignore Safari history throttle errors
      }
    }, 400);
  }

  scheduleRefresh() {
    clearTimeout(this.filterDebounceTimer);
    this.filterDebounceTimer = setTimeout(() => {
      this.refreshView();
    }, 90);
  }

  async mount() {
    this.settings = await loadSettings();
    this.injectHostToggleStyle();

    this.hostEl = document.createElement('div');
    this.hostEl.id = 'lvpp-root';
    this.hostEl.setAttribute('data-theme', this.settings.theme || 'dark');
    this.shadow = this.hostEl.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = this.stylesCss;
    this.shadow.appendChild(styleEl);

    this.container = document.createElement('div');
    this.container.className = 'lvpp-shell';
    this.shadow.appendChild(this.container);

    (document.documentElement || document.body).appendChild(this.hostEl);
    this.zoom = new HoverZoomController(this.shadow, () => Boolean(this.settings?.hoverZoom));

    // Close modals/drawer/help panel cleanly on Escape (capture phase works even when focus drops after tag removal)
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && this.overlayActive) {
          this.shadow.getElementById('lvpp-settings-backdrop')?.classList.remove('is-open');
          this.shadow.getElementById('lvpp-compare-backdrop')?.classList.remove('is-open');
          this.shadow.getElementById('lvpp-sidebar')?.classList.remove('is-drawer-open');
          this.shadow.getElementById('lvpp-drawer-backdrop')?.classList.remove('is-open');
          this.shadow.getElementById('lvpp-help-panel')?.classList.remove('is-open');
          this.closeChallengeModal();
        }
      },
      true
    );

    // Close operator help panel when clicking outside it inside Shadow DOM
    this.shadow.addEventListener('click', (e) => {
      const helpPanel = this.shadow.getElementById('lvpp-help-panel');
      if (!helpPanel || !helpPanel.classList.contains('is-open')) return;
      if (e.target?.closest?.('#lvpp-help-panel') || e.target?.closest?.('#lvpp-help-toggle')) return;
      helpPanel.classList.remove('is-open');
    });

    // If user solved Cloudflare in another tab and returned here, automatically resume once!
    document.addEventListener('visibilitychange', () => {
      if (
        document.visibilityState === 'visible' &&
        this.overlayActive &&
        this.pageType === 'results' &&
        this.fetchWarning?.isChallenge &&
        !this.fetchWarning?.isRateLimit &&
        this.pendingResumeJob &&
        !this.cfModalActive &&
        !this.loader.isLoading &&
        !this.autoProbedOnReturn
      ) {
        this.autoProbedOnReturn = true;
        clearTimeout(this.visibilityResumeTimer);
        this.visibilityResumeTimer = setTimeout(() => {
          this.visibilityResumeTimer = null;
          if (
            this.overlayActive &&
            this.fetchWarning?.isChallenge &&
            !this.fetchWarning?.isRateLimit &&
            this.pendingResumeJob &&
            !this.cfModalActive &&
            !this.loader.isLoading
          ) {
            this.resumePendingJob({ userInitiated: false });
          }
        }, 500);
      }
    });

    // Support Browser Back/Forward after history.pushState in jumpToServerMinPrice
    window.addEventListener('popstate', () => {
      if (this.pageType !== 'results' || !this.overlayActive) return;
      const curUrl = new URL(window.location.href);
      const nextServerMin = this.adapter.getServerMinPrice ? this.adapter.getServerMinPrice(curUrl) : null;
      if (nextServerMin !== this.serverMinPrice) {
        this.jumpToServerMinPrice(nextServerMin ?? 0, { pushHistory: false, userInitiated: true });
      }
    });

    // Cross-tab & popup live sync (prevents multi-tab blacklist overwrites & toggles live from popup!)
    this.unsubSettings = onSettingsChanged((nextSettings) => {
      this.settingsRevision++;
      const prevEnabled = this.settings?.enabled;
      this.settings = nextSettings;
      this.hostEl.setAttribute('data-theme', this.settings.theme || 'dark');
      if (prevEnabled !== this.settings.enabled) {
        if (this.settings.enabled) this.enableOverlay();
        else this.disableOverlay();
        return;
      }
      if (!this.overlayActive) return;
      this.syncShellControls();
      if (this.pageType === 'results') this.refreshView();
      else {
        this.renderHomeSavedSearches();
        this.updateBadges();
      }
    });

    if (this.settings.enabled) {
      this.enableOverlay();
    } else {
      this.disableOverlay();
    }
  }

  injectHostToggleStyle() {
    if (document.getElementById('lvpp-host-style')) return;
    const s = document.createElement('style');
    s.id = 'lvpp-host-style';
    s.textContent = `
      html.lvpp-active body {
        display: none !important;
      }
      html.lvpp-active {
        margin: 0 !important;
        padding: 0 !important;
        overflow-x: hidden !important;
        overflow-x: clip !important;
      }
      #lvpp-root {
        display: block;
        position: relative;
        z-index: 2147483000;
      }
    `;
    (document.head || document.documentElement).appendChild(s);
  }

  observeHeaderHeight() {
    this.headerResizeObserver?.disconnect();
    this.headerResizeObserver = null;
    const header = this.shadow?.querySelector('.lvpp-header');
    if (!header || !this.container) return;
    const applyHeight = () => {
      const hVal = Math.round(header.getBoundingClientRect().height);
      if (hVal > 0) {
        this.container.style.setProperty('--lvpp-header-h', `${hVal}px`);
      }
    };
    applyHeight();
    if (typeof ResizeObserver === 'function') {
      this.headerResizeObserver = new ResizeObserver(applyHeight);
      this.headerResizeObserver.observe(header);
    }
  }

  enableOverlay() {
    this.overlayActive = true;
    document.documentElement.classList.add('lvpp-active');
    this.container.classList.remove('is-disabled');
    this.hostEl.setAttribute('data-theme', this.settings.theme || 'dark');
    if (this.pageType === 'home') {
      this.renderHome();
    } else {
      this.renderResultsShell();
      this.observeHeaderHeight();
      this.renderRelated();
      this.renderFetchWarning();
      this.refreshView();

      // Re-sync if user navigated Back/Forward while in Original mode
      const curUrl = new URL(window.location.href);
      const curServerMin = this.adapter.getServerMinPrice ? this.adapter.getServerMinPrice(curUrl) : null;
      if (this.didInitialAutoPreload && curServerMin !== this.serverMinPrice) {
        this.jumpToServerMinPrice(curServerMin ?? 0, { pushHistory: false, userInitiated: false });
        return;
      }

      if (this.restoredResumeJob) {
        const job = this.restoredResumeJob;
        this.restoredResumeJob = null;
        this.didInitialAutoPreload = true;
        this.showToast(`Проверка пройдена! Восстановлено товаров: ${this.rawItems.length} — продолжаем...`, null, 5000);
        this.executeResumeJob(job, { userInitiated: false });
      } else if (!this.didInitialAutoPreload) {
        this.didInitialAutoPreload = true;
        this.startAutoPreload();
      }
    }
  }

  disableOverlay() {
    this.overlayActive = false;
    document.documentElement.classList.remove('lvpp-active');
    this.container.classList.add('is-disabled');
    clearTimeout(this.hashDebounceTimer);
    this.hashDebounceTimer = null;
    clearTimeout(this.filterDebounceTimer);
    this.filterDebounceTimer = null;
    clearTimeout(this.toastTimer);
    this.toastTimer = null;
    clearTimeout(this.visibilityResumeTimer);
    this.visibilityResumeTimer = null;
    this.headerResizeObserver?.disconnect();
    this.headerResizeObserver = null;
    this.loader.abort();
    this.closeChallengeModal();
    this.zoom?.hidePopover();
    this.zoom?.closeLightbox();
    const restoreBtn = h(
      'button',
      {
        type: 'button',
        className: 'lvpp-restore-pill',
        dataset: { action: 'enable-overlay' },
        onClick: async () => {
          this.settings.enabled = true;
          await this.persistSettings();
          this.enableOverlay();
        },
      },
      icon('sparkles'),
      ' Включить LV Price Pro'
    );
    mountChildren(this.container, restoreBtn);
  }

  async persistSettings() {
    const rev = ++this.settingsRevision;
    const saved = await saveSettings(this.settings);
    if (rev === this.settingsRevision) {
      this.settings = saved;
    }
  }

  navigateToSearch(rawInput, targetSite = null) {
    const raw = String(rawInput || '').trim();
    if (!raw) return;

    const parsed = parseQuery(raw);
    const upstream = extractUpstreamQuery(raw);
    if (!upstream) {
      this.showToast('Введите хотя бы одно слово товара (не только операторы фильтра)');
      return;
    }

    const serverMin = extractMinPriceFromQuery(raw);
    const extraFilter = parsed.hasOperators ? raw : '';

    try {
      if (extraFilter && targetSite !== 'other') {
        window.sessionStorage.setItem(HANDOFF_KEY, JSON.stringify({ filter: extraFilter, ts: Date.now() }));
      } else {
        window.sessionStorage.removeItem(HANDOFF_KEY);
      }
    } catch {
      // ignore
    }

    const hash = encodeHashFilter(extraFilter);
    const url =
      targetSite === 'other'
        ? this.adapter.buildCrossSiteUrl(upstream, hash, serverMin)
        : this.adapter.buildSearchUrl(upstream, hash, serverMin);

    window.location.href = url;
  }

  // ==================== HOMEPAGE VIEW ====================

  renderHome() {
    const otherName = this.adapter.id === 'salidzini' ? 'KurPirkt.lv' : 'Salidzini.lv';
    const otherUrl =
      this.adapter.id === 'salidzini' ? 'https://www.kurpirkt.lv/' : 'https://www.salidzini.lv/';
    const examples = [
      'kingston 16gb ddr5 -sodimm',
      'iphone 15 -case -stikls price:500..900',
      'rtx (4070 | 4070ti) -super -shop:joom',
      'ssd 1tb nvme -external',
    ];

    const homeInput = h('input', {
      type: 'search',
      className: 'lvpp-input',
      id: 'lvpp-home-input',
      placeholder: 'Например: rtx (4070 | 4070ti) -super price:450..750 -shop:joom',
      autofocus: true,
      style: { height: '44px' },
    });

    const homeForm = h(
      'form',
      {
        className: 'lvpp-search-form',
        id: 'lvpp-home-form',
        style: { flex: 'none' },
        onSubmit: (e) => {
          e.preventDefault();
          this.navigateToSearch(homeInput.value);
        },
      },
      h(
        'div',
        { className: 'lvpp-input-wrap' },
        h('span', { className: 'lvpp-input-icon' }, icon('search')),
        homeInput,
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-input-clear',
            title: 'Очистить',
            onClick: () => {
              homeInput.value = '';
              homeInput.focus();
            },
          },
          icon('x')
        )
      ),
      h('button', { type: 'submit', className: 'lvpp-btn lvpp-btn-primary', style: { height: '44px' } }, 'Найти')
    );

    const savedSection = h('div', { id: 'lvpp-home-saved-mount' });

    const header = h(
      'header',
      { className: 'lvpp-header' },
      h(
        'div',
        { className: 'lvpp-header-top', style: { justifyContent: 'space-between' } },
        h(
          'div',
          { className: 'lvpp-brand' },
          h('span', null, 'LV Price Pro'),
          h('span', { className: `lvpp-site-badge is-${this.adapter.id}` }, this.adapter.name)
        ),
        h(
          'div',
          { className: 'lvpp-header-actions' },
          h('a', { className: 'lvpp-btn', href: otherUrl, rel: 'noopener noreferrer' }, icon('swap'), ` ${otherName}`),
          h(
            'button',
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'open-compare' } },
            icon('star'),
            ' Отложенные (',
            h('span', { id: 'lvpp-compare-cnt' }, this.settings.pinnedItems.length),
            ')'
          ),
          h(
            'button',
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'open-settings' } },
            icon('settings'),
            ' Настройки (ЧС: ',
            h('span', { id: 'lvpp-bl-cnt' }, this.settings.blacklistedShops.length),
            ')'
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-icon',
              dataset: { action: 'toggle-theme' },
              title: 'Сменить тему',
            },
            icon(this.settings.theme === 'dark' ? 'sun' : 'moon')
          ),
          h('button', { type: 'button', className: 'lvpp-btn', dataset: { action: 'disable-overlay' } }, 'Оригинал')
        )
      )
    );

    const main = h(
      'main',
      { className: 'lvpp-home' },
      h(
        'div',
        { className: 'lvpp-home-card' },
        h(
          'div',
          null,
          h(
            'div',
            { className: 'lvpp-home-title' },
            `Поиск по ${this.adapter.name} `,
            h('span', { className: 'lvpp-badge lvpp-badge-blue' }, 'Pro UI')
          ),
          h(
            'div',
            { className: 'lvpp-home-sub', style: { marginTop: '6px' } },
            'Поддерживаются операторы прямо в запросе: ',
            h('code', null, '"точная фраза"'),
            ', ',
            h('code', null, '-исключить'),
            ', ',
            h('code', null, '(a | b)'),
            ', ',
            h('code', null, 'price:50..300'),
            ', ',
            h('code', null, '-shop:joom'),
            '. Спам-магазинов в ЧС: ',
            h('b', { id: 'lvpp-home-bl-cnt' }, this.settings.blacklistedShops.length),
            '.'
          )
        ),
        homeForm,
        h(
          'div',
          null,
          h('div', { className: 'lvpp-small lvpp-muted', style: { marginBottom: '6px' } }, 'Примеры с операторами (клик для поиска):'),
          h(
            'div',
            { className: 'lvpp-home-examples' },
            examples.map((ex) =>
              h(
                'button',
                { type: 'button', className: 'lvpp-chip', onClick: () => this.navigateToSearch(ex) },
                h('code', null, ex)
              )
            )
          )
        ),
        savedSection
      )
    );

    mountChildren(this.container, header, main, ...this.createModalsNodes(), h('div', { className: 'lvpp-toast', id: 'lvpp-toast' }));
    this.renderHomeSavedSearches();
    this.bindCommonHeaderEvents();
    this.bindModalEvents();
    try {
      homeInput.focus();
    } catch {
      // ignore
    }
  }

  renderHomeSavedSearches() {
    const mount = this.shadow?.getElementById('lvpp-home-saved-mount');
    if (!mount) return;
    if (!this.settings?.savedSearches?.length) {
      mountChildren(mount);
      return;
    }
    mountChildren(
      mount,
      h('div', { className: 'lvpp-small lvpp-muted', style: { marginBottom: '6px' } }, 'Сохранённые поиски:'),
      h(
        'div',
        { className: 'lvpp-home-examples' },
        this.settings.savedSearches.map((q) =>
          h(
            'span',
            { className: 'lvpp-tag' },
            h(
              'button',
              {
                type: 'button',
                style: { border: 'none', background: 'none', padding: '0', color: 'var(--text)' },
                onClick: () => this.navigateToSearch(q),
              },
              q
            ),
            h(
              'button',
              {
                type: 'button',
                title: 'Удалить',
                onClick: async () => {
                  this.settings.savedSearches = this.settings.savedSearches.filter((x) => x !== q);
                  await this.persistSettings();
                  this.renderHomeSavedSearches();
                  this.updateBadges();
                },
              },
              '×'
            )
          )
        )
      )
    );
  }

  // ==================== RESULTS VIEW SHELL ====================

  renderResultsShell() {
    const otherName = this.adapter.id === 'salidzini' ? 'KurPirkt' : 'Salidzini';

    const helpOps = [
      ['"ddr5 6000"', 'Точная фраза', '"ddr5 6000"'],
      ['-sodimm', 'Исключить слово', '-sodimm -case'],
      ['(6000 | 5600)', 'Логическое ИЛИ', '(6000 | 5600)'],
      ['price:50..300', 'Диапазон цены', 'price:50..300'],
      ['-shop:joom', 'Скрыть магазин', '-shop:joom,anete'],
      ['shop:dateks,1a', 'Только магазины', 'shop:dateks,1a'],
      ['stock:yes', 'Только в наличии', 'stock:yes'],
      ['fast:yes', 'Быстрая доставка', 'fast:yes'],
      ['cat:ram', 'По категории', 'cat:ram'],
      ['-cat:aksesuari', 'Исключить категорию', '-cat:aksesuari'],
      ...(this.adapter.supportsRatings ? [['rating>=4', 'Мин. рейтинг', 'rating>=4']] : []),
      ['/cl3[0-6]/i', 'Регулярное выр.', '/cl3[0-6]/i'],
    ];

    const effectiveSort =
      !this.adapter.supportsRatings && this.settings.sortBy === 'rating_desc'
        ? 'price_asc'
        : this.settings.sortBy;

    const header = h(
      'header',
      { className: 'lvpp-header' },
      h(
        'div',
        { className: 'lvpp-header-top' },
        h(
          'a',
          { className: 'lvpp-brand', href: '/', title: 'На главную' },
          h('span', null, 'LV Price Pro'),
          h('span', { className: `lvpp-site-badge is-${this.adapter.id}` }, this.adapter.name)
        ),
        h(
          'form',
          { className: 'lvpp-search-form', id: 'lvpp-main-search-form' },
          h(
            'div',
            { className: 'lvpp-input-wrap' },
            h('span', { className: 'lvpp-input-icon' }, icon('search')),
            h('input', {
              type: 'search',
              className: 'lvpp-input',
              id: 'lvpp-main-search-input',
              value: this.baseQuery,
              placeholder: 'Поиск товаров (можно с -минусами и price:...)',
            }),
            h(
              'button',
              { type: 'button', className: 'lvpp-input-clear', id: 'lvpp-main-search-clear', title: 'Очистить' },
              icon('x')
            )
          ),
          h('button', { type: 'submit', className: 'lvpp-btn lvpp-btn-primary' }, 'Найти')
        ),
        h(
          'div',
          { className: 'lvpp-header-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn',
              dataset: { action: 'jump-other-site' },
              title: `Открыть этот же запрос и фильтры на ${otherName}`,
            },
            icon('swap'),
            ` ${otherName}`
          ),
          h(
            'button',
            { type: 'button', className: 'lvpp-btn', id: 'lvpp-save-search-btn', dataset: { action: 'save-search' }, title: 'Сохранить текущий поиск' },
            icon('bookmark')
          ),
          h(
            'button',
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'open-compare' }, id: 'lvpp-compare-btn', title: 'Отложенные / Сравнение' },
            icon('star'),
            ' ',
            h('span', { id: 'lvpp-compare-cnt' }, this.settings.pinnedItems.length)
          ),
          h(
            'button',
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'open-settings' }, title: 'Настройки, чёрный список магазинов и правила аксессуаров' },
            icon('settings'),
            ' Настройки (ЧС: ',
            h('span', { id: 'lvpp-bl-cnt' }, this.settings.blacklistedShops.length),
            ')'
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-icon',
              dataset: { action: 'toggle-theme' },
              title: 'Сменить тему',
            },
            icon(this.settings.theme === 'dark' ? 'sun' : 'moon')
          ),
          h(
            'button',
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'disable-overlay' }, title: 'Показать оригинальную страницу сайта' },
            'Оригинал'
          )
        )
      ),
      h(
        'div',
        { className: 'lvpp-filter-strip' },
        h(
          'div',
          { className: 'lvpp-filter-inner' },
          h(
            'div',
            { className: 'lvpp-local-filter-box' },
            h('span', { className: 'lvpp-input-icon' }, icon('filter')),
            h('input', {
              type: 'text',
              className: 'lvpp-input',
              id: 'lvpp-local-filter-input',
              value: this.localQuery,
              placeholder: 'Фильтр выдачи: "ddr5" -sodimm (6000 | 5600) price:100..350 -shop:joom',
              autocomplete: 'off',
              spellcheck: 'false',
            }),
            h(
              'button',
              { type: 'button', className: 'lvpp-help-btn', id: 'lvpp-help-toggle', title: 'Шпаргалка по операторам' },
              icon('help')
            ),
            h(
              'button',
              { type: 'button', className: 'lvpp-input-clear', id: 'lvpp-local-filter-clear', title: 'Очистить фильтр' },
              icon('x')
            )
          ),
          h('div', { className: 'lvpp-chips-row', id: 'lvpp-chips-mount' })
        ),
        h(
          'div',
          { className: 'lvpp-help-panel', id: 'lvpp-help-panel' },
          h(
            'div',
            { className: 'lvpp-small lvpp-muted' },
            h('b', null, 'Операторы фильтра (клик вставит шаблон в строку):'),
            ' поиск режет знаки препинания (',
            h('code', null, '16GB(2x8GB)/DDR5'),
            ', ',
            h('code', null, '8/256GB'),
            ', ',
            h('code', null, 'ROG-STRIX-RTX4070'),
            '), понимает ',
            h('code', null, '8 гб'),
            ' = ',
            h('code', null, '8gb'),
            ', ',
            h('code', null, 'usb-c'),
            ' = ',
            h('code', null, 'type-c'),
            ' и не путает ',
            h('code', null, '3.5mm'),
            '.'
          ),
          h(
            'div',
            { className: 'lvpp-help-grid' },
            helpOps.map(([op, label, ex]) =>
              h(
                'button',
                { type: 'button', className: 'lvpp-help-item', dataset: { insertOp: op } },
                h('span', null, label),
                h('code', null, ex)
              )
            )
          )
        )
      )
    );

    const ratingPanel = this.adapter.supportsRatings
      ? h(
          'div',
          { className: 'lvpp-panel' },
          h('div', { className: 'lvpp-panel-head' }, h('span', { className: 'lvpp-panel-title' }, 'Рейтинг магазина')),
          h(
            'div',
            {
              className: 'lvpp-segmented',
              id: 'lvpp-rating-seg',
              style: { width: '100%', justifyContent: 'space-between' },
            },
            [
              [0, 'Все'],
              [3, '3★+'],
              [4, '4★+'],
              [4.5, '4.5★+'],
            ].map(([val, lbl]) =>
              h(
                'button',
                {
                  type: 'button',
                  className: `lvpp-seg-btn ${this.settings.minRating === val ? 'is-active' : ''}`,
                  dataset: { minRating: val },
                },
                lbl
              )
            )
          )
        )
      : null;

    const sidebar = h(
      'aside',
      { className: 'lvpp-sidebar', id: 'lvpp-sidebar' },
      h(
        'div',
        { className: 'lvpp-drawer-close' },
        h('b', null, 'Фильтры и магазины'),
        h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-sm', id: 'lvpp-drawer-close-btn' }, 'Закрыть ✕')
      ),
      h(
        'div',
        { className: 'lvpp-panel' },
        h(
          'div',
          { className: 'lvpp-panel-head' },
          h('span', { className: 'lvpp-panel-title' }, 'Цена (гистограмма)'),
          h('button', { type: 'button', className: 'lvpp-link-btn', id: 'lvpp-price-reset' }, 'Сбросить')
        ),
        h('div', { id: 'lvpp-hist-mount' }),
        h(
          'div',
          { className: 'lvpp-price-inputs' },
          h('input', {
            type: 'number',
            step: 'any',
            min: '0',
            className: 'lvpp-num-input',
            id: 'lvpp-price-min',
            value: this.priceMin != null ? String(this.priceMin) : '',
            placeholder: 'От €',
            title: 'Мин. цена (Enter — загрузить с сервера от этой цены)',
          }),
          h('span', { className: 'lvpp-muted' }, '–'),
          h('input', {
            type: 'number',
            step: 'any',
            min: '0',
            className: 'lvpp-num-input',
            id: 'lvpp-price-max',
            value: this.priceMax != null ? String(this.priceMax) : '',
            placeholder: 'До €',
          })
        ),
        h('div', { id: 'lvpp-server-price-mount' })
      ),
      ratingPanel,
      h(
        'div',
        { className: 'lvpp-panel' },
        h(
          'div',
          { className: 'lvpp-panel-head' },
          h('span', { className: 'lvpp-panel-title' }, 'Кто в выдаче (', h('span', { id: 'lvpp-shop-cnt' }, '0'), ')'),
          h('button', { type: 'button', className: 'lvpp-link-btn', id: 'lvpp-shops-reset', style: { display: 'none' } }, 'Сброс')
        ),
        h('input', {
          type: 'text',
          className: 'lvpp-shop-search',
          id: 'lvpp-shop-search',
          value: this.shopSearch,
          placeholder: 'Найти магазин...',
        }),
        h(
          'div',
          { className: 'lvpp-small lvpp-muted lvpp-inline-hint', style: { marginBottom: '6px' } },
          'Клик — только он · ',
          icon('eyeOff'),
          ' скрыть · ',
          icon('ban'),
          ' вечный ЧС'
        ),
        h('div', { className: 'lvpp-shop-list', id: 'lvpp-shop-list-mount' })
      )
    );

    const perPageSelect = h(
      'select',
      { className: 'lvpp-select', id: 'lvpp-perpage-select' },
      [
        [30, '30'],
        [50, '50'],
        [100, '100'],
        [200, '200'],
        [0, 'Все'],
      ].map(([v, lbl]) => h('option', { value: String(v), selected: this.settings.perPage === v }, lbl))
    );

    const sortOptions = [
      ['price_asc', 'Цена ↑'],
      ['price_desc', 'Цена ↓'],
      ['relevance', 'Релевантность'],
      ...(this.adapter.supportsRatings ? [['rating_desc', 'Рейтинг ↓']] : []),
      ['shop_asc', 'Магазин A–Z'],
    ];
    const sortSelect = h(
      'select',
      { className: 'lvpp-select', id: 'lvpp-sort-select', title: 'Сортировка' },
      sortOptions.map(([v, lbl]) => h('option', { value: v, selected: effectiveSort === v }, lbl))
    );

    const mainSection = h(
      'section',
      { className: 'lvpp-main' },
      h(
        'div',
        { className: 'lvpp-toolbar' },
        h(
          'div',
          { className: 'lvpp-toolbar-left' },
          h(
            'button',
            { type: 'button', className: 'lvpp-btn lvpp-btn-sm lvpp-mobile-filter-btn', id: 'lvpp-mobile-filter-btn' },
            icon('filter'),
            ' Магазины и цена',
            h('span', { id: 'lvpp-mobile-filter-cnt' })
          ),
          h('div', { className: 'lvpp-stats-line', id: 'lvpp-stats-line' }),
          h('div', {
            id: 'lvpp-loader-controls',
            style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' },
          })
        ),
        h(
          'div',
          { className: 'lvpp-toolbar-right' },
          h(
            'label',
            { className: 'lvpp-small lvpp-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
            'На стр:',
            perPageSelect
          ),
          sortSelect,
          h(
            'div',
            { className: 'lvpp-segmented', id: 'lvpp-view-seg', title: 'Вариант отображения' },
            [
              ['table', 'table', 'Таблица', 'Компактная таблица'],
              ['list', 'list', 'Список', 'Подробный список'],
              ['grid', 'grid', 'Сетка', 'Сетка карточек'],
            ].map(([mode, ic, lbl, title]) =>
              h(
                'button',
                {
                  type: 'button',
                  className: `lvpp-seg-btn ${this.settings.viewMode === mode ? 'is-active' : ''}`,
                  dataset: { view: mode },
                  title,
                },
                icon(ic),
                ' ',
                h('span', null, lbl)
              )
            )
          )
        ),
        h('div', { className: 'lvpp-progress-bar', id: 'lvpp-progress-bar' }, h('div', { className: 'lvpp-progress-fill', id: 'lvpp-progress-fill' }))
      ),
      h('div', { id: 'lvpp-active-filters-mount' }),
      h('div', { id: 'lvpp-fetch-warning-mount' }),
      h('div', { id: 'lvpp-junk-banner-mount' }),
      h('div', { id: 'lvpp-pagination-top' }),
      h('div', { id: 'lvpp-results-mount' }),
      h('div', { id: 'lvpp-pagination-bottom' }),
      h('div', { id: 'lvpp-bottom-loader-mount' }),
      h('div', { id: 'lvpp-related-mount' })
    );

    const body = h('div', { className: 'lvpp-body' }, sidebar, mainSection);

    mountChildren(
      this.container,
      header,
      h('div', { className: 'lvpp-drawer-backdrop', id: 'lvpp-drawer-backdrop' }),
      body,
      ...this.createModalsNodes(),
      h('div', { className: 'lvpp-toast', id: 'lvpp-toast' })
    );

    this.bindCommonHeaderEvents();
    this.bindResultsShellEvents();
    this.bindModalEvents();
  }

  syncShellControls() {
    const pp = this.shadow.getElementById('lvpp-perpage-select');
    if (pp) pp.value = String(this.settings.perPage);
    const sortEl = this.shadow.getElementById('lvpp-sort-select');
    if (sortEl) {
      const effSort = !this.adapter.supportsRatings && this.settings.sortBy === 'rating_desc'
        ? 'price_asc'
        : this.settings.sortBy;
      sortEl.value = effSort;
    }
    this.shadow.querySelectorAll('#lvpp-view-seg .lvpp-seg-btn').forEach((b) => {
      b.classList.toggle('is-active', b.getAttribute('data-view') === this.settings.viewMode);
    });
    this.shadow.querySelectorAll('#lvpp-rating-seg .lvpp-seg-btn').forEach((b) => {
      b.classList.toggle('is-active', Number(b.getAttribute('data-min-rating')) === this.settings.minRating);
    });
    const themeBtn = this.shadow.querySelector('[data-action="toggle-theme"]');
    if (themeBtn) mountChildren(themeBtn, icon(this.settings.theme === 'dark' ? 'sun' : 'moon'));
  }

  createModalsNodes() {
    const settingsModal = h(
      'div',
      { className: 'lvpp-backdrop', id: 'lvpp-settings-backdrop' },
      h(
        'div',
        { className: 'lvpp-modal' },
        h(
          'div',
          { className: 'lvpp-modal-head' },
          h('h3', null, 'Настройки и чёрный список'),
          h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-sm', dataset: { closeModal: 'settings' } }, '✕')
        ),
        h('div', { className: 'lvpp-modal-body', id: 'lvpp-settings-body' })
      )
    );

    const compareModal = h(
      'div',
      { className: 'lvpp-backdrop', id: 'lvpp-compare-backdrop' },
      h(
        'div',
        { className: 'lvpp-modal', style: { maxWidth: '780px' } },
        h(
          'div',
          { className: 'lvpp-modal-head' },
          h('h3', null, 'Отложенные / Сравнение'),
          h(
            'div',
            { style: { display: 'flex', gap: '6px' } },
            h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger', id: 'lvpp-clear-pinned' }, 'Очистить всё'),
            h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-sm', dataset: { closeModal: 'compare' } }, '✕')
          )
        ),
        h('div', { className: 'lvpp-modal-body', id: 'lvpp-compare-body' })
      )
    );

    const cfModal = h(
      'div',
      { className: 'lvpp-backdrop', id: 'lvpp-cf-backdrop' },
      h(
        'div',
        { className: 'lvpp-modal lvpp-cf-modal' },
        h(
          'div',
          { className: 'lvpp-modal-head' },
          h('h3', null, 'Проверка безопасности сайта'),
          h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-sm', id: 'lvpp-cf-close-btn' }, '✕')
        ),
        h('div', { className: 'lvpp-cf-body', id: 'lvpp-cf-body' })
      )
    );

    return [settingsModal, compareModal, cfModal];
  }

  // ==================== EVENT BINDINGS ====================

  bindCommonHeaderEvents() {
    this.shadow.querySelector('[data-action="disable-overlay"]')?.addEventListener('click', async () => {
      this.settings.enabled = false;
      await this.persistSettings();
      this.disableOverlay();
    });

    this.shadow.querySelector('[data-action="toggle-theme"]')?.addEventListener('click', async () => {
      this.settings.theme = this.settings.theme === 'dark' ? 'light' : 'dark';
      this.hostEl.setAttribute('data-theme', this.settings.theme);
      await this.persistSettings();
      const btn = this.shadow.querySelector('[data-action="toggle-theme"]');
      if (btn) mountChildren(btn, icon(this.settings.theme === 'dark' ? 'sun' : 'moon'));
    });

    this.shadow.querySelector('[data-action="open-settings"]')?.addEventListener('click', () => {
      this.openSettingsModal();
    });

    this.shadow.querySelector('[data-action="open-compare"]')?.addEventListener('click', () => {
      this.openCompareModal();
    });
  }

  bindResultsShellEvents() {
    const mainForm = this.shadow.getElementById('lvpp-main-search-form');
    const mainInput = this.shadow.getElementById('lvpp-main-search-input');
    const mainClear = this.shadow.getElementById('lvpp-main-search-clear');

    mainForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.navigateToSearch(mainInput.value);
    });
    mainClear?.addEventListener('click', () => {
      mainInput.value = '';
      mainInput.focus();
    });

    this.shadow.querySelector('[data-action="jump-other-site"]')?.addEventListener('click', () => {
      const typed = mainInput?.value?.trim() || this.baseQuery;
      const parsedTyped = parseQuery(typed);
      const effectiveFilter = parsedTyped.hasOperators ? typed : this.localQuery;
      const upstream = extractUpstreamQuery(typed) || this.baseQuery;
      const hash = encodeHashFilter(effectiveFilter);
      const minP = this.priceMin || extractMinPriceFromQuery(effectiveFilter) || this.serverMinPrice;
      const url = this.adapter.buildCrossSiteUrl(upstream, hash, minP);
      window.open(url, '_blank', 'noopener,noreferrer');
    });

    this.shadow.querySelector('[data-action="save-search"]')?.addEventListener('click', async () => {
      const full = this.getCurrentFullSearchQuery();
      if (!full) return;
      if (!this.settings.savedSearches.includes(full)) {
        this.settings.savedSearches.unshift(full);
        this.settings.savedSearches = this.settings.savedSearches.slice(0, 30);
        await this.persistSettings();
        this.updateBadges();
        this.showToast(`Поиск сохранён: «${full}»`);
      } else {
        this.showToast('Этот поиск уже сохранён', {
          label: 'Удалить',
          onClick: async () => {
            this.settings.savedSearches = this.settings.savedSearches.filter((q) => q !== full);
            await this.persistSettings();
            this.updateBadges();
            this.showToast('Поиск удалён из сохранённых');
          },
        });
      }
    });

    // Debounced instant local filter + debounced hash sync
    const localInput = this.shadow.getElementById('lvpp-local-filter-input');
    const localClear = this.shadow.getElementById('lvpp-local-filter-clear');
    localInput?.addEventListener('input', () => {
      this.localQuery = localInput.value;
      this.currentPage = 1;
      this.scheduleWriteHash(this.localQuery);
      this.scheduleRefresh();
    });
    localInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.localQuery = localInput.value;
        this.currentPage = 1;
        clearTimeout(this.filterDebounceTimer);
        this.scheduleWriteHash(this.localQuery);
        this.refreshView();
        helpPanel?.classList.remove('is-open');
      }
    });
    localClear?.addEventListener('click', () => {
      this.localQuery = '';
      localInput.value = '';
      this.currentPage = 1;
      this.scheduleWriteHash('');
      this.refreshView();
      localInput.focus();
    });

    // Operator help panel: insert template, update localQuery immediately, and highlight for quick edit
    const helpBtn = this.shadow.getElementById('lvpp-help-toggle');
    const helpPanel = this.shadow.getElementById('lvpp-help-panel');
    helpBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      helpPanel?.classList.toggle('is-open');
    });
    helpPanel?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-insert-op]');
      if (!btn || !localInput) return;
      const op = btn.getAttribute('data-insert-op');
      const cur = localInput.value.trim();
      const startPos = cur ? cur.length + 1 : 0;
      localInput.value = cur ? `${cur} ${op}` : op;
      this.localQuery = localInput.value;
      this.currentPage = 1;
      this.scheduleWriteHash(this.localQuery);
      this.scheduleRefresh();
      localInput.focus();
      try {
        localInput.setSelectionRange(startPos, localInput.value.length);
      } catch {
        // ignore
      }
      helpPanel.classList.remove('is-open');
    });

    // Mobile filter drawer helpers
    const sidebar = this.shadow.getElementById('lvpp-sidebar');
    const drawerBg = this.shadow.getElementById('lvpp-drawer-backdrop');
    const toggleDrawer = (open) => {
      sidebar?.classList.toggle('is-drawer-open', open);
      drawerBg?.classList.toggle('is-open', open);
    };
    this.shadow.getElementById('lvpp-mobile-filter-btn')?.addEventListener('click', () => toggleDrawer(true));
    this.shadow.getElementById('lvpp-drawer-close-btn')?.addEventListener('click', () => toggleDrawer(false));
    drawerBg?.addEventListener('click', () => toggleDrawer(false));

    // Price inputs & reset
    const pMin = this.shadow.getElementById('lvpp-price-min');
    const pMax = this.shadow.getElementById('lvpp-price-max');
    const onPriceChange = () => {
      const minRaw = pMin.value.trim();
      const maxRaw = pMax.value.trim();
      const minV = minRaw === '' ? null : Number(minRaw);
      const maxV = maxRaw === '' ? null : Number(maxRaw);
      this.priceMin = minV != null && Number.isFinite(minV) && minV >= 0 ? minV : null;
      this.priceMax = maxV != null && Number.isFinite(maxV) && maxV >= 0 ? maxV : null;
      this.currentPage = 1;
      this.scheduleRefresh();
    };
    pMin?.addEventListener('input', onPriceChange);
    pMin?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        toggleDrawer(false);
        if (this.priceMin != null && this.priceMin >= 1) {
          this.jumpToServerMinPrice(this.priceMin);
        } else if (this.priceMin == null && this.serverMinPrice != null) {
          this.jumpToServerMinPrice(0);
        }
      }
    });
    pMax?.addEventListener('input', onPriceChange);
    pMax?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        toggleDrawer(false);
        this.refreshView();
      }
    });
    this.shadow.getElementById('lvpp-price-reset')?.addEventListener('click', () => {
      this.priceMin = null;
      this.priceMax = null;
      if (pMin) pMin.value = '';
      if (pMax) pMax.value = '';
      this.currentPage = 1;
      if (this.serverMinPrice != null) {
        this.jumpToServerMinPrice(0);
      } else {
        this.refreshView();
      }
    });

    // Histogram bar clicks + accessory-killer cut pill
    this.shadow.getElementById('lvpp-hist-mount')?.addEventListener('click', (e) => {
      const cut = e.target.closest('[data-action="apply-suggested-min"]');
      if (cut) {
        const val = Number(cut.getAttribute('data-val'));
        if (Number.isFinite(val)) {
          const prevMin = this.priceMin;
          this.priceMin = val;
          if (this.priceMax != null && this.priceMax < val) {
            this.priceMax = null;
            if (pMax) pMax.value = '';
          }
          if (pMin) pMin.value = String(val);
          this.currentPage = 1;
          this.refreshView();
          this.showToast(`Скрыты товары дешевле ${val}\u00a0€`, {
            label: 'Отменить',
            onClick: () => {
              this.priceMin = prevMin;
              if (pMin) pMin.value = prevMin != null ? String(prevMin) : '';
              this.refreshView();
            },
          });
        }
        return;
      }
      const bar = e.target.closest('[data-hist-from]');
      if (bar) {
        const fromVal = Number(bar.getAttribute('data-hist-from'));
        if (Number.isFinite(fromVal)) {
          const prevMin = this.priceMin;
          this.priceMin = fromVal;
          if (this.priceMax != null && this.priceMax < fromVal) {
            this.priceMax = null;
            if (pMax) pMax.value = '';
          }
          if (pMin) pMin.value = String(fromVal);
          this.currentPage = 1;
          this.refreshView();
          this.showToast(`Цена от ${fmtPrice(fromVal)}`, {
            label: 'Отменить',
            onClick: () => {
              this.priceMin = prevMin;
              if (pMin) pMin.value = prevMin != null ? String(prevMin) : '';
              this.refreshView();
            },
          });
        }
      }
    });

    // Rating filter
    this.shadow.getElementById('lvpp-rating-seg')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-min-rating]');
      if (!btn) return;
      this.settings.minRating = Number(btn.getAttribute('data-min-rating')) || 0;
      await this.persistSettings();
      this.syncShellControls();
      this.currentPage = 1;
      this.refreshView();
    });

    // Shop search input & reset
    const shopSearchEl = this.shadow.getElementById('lvpp-shop-search');
    shopSearchEl?.addEventListener('input', () => {
      this.shopSearch = shopSearchEl.value.trim().toLowerCase();
      this.renderShopList();
    });
    this.shadow.getElementById('lvpp-shops-reset')?.addEventListener('click', () => {
      this.sessionHiddenShops = [];
      this.sessionOnlyShops = [];
      this.currentPage = 1;
      this.refreshView();
    });

    // Shop list delegated events
    this.shadow.getElementById('lvpp-shop-list-mount')?.addEventListener('click', async (e) => {
      const onlyBtn = e.target.closest('[data-shop-only]');
      if (onlyBtn) {
        const key = onlyBtn.getAttribute('data-shop-only');
        if (!this.bypassBlacklist && this.settings.blacklistedShops.includes(key)) {
          this.showToast(`Магазин «${key}» в ЧС — сначала уберите его из ЧС`, {
            label: 'Убрать из ЧС',
            onClick: () => this.toggleBlacklistShop(key),
          });
          return;
        }
        const wasOn = this.sessionOnlyShops.includes(key);
        if (wasOn) {
          this.sessionOnlyShops = this.sessionOnlyShops.filter((s) => s !== key);
        } else {
          this.sessionOnlyShops = [...this.sessionOnlyShops, key];
        }
        this.currentPage = 1;
        this.refreshView();
        if (!wasOn) {
          this.showToast(`Показаны только товары из «${key}»`, {
            label: 'Сбросить',
            onClick: () => {
              this.sessionOnlyShops = this.sessionOnlyShops.filter((s) => s !== key);
              this.refreshView();
            },
          });
        }
        return;
      }

      const hideBtn = e.target.closest('[data-shop-hide]');
      if (hideBtn) {
        const key = hideBtn.getAttribute('data-shop-hide');
        if (this.sessionHiddenShops.includes(key)) {
          this.sessionHiddenShops = this.sessionHiddenShops.filter((s) => s !== key);
        } else {
          this.sessionHiddenShops = [...this.sessionHiddenShops, key];
        }
        this.currentPage = 1;
        this.refreshView();
        return;
      }

      const banBtn = e.target.closest('[data-shop-ban]');
      if (banBtn) {
        const key = banBtn.getAttribute('data-shop-ban');
        await this.toggleBlacklistShop(key);
      }
    });

    // Toolbar controls: perPage, sort, viewMode
    this.shadow.getElementById('lvpp-perpage-select')?.addEventListener('change', async (e) => {
      this.settings.perPage = Number(e.target.value);
      this.currentPage = 1;
      await this.persistSettings();
      this.refreshView();
    });

    this.shadow.getElementById('lvpp-sort-select')?.addEventListener('change', async (e) => {
      this.settings.sortBy = e.target.value;
      this.currentPage = 1;
      await this.persistSettings();
      this.refreshView();
    });

    this.shadow.getElementById('lvpp-view-seg')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-view]');
      if (!btn) return;
      this.settings.viewMode = btn.getAttribute('data-view');
      await this.persistSettings();
      this.syncShellControls();
      this.renderResultsList();
    });

    // Delegated results actions
    this.shadow.getElementById('lvpp-results-mount')?.addEventListener('click', async (e) => {
      const banBtn = e.target.closest('[data-ban-shop]');
      if (banBtn) {
        e.preventDefault();
        e.stopPropagation();
        await this.toggleBlacklistShop(banBtn.getAttribute('data-ban-shop'));
        return;
      }

      const pinBtn = e.target.closest('[data-pin-id]');
      if (pinBtn) {
        e.preventDefault();
        e.stopPropagation();
        await this.togglePinItem(pinBtn.getAttribute('data-pin-id'), pinBtn);
        return;
      }

      const skuBtn = e.target.closest('[data-sku-search]');
      if (skuBtn) {
        e.preventDefault();
        e.stopPropagation();
        const sku = skuBtn.getAttribute('data-sku-search');
        // Open exact SKU search in a new tab so current loaded multi-page results aren't lost!
        window.open(this.adapter.buildSearchUrl(sku), '_blank', 'noopener,noreferrer');
        return;
      }

      const expBtn = e.target.closest('[data-expand-extras]');
      if (expBtn) {
        e.preventDefault();
        const key = expBtn.getAttribute('data-expand-extras');
        if (this.expandedShopExtras.has(key)) this.expandedShopExtras.delete(key);
        else this.expandedShopExtras.add(key);
        this.renderResultsList();
        return;
      }

      const bypassBl = e.target.closest('[data-action="bypass-blacklist"]');
      if (bypassBl) {
        this.bypassBlacklist = true;
        this.currentPage = 1;
        this.refreshView();
        this.showToast('Временно показаны товары из ЧС (только для этого поиска)');
        return;
      }

      const disableAcc = e.target.closest('[data-action="disable-hide-accessories"]');
      if (disableAcc) {
        this.settings.hideAccessories = false;
        this.currentPage = 1;
        await this.persistSettings();
        this.refreshView();
        this.showToast('Фильтр «Без аксессуаров» выключен');
        return;
      }

      const clearLocal = e.target.closest('[data-action="clear-local-query"]');
      if (clearLocal) {
        const prevLocal = this.localQuery;
        this.localQuery = '';
        if (localInput) localInput.value = '';
        this.currentPage = 1;
        this.scheduleWriteHash('');
        this.refreshView();
        this.showToast('Текстовый фильтр очищен', {
          label: 'Отменить',
          onClick: () => {
            this.localQuery = prevLocal;
            if (localInput) localInput.value = prevLocal;
            this.scheduleWriteHash(prevLocal);
            this.refreshView();
          },
        });
        return;
      }

      const resetAll = e.target.closest('[data-action="reset-all-filters"]');
      if (resetAll) {
        const snapshot = {
          localQuery: this.localQuery,
          priceMin: this.priceMin,
          priceMax: this.priceMax,
          serverMinPrice: this.serverMinPrice,
          sessionHiddenShops: [...this.sessionHiddenShops],
          sessionOnlyShops: [...this.sessionOnlyShops],
          bypassBlacklist: this.bypassBlacklist,
          hideAccessories: this.settings.hideAccessories,
          hideUsed: this.settings.hideUsed,
          onlyTrustedShops: this.settings.onlyTrustedShops,
          onlyInStock: this.settings.onlyInStock,
          minRating: this.settings.minRating,
          maxPerShop: this.settings.maxPerShop,
        };

        this.localQuery = '';
        if (localInput) localInput.value = '';
        this.scheduleWriteHash('');
        this.priceMin = null;
        this.priceMax = null;
        if (pMin) pMin.value = '';
        if (pMax) pMax.value = '';
        this.sessionHiddenShops = [];
        this.sessionOnlyShops = [];
        this.bypassBlacklist = false;
        this.settings.hideAccessories = false;
        this.settings.hideUsed = false;
        this.settings.onlyTrustedShops = false;
        this.settings.onlyInStock = false;
        this.settings.minRating = 0;
        this.settings.maxPerShop = 0;
        this.currentPage = 1;
        await this.persistSettings();
        this.syncShellControls();
        if (this.serverMinPrice != null) {
          await this.jumpToServerMinPrice(0);
        } else {
          this.refreshView();
        }
        this.showToast('Фильтры сброшены', {
          label: 'Отменить',
          onClick: async () => {
            this.localQuery = snapshot.localQuery;
            if (localInput) localInput.value = snapshot.localQuery;
            this.scheduleWriteHash(snapshot.localQuery);
            this.priceMin = snapshot.priceMin;
            this.priceMax = snapshot.priceMax;
            if (pMin) pMin.value = snapshot.priceMin != null ? String(snapshot.priceMin) : '';
            if (pMax) pMax.value = snapshot.priceMax != null ? String(snapshot.priceMax) : '';
            this.sessionHiddenShops = [...snapshot.sessionHiddenShops];
            this.sessionOnlyShops = [...snapshot.sessionOnlyShops];
            this.bypassBlacklist = snapshot.bypassBlacklist;
            this.settings.hideAccessories = snapshot.hideAccessories;
            this.settings.hideUsed = snapshot.hideUsed;
            this.settings.onlyTrustedShops = snapshot.onlyTrustedShops;
            this.settings.onlyInStock = snapshot.onlyInStock;
            this.settings.minRating = snapshot.minRating;
            this.settings.maxPerShop = snapshot.maxPerShop;
            this.currentPage = 1;
            await this.persistSettings();
            this.syncShellControls();
            if (snapshot.serverMinPrice !== this.serverMinPrice) {
              await this.jumpToServerMinPrice(snapshot.serverMinPrice ?? 0);
            } else {
              this.refreshView();
            }
          },
        });
      }
    });

    // Quick chips delegated events
    this.shadow.getElementById('lvpp-chips-mount')?.addEventListener('click', async (e) => {
      if (e.target.closest('#lvpp-variants-btn')) {
        await this.fetchSmartVariants();
        return;
      }
      const chip = e.target.closest('[data-toggle-setting]');
      if (!chip) return;
      const key = chip.getAttribute('data-toggle-setting');
      this.settings[key] = !this.settings[key];
      this.currentPage = 1;
      await this.persistSettings();
      this.refreshView();
    });
    this.shadow.getElementById('lvpp-chips-mount')?.addEventListener('change', async (e) => {
      if (e.target.id === 'lvpp-maxpershop-select') {
        this.settings.maxPerShop = Number(e.target.value) || 0;
        this.expandedShopExtras.clear();
        this.currentPage = 1;
        await this.persistSettings();
        this.refreshView();
      }
    });
  }

  bindModalEvents() {
    this.shadow.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const which = btn.getAttribute('data-close-modal');
        this.shadow.getElementById(`lvpp-${which}-backdrop`)?.classList.remove('is-open');
      });
    });

    ['settings', 'compare'].forEach((which) => {
      const bg = this.shadow.getElementById(`lvpp-${which}-backdrop`);
      bg?.addEventListener('click', (e) => {
        if (e.target === bg) bg.classList.remove('is-open');
      });
    });

    const cfBg = this.shadow.getElementById('lvpp-cf-backdrop');
    cfBg?.addEventListener('click', (e) => {
      if (e.target === cfBg) this.closeChallengeModal();
    });
    this.shadow.getElementById('lvpp-cf-close-btn')?.addEventListener('click', () => {
      this.closeChallengeModal();
    });

    this.shadow.getElementById('lvpp-clear-pinned')?.addEventListener('click', async () => {
      if (this.settings.pinnedItems.length === 0) return;
      const backup = this.settings.pinnedItems.map((it) => ({ ...it }));
      this.settings.pinnedItems = [];
      this.updateBadges();
      this.openCompareModal();
      if (this.pageType === 'results') this.renderResultsList();
      await this.persistSettings();
      this.showToast(`Удалено отложенных: ${backup.length}`, {
        label: 'Отменить',
        onClick: async () => {
          this.settings.pinnedItems = backup.map((it) => ({ ...it }));
          this.updateBadges();
          if (this.shadow.getElementById('lvpp-compare-backdrop')?.classList.contains('is-open')) {
            this.openCompareModal();
          }
          if (this.pageType === 'results') this.renderResultsList();
          await this.persistSettings();
          this.updateBadges();
        },
      });
    });
  }

  // ==================== MULTI-PAGE, SERVER JUMP & VARIANT LOADING ====================

  async startAutoPreload() {
    const count = Math.max(1, this.settings.autoLoadPages || 1);
    const pages = [];
    // Preload forward starting from initialPageNum (if user landed on ?offset=38 / &page=2, don't unexpectedly re-fetch page 1 when autoLoadPages===1)
    const endPage = Math.min(this.totalUpstreamPages, this.initialPageNum + count - 1);
    for (let p = this.initialPageNum; p <= endPage; p++) {
      if (!this.loader.loadedPages.has(p)) pages.push(p);
    }

    if (pages.length > 0) {
      const res = await this.loadUpstreamPages(pages);
      if (res?.aborted || res?.stoppedByError || !this.overlayActive) return;
    } else {
      this.renderLoaderControls();
    }

    await this.maybeAutoRescueEmpty();
  }

  async maybeAutoRescueEmpty() {
    if (this.autoRescued || !this.overlayActive || this.pageType !== 'results' || !this.lastPipeline) return;
    const st = this.lastPipeline.stats;
    if (st.totalVisible > 0) return;
    this.autoRescued = true;

    const queryMin = extractMinPriceFromQuery(this.localQuery);
    const desiredMin = Math.floor(Math.max(this.priceMin || 0, queryMin || 0));

    if (desiredMin >= 1 && (st.loadedMaxPrice == null || desiredMin > st.loadedMaxPrice) && desiredMin !== this.serverMinPrice) {
      this.showToast(`На первых страницах цены ниже ${desiredMin}\u00a0€ — загружаем с сервера от ${desiredMin}\u00a0€...`);
      await this.jumpToServerMinPrice(desiredMin);
      return;
    }

    if (
      this.siteLowPrice != null &&
      this.siteLowPrice >= 40 &&
      (st.loadedMaxPrice == null || st.loadedMaxPrice < this.siteLowPrice * 0.85) &&
      (this.serverMinPrice == null || this.serverMinPrice < Math.floor(this.siteLowPrice))
    ) {
      const jump = Math.floor(this.siteLowPrice);
      this.showToast(`Первые страницы забиты мелочью (< ${jump}\u00a0€) — подгружаем с сервера от ${jump}\u00a0€...`);
      await this.jumpToServerMinPrice(jump);
      return;
    }

    // Only auto-dig if user isn't blocked solely by minRating/blacklist/local query filter
    if (st.blacklistedCount === 0 && st.ratingFilteredCount === 0 && st.localQueryFilteredCount === 0) {
      await this.digUntilFound(4, 10);
    }
  }

  /**
   * Atomic server-side min-price jump (?p1=X / ?cn=X):
   * Fetches page 1 FIRST before mutating URL, history, or rawItems so failures leave state intact!
   */
  async jumpToServerMinPrice(minPrice, { pushHistory = true, userInitiated = pushHistory } = {}) {
    if (!this.adapter.buildServerMinPriceUrl) return;
    this.pendingResumeJob = null;
    if (userInitiated) this.autoProbedOnReturn = false;

    const cleanMin = minPrice != null && Number(minPrice) >= 1 ? Math.floor(Number(minPrice)) : null;
    const newUrl = this.adapter.buildServerMinPriceUrl(cleanMin, this.urlObj);

    const bar = this.shadow.getElementById('lvpp-progress-bar');
    const fill = this.shadow.getElementById('lvpp-progress-fill');
    bar?.classList.add('is-active');
    if (fill) fill.style.width = '25%';
    this.fetchWarning = null;
    this.renderFetchWarning();

    const step1 = await this.loader.fetchSingleUrl(
      newUrl,
      () => {
        this.loadStatus = cleanMin ? `Загрузка с сервера от ${cleanMin}\u00a0€...` : 'Загрузка с сервера...';
        this.renderLoaderControls();
      },
      (err) => {
        if (err && !err.isPageCap) {
          this.pendingResumeJob = { kind: 'jump', minPrice: cleanMin ?? 0, failedUrl: err.url || newUrl };
        }
        this.handleFetchError(err, { userInitiated });
      }
    );

    if (step1.aborted || step1.stoppedByError || !step1.parsed || !this.overlayActive) {
      if (!this.loader.isLoading) {
        bar?.classList.remove('is-active');
        this.loadStatus = '';
        this.renderLoaderControls();
      }
      return;
    }

    // Commit atomically ONLY after page 1 succeeded!
    this.urlObj = new URL(step1.finalUrl || newUrl);
    this.initialPageNum = 1;
    this.serverMinPrice = cleanMin;
    this.priceMin = cleanMin;
    const pMinEl = this.shadow.getElementById('lvpp-price-min');
    if (pMinEl) pMinEl.value = cleanMin != null ? String(cleanMin) : '';
    this.currentPage = 1;
    this.serverPageCapReached = false;
    this.variantsFetched = [];
    this.loader.loadedVariants.clear();

    try {
      const hash = encodeHashFilter(this.localQuery);
      const targetHref = hash ? `${newUrl}#${hash}` : newUrl;
      if (pushHistory) window.history.pushState({ lvppServerMin: cleanMin }, '', targetHref);
      else window.history.replaceState({ lvppServerMin: cleanMin }, '', targetHref);
    } catch {
      // ignore
    }

    this.loader.setBaseUrl(this.urlObj.href);
    this.loader.markPageLoaded(1);
    this.replaceRawItems(step1.parsed.items || []);
    this.totalUpstreamPages = Math.max(1, step1.parsed.totalPages || 1);
    if (step1.parsed.totalItems != null) this.totalUpstreamItems = step1.parsed.totalItems;
    if (step1.parsed.siteLowPrice != null) this.siteLowPrice = step1.parsed.siteLowPrice;
    if (step1.parsed.siteHighPrice != null) this.siteHighPrice = step1.parsed.siteHighPrice;
    this.refreshView();

    // Respect autoLoadPages === 1; otherwise fetch up to 2 extra pages at the new server floor
    const desiredTotal = Math.min(this.totalUpstreamPages, Math.max(1, Math.min(3, this.settings.autoLoadPages || 1)));
    const morePages = [];
    for (let p = 2; p <= desiredTotal; p++) morePages.push(p);

    if (morePages.length > 0 && this.rawItems.length > 0) {
      await this.loadUpstreamPages(morePages, { loadAll: false, userInitiated: false });
    } else if (!this.loader.isLoading) {
      bar?.classList.remove('is-active');
      this.loadStatus = '';
      this.renderLoaderControls();
    }
  }

  /**
   * Auto-dig forward with polite 320ms delay, stopping immediately on abort, error, or targetVisible reached.
   */
  async digUntilFound(maxExtraPages = 6, targetVisible = 15, { userInitiated = false } = {}) {
    this.pendingResumeJob = null;
    if (userInitiated) this.autoProbedOnReturn = false;

    const remaining = [];
    for (let p = 1; p <= this.totalUpstreamPages; p++) {
      if (!this.loader.loadedPages.has(p)) remaining.push(p);
    }
    const batch = remaining.slice(0, maxExtraPages);
    if (batch.length === 0) return;

    const bar = this.shadow.getElementById('lvpp-progress-bar');
    const fill = this.shadow.getElementById('lvpp-progress-fill');
    bar?.classList.add('is-active');
    this.fetchWarning = null;
    this.renderFetchWarning();

    let stoppedErr = null;
    const res = await this.loader.loadPages(
      batch,
      (parsed, pageNum) => {
        if (parsed.items?.length) this.appendRawItems(parsed.items);
        if (!this.serverPageCapReached && parsed.totalPages > this.totalUpstreamPages) {
          this.totalUpstreamPages = parsed.totalPages;
        }
        this.refreshView();
        if ((this.lastPipeline?.stats?.totalVisible || 0) >= targetVisible) {
          this.showToast(`Найдено товаров: ${this.lastPipeline.stats.totalVisible} (стр. ${pageNum})`);
          return true; // signal early stop
        }
        return false;
      },
      (prog) => {
        this.loadStatus = `Поиск далее: стр. ${prog.pageNum} (${prog.current}/${prog.total})...`;
        if (fill) fill.style.width = `${Math.round((prog.current / Math.max(1, prog.total)) * 100)}%`;
        this.renderLoaderControls();
      },
      (err) => {
        stoppedErr = err;
      }
    );

    if (stoppedErr) {
      if (!stoppedErr.isPageCap) {
        this.pendingResumeJob = {
          kind: 'pages',
          pages: res.remainingPages?.length ? res.remainingPages : batch,
          loadAll: false,
          failedUrl: stoppedErr.url,
          pageNum: stoppedErr.pageNum,
        };
      }
      this.handleFetchError(stoppedErr, { userInitiated });
    }

    if (!this.loader.isLoading) {
      bar?.classList.remove('is-active');
      this.loadStatus = '';
      this.renderLoaderControls();
    }
  }

  computePriceJumpSuggestions() {
    const st = this.lastPipeline?.stats;
    const floor = Math.max(st?.loadedMaxPrice || 0, this.serverMinPrice || 0);
    const jumps = [];

    const roundNice = (v) => {
      if (v <= 50) return Math.ceil(v / 10) * 10;
      if (v <= 300) return Math.ceil(v / 25) * 25;
      if (v <= 1000) return Math.ceil(v / 50) * 50;
      return Math.ceil(v / 100) * 100;
    };

    if (this.siteLowPrice != null && this.siteHighPrice != null && this.siteHighPrice > floor) {
      const candidates = [
        Math.floor(this.siteLowPrice),
        roundNice(this.siteLowPrice + (this.siteHighPrice - this.siteLowPrice) * 0.22),
        roundNice(this.siteLowPrice + (this.siteHighPrice - this.siteLowPrice) * 0.45),
      ];
      for (const c of candidates) {
        if (c > floor + 5 && c < this.siteHighPrice && !jumps.includes(c)) jumps.push(c);
      }
    } else if (floor > 0 && floor < 200) {
      for (const c of [roundNice(Math.max(50, floor * 2)), roundNice(Math.max(150, floor * 5)), roundNice(Math.max(400, floor * 12))]) {
        if (c > floor + 5 && !jumps.includes(c)) jumps.push(c);
      }
    }
    return jumps.slice(0, 3);
  }

  handleFetchError(err, { userInitiated = false } = {}) {
    if (!err) return;
    this.fetchWarning = err;
    if (err.isPageCap && err.pageNum) {
      this.serverPageCapReached = true;
      this.totalUpstreamPages = Math.min(this.totalUpstreamPages, Math.max(1, err.pageNum - 1));
      this.pendingResumeJob = null;
    }
    this.renderFetchWarning();
    this.renderLoaderControls();

    const isTrueChallenge = Boolean(err.isChallenge && !err.isRateLimit);
    if (isTrueChallenge && err.url) {
      if (userInitiated && !err.frameBlocked) {
        this.openChallengeModal(err);
      } else {
        const whereText = err.pageNum ? `на стр. ${err.pageNum}` : 'при загрузке';
        this.showToast(
          `Сайт запросил проверку безопасности ${whereText}`,
          {
            label: err.frameBlocked ? 'Пройти в этой вкладке' : 'Пройти здесь',
            onClick: () => this.openChallengeModal(err),
          },
          10000
        );
      }
    }
  }

  saveCfResumeSnapshot(job) {
    if (!job) return;
    const basePayload = {
      ts: Date.now(),
      site: this.adapter.id,
      baseUrl: this.urlObj.href,
      baseQuery: this.baseQuery,
      initialPageNum: this.initialPageNum,
      totalUpstreamPages: this.totalUpstreamPages,
      totalUpstreamItems: this.totalUpstreamItems,
      siteLowPrice: this.siteLowPrice,
      siteHighPrice: this.siteHighPrice,
      serverMinPrice: this.serverMinPrice,
      loadedPages: [...this.loader.loadedPages],
      loadedVariants: [...this.loader.loadedVariants],
      variantsFetched: [...this.variantsFetched],
      localQuery: this.localQuery,
      priceMin: this.priceMin,
      priceMax: this.priceMax,
      sessionHiddenShops: this.sessionHiddenShops,
      sessionOnlyShops: this.sessionOnlyShops,
      job,
    };
    try {
      const withItems = { ...basePayload, items: this.rawItems.map(compactItemForSnapshot) };
      window.sessionStorage.setItem(CF_RESUME_KEY, JSON.stringify(withItems));
    } catch {
      // Fallback if 5MB sessionStorage quota exceeded: still preserve job & filters so auto-resume works!
      try {
        window.sessionStorage.setItem(
          CF_RESUME_KEY,
          JSON.stringify({ ...basePayload, loadedPages: [], items: [] })
        );
      } catch {
        // ignore private-mode sessionStorage errors
      }
    }
  }

  navigateSameTabForChallenge(failedUrl, job = null) {
    const target = failedUrl || this.fetchWarning?.url;
    if (!target) return;
    const effectiveJob = job || this.pendingResumeJob || {
      kind: 'pages',
      pages: this.fetchWarning?.pageNum ? [this.fetchWarning.pageNum] : [],
      loadAll: false,
      failedUrl: target,
      pageNum: this.fetchWarning?.pageNum || null,
    };
    this.closeChallengeModal();
    this.saveCfResumeSnapshot(effectiveJob);
    let navUrl = target;
    if (effectiveJob.kind === 'jump') {
      const hash = encodeHashFilter(this.localQuery);
      if (hash && !navUrl.includes('#')) {
        navUrl = `${navUrl}#${hash}`;
      }
    }
    window.location.href = navUrl;
  }

  closeChallengeModal() {
    this.cfModalActive = false;
    if (this.cfPollTimer) {
      clearInterval(this.cfPollTimer);
      this.cfPollTimer = null;
    }
    if (this.cfFrameTimer) {
      clearTimeout(this.cfFrameTimer);
      this.cfFrameTimer = null;
    }
    const backdrop = this.shadow?.getElementById('lvpp-cf-backdrop');
    backdrop?.classList.remove('is-open');
    const body = this.shadow?.getElementById('lvpp-cf-body');
    if (body) mountChildren(body);
  }

  openChallengeModal(err) {
    const targetUrl = err?.url || this.fetchWarning?.url;
    if (!targetUrl) return;

    // If the site explicitly forbids framing (X-Frame-Options: DENY / frame-ancestors 'none'),
    // go straight to same-tab challenge with automatic progress snapshot & auto-resume!
    if (err?.frameBlocked) {
      this.navigateSameTabForChallenge(targetUrl, this.pendingResumeJob);
      return;
    }

    const backdrop = this.shadow.getElementById('lvpp-cf-backdrop');
    const body = this.shadow.getElementById('lvpp-cf-body');
    if (!backdrop || !body) {
      this.navigateSameTabForChallenge(targetUrl, this.pendingResumeJob);
      return;
    }

    this.closeChallengeModal();
    this.cfModalActive = true;

    const frameBlockedHint = h(
      'div',
      { className: 'lvpp-junk-banner is-danger', style: { display: 'none' } },
      h(
        'div',
        { className: 'lvpp-junk-banner-text' },
        h('b', null, 'Проверка не загрузилась во встроенном окне'),
        ' — нажмите кнопку справа, чтобы пройти её в этой вкладке (все загруженные товары сохранятся и загрузка продолжится автоматически).'
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'lvpp-btn lvpp-btn-sm lvpp-btn-primary',
          onClick: () => this.navigateSameTabForChallenge(targetUrl, this.pendingResumeJob),
        },
        'Пройти в этой вкладке →'
      )
    );

    const iframe = h('iframe', {
      className: 'lvpp-cf-iframe',
      id: 'lvpp-cf-iframe',
      src: targetUrl,
      title: 'Проверка безопасности сайта',
    });

    const checkIframeCleared = () => {
      if (!this.cfModalActive) return;
      let doc = null;
      let href = '';
      try {
        doc = iframe.contentDocument;
        href = iframe.contentWindow?.location?.href || '';
      } catch {
        frameBlockedHint.style.display = 'flex';
        return;
      }
      if (!doc || !href || href === 'about:blank') return;
      if (!/^https?:\/\//i.test(href)) {
        frameBlockedHint.style.display = 'flex';
        return;
      }
      if (isChallengeDocument(doc)) {
        // Challenge is visibly displayed to the user — wait patiently until user completes it.
        return;
      }
      if (doc.readyState !== 'complete') {
        // Wait for full document parse before extracting results and closing the modal
        return;
      }
      const hasRealSite = Boolean(
        doc.querySelector(
          'main > article, main > .search-stats, form#search_form, form#headsearchform, .main_container .precebloks, .main_container'
        )
      );
      if (!hasRealSite) return;

      // User completed the challenge! Extract items from this already-loaded document, close modal, and auto-resume!
      let parsed = null;
      try {
        parsed = this.adapter.parseDocument(doc, href);
      } catch {
        parsed = null;
      }
      const activeJob = this.pendingResumeJob;
      const failedPageNum = err?.pageNum || this.fetchWarning?.pageNum || null;
      this.autoProbedOnReturn = false;
      this.closeChallengeModal();
      this.fetchWarning = null;
      this.renderFetchWarning();

      if (activeJob?.kind === 'jump') {
        // Commit server price jump atomically using already-loaded iframe document (no duplicate fetch / no mixed rawItems!)
        const cleanMin =
          activeJob.minPrice != null && Number(activeJob.minPrice) >= 1
            ? Math.floor(Number(activeJob.minPrice))
            : null;
        this.pendingResumeJob = null;
        try {
          this.urlObj = new URL(href);
        } catch {
          // keep current urlObj
        }
        this.initialPageNum = 1;
        this.serverMinPrice = cleanMin;
        this.priceMin = cleanMin;
        const pMinEl = this.shadow.getElementById('lvpp-price-min');
        if (pMinEl) pMinEl.value = cleanMin != null ? String(cleanMin) : '';
        this.currentPage = 1;
        this.serverPageCapReached = false;
        this.variantsFetched = [];
        this.loader.loadedVariants.clear();

        try {
          const hash = encodeHashFilter(this.localQuery);
          const cleanBase = this.urlObj.href.split('#')[0];
          const targetHref = hash ? `${cleanBase}#${hash}` : cleanBase;
          window.history.pushState({ lvppServerMin: cleanMin }, '', targetHref);
        } catch {
          // ignore
        }

        this.loader.setBaseUrl(this.urlObj.href);
        this.loader.markPageLoaded(1);
        this.replaceRawItems(parsed?.items || []);
        this.totalUpstreamPages = Math.max(1, parsed?.totalPages || 1);
        if (parsed?.totalItems != null) this.totalUpstreamItems = parsed.totalItems;
        if (parsed?.siteLowPrice != null) this.siteLowPrice = parsed.siteLowPrice;
        if (parsed?.siteHighPrice != null) this.siteHighPrice = parsed.siteHighPrice;
        this.refreshView();
        this.showToast('Проверка пройдена — выдача обновлена');

        const desiredTotal = Math.min(this.totalUpstreamPages, Math.max(1, Math.min(3, this.settings.autoLoadPages || 1)));
        const more = [];
        for (let p = 2; p <= desiredTotal; p++) {
          if (!this.loader.loadedPages.has(p)) more.push(p);
        }
        if (more.length > 0 && this.rawItems.length > 0) {
          this.loadUpstreamPages(more, { loadAll: false, userInitiated: false });
        }
        return;
      }

      if (activeJob?.kind === 'variants') {
        if (parsed?.items?.length) {
          this.appendRawItems(parsed.items);
        }
        try {
          const variantQ = this.adapter.getCurrentQuery(doc, new URL(href));
          if (variantQ && variantQ.toLowerCase() !== this.baseQuery.trim().toLowerCase()) {
            this.loader.loadedVariants.add(variantQ.toLowerCase());
            if (!this.variantsFetched.includes(variantQ)) {
              this.variantsFetched.push(variantQ);
            }
          }
        } catch {
          // ignore
        }
        this.refreshView();
        this.showToast('Проверка пройдена — продолжаем загрузку вариантов...');
        this.resumePendingJob({ userInitiated: false });
        return;
      }

      if (parsed?.items?.length) {
        const organicCount = parsed.items.filter((i) => !i.isSponsored).length;
        if (failedPageNum && (failedPageNum === 1 || organicCount > 0)) {
          this.loader.markPageLoaded(failedPageNum);
        }
        this.appendRawItems(parsed.items);
        if (!this.serverPageCapReached && parsed.totalPages > this.totalUpstreamPages) {
          this.totalUpstreamPages = parsed.totalPages;
        }
        if (parsed.totalItems > this.totalUpstreamItems) {
          this.totalUpstreamItems = parsed.totalItems;
        }
        this.refreshView();
      }

      this.showToast('Проверка пройдена — продолжаем загрузку...');
      this.resumePendingJob({ userInitiated: false });
    };

    iframe.addEventListener('load', checkIframeCleared);
    this.cfPollTimer = setInterval(checkIframeCleared, 1200);
    // Reveal fallback hint if Cloudflare Turnstile gets stuck inside iframe
    this.cfFrameTimer = setTimeout(() => {
      if (this.cfModalActive) {
        frameBlockedHint.style.display = 'flex';
      }
    }, 8000);

    mountChildren(
      body,
      h(
        'div',
        { className: 'lvpp-small lvpp-muted' },
        'Пройдите проверку безопасности ниже — как только сайт пропустит, окно закроется само и загрузка продолжится с того же места.'
      ),
      frameBlockedHint,
      h('div', { className: 'lvpp-cf-iframe-wrap' }, iframe),
      h(
        'div',
        { className: 'lvpp-cf-footer' },
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-btn lvpp-btn-sm',
            title: 'Если проверка не загружается во фрейме — открыть в этой же вкладке с сохранением всех загруженных товаров',
            onClick: () => this.navigateSameTabForChallenge(targetUrl, this.pendingResumeJob),
          },
          'Не грузится? Пройти в этой вкладке →'
        ),
        h(
          'div',
          { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm lvpp-btn-primary',
              onClick: () => {
                this.closeChallengeModal();
                this.resumePendingJob({ userInitiated: true });
              },
            },
            'Проверка пройдена — продолжить'
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              onClick: () => this.closeChallengeModal(),
            },
            'Отмена'
          )
        )
      )
    );

    backdrop.classList.add('is-open');
  }

  async resumePendingJob({ userInitiated = true } = {}) {
    if (userInitiated) this.autoProbedOnReturn = false;
    const job = this.pendingResumeJob;
    const warnPage = this.fetchWarning?.pageNum || null;
    this.fetchWarning = null;
    this.renderFetchWarning();

    if (job) {
      this.pendingResumeJob = null;
      await this.executeResumeJob(job, { userInitiated });
      return;
    }
    if (warnPage) {
      await this.loadUpstreamPages([warnPage], { loadAll: false, userInitiated });
    }
  }

  async executeResumeJob(job, { userInitiated = false } = {}) {
    if (!job) return;
    if (job.kind === 'jump') {
      const targetMin = job.minPrice != null && Number(job.minPrice) >= 1 ? Math.floor(Number(job.minPrice)) : null;
      if (this.serverMinPrice === targetMin && this.loader.loadedPages.has(1)) {
        // Already landed on the jumped URL after same-tab challenge; don't redundantly re-fetch 0-item pages
        if (this.rawItems.length > 0 && this.totalUpstreamPages > 1) {
          const desiredTotal = Math.min(this.totalUpstreamPages, Math.max(1, Math.min(3, this.settings.autoLoadPages || 1)));
          const more = [];
          for (let p = 2; p <= desiredTotal; p++) {
            if (!this.loader.loadedPages.has(p)) more.push(p);
          }
          if (more.length > 0) await this.loadUpstreamPages(more, { loadAll: false, userInitiated });
        }
      } else {
        await this.jumpToServerMinPrice(job.minPrice ?? 0, { pushHistory: false, userInitiated });
      }
      return;
    }
    if (job.kind === 'variants') {
      await this.fetchSmartVariants({ userInitiated });
      return;
    }
    if (job.kind === 'pages') {
      const remaining = job.loadAll
        ? this.getAllUnloadedPages()
        : (job.pages || []).filter((p) => p >= 1 && p <= this.totalUpstreamPages && !this.loader.loadedPages.has(p));
      if (remaining.length > 0) {
        await this.loadUpstreamPages(remaining, { loadAll: Boolean(job.loadAll), userInitiated });
      } else {
        this.renderLoaderControls();
      }
    }
  }

  getAllUnloadedPages() {
    const forward = [];
    for (let p = this.initialPageNum; p <= this.totalUpstreamPages; p++) {
      if (!this.loader.loadedPages.has(p)) forward.push(p);
    }
    const earlier = [];
    for (let p = 1; p < this.initialPageNum; p++) {
      if (!this.loader.loadedPages.has(p)) earlier.push(p);
    }
    return [...forward, ...earlier];
  }

  renderFetchWarning() {
    const mount = this.shadow.getElementById('lvpp-fetch-warning-mount');
    if (!mount) return;
    const w = this.fetchWarning;
    if (!w) {
      mountChildren(mount);
      return;
    }

    const isChallenge = Boolean(w.isChallenge && !w.isRateLimit);
    const whereText = w.pageNum ? `на стр. ${w.pageNum}` : 'при загрузке';
    const title = isChallenge
      ? `Сайт запросил проверку безопасности ${whereText} (${w.message})`
      : w.message;
    const hint = isChallenge
      ? 'Подгрузка поставлена на паузу. Пройдите проверку прямо здесь — загрузка продолжится автоматически.'
      : w.isPageCap
        ? 'Дальше сайт больше не отдаёт товары. Используйте фильтр «От € с сервера», чтобы пропустить дешёвые страницы.'
        : 'Попробуйте повторить чуть позже или откройте страницу напрямую.';

    mountChildren(
      mount,
      h(
        'div',
        { className: `lvpp-junk-banner ${isChallenge ? 'is-danger' : ''}` },
        h('div', { className: 'lvpp-junk-banner-text' }, h('b', null, title), ' — ', hint),
        h(
          'div',
          { className: 'lvpp-junk-banner-actions' },
          isChallenge && w.url
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'lvpp-btn lvpp-btn-sm lvpp-btn-primary',
                  id: 'lvpp-cf-solve-inline',
                  onClick: () => this.openChallengeModal(w),
                },
                w.frameBlocked ? 'Пройти в этой вкладке →' : 'Пройти проверку здесь'
              )
            : null,
          isChallenge && w.url && !w.frameBlocked
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'lvpp-btn lvpp-btn-sm',
                  id: 'lvpp-cf-solve-sametab',
                  title: 'Открыть проверку прямо в этой вкладке (все загруженные товары сохранятся и загрузка продолжится сама)',
                  onClick: () => this.navigateSameTabForChallenge(w.url, this.pendingResumeJob),
                },
                'В этой вкладке'
              )
            : null,
          !isChallenge && w.url && !w.isPageCap
            ? h(
                'a',
                {
                  className: 'lvpp-btn lvpp-btn-sm lvpp-btn-primary',
                  style: { height: '28px' },
                  href: w.url,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                },
                w.pageNum ? `Открыть стр. ${w.pageNum} ↗` : 'Открыть страницу ↗'
              )
            : null,
          !w.isPageCap
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'lvpp-btn lvpp-btn-sm',
                  id: 'lvpp-cf-resume-btn',
                  onClick: () => this.resumePendingJob({ userInitiated: true }),
                },
                isChallenge ? 'Продолжить' : 'Повторить'
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              onClick: () => {
                this.fetchWarning = null;
                this.pendingResumeJob = null;
                this.renderFetchWarning();
              },
            },
            '✕'
          )
        )
      )
    );
  }

  async loadUpstreamPages(pageNumbers, { loadAll = false, userInitiated = false } = {}) {
    this.pendingResumeJob = null;
    if (userInitiated) this.autoProbedOnReturn = false;

    const bar = this.shadow.getElementById('lvpp-progress-bar');
    const fill = this.shadow.getElementById('lvpp-progress-fill');
    bar?.classList.add('is-active');
    this.fetchWarning = null;
    this.renderFetchWarning();

    let queue = [...(pageNumbers || [])];
    let lastRes = { stoppedByError: false, reachedEnd: false, aborted: false, remainingPages: [] };

    while (queue.length > 0 && this.overlayActive) {
      let stoppedErr = null;
      lastRes = await this.loader.loadPages(
        queue,
        (parsed) => {
          if (parsed.items?.length) {
            this.appendRawItems(parsed.items);
          }
          if (!this.serverPageCapReached && parsed.totalPages > this.totalUpstreamPages) {
            this.totalUpstreamPages = parsed.totalPages;
          }
          if (parsed.totalItems > this.totalUpstreamItems) {
            this.totalUpstreamItems = parsed.totalItems;
          }
          this.refreshView();
        },
        (prog) => {
          this.loadStatus = loadAll
            ? `Загрузка стр. ${prog.pageNum}/${this.totalUpstreamPages}...`
            : prog.status || '';
          const totalForPct = loadAll ? this.totalUpstreamPages : prog.total;
          const curForPct = loadAll ? this.getLoadedPagesInRangeCount() : prog.current;
          const pct = totalForPct > 0 ? Math.min(100, Math.round((curForPct / totalForPct) * 100)) : 100;
          if (fill) fill.style.width = `${pct}%`;
          this.renderLoaderControls();
        },
        (err) => {
          stoppedErr = err;
        }
      );

      if (stoppedErr) {
        if (!stoppedErr.isPageCap) {
          this.pendingResumeJob = {
            kind: 'pages',
            pages: lastRes.remainingPages || [],
            loadAll,
            failedUrl: stoppedErr.url,
            pageNum: stoppedErr.pageNum,
          };
        }
        this.handleFetchError(stoppedErr, { userInitiated });
        break;
      }

      if (lastRes.aborted || lastRes.stoppedByError || lastRes.reachedEnd) break;
      if (!loadAll) break;

      // Dynamic pagination discovery: if upstream revealed more pages while loading, keep going to the end!
      queue = this.getAllUnloadedPages();
    }

    if (!this.loader.isLoading) {
      bar?.classList.remove('is-active');
      this.loadStatus = '';
      this.renderLoaderControls();
    }
    return lastRes;
  }

  async fetchSmartVariants({ userInitiated = true } = {}) {
    if (this.isFetchingVariants) return;
    this.pendingResumeJob = null;
    if (userInitiated) this.autoProbedOnReturn = false;

    this.isFetchingVariants = true;
    this.renderQuickChips();

    const bar = this.shadow.getElementById('lvpp-progress-bar');
    const fill = this.shadow.getElementById('lvpp-progress-fill');
    bar?.classList.add('is-active');
    this.fetchWarning = null;
    this.renderFetchWarning();

    const res = await this.loader.loadQueryVariants(
      this.baseQuery,
      (parsed) => {
        if (parsed.items?.length) {
          this.appendRawItems(parsed.items);
          this.refreshView();
        }
      },
      (prog) => {
        this.loadStatus = prog.status || '';
        const pct = prog.total > 0 ? Math.round((prog.current / Math.max(1, prog.total)) * 100) : 100;
        if (fill) fill.style.width = `${pct}%`;
        this.renderLoaderControls();
      },
      (err) => {
        if (err && !err.isPageCap) {
          this.pendingResumeJob = { kind: 'variants', failedUrl: err.url };
        }
        this.handleFetchError(err, { userInitiated });
      },
      this.serverMinPrice
    );

    this.isFetchingVariants = false;
    if (!this.loader.isLoading) {
      bar?.classList.remove('is-active');
      this.loadStatus = '';
      this.renderLoaderControls();
    }
    if (res.variants.length > 0) {
      for (const v of res.variants) {
        if (!this.variantsFetched.includes(v)) this.variantsFetched.push(v);
      }
      this.showToast(`Загружены варианты: ${res.variants.map((v) => `«${v}»`).join(', ')}`);
    } else if (!res.stoppedByError && !res.aborted) {
      this.showToast('Все варианты уже загружены');
    }
    this.renderQuickChips();
  }

  // ==================== PIPELINE & PARTIAL RENDERERS ====================

  refreshView() {
    if (this.pageType !== 'results' || !this.overlayActive) return;

    this.lastPipeline = applyPipeline(this.rawItems, {
      localQuery: this.localQuery,
      baseQuery: this.baseQuery,
      siteSupportsRatings: Boolean(this.adapter.supportsRatings),
      hideSponsored: this.settings.hideSponsored,
      hideAccessories: this.settings.hideAccessories,
      hideUsed: this.settings.hideUsed,
      deduplicate: this.settings.deduplicate,
      maxPerShop: this.settings.maxPerShop,
      includeDeliveryInPrice: this.settings.includeDeliveryInPrice,
      onlyTrustedShops: this.settings.onlyTrustedShops,
      onlyInStock: this.settings.onlyInStock,
      minRating: this.settings.minRating,
      priceMin: this.priceMin,
      priceMax: this.priceMax,
      blacklistedShops: this.bypassBlacklist ? [] : this.settings.blacklistedShops,
      trustedShops: this.settings.trustedShops,
      sessionHiddenShops: this.sessionHiddenShops,
      sessionOnlyShops: this.sessionOnlyShops,
      accessoryStopwords: this.settings.accessoryStopwords,
      accessoryBrands: this.settings.accessoryBrands,
      accessoryPrepositions: this.settings.accessoryPrepositions,
      accessoryCategories: this.settings.accessoryCategories,
      accessoryCheckPrepositions: this.settings.accessoryCheckPrepositions,
      accessoryCheckCategory: this.settings.accessoryCheckCategory,
      sortBy: this.settings.sortBy,
    });

    this.renderQuickChips();
    this.renderActiveFilters();
    this.renderHistogram();
    this.renderServerPriceControl();
    this.renderJunkBanner();
    this.renderShopList();
    this.renderToolbarStats();
    this.renderLoaderControls();
    this.renderResultsList();
    this.updateBadges();
  }

  renderActiveFilters() {
    const mount = this.shadow.getElementById('lvpp-active-filters-mount');
    const mobileCnt = this.shadow.getElementById('lvpp-mobile-filter-cnt');
    if (!mount || !this.lastPipeline) return;

    const pills = [];
    const addPill = (label, onRemove) => {
      pills.push(
        h(
          'span',
          { className: 'lvpp-active-pill' },
          label,
          h('button', { type: 'button', title: 'Убрать фильтр', onClick: onRemove }, '×')
        )
      );
    };

    if (this.serverMinPrice != null) {
      addPill(`Сервер: от ${this.serverMinPrice}\u00a0€`, () => this.jumpToServerMinPrice(0));
    }
    if (this.priceMin != null && Math.floor(this.priceMin) !== this.serverMinPrice) {
      addPill(`От ${fmtPrice(this.priceMin)}`, () => {
        this.priceMin = null;
        const el = this.shadow.getElementById('lvpp-price-min');
        if (el) el.value = '';
        this.currentPage = 1;
        this.refreshView();
      });
    }
    if (this.priceMax != null) {
      addPill(`До ${fmtPrice(this.priceMax)}`, () => {
        this.priceMax = null;
        const el = this.shadow.getElementById('lvpp-price-max');
        if (el) el.value = '';
        this.currentPage = 1;
        this.refreshView();
      });
    }
    if (this.adapter.supportsRatings && this.settings.minRating > 0) {
      addPill(`Рейтинг ${this.settings.minRating}★+`, async () => {
        this.settings.minRating = 0;
        await this.persistSettings();
        this.syncShellControls();
        this.currentPage = 1;
        this.refreshView();
      });
    }
    for (const s of this.sessionOnlyShops) {
      addPill(`Только: ${s}`, () => {
        this.sessionOnlyShops = this.sessionOnlyShops.filter((x) => x !== s);
        this.currentPage = 1;
        this.refreshView();
      });
    }
    for (const s of this.sessionHiddenShops) {
      addPill(`Скрыт: ${s}`, () => {
        this.sessionHiddenShops = this.sessionHiddenShops.filter((x) => x !== s);
        this.currentPage = 1;
        this.refreshView();
      });
    }
    if (this.bypassBlacklist) {
      addPill('ЧС временно выкл.', () => {
        this.bypassBlacklist = false;
        this.refreshView();
      });
    }
    for (const warn of this.lastPipeline.queryWarnings || []) {
      pills.push(h('span', { className: 'lvpp-badge lvpp-badge-amber' }, `⚠ ${warn}`));
    }

    if (mobileCnt) {
      mobileCnt.textContent = pills.length > 0 ? ` (${pills.length})` : '';
    }

    if (pills.length === 0) {
      mountChildren(mount);
      return;
    }

    mountChildren(mount, h('div', { className: 'lvpp-active-filters' }, pills));
  }

  renderServerPriceControl() {
    const mount = this.shadow.getElementById('lvpp-server-price-mount');
    if (!mount || !this.lastPipeline) return;

    const nodes = [];
    const st = this.lastPipeline.stats;

    if (this.priceMin != null && this.priceMin >= 1 && Math.floor(this.priceMin) !== this.serverMinPrice) {
      const isAboveLoaded = st.loadedMaxPrice != null && this.priceMin > st.loadedMaxPrice;
      nodes.push(
        h(
          'button',
          {
            type: 'button',
            className: `lvpp-btn lvpp-btn-sm ${isAboveLoaded ? 'lvpp-btn-primary' : 'lvpp-btn-active'}`,
            style: { width: '100%', marginTop: '8px', height: '30px' },
            title: 'Перезапросить выдачу прямо с сервера сайта, пропустив дешёвые страницы',
            onClick: () => this.jumpToServerMinPrice(this.priceMin),
          },
          icon('download'),
          ` Загрузить с сервера от ${Math.floor(this.priceMin)}\u00a0€`
        )
      );
    }

    if (this.serverMinPrice != null) {
      nodes.push(
        h(
          'div',
          {
            className: 'lvpp-small lvpp-muted',
            style: { marginTop: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' },
          },
          h('span', null, `Сервер: от ${this.serverMinPrice}\u00a0€`),
          h(
            'button',
            { type: 'button', className: 'lvpp-link-btn', onClick: () => this.jumpToServerMinPrice(0) },
            'Снять'
          )
        )
      );
    }

    mountChildren(mount, nodes);
  }

  renderJunkBanner() {
    const mount = this.shadow.getElementById('lvpp-junk-banner-mount');
    if (!mount || !this.lastPipeline) return;
    const st = this.lastPipeline.stats;

    const trappedInCheap =
      st.totalVisible > 0 &&
      this.siteLowPrice != null &&
      this.siteLowPrice >= 40 &&
      st.loadedMaxPrice != null &&
      st.loadedMaxPrice < this.siteLowPrice * 0.85;

    if (!trappedInCheap) {
      mountChildren(mount);
      return;
    }

    const jumps = this.computePriceJumpSuggestions();
    mountChildren(
      mount,
      h(
        'div',
        { className: 'lvpp-junk-banner' },
        h(
          'div',
          { className: 'lvpp-junk-banner-text' },
          h('b', null, 'Первые страницы забиты мелочью '),
          `(${fmtPrice(st.loadedMinPrice)} – ${fmtPrice(st.loadedMaxPrice)}), хотя на сайте есть товары от ${fmtPrice(this.siteLowPrice)} до ${fmtPrice(this.siteHighPrice)}. Перейти к основным ценам:`
        ),
        h(
          'div',
          { className: 'lvpp-junk-banner-actions' },
          jumps.map((v) =>
            h(
              'button',
              {
                type: 'button',
                className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
                onClick: () => this.jumpToServerMinPrice(v),
              },
              `От ${v}\u00a0€ с сервера`
            )
          )
        )
      )
    );
  }

  renderQuickChips() {
    const mount = this.shadow.getElementById('lvpp-chips-mount');
    if (!mount || !this.lastPipeline) return;
    const st = this.lastPipeline.stats;

    const makeChip = (settingKey, label, title, count = 0, showWhenOff = false) => {
      const isOn = Boolean(this.settings[settingKey]);
      const badgeText = count > 0 ? (isOn ? `-${count}` : showWhenOff ? `(${count})` : '') : '';
      return h(
        'button',
        {
          type: 'button',
          className: `lvpp-chip ${isOn ? 'is-on' : ''}`,
          dataset: { toggleSetting: settingKey },
          title,
        },
        label,
        badgeText ? [' ', h('span', { className: 'lvpp-chip-count' }, badgeText)] : null
      );
    };

    const maxPerShopSelect = h(
      'select',
      {
        className: 'lvpp-select',
        id: 'lvpp-maxpershop-select',
        title: 'Лимит товаров от одного магазина (схлопывает спам)',
      },
      [
        [0, 'На магазин: все'],
        [1, 'Макс. 1 / магаз'],
        [2, 'Макс. 2 / магаз'],
        [3, 'Макс. 3 / магаз'],
      ].map(([v, lbl]) => h('option', { value: String(v), selected: this.settings.maxPerShop === v }, lbl))
    );

    const variantsBtn =
      generateQueryVariants(this.baseQuery).length > 1
        ? h(
            'button',
            {
              type: 'button',
              className: `lvpp-chip ${this.variantsFetched.length ? 'is-on' : ''}`,
              id: 'lvpp-variants-btn',
              disabled: this.isFetchingVariants,
              title: 'Подгрузить варианты слитного/раздельного написания (например 8gb + 8 gb, rtx 4070 + rtx4070)',
            },
            icon('sparkles'),
            this.isFetchingVariants
              ? ' Загрузка вариантов...'
              : this.variantsFetched.length
                ? ` Варианты (+${this.variantsFetched.length})`
                : ' Варианты написания'
          )
        : null;

    const accDispCount = this.settings.hideAccessories
      ? (st.accessoryHiddenCount ?? st.accessoryCount)
      : st.accessoryCount;

    mountChildren(
      mount,
      makeChip('hideSponsored', 'Без рекламы', 'Скрыть рекламные карточки (Reklama / Ieskaties)', st.sponsoredCount),
      makeChip('hideAccessories', 'Без аксессуаров', 'Скрыть чехлы, стёкла, кабели и аксессуары (настраивается в Настройках)', accDispCount, true),
      makeChip('hideUsed', 'Без б/у', 'Скрыть б/у и восстановленные товары (Lietots)', st.usedCount),
      makeChip('onlyInStock', 'В наличии', 'Только товары с указанным наличием'),
      makeChip('onlyTrustedShops', 'Только LV топ', 'Только проверенные LV-магазины из списка доверенных'),
      makeChip('includeDeliveryInPrice', '+ Доставка', 'Прибавлять известную стоимость доставки к цене при сортировке'),
      makeChip('deduplicate', 'Без дублей', 'Склеивать дубликаты', st.duplicatesRemoved),
      maxPerShopSelect,
      variantsBtn
    );
  }

  renderHistogram() {
    const mount = this.shadow.getElementById('lvpp-hist-mount');
    if (!mount || !this.lastPipeline) return;
    mountChildren(
      mount,
      renderHistogramNode(this.lastPipeline.histogram, this.priceMin, this.priceMax, fmtPrice)
    );
  }

  renderShopList() {
    const mount = this.shadow.getElementById('lvpp-shop-list-mount');
    const cntEl = this.shadow.getElementById('lvpp-shop-cnt');
    const resetEl = this.shadow.getElementById('lvpp-shops-reset');
    if (!mount || !this.lastPipeline) return;

    const allShops = this.lastPipeline.shops;
    if (cntEl) cntEl.textContent = String(allShops.length);
    if (resetEl) {
      resetEl.style.display =
        this.sessionHiddenShops.length > 0 || this.sessionOnlyShops.length > 0 ? '' : 'none';
    }

    const filtered = this.shopSearch
      ? allShops.filter((s) => s.shopKey.includes(this.shopSearch))
      : allShops;

    const sorted = [...filtered].sort((a, b) => {
      if (a.isSessionOnly !== b.isSessionOnly) return a.isSessionOnly ? -1 : 1;
      if (a.isBlacklisted !== b.isBlacklisted) return a.isBlacklisted ? 1 : -1;
      return b.count - a.count || a.shop.localeCompare(b.shop);
    });

    if (sorted.length === 0) {
      mountChildren(mount, h('div', { className: 'lvpp-small lvpp-muted', style: { padding: '6px 0' } }, 'Магазины не найдены'));
      return;
    }

    const rows = sorted.map((s) => {
      const rowCls = [
        'lvpp-shop-row',
        s.isBlacklisted ? 'is-banned' : '',
        s.isSessionOnly ? 'is-only' : '',
        s.isSessionHidden ? 'is-hidden' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const priceHint = Number.isFinite(s.minPrice) ? ` (от ${fmtPrice(s.minPrice)})` : '';
      return h(
        'div',
        { className: rowCls },
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-shop-name',
            dataset: { shopOnly: s.shopKey },
            title: s.isBlacklisted
              ? `${s.shop} — в чёрном списке`
              : `${s.shop}${priceHint} — клик: показать только этот магазин`,
          },
          s.shop
        ),
        h('span', { className: 'lvpp-shop-count' }, s.count),
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-mini-icon-btn',
            dataset: { shopHide: s.shopKey },
            title: s.isSessionHidden ? 'Показать обратно' : 'Скрыть в этом поиске',
          },
          icon('eyeOff')
        ),
        h(
          'button',
          {
            type: 'button',
            className: `lvpp-mini-icon-btn is-ban ${s.isBlacklisted ? 'is-banned' : ''}`,
            dataset: { shopBan: s.shopKey },
            title: s.isBlacklisted ? 'Убрать из ЧС' : 'Добавить в вечный ЧС',
          },
          icon(s.isBlacklisted ? 'undo' : 'ban')
        )
      );
    });

    mountChildren(mount, rows);
  }

  getLoadedPagesInRangeCount() {
    let cnt = 0;
    for (const p of this.loader.loadedPages) {
      if (p >= 1 && p <= this.totalUpstreamPages) cnt++;
    }
    return cnt;
  }

  renderToolbarStats() {
    const el = this.shadow.getElementById('lvpp-stats-line');
    if (!el || !this.lastPipeline) return;
    const st = this.lastPipeline.stats;
    const loadedPagesCount = this.getLoadedPagesInRangeCount();

    const detailNodes = [
      `стр. ${loadedPagesCount}/${this.totalUpstreamPages}`,
      this.totalUpstreamItems > st.totalRaw ? `, всего ~${this.totalUpstreamItems}` : null,
      st.blacklistedCount > 0 ? [' · ЧС скрыл ', h('b', null, st.blacklistedCount)] : null,
    ];

    mountChildren(
      el,
      'Показано ',
      h('b', null, st.totalVisible),
      ` из ${st.totalRaw} загруж. `,
      h('span', { className: 'lvpp-small' }, '(', detailNodes, ')')
    );
  }

  renderLoaderControls() {
    const wrap = this.shadow.getElementById('lvpp-loader-controls');
    const bottomWrap = this.shadow.getElementById('lvpp-bottom-loader-mount');
    if (!wrap) return;

    const remainingForward = [];
    for (let p = this.initialPageNum; p <= this.totalUpstreamPages; p++) {
      if (!this.loader.loadedPages.has(p)) remainingForward.push(p);
    }
    const missingEarlier = [];
    for (let p = 1; p < this.initialPageNum; p++) {
      if (!this.loader.loadedPages.has(p)) missingEarlier.push(p);
    }

    const onStopLoad = () => {
      this.pendingResumeJob = null;
      this.loader.abort();
      this.shadow.getElementById('lvpp-progress-bar')?.classList.remove('is-active');
      this.loadStatus = '';
      this.renderLoaderControls();
    };

    if (this.loader.isLoading) {
      const makeStopBtn = (id) =>
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger',
            id,
            onClick: onStopLoad,
          },
          icon('x'),
          ' Стоп'
        );
      mountChildren(
        wrap,
        h('span', { className: 'lvpp-small lvpp-muted' }, this.loadStatus || 'Загрузка...'),
        makeStopBtn('lvpp-stop-load')
      );
      if (bottomWrap) {
        mountChildren(
          bottomWrap,
          h(
            'div',
            { className: 'lvpp-bottom-loader' },
            h('span', { className: 'lvpp-small lvpp-muted' }, this.loadStatus || 'Загрузка...'),
            makeStopBtn('lvpp-stop-load-bottom')
          )
        );
      }
      return;
    }

    const remaining = remainingForward.length > 0 ? remainingForward : missingEarlier;
    if (remaining.length === 0) {
      mountChildren(wrap, h('span', { className: 'lvpp-badge lvpp-badge-green' }, 'Все стр. загружены'));
      if (bottomWrap) mountChildren(bottomWrap);
      return;
    }

    const nextBatch = remaining.slice(0, 3);
    const allRemaining = this.getAllUnloadedPages();
    const buildButtons = (isBottom = false) => [
      !isBottom && missingEarlier.length > 0 && remainingForward.length > 0
        ? h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              title: 'Загрузить пропущенные первые страницы',
              onClick: () => this.loadUpstreamPages(missingEarlier.slice(0, 3), { loadAll: false, userInitiated: true }),
            },
            '« С 1-й стр.'
          )
        : null,
      h(
        'button',
        {
          type: 'button',
          className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
          id: isBottom ? 'lvpp-load-more-bottom' : 'lvpp-load-more',
          onClick: () => this.loadUpstreamPages(nextBatch, { loadAll: false, userInitiated: true }),
        },
        icon('download'),
        ` + ещё ${nextBatch.length} стр.`
      ),
      allRemaining.length > 3
        ? h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              id: isBottom ? 'lvpp-load-many-bottom' : 'lvpp-load-many',
              title: `Загрузить все оставшиеся страницы до конца (${allRemaining.length} стр., можно остановить кнопкой «Стоп»)`,
              onClick: () => this.loadUpstreamPages(allRemaining, { loadAll: true, userInitiated: true }),
            },
            `Загрузить все (${allRemaining.length} стр.)`
          )
        : null,
    ];

    mountChildren(wrap, ...buildButtons(false));
    if (bottomWrap) {
      if ((this.lastPipeline?.items?.length || 0) > 0) {
        mountChildren(
          bottomWrap,
          h(
            'div',
            { className: 'lvpp-bottom-loader' },
            h('span', { className: 'lvpp-small lvpp-muted' }, `Осталось ещё ${allRemaining.length} стр. на сайте:`),
            ...buildButtons(true)
          )
        );
      } else {
        mountChildren(bottomWrap);
      }
    }
  }

  renderResultsList() {
    const mount = this.shadow.getElementById('lvpp-results-mount');
    const pagTop = this.shadow.getElementById('lvpp-pagination-top');
    const pagBot = this.shadow.getElementById('lvpp-pagination-bottom');
    if (!mount || !this.lastPipeline) return;

    // Close any open hover-zoom popover before replacing DOM nodes (prevents stuck detached popovers)
    this.zoom?.hidePopover();

    const items = this.lastPipeline.items;
    const perPage = this.settings.perPage;
    const totalPages = perPage > 0 ? Math.max(1, Math.ceil(items.length / perPage)) : 1;
    if (this.currentPage > totalPages) this.currentPage = totalPages;

    const start = perPage > 0 ? (this.currentPage - 1) * perPage : 0;
    const pageItems = perPage > 0 ? items.slice(start, start + perPage) : items;
    const pinnedSet = new Set(this.settings.pinnedItems.map((p) => p.id));

    if (items.length === 0) {
      const st = this.lastPipeline.stats;

      if (this.rawItems.length === 0) {
        const otherName = this.adapter.id === 'salidzini' ? 'KurPirkt.lv' : 'Salidzini.lv';
        mountChildren(
          mount,
          h(
            'div',
            { className: 'lvpp-empty' },
            h(
              'div',
              { style: { fontSize: '16px', fontWeight: '700', color: 'var(--text)' } },
              'На сайте ничего не найдено по этому запросу'
            ),
            h(
              'div',
              { className: 'lvpp-small' },
              this.serverMinPrice != null
                ? `На ${this.adapter.name} нет предложений от ${this.serverMinPrice}\u00a0€ по запросу «${this.baseQuery}».`
                : `Попробуйте упростить запрос или проверить соседний агрегатор.`
            ),
            h(
              'div',
              { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center', marginTop: '6px' } },
              this.serverMinPrice != null
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'lvpp-btn lvpp-btn-primary',
                      onClick: () => this.jumpToServerMinPrice(0),
                    },
                    `Снять лимит от ${this.serverMinPrice}\u00a0€`
                  )
                : null,
              this.baseQuery
                ? h(
                    'a',
                    {
                      className: 'lvpp-btn lvpp-btn-active',
                      style: { height: '38px' },
                      href: this.adapter.buildCrossSiteUrl(this.baseQuery, encodeHashFilter(this.localQuery), null),
                      target: '_blank',
                      rel: 'noopener noreferrer',
                    },
                    icon('swap'),
                    ` Искать на ${otherName}`
                  )
                : null
            )
          )
        );
        mountChildren(pagTop);
        mountChildren(pagBot);
        return;
      }

      const remainingCount = Math.max(0, this.totalUpstreamPages - this.getLoadedPagesInRangeCount());
      const accHidden = this.settings.hideAccessories ? (st.accessoryHiddenCount ?? st.accessoryCount) : 0;
      const reasons = [];
      if (st.sponsoredCount) reasons.push(`реклама: ${st.sponsoredCount}`);
      if (accHidden) reasons.push(`аксессуары: ${accHidden}`);
      if (st.usedCount) reasons.push(`б/у: ${st.usedCount}`);
      if (st.stockFilteredCount) reasons.push(`нет в наличии: ${st.stockFilteredCount}`);
      if (st.ratingFilteredCount) reasons.push(`рейтинг: ${st.ratingFilteredCount}`);
      if (st.blacklistedCount) reasons.push(`ЧС: ${st.blacklistedCount}`);
      if (st.trustedFilteredCount) reasons.push(`только LV топ: ${st.trustedFilteredCount}`);
      if (st.sessionShopFilteredCount) reasons.push(`выбор магазинов: ${st.sessionShopFilteredCount}`);
      if (st.priceFilteredCount) reasons.push(`цена: ${st.priceFilteredCount}`);
      if (st.localQueryFilteredCount) reasons.push(`текстовый фильтр: ${st.localQueryFilteredCount}`);

      const loadedPriceInfo =
        st.loadedMinPrice != null && st.loadedMaxPrice != null
          ? ` (цены в загруж.: ${fmtPrice(st.loadedMinPrice)} – ${fmtPrice(st.loadedMaxPrice)})`
          : '';

      const queryMin = extractMinPriceFromQuery(this.localQuery);
      const explicitMin = Math.floor(Math.max(this.priceMin || 0, queryMin || 0));
      const jumps = this.computePriceJumpSuggestions();
      if (explicitMin >= 1 && explicitMin !== this.serverMinPrice && !jumps.includes(explicitMin)) {
        jumps.unshift(explicitMin);
      }

      mountChildren(
        mount,
        h(
          'div',
          { className: 'lvpp-empty' },
          h('div', { style: { fontSize: '16px', fontWeight: '700', color: 'var(--text)' } }, 'Ничего не осталось после фильтров'),
          h(
            'div',
            { className: 'lvpp-small' },
            `Загружено ${this.rawItems.length} поз.${loadedPriceInfo}.`,
            reasons.length ? ` Скрыто — ${reasons.join(' · ')}.` : ''
          ),
          remainingCount > 0
            ? h(
                'div',
                { className: 'lvpp-small', style: { color: 'var(--amber)' } },
                `На сайте ещё ${remainingCount} стр. не загружено` +
                  (this.siteHighPrice ? ` (цены на сайте до ${fmtPrice(this.siteHighPrice)})` : '') +
                  ' — нужные товары, скорее всего, дальше или выше по цене.'
              )
            : null,
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center', marginTop: '6px' } },
            jumps.slice(0, 3).map((v) =>
              h(
                'button',
                {
                  type: 'button',
                  className: 'lvpp-btn lvpp-btn-primary',
                  onClick: () => this.jumpToServerMinPrice(v),
                },
                icon('download'),
                ` Загрузить с сервера от ${v}\u00a0€`
              )
            ),
            remainingCount > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'lvpp-btn lvpp-btn-active',
                    style: { height: '38px' },
                    onClick: () => this.digUntilFound(6, 15, { userInitiated: true }),
                  },
                  icon('search'),
                  ` Загрузить дальше (+${Math.min(6, remainingCount)} стр.)`
                )
              : null,
            accHidden > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'lvpp-btn',
                    style: { height: '38px' },
                    dataset: { action: 'disable-hide-accessories' },
                  },
                  `Выключить «Без аксессуаров» (${accHidden})`
                )
              : null,
            this.localQuery.trim() && st.localQueryFilteredCount > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'lvpp-btn',
                    style: { height: '38px' },
                    dataset: { action: 'clear-local-query' },
                  },
                  'Очистить текстовый фильтр'
                )
              : null,
            st.blacklistedCount > 0 && !this.bypassBlacklist
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'lvpp-btn',
                    style: { height: '38px' },
                    dataset: { action: 'bypass-blacklist' },
                  },
                  `Показать скрытые ЧС (${st.blacklistedCount})`
                )
              : null,
            h('button', { type: 'button', className: 'lvpp-btn', style: { height: '38px' }, dataset: { action: 'reset-all-filters' } }, 'Сбросить фильтры')
          )
        )
      );
      mountChildren(pagTop);
      mountChildren(pagBot);
      return;
    }

    const mode = this.settings.viewMode || 'table';
    let viewNode;
    if (mode === 'table') viewNode = this.createTableView(pageItems, pinnedSet);
    else if (mode === 'list') viewNode = this.createListView(pageItems, pinnedSet);
    else viewNode = this.createGridView(pageItems, pinnedSet);

    mountChildren(mount, viewNode);

    if (totalPages > 1) {
      mountChildren(pagTop, this.createPaginationNode(totalPages, items.length, start, pageItems.length));
      mountChildren(pagBot, this.createPaginationNode(totalPages, items.length, start, pageItems.length));
    } else {
      mountChildren(pagTop);
      mountChildren(pagBot);
    }
  }

  createThumbNode(item, cls = 'lvpp-thumb') {
    if (!item.image) {
      return h('div', { className: cls }, h('span', { className: 'lvpp-thumb-empty' }, 'нет фото'));
    }
    const priceStr = fmtPrice(item._effPrice ?? item.price);
    const thumbBtn = h(
      'button',
      {
        type: 'button',
        className: `${cls} lvpp-thumb-btn`,
        dataset: {
          zoomSrc: item.fullImage || item.image,
          thumbSrc: item.image,
          zoomTitle: item.title,
          zoomPrice: priceStr,
          zoomShop: item.shop,
          zoomUrl: item.url,
        },
        title: 'Наведите для увеличения · Клик для просмотра',
        'aria-label': `Увеличить фото: ${item.title}`,
      },
      h('img', {
        src: item.image,
        alt: '',
        loading: 'lazy',
        decoding: 'async',
        referrerPolicy: 'no-referrer',
        onError: () => {
          thumbBtn.classList.remove('lvpp-thumb-btn');
          thumbBtn.removeAttribute('data-zoom-src');
          thumbBtn.removeAttribute('data-thumb-src');
          thumbBtn.disabled = true;
          mountChildren(thumbBtn, h('span', { className: 'lvpp-thumb-empty' }, '—'));
        },
      })
    );
    return thumbBtn;
  }

  createItemBadgesAndSkus(item) {
    const nodes = [];
    if (item.isSponsored) {
      nodes.push(h('span', { className: 'lvpp-badge lvpp-badge-amber' }, 'Реклама'));
    }
    if (item.isRecommended) {
      nodes.push(h('span', { className: 'lvpp-badge lvpp-badge-green' }, 'Iesaka'));
    }
    if (item.deliverySpeed === 'fast') {
      nodes.push(h('span', { className: 'lvpp-badge lvpp-badge-green' }, 'Быстрая доставка'));
    }
    if (item.badges?.length) {
      for (const b of item.badges) {
        const tone = b.tone === 'danger' ? 'red' : b.tone === 'warn' ? 'amber' : b.tone === 'info' ? 'blue' : 'muted';
        nodes.push(h('span', { className: `lvpp-badge lvpp-badge-${tone}`, title: b.title }, b.label));
      }
    }
    if (
      item.serviceFee != null &&
      item.serviceFee !== false &&
      item.serviceFee !== 0 &&
      !item.badges?.some((b) => /комисс|apkalp|service|fee|maksa/i.test(String(b.label || '')))
    ) {
      const feeLabel =
        typeof item.serviceFee === 'number'
          ? `Apkalp. +${fmtPrice(item.serviceFee)}`
          : typeof item.serviceFee === 'string'
            ? item.serviceFee
            : '+комиссия';
      nodes.push(
        h(
          'span',
          {
            className: 'lvpp-badge lvpp-badge-amber',
            title: 'Комиссия магазина за обработку заказа (Apkalpošanas maksa)',
          },
          feeLabel
        )
      );
    }
    if (item.skus?.length) {
      for (const sku of item.skus) {
        nodes.push(
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-sku-pill',
              dataset: { skuSearch: sku },
              title: `Открыть поиск артикула ${sku} в новой вкладке`,
            },
            `SKU: ${sku}`
          )
        );
      }
    }
    return nodes;
  }

  createPriceNodes(item) {
    const eff = item._effPrice ?? item.price;
    const includeExtra = Boolean(this.settings.includeDeliveryInPrice);
    const deliv = item.deliveryCost != null && Number.isFinite(item.deliveryCost) && item.deliveryCost > 0 ? item.deliveryCost : 0;
    const fee = item.serviceFee != null && Number.isFinite(item.serviceFee) && item.serviceFee > 0 ? item.serviceFee : 0;
    let sub = null;
    if (includeExtra && (deliv > 0 || fee > 0) && item.price != null) {
      const parts = [fmtPrice(item.price)];
      const tipParts = ['Товар'];
      if (deliv > 0) {
        parts.push(fmtPrice(deliv));
        tipParts.push('доставка');
      }
      if (fee > 0) {
        parts.push(fmtPrice(fee));
        tipParts.push('комиссия (Apkalpošanas maksa)');
      }
      sub = h('div', { className: 'lvpp-price-sub', title: tipParts.join(' + ') }, parts.join(' + '));
    } else if (item.deliveryCost != null) {
      sub = h('div', { className: 'lvpp-price-sub' }, `дост. ${item.deliveryCost === 0 ? '0\u00a0€' : fmtPrice(item.deliveryCost)}`);
    }
    return [h('div', { className: 'lvpp-price-main' }, fmtPrice(eff)), sub];
  }

  createRatingNode(item) {
    if (item.rating == null) return null;
    return h(
      'div',
      { className: 'lvpp-rating' },
      `★ ${item.rating.toFixed(1)}`,
      item.reviews ? [' ', h('span', { className: 'lvpp-rating-cnt' }, `(${item.reviews})`)] : null
    );
  }

  createShopLabelNode(item) {
    return item.shopUrl
      ? h('a', { className: 'lvpp-shop-label', href: item.shopUrl, target: '_blank', rel: 'noopener noreferrer', title: item.shop }, item.shop)
      : h('span', { className: 'lvpp-shop-label' }, item.shop);
  }

  createTableRowNodes(item, pinnedSet, isExtra = false) {
    const isPinned = pinnedSet.has(item.id);
    const shopKey = (item.shop || '').toLowerCase();
    const extras = !isExtra && item._shopExtras?.length ? item._shopExtras : [];
    const extrasKey = `${item.id}_${shopKey}`;
    const isExpanded = this.expandedShopExtras.has(extrasKey);

    const row = h(
      'div',
      { className: `lvpp-table-row ${isExtra ? 'is-extra' : ''}` },
      this.createThumbNode(item, 'lvpp-thumb'),
      h(
        'div',
        { className: 'lvpp-item-title-col' },
        h('a', { className: 'lvpp-item-title', href: item.url, target: '_blank', rel: 'nofollow noopener noreferrer' }, item.title),
        h(
          'div',
          { className: 'lvpp-item-sub' },
          this.createItemBadgesAndSkus(item),
          h('a', { className: 'lvpp-ext-link', href: buildAmazonUrl(item), target: '_blank', rel: 'noopener noreferrer', title: 'Сравнить на Amazon.de' }, 'amz.de'),
          h('a', { className: 'lvpp-ext-link', href: buildIdealoUrl(item), target: '_blank', rel: 'noopener noreferrer', title: 'Сравнить на Idealo.de' }, 'idealo')
        ),
        extras.length > 0
          ? h(
              'button',
              { type: 'button', className: 'lvpp-extras-toggle', dataset: { expandExtras: extrasKey } },
              isExpanded ? '▾ Скрыть' : `▸ + ещё ${extras.length} от ${item.shop}`
            )
          : null
      ),
      h(
        'div',
        { className: 'lvpp-shop-cell' },
        h(
          'div',
          { className: 'lvpp-shop-cell-top' },
          this.createShopLabelNode(item),
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-mini-icon-btn is-ban',
              dataset: { banShop: shopKey },
              title: `Забанить магазин ${item.shop} навсегда`,
            },
            icon('ban')
          )
        ),
        this.createRatingNode(item),
        item.deliverySummary ? h('span', { className: 'lvpp-mobile-deliv' }, item.deliverySummary) : null
      ),
      h(
        'div',
        { className: 'lvpp-deliv-cell' },
        item.deliverySummary ? item.deliverySummary : h('span', { className: 'lvpp-muted' }, '—')
      ),
      h('div', { className: 'lvpp-price-cell' }, this.createPriceNodes(item)),
      h(
        'div',
        { className: 'lvpp-actions-cell' },
        h(
          'button',
          {
            type: 'button',
            className: `lvpp-act-btn ${isPinned ? 'is-pinned' : ''}`,
            dataset: { pinId: item.id },
            title: isPinned ? 'Убрать из сравнения' : 'Отложить / сравнить',
          },
          icon(isPinned ? 'starFilled' : 'star')
        ),
        h(
          'a',
          { className: 'lvpp-act-btn', href: item.url, target: '_blank', rel: 'nofollow noopener noreferrer', title: 'Открыть в магазине' },
          icon('external')
        )
      )
    );

    if (isExpanded && extras.length > 0) {
      return [row, ...extras.flatMap((ex) => this.createTableRowNodes(ex, pinnedSet, true))];
    }
    return [row];
  }

  createTableView(pageItems, pinnedSet) {
    return h(
      'div',
      { className: 'lvpp-table-wrap' },
      h(
        'div',
        { className: 'lvpp-table-row lvpp-table-head' },
        h('div', null, 'Фото'),
        h('div', null, 'Товар'),
        h('div', null, 'Магазин'),
        h('div', null, 'Наличие / Доставка'),
        h('div', { style: { textAlign: 'right' } }, 'Цена'),
        h('div')
      ),
      pageItems.flatMap((it) => this.createTableRowNodes(it, pinnedSet, false))
    );
  }

  createListCardNode(item, pinnedSet, isExtra = false) {
    const isPinned = pinnedSet.has(item.id);
    const shopKey = (item.shop || '').toLowerCase();
    const extras = !isExtra && item._shopExtras?.length ? item._shopExtras : [];
    const extrasKey = `${item.id}_${shopKey}`;
    const isExpanded = this.expandedShopExtras.has(extrasKey);

    const card = h(
      'div',
      { className: `lvpp-list-card ${isExtra ? 'is-extra' : ''}` },
      this.createThumbNode(item, 'lvpp-thumb'),
      h(
        'div',
        { style: { minWidth: '0' } },
        h(
          'a',
          { className: 'lvpp-item-title', style: { fontSize: '14.5px' }, href: item.url, target: '_blank', rel: 'nofollow noopener noreferrer' },
          item.title
        ),
        item.category ? h('div', { className: 'lvpp-list-cat' }, item.category) : null,
        h(
          'div',
          { className: 'lvpp-item-sub', style: { marginTop: '6px' } },
          this.createShopLabelNode(item),
          this.createRatingNode(item),
          item.deliverySummary ? h('span', { className: 'lvpp-small lvpp-muted' }, item.deliverySummary) : null
        ),
        h(
          'div',
          { className: 'lvpp-item-sub', style: { marginTop: '5px' } },
          this.createItemBadgesAndSkus(item),
          h('a', { className: 'lvpp-ext-link', href: buildAmazonUrl(item), target: '_blank', rel: 'noopener noreferrer', title: 'Сравнить на Amazon.de' }, 'amz.de'),
          h('a', { className: 'lvpp-ext-link', href: buildIdealoUrl(item), target: '_blank', rel: 'noopener noreferrer', title: 'Сравнить на Idealo.de' }, 'idealo')
        ),
        extras.length > 0
          ? h(
              'button',
              { type: 'button', className: 'lvpp-extras-toggle', dataset: { expandExtras: extrasKey } },
              isExpanded ? '▾ Скрыть' : `▸ + ещё ${extras.length} от ${item.shop}`
            )
          : null
      ),
      h(
        'div',
        { className: 'lvpp-list-right' },
        h('div', { className: 'lvpp-price-cell' }, this.createPriceNodes(item)),
        h(
          'div',
          { style: { display: 'flex', gap: '4px' } },
          h('button', { type: 'button', className: 'lvpp-act-btn is-ban', dataset: { banShop: shopKey }, title: `В ЧС: ${item.shop}` }, icon('ban')),
          h(
            'button',
            { type: 'button', className: `lvpp-act-btn ${isPinned ? 'is-pinned' : ''}`, dataset: { pinId: item.id }, title: 'Отложить' },
            icon(isPinned ? 'starFilled' : 'star')
          ),
          h('a', { className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active', href: item.url, target: '_blank', rel: 'nofollow noopener noreferrer' }, 'Перейти ↗')
        )
      )
    );

    if (isExpanded && extras.length > 0) {
      return [card, ...extras.flatMap((ex) => this.createListCardNode(ex, pinnedSet, true))];
    }
    return [card];
  }

  createListView(pageItems, pinnedSet) {
    return h(
      'div',
      { className: 'lvpp-list-wrap' },
      pageItems.flatMap((item) => this.createListCardNode(item, pinnedSet, false))
    );
  }

  createGridCardNodes(item, pinnedSet, isExtra = false) {
    const isPinned = pinnedSet.has(item.id);
    const shopKey = (item.shop || '').toLowerCase();
    const extras = !isExtra && item._shopExtras?.length ? item._shopExtras : [];
    const extrasKey = `${item.id}_${shopKey}`;
    const isExpanded = this.expandedShopExtras.has(extrasKey);

    const card = h(
      'div',
      { className: `lvpp-grid-card ${isExtra ? 'is-extra' : ''}` },
      this.createThumbNode(item, 'lvpp-grid-img'),
      h('a', { className: 'lvpp-item-title', href: item.url, target: '_blank', rel: 'nofollow noopener noreferrer' }, item.title),
      h(
        'div',
        { className: 'lvpp-item-sub' },
        this.createItemBadgesAndSkus(item),
        h('a', { className: 'lvpp-ext-link', href: buildAmazonUrl(item), target: '_blank', rel: 'noopener noreferrer', title: 'Сравнить на Amazon.de' }, 'amz.de'),
        h('a', { className: 'lvpp-ext-link', href: buildIdealoUrl(item), target: '_blank', rel: 'noopener noreferrer', title: 'Сравнить на Idealo.de' }, 'idealo')
      ),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
        this.createShopLabelNode(item),
        this.createRatingNode(item)
      ),
      item.deliverySummary ? h('div', { className: 'lvpp-deliv-cell', style: { display: 'block' } }, item.deliverySummary) : null,
      extras.length > 0
        ? h(
            'button',
            { type: 'button', className: 'lvpp-extras-toggle', dataset: { expandExtras: extrasKey } },
            isExpanded ? '▾ Скрыть' : `▸ + ещё ${extras.length} от ${item.shop}`
          )
        : null,
      h(
        'div',
        { className: 'lvpp-grid-footer' },
        h('div', null, this.createPriceNodes(item)),
        h(
          'div',
          { style: { display: 'flex', gap: '2px' } },
          h('button', { type: 'button', className: 'lvpp-act-btn is-ban', dataset: { banShop: shopKey }, title: `В ЧС: ${item.shop}` }, icon('ban')),
          h(
            'button',
            { type: 'button', className: `lvpp-act-btn ${isPinned ? 'is-pinned' : ''}`, dataset: { pinId: item.id }, title: 'Отложить' },
            icon(isPinned ? 'starFilled' : 'star')
          )
        )
      )
    );

    if (isExpanded && extras.length > 0) {
      return [card, ...extras.flatMap((ex) => this.createGridCardNodes(ex, pinnedSet, true))];
    }
    return [card];
  }

  createGridView(pageItems, pinnedSet) {
    return h(
      'div',
      { className: 'lvpp-grid-wrap' },
      pageItems.flatMap((item) => this.createGridCardNodes(item, pinnedSet, false))
    );
  }

  createPaginationNode(totalPages, totalItems, startIdx, sliceLen) {
    const pages = [];
    const cur = this.currentPage;
    for (let p = 1; p <= totalPages; p++) {
      if (p === 1 || p === totalPages || Math.abs(p - cur) <= 2) {
        pages.push(p);
      } else if (pages[pages.length - 1] !== '...') {
        pages.push('...');
      }
    }

    const goto = (p) => {
      this.currentPage = p;
      this.renderResultsList();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    return h(
      'div',
      { className: 'lvpp-pagination' },
      h('div', { className: 'lvpp-small lvpp-muted' }, `Позиции ${startIdx + 1}–${startIdx + sliceLen} из ${totalItems}`),
      h(
        'div',
        { className: 'lvpp-page-btns' },
        h('button', { type: 'button', className: 'lvpp-page-btn', disabled: cur <= 1, onClick: () => goto(Math.max(1, cur - 1)) }, '←'),
        pages.map((p) =>
          p === '...'
            ? h('span', { className: 'lvpp-muted', style: { padding: '0 4px' } }, '…')
            : h(
                'button',
                {
                  type: 'button',
                  className: `lvpp-page-btn ${p === cur ? 'is-active' : ''}`,
                  onClick: () => goto(p),
                },
                String(p)
              )
        ),
        h('button', { type: 'button', className: 'lvpp-page-btn', disabled: cur >= totalPages, onClick: () => goto(Math.min(totalPages, cur + 1)) }, '→')
      )
    );
  }

  renderRelated() {
    const mount = this.shadow.getElementById('lvpp-related-mount');
    if (!mount) return;
    if (this.relatedSearches.length === 0 && this.nativeToggles.length === 0) {
      mountChildren(mount);
      return;
    }

    mountChildren(
      mount,
      h(
        'div',
        { className: 'lvpp-related' },
        this.nativeToggles.length
          ? [
              h('span', { className: 'lvpp-small lvpp-muted' }, 'Опции сайта:'),
              ...this.nativeToggles.map((t) => h('a', { className: 'lvpp-chip is-on', href: t.href }, t.label)),
            ]
          : null,
        this.relatedSearches.length
          ? [
              h('span', { className: 'lvpp-small lvpp-muted' }, 'Похожие запросы:'),
              ...this.relatedSearches.map((r) => h('a', { className: 'lvpp-chip', href: r.href }, r.label)),
            ]
          : null
      )
    );
  }

  // ==================== ACTIONS (BLACKLIST, PIN, MODALS, TOAST) ====================

  async toggleBlacklistShop(shopKey) {
    const key = String(shopKey || '').toLowerCase().trim();
    if (!key) return;
    const exists = this.settings.blacklistedShops.includes(key);
    if (exists) {
      this.settings.blacklistedShops = this.settings.blacklistedShops.filter((s) => s !== key);
      await this.persistSettings();
      this.refreshView();
      this.showToast(`Магазин «${key}» возвращён из ЧС`);
    } else {
      this.settings.blacklistedShops = [...this.settings.blacklistedShops, key];
      await this.persistSettings();
      this.refreshView();
      this.showToast(`Магазин «${key}» добавлен в вечный ЧС`, {
        label: 'Отменить',
        onClick: () => this.toggleBlacklistShop(key),
      });
    }
  }

  async togglePinItem(itemId, buttonEl = null) {
    const idx = this.settings.pinnedItems.findIndex((p) => p.id === itemId);
    let nowPinned = false;
    if (idx !== -1) {
      this.settings.pinnedItems.splice(idx, 1);
      nowPinned = false;
    } else {
      const found = this.rawItems.find((it) => it.id === itemId);
      if (!found) return;
      this.settings.pinnedItems.unshift({
        id: found.id,
        source: found.source,
        title: found.title,
        shop: found.shop,
        price: found.price,
        deliveryCost: found.deliveryCost,
        serviceFee: found.serviceFee ?? null,
        url: found.url,
        image: found.image,
        savedAt: Date.now(),
      });
      this.settings.pinnedItems = this.settings.pinnedItems.slice(0, 50);
      nowPinned = true;
    }

    await this.persistSettings();
    this.updateBadges();

    // Update clicked button in-place instead of rebuilding all 100-500 product rows!
    if (buttonEl) {
      buttonEl.classList.toggle('is-pinned', nowPinned);
      buttonEl.title = nowPinned ? 'Убрать из сравнения' : 'Отложить / сравнить';
      mountChildren(buttonEl, icon(nowPinned ? 'starFilled' : 'star'));
    } else {
      this.renderResultsList();
    }
    if (nowPinned) this.showToast('Добавлено в «Отложенные / Сравнение»');
  }

  getCurrentFullSearchQuery() {
    const baseClean = (this.baseQuery || '').trim();
    const localClean = (this.localQuery || '').trim();
    if (!localClean) return baseClean;
    return localClean.toLowerCase().includes(baseClean.toLowerCase())
      ? localClean
      : `${baseClean} ${localClean}`.trim();
  }

  updateBadges() {
    const cmp = this.shadow.getElementById('lvpp-compare-cnt');
    if (cmp) cmp.textContent = String(this.settings.pinnedItems.length);
    const bl = this.shadow.getElementById('lvpp-bl-cnt');
    if (bl) bl.textContent = String(this.settings.blacklistedShops.length);
    const homeBl = this.shadow.getElementById('lvpp-home-bl-cnt');
    if (homeBl) homeBl.textContent = String(this.settings.blacklistedShops.length);

    const saveBtn = this.shadow.getElementById('lvpp-save-search-btn');
    if (saveBtn) {
      const full = this.getCurrentFullSearchQuery();
      const isSaved = Boolean(full && this.settings.savedSearches.includes(full));
      saveBtn.classList.toggle('lvpp-btn-active', isSaved);
      saveBtn.setAttribute('aria-pressed', String(isSaved));
      saveBtn.title = isSaved ? 'Поиск сохранён (клик — удалить)' : 'Сохранить текущий поиск';
    }
  }

  openCompareModal() {
    const backdrop = this.shadow.getElementById('lvpp-compare-backdrop');
    const body = this.shadow.getElementById('lvpp-compare-body');
    const clearBtn = this.shadow.getElementById('lvpp-clear-pinned');
    if (!backdrop || !body) return;

    const useDelivery = Boolean(this.settings.includeDeliveryInPrice);
    const effPriceOf = (p) => {
      if (p.price == null || !Number.isFinite(p.price)) return Infinity;
      if (!useDelivery) return p.price;
      let total = p.price;
      if (p.deliveryCost != null && Number.isFinite(p.deliveryCost) && p.deliveryCost > 0) {
        total += p.deliveryCost;
      }
      if (p.serviceFee != null && Number.isFinite(p.serviceFee) && p.serviceFee > 0) {
        total += p.serviceFee;
      }
      return Math.round(total * 100) / 100;
    };

    const pinned = [...this.settings.pinnedItems].sort((a, b) => effPriceOf(a) - effPriceOf(b));
    if (clearBtn) clearBtn.disabled = pinned.length === 0;

    if (pinned.length === 0) {
      mountChildren(
        body,
        h('div', { className: 'lvpp-muted' }, 'Пока пусто. Нажимайте звёздочку ★ рядом с товарами, чтобы собрать шортлист для сравнения.')
      );
    } else {
      mountChildren(
        body,
        pinned.map((p) => {
          const thumbWrap = h(
            'div',
            { className: 'lvpp-thumb', style: { width: '48px', height: '48px' } },
            p.image
              ? h('img', {
                  src: p.image,
                  alt: '',
                  referrerPolicy: 'no-referrer',
                  onError: () => {
                    mountChildren(thumbWrap, h('span', { className: 'lvpp-thumb-empty' }, '—'));
                  },
                })
              : h('span', { className: 'lvpp-thumb-empty' }, '—')
          );

          const effVal = effPriceOf(p);
          const deliv = p.deliveryCost != null && Number.isFinite(p.deliveryCost) && p.deliveryCost > 0 ? p.deliveryCost : 0;
          const fee = p.serviceFee != null && Number.isFinite(p.serviceFee) && p.serviceFee > 0 ? p.serviceFee : 0;
          const mainPriceStr = Number.isFinite(effVal) ? fmtPrice(effVal) : fmtPrice(p.price);
          let subPriceNode = null;
          if (useDelivery && (deliv > 0 || fee > 0) && p.price != null) {
            const parts = [fmtPrice(p.price)];
            const tipParts = ['Товар'];
            if (deliv > 0) {
              parts.push(fmtPrice(deliv));
              tipParts.push('доставка');
            }
            if (fee > 0) {
              parts.push(fmtPrice(fee));
              tipParts.push('комиссия (Apkalpošanas maksa)');
            }
            subPriceNode = h('div', { className: 'lvpp-price-sub', title: tipParts.join(' + ') }, parts.join(' + '));
          } else if (p.deliveryCost != null || fee > 0) {
            const chunks = [];
            if (p.deliveryCost != null) {
              chunks.push(`дост. ${p.deliveryCost === 0 ? '0\u00a0€' : fmtPrice(p.deliveryCost)}`);
            }
            if (fee > 0) {
              chunks.push(`Apkalp. +${fmtPrice(fee)}`);
            }
            subPriceNode = h('div', { className: 'lvpp-price-sub' }, chunks.join(' · '));
          }

          return h(
            'div',
            { className: 'lvpp-compare-row' },
            thumbWrap,
            h(
              'div',
              { className: 'lvpp-compare-info' },
              h('a', { className: 'lvpp-item-title', href: p.url, target: '_blank', rel: 'nofollow noopener noreferrer' }, p.title),
              h('div', { className: 'lvpp-small lvpp-muted' }, `${p.shop} · ${p.source === 'kurpirkt' ? 'KurPirkt' : 'Salidzini'}`)
            ),
            h(
              'div',
              { className: 'lvpp-compare-right' },
              h(
                'div',
                { style: { textAlign: 'right' } },
                h('div', { className: 'lvpp-price-main' }, mainPriceStr),
                subPriceNode
              ),
              h(
                'div',
                { style: { display: 'flex', gap: '4px', alignItems: 'center' } },
                p.url
                  ? h(
                      'a',
                      {
                        className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
                        href: p.url,
                        target: '_blank',
                        rel: 'nofollow noopener noreferrer',
                      },
                      'Перейти ↗'
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger',
                    title: 'Удалить из отложенных',
                    onClick: async () => {
                      this.settings.pinnedItems = this.settings.pinnedItems.filter((x) => x.id !== p.id);
                      await this.persistSettings();
                      this.updateBadges();
                      this.openCompareModal();
                      if (this.pageType === 'results') this.renderResultsList();
                    },
                  },
                  '✕'
                )
              )
            )
          );
        })
      );
    }
    backdrop.classList.add('is-open');
  }

  openSettingsModal() {
    const backdrop = this.shadow.getElementById('lvpp-settings-backdrop');
    const body = this.shadow.getElementById('lvpp-settings-body');
    if (!backdrop || !body) return;

    const blLabel = h('div', { className: 'lvpp-field-label' });
    const blSuggestionsWrap = h('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap', alignItems: 'center' } });
    const blTagsWrap = h('div', { className: 'lvpp-tag-list', style: { marginTop: '4px' } });

    const addBlInput = h('input', {
      type: 'text',
      className: 'lvpp-input',
      id: 'lvpp-add-bl-input',
      placeholder: 'Например: joom.com или anete.lv',
      style: { height: '34px', paddingLeft: '10px' },
    });

    // Update ONLY the blacklist tags in-place so unsaved textarea edits are NEVER wiped!
    const refreshBlacklistSection = () => {
      blLabel.textContent = `Чёрный список магазинов (${this.settings.blacklistedShops.length})`;
      const suggestions = DEFAULT_BLACKLIST_SUGGESTIONS.filter(
        (s) => !this.settings.blacklistedShops.includes(s)
      );
      if (suggestions.length) {
        blSuggestionsWrap.style.display = 'flex';
        mountChildren(
          blSuggestionsWrap,
          h('span', { className: 'lvpp-small lvpp-muted' }, 'Часто банят:'),
          suggestions.map((s) =>
            h('button', { type: 'button', className: 'lvpp-chip', onClick: () => addBl(s) }, `+ ${s}`)
          )
        );
      } else {
        blSuggestionsWrap.style.display = 'none';
      }

      mountChildren(
        blTagsWrap,
        this.settings.blacklistedShops.length
          ? this.settings.blacklistedShops.map((s) =>
              h(
                'span',
                { className: 'lvpp-tag' },
                s,
                ' ',
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: async () => {
                      this.settings.blacklistedShops = this.settings.blacklistedShops.filter((x) => x !== s);
                      await this.persistSettings();
                      refreshBlacklistSection();
                      if (this.pageType === 'results') this.refreshView();
                      else this.updateBadges();
                    },
                  },
                  '×'
                )
              )
            )
          : h('span', { className: 'lvpp-small lvpp-muted' }, 'Чёрный список пуст')
      );
    };

    const addBl = async (raw) => {
      const items = String(raw || '')
        .split(/[,\s]+/)
        .map((s) => s.toLowerCase().trim())
        .filter(Boolean);
      if (!items.length) return;
      this.settings.blacklistedShops = [...new Set([...this.settings.blacklistedShops, ...items])];
      addBlInput.value = '';
      await this.persistSettings();
      refreshBlacklistSection();
      if (this.pageType === 'results') this.refreshView();
      else this.updateBadges();
    };

    addBlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addBl(addBlInput.value);
      }
    });

    const trustedTextarea = h(
      'textarea',
      { className: 'lvpp-textarea', id: 'lvpp-trusted-textarea' },
      this.settings.trustedShops.join(', ')
    );

    const accWordsTextarea = h(
      'textarea',
      { className: 'lvpp-textarea', id: 'lvpp-acc-words-textarea' },
      this.settings.accessoryStopwords.join(', ')
    );

    const accBrandsTextarea = h(
      'textarea',
      { className: 'lvpp-textarea', id: 'lvpp-acc-brands-textarea' },
      this.settings.accessoryBrands.join(', ')
    );

    const accPrepsTextarea = h(
      'textarea',
      { className: 'lvpp-textarea is-compact', id: 'lvpp-acc-preps-textarea' },
      this.settings.accessoryPrepositions.join(', ')
    );

    const accCatsTextarea = h(
      'textarea',
      { className: 'lvpp-textarea is-compact', id: 'lvpp-acc-cats-textarea' },
      this.settings.accessoryCategories.join(', ')
    );

    const applyImportedJson = async (jsonText) => {
      try {
        const rev = ++this.settingsRevision;
        const saved = await saveSettings(parseImportedSettingsJson(jsonText || ''));
        if (rev === this.settingsRevision) {
          this.settings = saved;
        }
        this.hostEl.setAttribute('data-theme', this.settings.theme || 'dark');
        this.syncShellControls();
        if (!this.settings.enabled) {
          this.disableOverlay();
          return;
        }
        this.openSettingsModal();
        if (this.pageType === 'results') this.refreshView();
        else this.updateBadges();
        this.showToast('Настройки и ЧС успешно импортированы');
      } catch (err) {
        this.showToast(`Ошибка импорта: ${err.message}`);
      }
    };

    const importFileInput = h('input', {
      type: 'file',
      accept: '.json,application/json',
      style: { display: 'none' },
      onChange: async (e) => {
        const file = e.target?.files?.[0];
        if (!file) return;
        try {
          const text = await file.text();
          await applyImportedJson(text);
        } catch (err) {
          this.showToast(`Не удалось прочитать файл: ${err.message}`);
        } finally {
          importFileInput.value = '';
        }
      },
    });

    const importTextarea = h('textarea', {
      className: 'lvpp-textarea',
      id: 'lvpp-import-textarea',
      placeholder: 'Вставьте сюда скопированный JSON...',
    });

    const importBox = h(
      'div',
      { id: 'lvpp-import-box', style: { display: 'none', flexDirection: 'column', gap: '6px', marginTop: '6px' } },
      importTextarea,
      h(
        'button',
        {
          type: 'button',
          className: 'lvpp-btn lvpp-btn-primary',
          style: { height: '34px', alignSelf: 'flex-start' },
          onClick: () => applyImportedJson(importTextarea.value),
        },
        'Применить настройки'
      )
    );

    const autoLoadSelect = h(
      'select',
      {
        className: 'lvpp-select',
        id: 'lvpp-autoload-select',
        style: { height: '34px' },
        onChange: async (e) => {
          this.settings.autoLoadPages = Number(e.target.value) || 4;
          await this.persistSettings();
          this.showToast(`Автоподгрузка: ${this.settings.autoLoadPages} стр.`);
        },
      },
      [1, 2, 3, 4, 5, 6, 8, 10].map((n) =>
        h('option', { value: String(n), selected: this.settings.autoLoadPages === n }, `${n} стр. (~${n * 38} товаров)`)
      )
    );

    const hideAccNotice = h(
      'div',
      {
        className: 'lvpp-small',
        style: {
          display: this.settings.hideAccessories ? 'none' : 'block',
          color: 'var(--amber)',
        },
      },
      'Фильтр «Без аксессуаров» сейчас выключен — включите его ниже, чтобы правила применялись к выдаче.'
    );
    const hideAccChk = h('input', {
      type: 'checkbox',
      checked: this.settings.hideAccessories,
      onChange: async (e) => {
        this.settings.hideAccessories = e.target.checked;
        hideAccNotice.style.display = e.target.checked ? 'none' : 'block';
        await this.persistSettings();
        if (this.pageType === 'results') this.refreshView();
      },
    });

    const prepChk = h('input', {
      type: 'checkbox',
      checked: this.settings.accessoryCheckPrepositions,
      onChange: async (e) => {
        this.settings.accessoryCheckPrepositions = e.target.checked;
        await this.persistSettings();
        if (this.pageType === 'results') this.refreshView();
      },
    });
    const catChk = h('input', {
      type: 'checkbox',
      checked: this.settings.accessoryCheckCategory,
      onChange: async (e) => {
        this.settings.accessoryCheckCategory = e.target.checked;
        await this.persistSettings();
        if (this.pageType === 'results') this.refreshView();
      },
    });

    const savedSummary = h('summary', null);
    const savedListWrap = h('div', { className: 'lvpp-tag-list' });
    const refreshSavedSearchesSection = () => {
      savedSummary.textContent = `Сохранённые поиски (${this.settings.savedSearches.length})`;
      mountChildren(
        savedListWrap,
        this.settings.savedSearches.length
          ? this.settings.savedSearches.map((q) =>
              h(
                'span',
                { className: 'lvpp-tag' },
                h(
                  'button',
                  {
                    type: 'button',
                    style: { border: 'none', background: 'none', padding: '0', color: 'var(--text)' },
                    onClick: () => this.navigateToSearch(q),
                  },
                  q
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    title: 'Удалить',
                    onClick: async () => {
                      this.settings.savedSearches = this.settings.savedSearches.filter((x) => x !== q);
                      await this.persistSettings();
                      refreshSavedSearchesSection();
                      this.updateBadges();
                      if (this.pageType === 'home') this.renderHomeSavedSearches();
                    },
                  },
                  '×'
                )
              )
            )
          : h('span', { className: 'lvpp-small lvpp-muted' }, 'Сохранённых поисков пока нет — нажмите на значок закладки в шапке.')
      );
    };

    const trustedSummary = h('summary', null, `Доверенные LV-магазины (${this.settings.trustedShops.length})`);

    refreshBlacklistSection();
    refreshSavedSearchesSection();

    mountChildren(
      body,
      h(
        'div',
        { className: 'lvpp-field-group' },
        blLabel,
        h(
          'div',
          { style: { display: 'flex', gap: '6px' } },
          addBlInput,
          h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-primary', style: { height: '34px' }, onClick: () => addBl(addBlInput.value) }, 'Добавить')
        ),
        blSuggestionsWrap,
        blTagsWrap
      ),
      h(
        'div',
        { className: 'lvpp-field-group' },
        h('div', { className: 'lvpp-field-label' }, 'Автоподгрузка страниц при открытии поиска'),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          autoLoadSelect,
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: this.settings.hoverZoom,
              onChange: async (e) => {
                this.settings.hoverZoom = e.target.checked;
                await this.persistSettings();
              },
            }),
            h('span', null, 'Увеличение фото при наведении (Hover-zoom)')
          )
        )
      ),
      h(
        'details',
        { className: 'lvpp-details' },
        h('summary', null, 'Правила «Без аксессуаров» (4 слоя)'),
        h(
          'div',
          { className: 'lvpp-details-body' },
          hideAccNotice,
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontWeight: '600' } },
            hideAccChk,
            h('span', null, 'Включить фильтр «Без аксессуаров»')
          ),
          h('div', { className: 'lvpp-small lvpp-muted' }, '1. Стоп-слова аксессуаров (через запятую, * в конце = префикс, напр. aizsargstikl*, macin*):'),
          accWordsTextarea,
          h('div', { className: 'lvpp-small lvpp-muted' }, '2. Чисто аксессуарные бренды (отключаются, если этот бренд указан в запросе):'),
          accBrandsTextarea,
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            prepChk,
            h('span', null, '3. Отсекать по предлогам совместимости (предлог + слово из запроса):')
          ),
          accPrepsTextarea,
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            catChk,
            h('span', null, '4. Отсекать по конечной категории товара (поддерживает * в конце):')
          ),
          accCatsTextarea,
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '4px' } },
            h(
              'button',
              {
                type: 'button',
                className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
                id: 'lvpp-save-acc-rules',
                onClick: async () => {
                  const parseList = (txt) =>
                    [...new Set(String(txt || '').split(/[,\n]+/).map((s) => s.toLowerCase().trim()).filter(Boolean))];
                  this.settings.accessoryRulesCustom = true;
                  this.settings.accessoryStopwords = parseList(accWordsTextarea.value);
                  this.settings.accessoryBrands = parseList(accBrandsTextarea.value);
                  this.settings.accessoryPrepositions = parseList(accPrepsTextarea.value);
                  this.settings.accessoryCategories = parseList(accCatsTextarea.value);
                  await this.persistSettings();
                  this.showToast(
                    `Сохранено: ${this.settings.accessoryStopwords.length} слов, ${this.settings.accessoryBrands.length} брендов, ${this.settings.accessoryPrepositions.length} предл., ${this.settings.accessoryCategories.length} катег.`
                  );
                  if (this.pageType === 'results') this.refreshView();
                },
              },
              'Сохранить правила аксессуаров'
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'lvpp-btn lvpp-btn-sm',
                onClick: async () => {
                  this.settings.accessoryRulesCustom = false;
                  this.settings.accessoryStopwords = [...ACCESSORY_STOPWORDS];
                  this.settings.accessoryBrands = [...ACCESSORY_BRANDS];
                  this.settings.accessoryPrepositions = [...ACCESSORY_PREPOSITIONS];
                  this.settings.accessoryCategories = [...ACCESSORY_CATEGORY_LEAVES];
                  this.settings.accessoryCheckPrepositions = true;
                  this.settings.accessoryCheckCategory = true;
                  accWordsTextarea.value = this.settings.accessoryStopwords.join(', ');
                  accBrandsTextarea.value = this.settings.accessoryBrands.join(', ');
                  accPrepsTextarea.value = this.settings.accessoryPrepositions.join(', ');
                  accCatsTextarea.value = this.settings.accessoryCategories.join(', ');
                  prepChk.checked = true;
                  catChk.checked = true;
                  await this.persistSettings();
                  if (this.pageType === 'results') this.refreshView();
                  this.showToast('Все 4 слоя правил аксессуаров сброшены по умолчанию');
                },
              },
              'По умолчанию'
            )
          )
        )
      ),
      h(
        'details',
        { className: 'lvpp-details' },
        trustedSummary,
        h(
          'div',
          { className: 'lvpp-details-body' },
          h('div', { className: 'lvpp-small lvpp-muted' }, 'Для кнопки «Только LV топ», через запятую:'),
          trustedTextarea,
          h(
            'div',
            { style: { display: 'flex', gap: '8px' } },
            h(
              'button',
              {
                type: 'button',
                className: 'lvpp-btn lvpp-btn-sm',
                onClick: async () => {
                  const list = (trustedTextarea.value || '')
                    .split(/[,\n]+/)
                    .map((s) => s.toLowerCase().trim())
                    .filter(Boolean);
                  this.settings.trustedShops = list.length ? [...new Set(list)] : [...TRUSTED_LV_SHOPS];
                  trustedTextarea.value = this.settings.trustedShops.join(', ');
                  trustedSummary.textContent = `Доверенные LV-магазины (${this.settings.trustedShops.length})`;
                  await this.persistSettings();
                  this.showToast(`Сохранено доверенных магазинов: ${this.settings.trustedShops.length}`);
                  if (this.pageType === 'results') this.refreshView();
                },
              },
              'Сохранить список'
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'lvpp-btn lvpp-btn-sm',
                onClick: async () => {
                  this.settings.trustedShops = [...TRUSTED_LV_SHOPS];
                  trustedTextarea.value = this.settings.trustedShops.join(', ');
                  trustedSummary.textContent = `Доверенные LV-магазины (${this.settings.trustedShops.length})`;
                  await this.persistSettings();
                  if (this.pageType === 'results') this.refreshView();
                  this.showToast('Доверенные магазины сброшены по умолчанию');
                },
              },
              'По умолчанию'
            )
          )
        )
      ),
      h(
        'details',
        { className: 'lvpp-details' },
        savedSummary,
        h('div', { className: 'lvpp-details-body' }, savedListWrap)
      ),
      h(
        'div',
        { className: 'lvpp-field-group' },
        h('div', { className: 'lvpp-field-label' }, 'Экспорт / Импорт настроек и ЧС (перенос между ПК и телефоном)'),
        importFileInput,
        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              onClick: async () => {
                const json = exportSettingsJson(this.settings);
                try {
                  await navigator.clipboard.writeText(json);
                  this.showToast('JSON скопирован в буфер обмена');
                } catch {
                  importBox.style.display = 'flex';
                  importTextarea.value = json;
                  importTextarea.select();
                  this.showToast('Выделено в поле — скопируйте вручную');
                }
              },
            },
            'Скопировать JSON'
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              onClick: () => {
                const json = exportSettingsJson(this.settings);
                const blob = new Blob([json], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = 'lv-price-pro-settings.json';
                a.style.display = 'none';
                this.shadow.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 30000);
              },
            },
            'Скачать .json'
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              onClick: () => importFileInput.click(),
            },
            'Загрузить файл .json'
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              onClick: () => {
                importBox.style.display = importBox.style.display === 'none' ? 'flex' : 'none';
              },
            },
            'Импортировать JSON'
          )
        ),
        importBox
      )
    );

    backdrop.classList.add('is-open');
  }

  showToast(message, action = null, durationMs = 4000) {
    const toast = this.shadow.getElementById('lvpp-toast');
    if (!toast) return;
    clearTimeout(this.toastTimer);
    mountChildren(
      toast,
      h('span', null, message),
      action
        ? h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
              onClick: (e) => {
                e.stopPropagation();
                toast.classList.remove('is-show');
                action.onClick?.();
              },
            },
            action.label
          )
        : null
    );
    toast.classList.add('is-show');
    this.toastTimer = setTimeout(() => toast.classList.remove('is-show'), durationMs);
  }
}
