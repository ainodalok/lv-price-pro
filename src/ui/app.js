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
  META_PERM_STATE_KEY,
  TRUSTED_LV_SHOPS,
} from '../core/constants.js';
import {
  MAX_CART_SLOTS,
  buildCartSlotFromItem,
  clearCart,
  exportCartSnapshot,
  importCartSnapshot,
  loadCart,
  onCartChanged,
  removeCartSlot,
  saveCart,
  updateCartSlotOffers,
  upsertCartSlot,
} from '../core/cartStore.js';
import {
  canUseDesktopVerifyPopup,
  clearCfSnapshot,
  openVerifyPopup,
  peekCfPointer,
  peekCfSnapshot,
  saveCfSnapshot,
} from '../core/cfVerify.js';
import { checkVariantVeto } from '../core/entityResolver.js';
import { PageLoader } from '../core/fetcher.js';
import { clearHostCooldown, getGateStatus, subscribeGateStatus } from '../core/fetchGate.js';
import {
  applyPipeline,
  getEffectivePrice,
  isDeliveryCostUnknown,
  isLikelyAccessory,
} from '../core/filterEngine.js';
import { solveBasketIsop } from '../core/isopSolver.js';
import {
  buildSecondarySearchUrl,
  checkMetaSearchStatus,
  fetchSecondaryAggregatorPage,
  getMetaSearchCapabilities,
  getSecondaryAdapter,
  mergeCrossSiteOffers,
  openMetaPermissionsTab,
} from '../core/metaSearch.js';
import {
  exportOmnibusSnapshot,
  getHistorySkuKeyForItem,
  getOmnibusSeries,
  getOmnibusStats,
  importOmnibusSnapshot,
  loadOmnibus,
  recordItemsToOmnibus,
} from '../core/omnibusStore.js';
import { matchPtacShop } from '../core/ptacMatcher.js';
import { extractMinPriceFromQuery, extractUpstreamQuery, parseQuery } from '../core/queryParser.js';
import { getCachedShopLegal, loadShopLegalCache, resolveShopLegalInfo } from '../core/shopLegalCache.js';
import { canonicalShop } from '../core/shopNormalizer.js';
import { computeUnitPrice, extractSpecs } from '../core/specExtractor.js';
import { StagingBuffer } from '../core/stagingBuffer.js';
import {
  exportSettingsJson,
  loadSettings,
  onSettingsChanged,
  parseImportedBackupJson,
  saveSettings,
} from '../core/storage.js';
import { generateQueryVariants, stripDiacritics } from '../core/tokenizer.js';
import { h, mountChildren } from './dom.js';
import {
  HANDOFF_KEY,
  buildAmazonUrl,
  buildGeizhalsUrl,
  buildHagglezonUrl,
  buildIdealoUrl,
  compactItemForSnapshot,
  computeAmazonDeParity,
  encodeHashFilter,
  fmtPrice,
  readInitialLocalFilter,
} from './formatters.js';
import { HoverZoomController } from './hoverZoom.js';
import { icon } from './icons.js';
import {
  attachShadowStyles,
  bindPowerKeyboardShortcuts,
  bindVisualViewportVars,
  syncBootCache,
} from './lifecycle.js';
import { renderHistogramNode } from './priceHistogram.js';
import { createOmnibusBadgeNode, createSparklineNode } from './sparkline.js';
import { RowVirtualScroller } from './virtualScroller.js';

const FACET_LABEL_FALLBACK = {
  storage: 'Память',
  ram: 'ОЗУ',
  ddr: 'Тип',
  vram: 'VRAM',
  diagonal: 'Экран',
  refresh: 'Гц',
  panel: 'Матрица',
  watts: 'Вт',
  res: 'Разр.',
  speed: 'МГц',
  efficiency: '80+',
  cl: 'CL',
  formFactor: 'Форм.',
  interface: 'Интерф.',
  cellular: 'Связь',
  packaging: 'Компл.',
  pack: 'Упак.',
};

const DIFF_SPEC_LABELS = {
  ram: 'ОЗУ',
  storage: 'Память',
  ddr: 'DDR',
  speed: 'Частота',
  cl: 'Тайминг CL',
  formFactor: 'Форм-фактор',
  interface: 'Интерфейс',
  diagonal: 'Диагональ',
  refresh: 'Герцовка',
  panel: 'Матрица',
  res: 'Разрешение',
  vram: 'VRAM',
  watts: 'Мощность',
  efficiency: 'КПД',
  cellular: 'Связь',
  packaging: 'Комплектация',
  pack: 'Упаковка',
};

function formatRelativeAgeRu(ts) {
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts || 0)) / 1000));
  if (diffSec < 60) return 'только что';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} мин назад`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} ч назад`;
  return `${Math.floor(hrs / 24)} дн. назад`;
}

function cloneFacetsMap(facets) {
  const out = Object.create(null);
  for (const [k, set] of Object.entries(facets || {})) {
    if (set instanceof Set && set.size > 0) {
      out[k] = new Set(set);
    }
  }
  return out;
}

function formatNewItemsRu(count) {
  const abs = Math.abs(Number(count) || 0);
  const mod100 = abs % 100;
  const mod10 = abs % 10;
  if (mod100 >= 11 && mod100 <= 19) return `${abs} новых товаров`;
  if (mod10 === 1) return `${abs} новый товар`;
  if (mod10 >= 2 && mod10 <= 4) return `${abs} новых товара`;
  return `${abs} новых товаров`;
}

const CART_UNIT_COLLAPSE_RE =
  /(\d+(?:\.\d+)?)\s+(gb|tb|mb|mhz|ghz|hz|w|mm|cm|mah|ah|kg|ml|inch)(?=$|[^a-zа-я0-9])/g;

function tokenizeNormalizedWords(str) {
  const norm = stripDiacritics(str || '').replace(CART_UNIT_COLLAPSE_RE, '$1$2');
  const raw = norm.match(/[a-zа-я0-9]+(?:\.[0-9]+)?/g) || [];
  const out = new Set();
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    if (t.length >= 2 || /^\d+$/.test(t)) out.add(t);
  }
  return out;
}

function computeNormalizedWordOverlap(aText, bText) {
  const a = tokenizeNormalizedWords(aText);
  const b = tokenizeNormalizedWords(bText);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of small) {
    if (large.has(tok)) inter++;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

function isSameOriginShopProfileUrl(shopUrl) {
  if (!shopUrl || typeof shopUrl !== 'string') return false;
  if (/\/out\.php(?:[?#]|$)/i.test(shopUrl)) return false;
  try {
    const u = new URL(shopUrl, window.location.href);
    if (u.origin !== window.location.origin) return false;
    return /\/veikals(?:\/|\.php\?)/i.test(`${u.pathname}${u.search}`);
  } catch {
    return false;
  }
}

function safeHistoryState(obj) {
  if (!obj) return null;
  try {
    if (typeof cloneInto === 'function' && typeof window !== 'undefined') {
      return cloneInto(obj, window);
    }
  } catch {
    return null;
  }
  return obj;
}

export class LvPriceProApp {
  constructor(adapter, pageType, initialParsed, stylesCss) {
    this.adapter = adapter;
    this.pageType = pageType; // 'home' | 'results'
    this.initialParsed = initialParsed || null;
    this.stylesCss = stylesCss;

    this.urlObj = new URL(window.location.href);
    this.baseQuery = adapter.getCurrentQuery(document, this.urlObj);
    this.landedQuery = this.baseQuery;
    this.initialPageNum = adapter.getCurrentPageNumber(document, this.urlObj);
    this.landedPageNum = this.initialPageNum;

    this.primaryRawItems = [];
    this.secondaryRawItems = [];
    this.seenPrimaryIds = new Set();
    this.rawItems = [];
    this.seenRawIds = new Set();
    this.shopUrlByKey = new Map();
    this.shopLegalMap = new Map();
    this.variantsFetched = [];
    this.restoredResumeJob = null;
    this.homeRescuePtr = null;

    this.cart = { v: 1, slots: [] };
    this.activeCompareTab = 'diff';
    this.diffOnlyMode = false;
    this.diffSelectedIds = [];
    this.cartRefreshBusy = false;
    this.cartRefreshCooldownUntil = 0;
    this.cartRefreshStatus = '';
    this.cartRefreshTimer = null;
    this.cartLoader = null;
    this.unsubCart = null;

    this.metaCaps = getMetaSearchCapabilities();
    this.secondaryState = 'off';
    this.secondaryMessage = '';
    this.secondaryCount = 0;
    this.secondaryUrl = '';
    this.secondaryAbort = null;
    this.secondaryVerifyHandle = null;
    this.queryGenerationId = 0;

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

    this.stagingBuffer = new StagingBuffer({ committedCount: this.rawItems.length });
    this.gateStatus = getGateStatus(this.urlObj.hostname);

    this.settings = null;
    this.settingsRevision = 0;
    this.rawItemsEpoch = 0;
    this.overlayActive = false;
    this.didInitialAutoPreload = false;
    this.shopSearch = '';
    this.bypassBlacklist = false;
    this.currentPage = 1;
    this.expandedShopExtras = new Set();
    this.selectedFacets = Object.create(null);
    this.expandedModelGroups = new Set();
    this.virtualScroller = null;
    this.virtualBypass = false;
    this.gridCols = 4;
    this.gridResizeObserver = null;
    this.vsBodyEl = null;
    this.vsHostMode = '';
    this.itemIdxToRowKey = new Map();
    this.pinnedIdSet = new Set();
    this.loadStatus = '';
    this.isFetchingVariants = false;
    this.autoRescued = false;
    this.fetchWarning = null;
    this.parserWarningDismissed = false;
    this.serverPageCapReached = false;
    this.pendingResumeJob = null;
    this.verifyHandle = null;
    this.autoProbedOnReturn = false;
    this.kbdFocusIdx = -1;
    this.renderedPageItems = [];

    this.hostEl = null;
    this.shadow = null;
    this.zoom = null;
    this.toastTimer = null;
    this.filterDebounceTimer = null;
    this.hashDebounceTimer = null;
    this.visibilityResumeTimer = null;
    this.coalesceTimer = null;
    this.headerResizeObserver = null;
    this.lastPipeline = null;
    this.unsubSettings = null;
    this.unsubMetaPerm = null;
    this.unsubGateStatus = null;
    this.cleanupVisualViewport = null;
    this.cleanupShortcuts = null;
  }

  applyRestoredSnapshot(resumeSnap) {
    if (!resumeSnap || !resumeSnap.job) return;
    const initialParsed = this.initialParsed;

    if (resumeSnap.job.kind === 'pages' || resumeSnap.job.kind === 'variants') {
      try {
        if (resumeSnap.baseUrl) this.urlObj = new URL(resumeSnap.baseUrl);
      } catch {
        // keep current urlObj
      }
      this.baseQuery = resumeSnap.baseQuery || this.baseQuery;
      this.initialPageNum = Math.max(1, Number(resumeSnap.initialPageNum) || 1);

      this.primaryRawItems = [];
      this.secondaryRawItems = [];
      this.seenPrimaryIds.clear();
      this.rawItems = [];
      this.seenRawIds.clear();
      this.shopUrlByKey.clear();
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
      this.serverMinPrice =
        resumeSnap.serverMinPrice ??
        (this.adapter.getServerMinPrice ? this.adapter.getServerMinPrice(this.urlObj) : null);

      try {
        const hash = encodeHashFilter(resumeSnap.localQuery || '');
        const cleanBase = this.urlObj.href.split('#')[0];
        window.history.replaceState(window.history.state, '', hash ? `${cleanBase}#${hash}` : cleanBase);
      } catch {
        // ignore
      }

      this.loader = new PageLoader(this.adapter, this.urlObj);
      for (const p of resumeSnap.loadedPages || []) {
        if (Number.isFinite(Number(p)) && Number(p) >= 1) this.loader.markPageLoaded(Number(p));
      }
      if ((initialParsed?.items || []).some((it) => !it.isSponsored) || this.landedPageNum === 1) {
        this.loader.markPageLoaded(this.landedPageNum);
      }
      for (const v of resumeSnap.loadedVariants || []) {
        if (typeof v === 'string' && v.trim()) this.loader.loadedVariants.add(v.trim().toLowerCase());
      }
      this.variantsFetched = Array.isArray(resumeSnap.variantsFetched)
        ? resumeSnap.variantsFetched.filter((v) => typeof v === 'string' && v.trim())
        : [];
      if (
        resumeSnap.job.kind === 'variants' &&
        this.landedQuery &&
        this.landedQuery.trim().toLowerCase() !== this.baseQuery.trim().toLowerCase()
      ) {
        this.loader.loadedVariants.add(this.landedQuery.trim().toLowerCase());
        if (!this.variantsFetched.includes(this.landedQuery.trim())) {
          this.variantsFetched.push(this.landedQuery.trim());
        }
      }
    } else {
      // kind === 'jump' -> landed directly on the jumped URL
      this.siteLowPrice = initialParsed?.siteLowPrice ?? resumeSnap.siteLowPrice ?? null;
      this.siteHighPrice = initialParsed?.siteHighPrice ?? resumeSnap.siteHighPrice ?? null;
      this.serverMinPrice = this.adapter.getServerMinPrice ? this.adapter.getServerMinPrice(this.urlObj) : null;
      this.loader = new PageLoader(this.adapter, this.urlObj);
      this.loader.markPageLoaded(this.initialPageNum);
    }

    this.localQuery =
      typeof resumeSnap.localQuery === 'string' ? resumeSnap.localQuery : readInitialLocalFilter();
    this.priceMin =
      resumeSnap.job.kind === 'jump' ? this.serverMinPrice : (resumeSnap.priceMin ?? this.serverMinPrice);
    this.priceMax = resumeSnap.priceMax ?? null;
    this.sessionHiddenShops = Array.isArray(resumeSnap.sessionHiddenShops) ? resumeSnap.sessionHiddenShops : [];
    this.sessionOnlyShops = Array.isArray(resumeSnap.sessionOnlyShops) ? resumeSnap.sessionOnlyShops : [];
    this.restoredResumeJob = resumeSnap.job;
    this.autoRescued = true;
    this.stagingBuffer.clear();
    this.stagingBuffer.committedCount = this.rawItems.length;
  }

  recordShopUrl(item) {
    if (!item || !item.shopUrl || !isSameOriginShopProfileUrl(item.shopUrl)) return;
    const key = item.canonicalShop || canonicalShop(item.shop || '', item.shopUrl);
    if (key && !this.shopUrlByKey.has(key)) {
      this.shopUrlByKey.set(key, item.shopUrl);
    }
  }

  getMergedRawItems() {
    return this.rawItems;
  }

  syncCombinedRawItems() {
    const useMeta = Boolean(
      this.settings?.metaSearchEnabled &&
      this.secondaryRawItems.length > 0 &&
      this.secondaryState !== 'off' &&
      this.secondaryState !== 'perm_revoked' &&
      this.secondaryState !== 'incognito'
    );
    if (useMeta) {
      this.rawItems = mergeCrossSiteOffers(this.primaryRawItems, this.secondaryRawItems);
    } else {
      this.rawItems = [...this.primaryRawItems];
    }
    this.seenRawIds = new Set();
    for (const it of this.rawItems) {
      if (!it) continue;
      if (it.id) this.seenRawIds.add(it.id);
      this.recordShopUrl(it);
    }
  }

  appendRawItems(incoming) {
    let added = 0;
    for (const it of incoming || []) {
      if (!it || !it.id) continue;
      if (!it.canonicalShop) {
        it.canonicalShop = canonicalShop(it.shop || '', it.shopUrl || '');
      }
      this.recordShopUrl(it);
      if (this.seenPrimaryIds.has(it.id)) continue;
      this.seenPrimaryIds.add(it.id);
      this.primaryRawItems.push(it);
      added++;
    }
    if (added > 0 || this.rawItems.length === 0) {
      this.syncCombinedRawItems();
    }
    return added;
  }

  mergeIncomingSecondaryItems(incoming) {
    if (!Array.isArray(incoming) || incoming.length === 0) return 0;
    const byId = new Map();
    for (const it of this.secondaryRawItems) {
      if (it && it.id) byId.set(it.id, it);
    }
    let added = 0;
    for (const it of incoming) {
      if (!it) continue;
      const clean = { ...it };
      delete clean._metaOrigin;
      if (!clean.canonicalShop) {
        clean.canonicalShop = canonicalShop(clean.shop || '', clean.shopUrl || '');
      }
      if (clean.id && byId.has(clean.id)) continue;
      if (clean.id) byId.set(clean.id, clean);
      this.secondaryRawItems.push(clean);
      added++;
    }
    this.secondaryCount = this.secondaryRawItems.length;
    if (this.secondaryRawItems.length > 0 && this.secondaryState !== 'off') {
      this.secondaryState = 'ready';
    }
    this.syncCombinedRawItems();
    return added;
  }

  replaceRawItems(incoming) {
    this.rawItemsEpoch++;
    this.queryGenerationId++;
    clearTimeout(this.coalesceTimer);
    this.coalesceTimer = null;
    this.abortSecondaryMetaSearch();
    this.primaryRawItems = [];
    this.secondaryRawItems = [];
    this.seenPrimaryIds.clear();
    this.secondaryState = 'off';
    this.secondaryMessage = '';
    this.secondaryCount = 0;
    this.secondaryUrl = '';
    this.rawItems = [];
    this.seenRawIds.clear();
    this.shopUrlByKey.clear();
    this.expandedShopExtras.clear();
    this.expandedModelGroups.clear();
    this.stagingBuffer.clear();
    this.appendRawItems(incoming);
    this.stagingBuffer.committedCount = this.rawItems.length;
    this.renderStagingPill();
  }

  recordOmnibusObservation(items, queryOverride = null) {
    if (!Array.isArray(items) || items.length === 0 || !this.settings) return;
    const protectedSkus = new Set();
    for (const p of this.settings.pinnedItems || []) {
      const k = getHistorySkuKeyForItem(p);
      if (k) protectedSkus.add(k);
    }
    for (const slot of this.cart?.slots || []) {
      if (slot?.historySkuKey) protectedSkus.add(slot.historySkuKey);
    }
    const accOpts = {
      accessoryStopwords: this.settings.accessoryStopwords,
      accessoryBrands: this.settings.accessoryBrands,
      accessoryPrepositions: this.settings.accessoryPrepositions,
      accessoryCategories: this.settings.accessoryCategories,
      accessoryCheckPrepositions: this.settings.accessoryCheckPrepositions,
      accessoryCheckCategory: this.settings.accessoryCheckCategory,
    };
    const effectiveQuery = queryOverride != null ? queryOverride : this.baseQuery;
    const safeItems = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || it.isSponsored || it.isUsed || it.isVatZero || it._isAccessory || it.isAccessory) continue;
      if (it._isAccessory === undefined && isLikelyAccessory(it, effectiveQuery, accOpts)) continue;
      safeItems.push(it);
    }
    if (safeItems.length === 0) return;
    recordItemsToOmnibus(safeItems, {
      trustedShops: this.settings.trustedShops || [],
      blacklistedShops: this.settings.blacklistedShops || [],
      includeDelivery: false,
      protectedSkus,
    });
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
    // Rescue Cloudflare "/" homepage redirects when a fresh (<90s) same-tab snapshot pointer exists
    if (this.pageType === 'home') {
      const ptr = peekCfPointer();
      if (ptr && ptr.site === this.adapter.id) {
        const ageMs = Date.now() - Number(ptr.ts || 0);
        if (ageMs < 90000) {
          const hopKey = `lvpp_cf_home_hop_${ptr.id}`;
          let alreadyHopped = false;
          try {
            alreadyHopped = window.sessionStorage.getItem(hopKey) === '1';
          } catch {
            alreadyHopped = false;
          }
          if (!alreadyHopped && ptr.failedUrl && ptr.failedUrl.length < 110) {
            try {
              const target = new URL(ptr.failedUrl, window.location.origin);
              if (
                target.origin === window.location.origin &&
                target.pathname !== '/' &&
                target.pathname !== ''
              ) {
                try {
                  window.sessionStorage.setItem(hopKey, '1');
                } catch {
                  // ignore
                }
                window.location.replace(target.href);
                return;
              }
            } catch {
              // fall through to manual rescue banner
            }
          }
          this.homeRescuePtr = ptr;
        } else {
          await clearCfSnapshot(ptr.id);
        }
      }
    }

    const [loadedSettings, loadedLegal, _loadedOmnibus, loadedCart, resumeSnap] = await Promise.all([
      loadSettings(),
      loadShopLegalCache(),
      loadOmnibus(),
      loadCart(),
      this.pageType === 'results'
        ? peekCfSnapshot(this.adapter.id, this.urlObj, this.baseQuery)
        : Promise.resolve(null),
    ]);

    this.settings = loadedSettings;
    this.shopLegalMap = loadedLegal instanceof Map ? loadedLegal : new Map();
    this.cart = loadedCart || { v: 1, slots: [] };
    if (resumeSnap && resumeSnap.job) {
      this.applyRestoredSnapshot(resumeSnap);
    }
    if (this.pageType === 'results' && this.primaryRawItems.length > 0) {
      this.recordOmnibusObservation(this.primaryRawItems);
    }

    syncBootCache(this.settings.enabled, this.settings.theme);
    this.injectHostToggleStyle();

    this.hostEl = document.createElement('div');
    this.hostEl.id = 'lvpp-root';
    this.applyHostTheme(this.settings.theme);
    this.shadow = this.hostEl.attachShadow({ mode: 'open' });

    attachShadowStyles(this.shadow, this.stylesCss);

    this.container = document.createElement('div');
    this.container.className = 'lvpp-shell';
    this.shadow.appendChild(this.container);

    (document.documentElement || document.body).appendChild(this.hostEl);
    this.cleanupVisualViewport = bindVisualViewportVars(this.hostEl);
    this.zoom = new HoverZoomController(this.shadow, () => Boolean(this.settings?.hoverZoom));

    this.cleanupShortcuts = bindPowerKeyboardShortcuts({
      isOverlayActive: () => this.overlayActive,
      getPageType: () => this.pageType,
      shadow: this.shadow,
      onFocusSearch: () => this.focusSearchInput(),
      onCtrlFind: () => this.handleCtrlFind(),
      onMoveSelection: (delta) => this.moveKeyboardSelection(delta),
      onOpenSelected: () => this.openSelectedKeyboardItem(),
      onPinSelected: () => this.pinSelectedKeyboardItem(),
      onHideSelectedShop: () => this.hideSelectedKeyboardShop(),
      onToggleOriginal: () => this.toggleOverlayEnabled(),
      onToggleHelp: () => this.toggleHelpPanel(),
      onEscape: (_e, target) => this.handleEscapeKey(target),
    });

    // Close operator help panel when clicking outside it inside Shadow DOM
    this.shadow.addEventListener('click', (e) => {
      const helpPanel = this.shadow.getElementById('lvpp-help-panel');
      if (!helpPanel || !helpPanel.classList.contains('is-open')) return;
      if (e.target?.closest?.('#lvpp-help-panel') || e.target?.closest?.('#lvpp-help-toggle')) return;
      helpPanel.classList.remove('is-open');
    });

    // Subscribe to Polite Fetch Gate status (Gentle Mode indicator)
    this.gateStatus = getGateStatus(this.urlObj.hostname);
    this.unsubGateStatus = subscribeGateStatus((hostKey, status) => {
      if (hostKey === this.urlObj.hostname.toLowerCase()) {
        this.gateStatus = status;
        if (this.overlayActive && this.pageType === 'results') {
          this.renderLoaderControls();
        }
      }
    });

    // If user solved security check in another tab and returned here, automatically resume once
    document.addEventListener('visibilitychange', () => {
      if (
        document.visibilityState === 'visible' &&
        this.overlayActive &&
        this.pageType === 'results' &&
        this.fetchWarning?.isChallenge &&
        !this.fetchWarning?.isRateLimit &&
        this.pendingResumeJob &&
        !this.verifyHandle &&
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
            !this.verifyHandle &&
            !this.loader.isLoading
          ) {
            this.resumePendingJob({ userInitiated: false });
          }
        }, 500);
      }
    });

    // BFCache hygiene (pagehide / pageshow, NEVER unload)
    window.addEventListener('pagehide', () => {
      this.verifyHandle?.cancel();
      this.verifyHandle = null;
      this.secondaryVerifyHandle?.cancel();
      this.secondaryVerifyHandle = null;
      this.abortSecondaryMetaSearch();
      this.cartLoader?.abort();
      this.cartLoader = null;
      clearInterval(this.cartRefreshTimer);
      this.cartRefreshTimer = null;
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    });
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) {
        this.handleBfCacheRestore();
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

    // Cross-tab ISOP cart live sync
    this.unsubCart = onCartChanged((nextCart) => {
      this.cart = nextCart || { v: 1, slots: [] };
      if (!this.overlayActive) return;
      this.updateBadges();
      this.syncCartButtonsInDom();
      const compareOpen = this.shadow?.getElementById('lvpp-compare-backdrop')?.classList.contains('is-open');
      if (compareOpen && this.activeCompareTab === 'cart') {
        this.renderCompareModalContent();
      }
    });

    // Cross-tab & popup live sync (prevents multi-tab blacklist overwrites & toggles live from popup!)
    this.unsubSettings = onSettingsChanged((nextSettings) => {
      this.settingsRevision++;
      const prevEnabled = this.settings?.enabled;
      const prevMeta = Boolean(this.settings?.metaSearchEnabled);
      this.settings = nextSettings;
      syncBootCache(this.settings.enabled, this.settings.theme);
      this.applyHostTheme(this.settings.theme);
      if (prevEnabled !== this.settings.enabled) {
        if (this.settings.enabled) this.enableOverlay();
        else this.disableOverlay();
        return;
      }
      if (!this.overlayActive) return;
      this.syncShellControls();
      if (this.pageType === 'results') {
        if (!prevMeta && this.settings.metaSearchEnabled && this.metaCaps.canCrossOriginMetaFetch && this.baseQuery) {
          this.maybeStartSecondaryMetaSearch({ userInitiated: true });
        } else if (prevMeta && !this.settings.metaSearchEnabled) {
          this.stopSecondaryMetaSearch({ clearData: true });
        }
        this.refreshView();
      } else {
        this.renderHomeSavedSearches();
        this.updateBadges();
      }
    });

    // Live sync for S+K optional host permissions granted/revoked while tab is open
    if (this.metaCaps.canCrossOriginMetaFetch) {
      const storageChanged =
        (typeof browser !== 'undefined' && browser?.storage?.onChanged) ||
        (typeof chrome !== 'undefined' && chrome?.storage?.onChanged) ||
        null;
      if (storageChanged && typeof storageChanged.addListener === 'function') {
        const onMetaPermChanged = (changes, area) => {
          if (area !== 'local') return;
          const newVal = changes?.[META_PERM_STATE_KEY]?.newValue;
          if (!newVal || typeof newVal !== 'object') return;
          if (newVal.granted === true) {
            if (
              this.overlayActive &&
              this.pageType === 'results' &&
              this.settings?.metaSearchEnabled &&
              (this.secondaryState === 'perm_revoked' || this.secondaryState === 'off')
            ) {
              this.loadSecondaryMetaSearch({ userInitiated: true, forceRefresh: true });
            }
          } else if (newVal.granted === false) {
            this.stopSecondaryMetaSearch({ clearData: true });
            this.secondaryRawItems = [];
            this.secondaryState = this.settings?.metaSearchEnabled ? 'perm_revoked' : 'off';
            this.secondaryMessage = this.settings?.metaSearchEnabled ? 'Разрешение отозвано' : '';
            this.syncCombinedRawItems();
            if (this.overlayActive && this.pageType === 'results') {
              this.refreshView();
            }
          }
        };
        storageChanged.addListener(onMetaPermChanged);
        this.unsubMetaPerm = () => {
          try {
            storageChanged.removeListener(onMetaPermChanged);
          } catch {
            // ignore
          }
        };
      }
    }

    if (this.settings.enabled) {
      this.enableOverlay();
    } else {
      this.disableOverlay();
    }

    // Clear CF resume snapshot ONLY after overlay mount succeeded without throwing!
    if (resumeSnap) {
      clearCfSnapshot(resumeSnap.id || null).catch(() => {});
    }
  }

  async handleBfCacheRestore() {
    try {
      const [latestSettings, latestLegal, _latestOmni, latestCart] = await Promise.all([
        loadSettings(),
        loadShopLegalCache(),
        loadOmnibus(),
        loadCart(),
      ]);
      this.settings = latestSettings;
      this.shopLegalMap = latestLegal instanceof Map ? latestLegal : new Map();
      this.cart = latestCart || { v: 1, slots: [] };
      syncBootCache(this.settings.enabled, this.settings.theme);
      this.applyHostTheme(this.settings.theme);
      this.gateStatus = getGateStatus(this.urlObj.hostname);

      if (this.settings.enabled && !this.overlayActive) {
        this.enableOverlay();
        return;
      }
      if (!this.settings.enabled && this.overlayActive) {
        this.disableOverlay();
        return;
      }
      if (this.overlayActive) {
        this.syncShellControls();
        if (this.pageType === 'results') {
          this.refreshView();
          this.virtualScroller?.remeasure();
        } else {
          this.renderHomeSavedSearches();
          this.updateBadges();
        }
      }
    } catch {
      // ignore BFCache restore errors
    }
  }

  applyHostTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    this.hostEl?.setAttribute('data-theme', t);
    try {
      if (this.overlayActive || document.documentElement.classList.contains('lvpp-active')) {
        document.documentElement.setAttribute('data-lvpp-theme', t);
      }
    } catch {
      // ignore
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
        min-height: 100% !important;
        background-color: #0d1117 !important;
        color-scheme: dark !important;
        overflow-x: hidden !important;
        overflow-x: clip !important;
      }
      html.lvpp-active[data-lvpp-theme="light"] {
        background-color: #f4f6fa !important;
        color-scheme: light !important;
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
    this.applyHostTheme(this.settings.theme);
    if (this.pageType === 'home') {
      this.renderHome();
    } else {
      this.renderResultsShell();
      this.observeHeaderHeight();
      this.renderRelated();
      this.renderParserWarning();
      this.renderFetchWarning();
      this.renderStagingPill();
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

      if (
        this.settings.metaSearchEnabled &&
        this.metaCaps.canCrossOriginMetaFetch &&
        this.baseQuery &&
        this.secondaryState === 'off'
      ) {
        this.maybeStartSecondaryMetaSearch({ userInitiated: false });
      }
    }
  }

  disableOverlay() {
    this.overlayActive = false;
    document.documentElement.classList.remove('lvpp-active');
    document.documentElement.removeAttribute('data-lvpp-theme');
    this.container.classList.add('is-disabled');
    clearTimeout(this.hashDebounceTimer);
    this.hashDebounceTimer = null;
    clearTimeout(this.filterDebounceTimer);
    this.filterDebounceTimer = null;
    clearTimeout(this.toastTimer);
    this.toastTimer = null;
    clearTimeout(this.visibilityResumeTimer);
    this.visibilityResumeTimer = null;
    clearTimeout(this.coalesceTimer);
    this.coalesceTimer = null;
    clearInterval(this.cartRefreshTimer);
    this.cartRefreshTimer = null;
    this.headerResizeObserver?.disconnect();
    this.headerResizeObserver = null;
    this.gridResizeObserver?.disconnect();
    this.gridResizeObserver = null;
    this.destroyVirtualScroller();
    this.loader.abort();
    this.abortSecondaryMetaSearch();
    this.cartLoader?.abort();
    this.cartLoader = null;
    this.cartRefreshBusy = false;
    this.verifyHandle?.cancel();
    this.verifyHandle = null;
    this.secondaryVerifyHandle?.cancel();
    this.secondaryVerifyHandle = null;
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

  unmount() {
    this.queryGenerationId++;
    this.disableOverlay();
    this.unsubCart?.();
    this.unsubCart = null;
    this.unsubSettings?.();
    this.unsubSettings = null;
    this.unsubMetaPerm?.();
    this.unsubMetaPerm = null;
    this.unsubGateStatus?.();
    this.unsubGateStatus = null;
    this.cleanupShortcuts?.();
    this.cleanupShortcuts = null;
    this.cleanupVisualViewport?.();
    this.cleanupVisualViewport = null;
    this.hostEl?.remove();
    this.hostEl = null;
  }

  async persistSettings() {
    syncBootCache(this.settings.enabled, this.settings.theme);
    const rev = ++this.settingsRevision;
    const saved = await saveSettings(this.settings);
    if (rev === this.settingsRevision) {
      this.settings = saved;
    }
  }

  async toggleOverlayEnabled() {
    if (!this.settings) return;
    this.settings.enabled = !this.settings.enabled;
    await this.persistSettings();
    if (this.settings.enabled) this.enableOverlay();
    else this.disableOverlay();
  }

  focusSearchInput() {
    if (this.pageType === 'home') {
      const homeInput = this.shadow?.getElementById('lvpp-home-input');
      if (homeInput) {
        homeInput.focus();
        try {
          homeInput.select();
        } catch {
          // ignore
        }
      }
      return;
    }
    const localInput = this.shadow?.getElementById('lvpp-local-filter-input');
    const mainInput = this.shadow?.getElementById('lvpp-main-search-input');
    const target = this.shadow?.activeElement === localInput && mainInput ? mainInput : localInput;
    if (target) {
      target.focus();
      try {
        target.select();
      } catch {
        // ignore
      }
    }
  }

  handleCtrlFind() {
    if (this.pageType !== 'results' || !this.overlayActive) return false;
    const localInput = this.shadow?.getElementById('lvpp-local-filter-input');
    if (!localInput) return false;
    localInput.focus();
    try {
      localInput.select();
    } catch {
      // ignore
    }
    const totalVisible = this.lastPipeline?.stats?.totalVisible ?? this.renderedPageItems.length;
    if (this.virtualScroller?.isVirtualized()) {
      this.showToast(
        `Фильтр LVPP ищет по всем ${totalVisible} товарам · Ctrl+F ещё раз → поиск браузера`,
        {
          label: 'Показать все в DOM',
          onClick: () => {
            this.virtualBypass = true;
            this.renderActiveFilters();
            this.renderResultsList();
          },
        },
        6000
      );
    } else {
      this.showToast('Фильтр LVPP ищет по всей выдаче · Ctrl+F ещё раз → поиск браузера', null, 4000);
    }
    return true;
  }

  destroyVirtualScroller() {
    if (this.virtualScroller) {
      this.virtualScroller.destroy();
      this.virtualScroller = null;
    }
    this.vsBodyEl = null;
    this.vsHostMode = '';
    this.itemIdxToRowKey.clear();
  }

  computeGridCols() {
    const mount = this.shadow?.getElementById('lvpp-results-mount');
    let width = mount?.clientWidth || mount?.getBoundingClientRect?.().width || 0;
    if (!(width > 0)) {
      const vw = window.innerWidth || 1200;
      width = vw > 1024 ? Math.max(320, Math.min(1600, vw) - 320) : Math.max(280, vw - 24);
    }
    if (width <= 640) return 2;
    return Math.max(1, Math.floor((width + 12) / 237));
  }

  observeResultsGridWidth() {
    this.gridResizeObserver?.disconnect();
    this.gridResizeObserver = null;
    const resultsMount = this.shadow?.getElementById('lvpp-results-mount');
    if (!resultsMount) return;
    this.gridCols = this.computeGridCols();
    if (typeof ResizeObserver === 'function') {
      this.gridResizeObserver = new ResizeObserver(() => {
        if (!this.overlayActive || this.pageType !== 'results') return;
        const nextCols = this.computeGridCols();
        if (nextCols !== this.gridCols) {
          this.gridCols = nextCols;
          if (this.settings?.viewMode === 'grid' && this.lastPipeline?.items?.length > 0) {
            this.renderResultsList();
          }
        }
      });
      this.gridResizeObserver.observe(resultsMount);
    }
  }

  toggleHelpPanel() {
    if (this.pageType !== 'results') return;
    this.shadow?.getElementById('lvpp-help-panel')?.classList.toggle('is-open');
  }

  handleEscapeKey(target) {
    this.shadow?.getElementById('lvpp-settings-backdrop')?.classList.remove('is-open');
    this.shadow?.getElementById('lvpp-compare-backdrop')?.classList.remove('is-open');
    this.shadow?.getElementById('lvpp-ptac-backdrop')?.classList.remove('is-open');
    this.shadow?.getElementById('lvpp-sidebar')?.classList.remove('is-drawer-open');
    this.shadow?.getElementById('lvpp-drawer-backdrop')?.classList.remove('is-open');
    this.shadow?.getElementById('lvpp-help-panel')?.classList.remove('is-open');
    this.zoom?.hidePopover();
    this.zoom?.closeLightbox();
    if (target && typeof target.blur === 'function') {
      const tag = String(target.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        target.blur();
      }
    }
    if (this.kbdFocusIdx >= 0) {
      this.kbdFocusIdx = -1;
      this.applyKeyboardFocusRing();
    }
  }

  moveKeyboardSelection(delta) {
    if (!this.renderedPageItems.length) return;
    this.stagingBuffer.markInteraction();
    if (this.kbdFocusIdx < 0) {
      this.kbdFocusIdx = delta > 0 ? 0 : this.renderedPageItems.length - 1;
    } else {
      this.kbdFocusIdx = Math.max(0, Math.min(this.renderedPageItems.length - 1, this.kbdFocusIdx + delta));
    }
    this.applyKeyboardFocusRing();
  }

  applyKeyboardFocusRing() {
    const mount = this.shadow?.getElementById('lvpp-results-mount');
    if (!mount) return;
    if (this.kbdFocusIdx >= 0 && this.kbdFocusIdx < this.renderedPageItems.length && this.virtualScroller?.isVirtualized()) {
      const rowKey = this.itemIdxToRowKey.get(this.kbdFocusIdx);
      if (rowKey != null) {
        this.virtualScroller.scrollToRowKey(rowKey, { align: 'nearest' });
      }
    }
    mount.querySelectorAll('.is-kbd-focus').forEach((el) => el.classList.remove('is-kbd-focus'));
    if (this.kbdFocusIdx < 0 || this.kbdFocusIdx >= this.renderedPageItems.length) return;
    const el = mount.querySelector(`[data-item-idx="${this.kbdFocusIdx}"]`);
    if (el) {
      el.classList.add('is-kbd-focus');
      if (!this.virtualScroller?.isVirtualized()) {
        try {
          el.scrollIntoView({ block: 'nearest' });
        } catch {
          // ignore
        }
      }
    }
  }

  openSelectedKeyboardItem() {
    if (this.kbdFocusIdx < 0 || this.kbdFocusIdx >= this.renderedPageItems.length) return false;
    const item = this.renderedPageItems[this.kbdFocusIdx];
    if (!item || !item.url) return false;
    window.open(item.url, '_blank', 'noopener,noreferrer');
    return true;
  }

  pinSelectedKeyboardItem() {
    if (this.kbdFocusIdx < 0 || this.kbdFocusIdx >= this.renderedPageItems.length) return false;
    const item = this.renderedPageItems[this.kbdFocusIdx];
    if (!item) return false;
    const rowEl = this.shadow?.querySelector(`[data-item-idx="${this.kbdFocusIdx}"]`);
    const pinBtn = rowEl?.querySelector?.('[data-pin-id]') || null;
    this.togglePinItem(item.id, pinBtn);
    return true;
  }

  hideSelectedKeyboardShop() {
    if (this.kbdFocusIdx < 0 || this.kbdFocusIdx >= this.renderedPageItems.length) return false;
    const item = this.renderedPageItems[this.kbdFocusIdx];
    if (!item) return false;
    const shopKey = item.canonicalShop || canonicalShop(item.shop || '', item.shopUrl || '') || (item.shop || '').toLowerCase();
    if (!shopKey) return false;
    if (!this.sessionHiddenShops.includes(shopKey)) {
      this.flushStagedSilently();
      this.sessionHiddenShops = [...this.sessionHiddenShops, shopKey];
      this.refreshView();
      this.showToast(`Магазин «${item.shop || shopKey}» скрыт в этом поиске`, {
        label: 'Отменить',
        onClick: () => {
          this.sessionHiddenShops = this.sessionHiddenShops.filter((s) => s !== shopKey);
          this.refreshView();
        },
      });
    }
    return true;
  }

  navigateToSearch(rawInput, targetSite = null) {
    const raw = String(rawInput || '').trim();
    if (!raw) return;

    this.queryGenerationId++;
    this.abortSecondaryMetaSearch();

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
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'open-cart' }, id: 'lvpp-cart-btn', title: 'Корзина (оптимизатор доставки ISOP)' },
            '🛒 Корзина (',
            h('span', { id: 'lvpp-cart-badge' }, this.cart.slots.length),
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
            '. Скрытых магазинов в ЧС: ',
            h('b', { id: 'lvpp-home-bl-cnt' }, this.settings.blacklistedShops.length),
            '.'
          )
        ),
        this.homeRescuePtr
          ? h(
              'div',
              { className: 'lvpp-junk-banner' },
              h(
                'div',
                { className: 'lvpp-junk-banner-text' },
                h('b', null, 'Проверка пройдена'),
                this.homeRescuePtr.baseQuery
                  ? ` — можно вернуться к поиску «${this.homeRescuePtr.baseQuery}».`
                  : ' — можно вернуться к прерванному поиску.'
              ),
              h(
                'div',
                { className: 'lvpp-junk-banner-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'lvpp-btn lvpp-btn-sm lvpp-btn-primary',
                    onClick: () => {
                      if (this.homeRescuePtr?.failedUrl && this.homeRescuePtr.failedUrl.length < 110) {
                        window.location.href = this.homeRescuePtr.failedUrl;
                      } else if (this.homeRescuePtr?.baseQuery) {
                        this.navigateToSearch(this.homeRescuePtr.baseQuery);
                      }
                    },
                  },
                  'Вернуться к поиску →'
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'lvpp-btn lvpp-btn-sm',
                    onClick: async () => {
                      const id = this.homeRescuePtr?.id || null;
                      this.homeRescuePtr = null;
                      await clearCfSnapshot(id);
                      this.renderHome();
                    },
                  },
                  '✕'
                )
              )
            )
          : null,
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
    this.destroyVirtualScroller();
    const otherName = this.adapter.id === 'salidzini' ? 'KurPirkt' : 'Salidzini';

    const helpOps = [
      ['"ddr5 6000"', 'Точная фраза', '"ddr5 6000"'],
      ['-sodimm', 'Исключить слово', '-sodimm -case'],
      ['(6000 | 5600)', 'Логическое ИЛИ', '(6000 | 5600)'],
      ['price:50..300', 'Диапазон цены', 'price:50..300'],
      ['-shop:joom', 'Скрыть магазин', '-shop:joom,temu'],
      ['shop:dateks,1a', 'Только магазины', 'shop:dateks,1a'],
      ['stock:yes', 'Только в наличии', 'stock:yes'],
      ['fast:yes', 'Быстрая доставка', 'fast:yes'],
      ['-pvn0', 'Без PVN 0%', '-pvn0'],
      ['pickup:yes', 'Самовывоз', 'pickup:yes'],
      ['days<=2', 'Срок доставки', 'days<=2'],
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
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'open-cart' }, id: 'lvpp-cart-btn', title: 'Корзина (оптимизатор доставки ISOP)' },
            '🛒 ',
            h('span', { id: 'lvpp-cart-badge' }, this.cart.slots.length)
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
            { className: `lvpp-local-filter-box ${this.localQuery.trim() ? 'has-value' : ''}`, id: 'lvpp-local-filter-box' },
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
            h('kbd', { className: 'lvpp-kbd-hint', 'aria-hidden': 'true' }, '/'),
            h(
              'button',
              { type: 'button', className: 'lvpp-help-btn', id: 'lvpp-help-toggle', title: 'Шпаргалка по операторам (?)' },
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
          ),
          h(
            'div',
            { className: 'lvpp-small lvpp-muted', style: { marginTop: '8px' } },
            h('b', null, 'Клавиши: '),
            h('code', null, '/'),
            ' или ',
            h('code', null, 'Ctrl+F'),
            ' фильтр · ',
            h('code', null, 'j/k'),
            ' выбор строки · ',
            h('code', null, 'o'),
            '/',
            h('code', null, 'Enter'),
            ' открыть · ',
            h('code', null, 'p'),
            ' отложить · ',
            h('code', null, 'x'),
            ' скрыть магазин · ',
            h('code', null, 'Shift+O'),
            ' оригинал · ',
            h('code', null, '?'),
            ' справка'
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
        { className: 'lvpp-panel lvpp-card lvpp-facets-card', id: 'lvpp-facets-card', style: { display: 'none' } },
        h(
          'div',
          { className: 'lvpp-panel-head' },
          h('span', { className: 'lvpp-panel-title' }, 'Характеристики'),
          h('button', { type: 'button', className: 'lvpp-link-btn', id: 'lvpp-facets-reset', style: { display: 'none' } }, 'Сбросить')
        ),
        h('div', { id: 'lvpp-facets-mount' })
      ),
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
      ),
      h(
        'div',
        { className: 'lvpp-sidebar-mobile-footer' },
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-btn lvpp-btn-primary',
            id: 'lvpp-drawer-apply-btn',
            style: { width: '100%' },
          },
          'Показать товары'
        )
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
      ['unit_price_asc', 'Цена за ед. ↑'],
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
      h('div', { id: 'lvpp-parser-warning-mount' }),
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
      h('button', {
        type: 'button',
        className: 'lvpp-staging-pill',
        id: 'lvpp-staging-pill',
        onClick: () => this.flushStagedItems({ refresh: true, scrollIfAbove: true }),
      }),
      h('div', { className: 'lvpp-toast', id: 'lvpp-toast' })
    );

    this.bindCommonHeaderEvents();
    this.bindResultsShellEvents();
    this.bindModalEvents();
    this.observeResultsGridWidth();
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
        { className: 'lvpp-modal lvpp-compare-modal', style: { maxWidth: '920px' } },
        h(
          'div',
          { className: 'lvpp-modal-head lvpp-compare-head' },
          h(
            'div',
            { className: 'lvpp-modal-tabs', role: 'tablist' },
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: `lvpp-modal-tab ${this.activeCompareTab === 'diff' ? 'is-active' : ''}`,
                id: 'lvpp-tab-diff',
                dataset: { compareTab: 'diff' },
              },
              'Сравнить (Diff) · ',
              h('span', { id: 'lvpp-tab-diff-cnt' }, this.settings.pinnedItems.length)
            ),
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: `lvpp-modal-tab ${this.activeCompareTab === 'cart' ? 'is-active' : ''}`,
                id: 'lvpp-tab-cart',
                dataset: { compareTab: 'cart' },
              },
              'Корзина (ISOP) · ',
              h('span', { id: 'lvpp-tab-cart-cnt' }, this.cart.slots.length)
            )
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
            h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger', id: 'lvpp-clear-pinned' }, 'Очистить всё'),
            h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-sm', dataset: { closeModal: 'compare' } }, '✕')
          )
        ),
        h('div', { className: 'lvpp-modal-body', id: 'lvpp-compare-body' })
      )
    );

    const ptacModal = h(
      'div',
      { className: 'lvpp-backdrop', id: 'lvpp-ptac-backdrop' },
      h(
        'div',
        { className: 'lvpp-modal', style: { maxWidth: '580px' } },
        h(
          'div',
          { className: 'lvpp-modal-head' },
          h('h3', { id: 'lvpp-ptac-title' }, 'Сведения реестра PTAC'),
          h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-sm', dataset: { closeModal: 'ptac' } }, '✕')
        ),
        h('div', { className: 'lvpp-modal-body', id: 'lvpp-ptac-body' })
      )
    );

    return [settingsModal, compareModal, ptacModal];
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
      this.applyHostTheme(this.settings.theme);
      await this.persistSettings();
      const btn = this.shadow.querySelector('[data-action="toggle-theme"]');
      if (btn) mountChildren(btn, icon(this.settings.theme === 'dark' ? 'sun' : 'moon'));
    });

    this.shadow.querySelector('[data-action="open-settings"]')?.addEventListener('click', () => {
      this.openSettingsModal();
    });

    this.shadow.querySelector('[data-action="open-compare"]')?.addEventListener('click', () => {
      this.openCompareModal('diff');
    });

    this.shadow.querySelector('[data-action="open-cart"]')?.addEventListener('click', () => {
      this.openCompareModal('cart');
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
    const localBox = this.shadow.getElementById('lvpp-local-filter-box');
    const localInput = this.shadow.getElementById('lvpp-local-filter-input');
    const localClear = this.shadow.getElementById('lvpp-local-filter-clear');
    const syncLocalBoxHasValue = () => {
      localBox?.classList.toggle('has-value', Boolean((localInput?.value || '').trim()));
    };
    localInput?.addEventListener('input', () => {
      this.localQuery = localInput.value;
      syncLocalBoxHasValue();
      this.flushStagedSilently();
      this.currentPage = 1;
      this.scheduleWriteHash(this.localQuery);
      this.scheduleRefresh();
    });
    localInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.localQuery = localInput.value;
        syncLocalBoxHasValue();
        this.flushStagedSilently();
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
      syncLocalBoxHasValue();
      this.flushStagedSilently();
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
      syncLocalBoxHasValue();
      this.flushStagedSilently();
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
    this.shadow.getElementById('lvpp-drawer-apply-btn')?.addEventListener('click', () => toggleDrawer(false));
    drawerBg?.addEventListener('click', () => toggleDrawer(false));

    // Parametric facets delegated click & reset
    this.shadow.getElementById('lvpp-facets-reset')?.addEventListener('click', () => {
      this.selectedFacets = Object.create(null);
      this.flushStagedSilently();
      this.currentPage = 1;
      this.refreshView();
    });
    this.shadow.getElementById('lvpp-facets-mount')?.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-facet-key][data-facet-val]');
      if (!chip) return;
      const key = chip.getAttribute('data-facet-key');
      const val = chip.getAttribute('data-facet-val');
      if (!key || !val) return;
      let set = this.selectedFacets[key];
      if (!set) {
        set = new Set();
        this.selectedFacets[key] = set;
      }
      if (set.has(val)) {
        set.delete(val);
        if (set.size === 0) delete this.selectedFacets[key];
      } else {
        set.add(val);
      }
      this.flushStagedSilently();
      this.currentPage = 1;
      this.refreshView();
    });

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
      this.flushStagedSilently();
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
    this.shadow.getElementById('lvpp-rating-seg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-min-rating]');
      if (!btn) return;
      this.settings.minRating = Number(btn.getAttribute('data-min-rating')) || 0;
      this.flushStagedSilently();
      this.syncShellControls();
      this.currentPage = 1;
      this.refreshView();
      this.persistSettings().catch(() => {});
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
      this.flushStagedSilently();
      this.currentPage = 1;
      this.refreshView();
    });

    // Shop list delegated events
    this.shadow.getElementById('lvpp-shop-list-mount')?.addEventListener('click', async (e) => {
      const ptacBtn = e.target.closest('[data-ptac-shop]');
      if (ptacBtn) {
        e.preventDefault();
        e.stopPropagation();
        const key = ptacBtn.getAttribute('data-ptac-shop') || '';
        const label = ptacBtn.getAttribute('data-ptac-title') || key;
        const legal = this.shopLegalMap.get(key) || getCachedShopLegal(key) || null;
        const url = this.shopUrlByKey.get(key) || '';
        const match =
          matchPtacShop(key, url, legal?.regNr || null) ||
          (label && label !== key ? matchPtacShop(label, url, legal?.regNr || null) : null);
        if (match) this.openPtacModal(match, label, legal);
        return;
      }

      const checkBtn = e.target.closest('[data-check-ptac-shop]');
      if (checkBtn) {
        e.preventDefault();
        e.stopPropagation();
        const key = checkBtn.getAttribute('data-check-ptac-shop') || '';
        const url = checkBtn.getAttribute('data-check-ptac-url') || this.shopUrlByKey.get(key) || '';
        if (!key || !url) return;
        const prevText = checkBtn.textContent;
        checkBtn.disabled = true;
        checkBtn.textContent = '…';
        const info = await resolveShopLegalInfo(key, url);
        checkBtn.disabled = false;
        if (!info) {
          checkBtn.textContent = prevText;
          this.showToast('Не удалось загрузить карточку магазина (проверьте доступность или попробуйте позже)');
          return;
        }
        this.shopLegalMap.set(key, info);
        this.refreshView();
        const ptac = matchPtacShop(key, url, info.regNr);
        if (ptac) {
          this.openPtacModal(ptac, key, info);
          this.showToast(`⚠ ${info.legalName || key}${info.regNr ? ` (${info.regNr})` : ''} — найдено в реестре PTAC`, null, 6000);
        } else if (info.regNr || info.legalName) {
          const parts = [info.legalName || key];
          if (info.regNr) parts.push(`Reģ.nr. ${info.regNr}`);
          parts.push('в реестре PTAC не найден');
          this.showToast(parts.join(' · '), null, 5500);
        } else {
          this.showToast(`Карточка «${key}» проверена — Reģ.nr. на странице не указан`);
        }
        return;
      }

      const onlyBtn = e.target.closest('[data-shop-only]');
      if (onlyBtn) {
        const key = onlyBtn.getAttribute('data-shop-only');
        const canonBlacklist = this.settings.blacklistedShops.map((s) => canonicalShop(s) || s);
        if (!this.bypassBlacklist && canonBlacklist.includes(key)) {
          this.showToast(`Магазин «${key}» в ЧС — сначала уберите его из ЧС`, {
            label: 'Убрать из ЧС',
            onClick: () => this.toggleBlacklistShop(key),
          });
          return;
        }
        this.flushStagedSilently();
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
        this.flushStagedSilently();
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
    this.shadow.getElementById('lvpp-perpage-select')?.addEventListener('change', (e) => {
      this.settings.perPage = Number(e.target.value);
      this.currentPage = 1;
      this.refreshView();
      this.persistSettings().catch(() => {});
    });

    this.shadow.getElementById('lvpp-sort-select')?.addEventListener('change', (e) => {
      this.settings.sortBy = e.target.value;
      this.flushStagedSilently();
      this.currentPage = 1;
      this.refreshView();
      this.persistSettings().catch(() => {});
    });

    this.shadow.getElementById('lvpp-view-seg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-view]');
      if (!btn) return;
      this.settings.viewMode = btn.getAttribute('data-view');
      this.syncShellControls();
      this.renderResultsList();
      this.persistSettings().catch(() => {});
    });

    // Track user interactions inside results container for Zero-CLS StagingBuffer
    const resultsMount = this.shadow.getElementById('lvpp-results-mount');
    const markUserActive = () => this.stagingBuffer.markInteraction();
    resultsMount?.addEventListener('pointerdown', markUserActive, { passive: true });
    resultsMount?.addEventListener('wheel', markUserActive, { passive: true });
    resultsMount?.addEventListener('keydown', markUserActive);

    // Delegated results actions
    resultsMount?.addEventListener('click', async (e) => {
      const ptacBtn = e.target.closest('[data-ptac-shop]');
      if (ptacBtn) {
        e.preventDefault();
        e.stopPropagation();
        const key = ptacBtn.getAttribute('data-ptac-shop') || '';
        const label = ptacBtn.getAttribute('data-ptac-title') || key;
        const legal = this.shopLegalMap.get(key) || getCachedShopLegal(key) || null;
        const url = this.shopUrlByKey.get(key) || '';
        const match =
          matchPtacShop(key, url, legal?.regNr || null) ||
          (label && label !== key ? matchPtacShop(label, url, legal?.regNr || null) : null);
        if (match) this.openPtacModal(match, label, legal);
        return;
      }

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

      const cartBtn = e.target.closest('[data-cart-id]');
      if (cartBtn) {
        e.preventDefault();
        e.stopPropagation();
        await this.toggleCartItem(cartBtn.getAttribute('data-cart-id'), cartBtn);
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

      const modelBtn = e.target.closest('[data-expand-model]');
      if (modelBtn) {
        e.preventDefault();
        const key = modelBtn.getAttribute('data-expand-model');
        if (this.expandedModelGroups.has(key)) this.expandedModelGroups.delete(key);
        else this.expandedModelGroups.add(key);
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
        await this.resetAllFilters();
      }
    });

    // Quick chips delegated events
    this.shadow.getElementById('lvpp-chips-mount')?.addEventListener('click', async (e) => {
      if (e.target.closest('#lvpp-meta-search-chip')) {
        await this.toggleMetaSearch();
        return;
      }
      const metaActionBtn = e.target.closest('[data-meta-action]');
      if (metaActionBtn) {
        await this.handleMetaStatusAction(metaActionBtn.getAttribute('data-meta-action'));
        return;
      }
      if (e.target.closest('#lvpp-variants-btn')) {
        await this.fetchSmartVariants();
        return;
      }
      const modeBtn = e.target.closest('[data-toggle-delivery-mode]');
      if (modeBtn) {
        this.settings.deliveryMode = this.settings.deliveryMode === 'pickup' ? 'courier' : 'pickup';
        this.flushStagedSilently();
        this.currentPage = 1;
        this.refreshView();
        this.persistSettings().catch(() => {});
        return;
      }
      const chip = e.target.closest('[data-toggle-setting]');
      if (!chip) return;
      const key = chip.getAttribute('data-toggle-setting');
      this.settings[key] = !this.settings[key];
      if (key === 'groupByModel') this.expandedModelGroups.clear();
      this.flushStagedSilently();
      this.currentPage = 1;
      this.refreshView();
      this.persistSettings().catch(() => {});
    });
    this.shadow.getElementById('lvpp-chips-mount')?.addEventListener('change', (e) => {
      if (e.target.id === 'lvpp-maxpershop-select') {
        this.settings.maxPerShop = Number(e.target.value) || 0;
        this.expandedShopExtras.clear();
        this.flushStagedSilently();
        this.currentPage = 1;
        this.refreshView();
        this.persistSettings().catch(() => {});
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

    ['settings', 'compare', 'ptac'].forEach((which) => {
      const bg = this.shadow.getElementById(`lvpp-${which}-backdrop`);
      bg?.addEventListener('click', (e) => {
        if (e.target === bg) bg.classList.remove('is-open');
      });
    });

    this.shadow.querySelectorAll('[data-compare-tab]').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        const nextTab = tabBtn.getAttribute('data-compare-tab');
        if (nextTab === 'diff' || nextTab === 'cart') {
          this.activeCompareTab = nextTab;
          this.renderCompareModalContent();
        }
      });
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
      },
      { isUserInitiated: userInitiated }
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
      const stateObj = safeHistoryState({ lvppServerMin: cleanMin });
      if (pushHistory) window.history.pushState(stateObj, '', targetHref);
      else window.history.replaceState(stateObj, '', targetHref);
    } catch {
      // ignore
    }

    this.loader.setBaseUrl(this.urlObj.href);
    this.loader.markPageLoaded(1);
    this.replaceRawItems(step1.parsed.items || []);
    this.recordOmnibusObservation(this.primaryRawItems);
    this.totalUpstreamPages = Math.max(1, step1.parsed.totalPages || 1);
    if (step1.parsed.totalItems != null) this.totalUpstreamItems = step1.parsed.totalItems;
    if (step1.parsed.siteLowPrice != null) this.siteLowPrice = step1.parsed.siteLowPrice;
    if (step1.parsed.siteHighPrice != null) this.siteHighPrice = step1.parsed.siteHighPrice;
    this.refreshView();

    if (this.settings.metaSearchEnabled && this.metaCaps.canCrossOriginMetaFetch && this.baseQuery) {
      this.maybeStartSecondaryMetaSearch({ userInitiated: false });
    }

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
        if (parsed.items?.length) {
          this.appendRawItems(parsed.items);
          this.recordOmnibusObservation(parsed.items);
          this.stagingBuffer.committedCount = this.rawItems.length;
        }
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
      },
      { isUserInitiated: userInitiated }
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
      const desktopPopup = canUseDesktopVerifyPopup();
      const whereText = err.pageNum ? `на стр. ${err.pageNum}` : 'при загрузке';
      this.showToast(
        `Сайт запросил проверку безопасности ${whereText}`,
        {
          label: desktopPopup ? 'Пройти проверку' : 'Пройти в этой вкладке',
          onClick: () => {
            if (desktopPopup) this.startSecurityVerification(err);
            else this.navigateSameTabForChallenge(err.url, this.pendingResumeJob);
          },
        },
        10000
      );
    }
  }

  buildResumeSnapshotPayload(job) {
    const secId = getSecondaryAdapter(this.adapter).id;
    const primaryStaged = this.stagingBuffer.stagedItems.filter(
      (it) => it && it._metaOrigin !== 'secondary' && it.source !== secId
    );
    const allItems = [...this.primaryRawItems, ...primaryStaged];
    return {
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
      items: allItems.map(compactItemForSnapshot),
      job,
    };
  }

  async navigateSameTabForChallenge(failedUrl, job = null) {
    const target = failedUrl || this.fetchWarning?.url;
    if (!target) return;
    const effectiveJob = job || this.pendingResumeJob || {
      kind: 'pages',
      pages: this.fetchWarning?.pageNum ? [this.fetchWarning.pageNum] : [],
      loadAll: false,
      failedUrl: target,
      pageNum: this.fetchWarning?.pageNum || null,
    };
    this.verifyHandle?.cancel();
    this.verifyHandle = null;
    await saveCfSnapshot(this.buildResumeSnapshotPayload(effectiveJob));
    let navUrl = target;
    if (effectiveJob.kind === 'jump') {
      const hash = encodeHashFilter(this.localQuery);
      if (hash && !navUrl.includes('#')) {
        navUrl = `${navUrl}#${hash}`;
      }
    }
    window.location.href = navUrl;
  }

  startSecurityVerification(err) {
    const targetUrl = err?.url || this.fetchWarning?.url;
    if (!targetUrl) return;

    if (!canUseDesktopVerifyPopup()) {
      this.navigateSameTabForChallenge(targetUrl, this.pendingResumeJob);
      return;
    }

    this.verifyHandle?.cancel();
    this.verifyHandle = null;
    const failedPageNum = err?.pageNum || this.fetchWarning?.pageNum || null;

    // MUST execute synchronously inside user click handler (no await before openVerifyPopup)
    this.verifyHandle = openVerifyPopup(targetUrl, this.adapter.id, {
      onPopupBlocked: () => {
        this.verifyHandle = null;
        this.showToast('Всплывающее окно заблокировано — переходим в эту вкладку...');
        this.navigateSameTabForChallenge(targetUrl, this.pendingResumeJob);
      },
      onCleared: ({ finalUrl, parsed }) => {
        this.verifyHandle = null;
        this.handleVerifyPopupCleared({ finalUrl, parsed, failedPageNum });
      },
      onManualClose: ({ elapsedMs }) => {
        this.verifyHandle = null;
        if (
          elapsedMs >= 2000 &&
          this.overlayActive &&
          this.pendingResumeJob &&
          !this.loader.isLoading
        ) {
          this.resumePendingJob({ userInitiated: false });
        }
      },
    });
  }

  handleVerifyPopupCleared({ finalUrl, parsed, failedPageNum }) {
    const activeJob = this.pendingResumeJob;
    this.autoProbedOnReturn = false;
    clearHostCooldown(this.urlObj.hostname);
    this.fetchWarning = null;
    this.renderFetchWarning();

    if (activeJob?.kind === 'jump') {
      const cleanMin =
        activeJob.minPrice != null && Number(activeJob.minPrice) >= 1
          ? Math.floor(Number(activeJob.minPrice))
          : null;
      this.pendingResumeJob = null;

      let parsedFinalUrl = null;
      try {
        if (finalUrl) parsedFinalUrl = new URL(finalUrl);
      } catch {
        parsedFinalUrl = null;
      }
      const isHomepageRedirect =
        parsedFinalUrl != null &&
        (parsedFinalUrl.pathname === '/' || parsedFinalUrl.pathname === '/index.php') &&
        !parsedFinalUrl.searchParams.get('q') &&
        !(parsed?.items?.length > 0);

      if (!parsedFinalUrl || isHomepageRedirect) {
        // Cloudflare redirected the popup to homepage "/" instead of the jumped search URL — re-fetch the intended jump cleanly!
        this.showToast('Проверка пройдена — загружаем запрошенную выдачу...');
        this.jumpToServerMinPrice(cleanMin ?? 0, { pushHistory: true, userInitiated: false });
        return;
      }

      this.urlObj = parsedFinalUrl;
      this.initialPageNum = 1;
      this.serverMinPrice = cleanMin;
      this.priceMin = cleanMin;
      const pMinEl = this.shadow?.getElementById('lvpp-price-min');
      if (pMinEl) pMinEl.value = cleanMin != null ? String(cleanMin) : '';
      this.currentPage = 1;
      this.serverPageCapReached = false;
      this.variantsFetched = [];
      this.loader.loadedVariants.clear();

      try {
        const hash = encodeHashFilter(this.localQuery);
        const cleanBase = this.urlObj.href.split('#')[0];
        const targetHref = hash ? `${cleanBase}#${hash}` : cleanBase;
        window.history.pushState(safeHistoryState({ lvppServerMin: cleanMin }), '', targetHref);
      } catch {
        // ignore
      }

      this.loader.setBaseUrl(this.urlObj.href);
      this.loader.markPageLoaded(1);
      this.replaceRawItems(parsed?.items || []);
      this.recordOmnibusObservation(this.primaryRawItems);
      this.totalUpstreamPages = Math.max(1, parsed?.totalPages || 1);
      if (parsed?.totalItems != null) this.totalUpstreamItems = parsed.totalItems;
      if (parsed?.siteLowPrice != null) this.siteLowPrice = parsed.siteLowPrice;
      if (parsed?.siteHighPrice != null) this.siteHighPrice = parsed.siteHighPrice;
      this.refreshView();
      this.showToast('Проверка пройдена — продолжаем загрузку...');

      if (this.settings.metaSearchEnabled && this.metaCaps.canCrossOriginMetaFetch && this.baseQuery) {
        this.maybeStartSecondaryMetaSearch({ userInitiated: false });
      }

      const desiredTotal = Math.min(
        this.totalUpstreamPages,
        Math.max(1, Math.min(3, this.settings.autoLoadPages || 1))
      );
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
        if (finalUrl) {
          const u = new URL(finalUrl);
          const q = (u.searchParams.get('q') || '').trim();
          if (q && q.toLowerCase() !== this.baseQuery.trim().toLowerCase()) {
            this.loader.loadedVariants.add(q.toLowerCase());
            if (!this.variantsFetched.includes(q)) {
              this.variantsFetched.push(q);
            }
          }
        }
      } catch {
        // ignore
      }
      this.refreshView();
      this.showToast('Проверка пройдена — продолжаем загрузку...');
      this.resumePendingJob({ userInitiated: false });
      return;
    }

    if (parsed?.items?.length) {
      const organicCount = parsed.items.filter((i) => !i.isSponsored).length;
      if (failedPageNum && (failedPageNum === 1 || organicCount > 0)) {
        this.loader.markPageLoaded(failedPageNum);
      }
      this.appendRawItems(parsed.items);
      this.recordOmnibusObservation(parsed.items);
      this.stagingBuffer.committedCount = this.rawItems.length;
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
  }

  async resumePendingJob({ userInitiated = true } = {}) {
    if (userInitiated) this.autoProbedOnReturn = false;
    const job = this.pendingResumeJob;
    const wasChallenge = Boolean(this.fetchWarning?.isChallenge && !this.fetchWarning?.isRateLimit);
    const warnPage = this.fetchWarning?.pageNum || null;
    if (wasChallenge || userInitiated) {
      clearHostCooldown(this.urlObj.hostname);
    }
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

  renderParserWarning() {
    const mount = this.shadow?.getElementById('lvpp-parser-warning-mount');
    if (!mount) return;
    const tier = this.initialParsed?.parserTier;
    if (!tier || tier === 'primary' || this.parserWarningDismissed) {
      mountChildren(mount);
      return;
    }
    mountChildren(
      mount,
      h(
        'div',
        { className: 'lvpp-junk-banner' },
        h(
          'div',
          { className: 'lvpp-junk-banner-text' },
          h('b', null, 'Режим резервного парсера'),
          ' — часть полей может отличаться'
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-btn lvpp-btn-sm',
            onClick: () => {
              this.parserWarningDismissed = true;
              this.renderParserWarning();
            },
          },
          '✕'
        )
      )
    );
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
    const desktopPopup = canUseDesktopVerifyPopup();
    const whereText = w.pageNum ? `на стр. ${w.pageNum}` : 'при загрузке';
    const rawMsg = String(w.message || '');
    const friendlyMsg = /permission denied|access property|not allowed|xraywrapper|cross-origin|failed to fetch|networkerror/i.test(rawMsg)
      ? `Не удалось загрузить страницу ${whereText}`
      : rawMsg;
    const title = isChallenge
      ? `Сайт запросил проверку безопасности ${whereText} (${rawMsg})`
      : friendlyMsg;
    const hint = isChallenge
      ? 'Подгрузка поставлена на паузу. Пройдите проверку — загрузка продолжится автоматически.'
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
                  onClick: () => {
                    if (desktopPopup) this.startSecurityVerification(w);
                    else this.navigateSameTabForChallenge(w.url, this.pendingResumeJob);
                  },
                },
                desktopPopup ? 'Пройти проверку' : 'Пройти в этой вкладке →'
              )
            : null,
          isChallenge && w.url && desktopPopup
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'lvpp-btn lvpp-btn-sm',
                  id: 'lvpp-cf-solve-sametab',
                  title: 'Открыть проверку в этой же вкладке (все загруженные товары сохранятся и загрузка продолжится сама)',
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

  flushStagedSilently() {
    if (!this.stagingBuffer || this.stagingBuffer.stagedItems.length === 0) return 0;
    const staged = this.stagingBuffer.flush();
    const secId = getSecondaryAdapter(this.adapter).id;
    const priBatch = [];
    const secBatch = [];
    for (const it of staged) {
      if (!it) continue;
      if (it._metaOrigin === 'secondary' || it.source === secId) {
        secBatch.push(it);
      } else {
        priBatch.push(it);
      }
    }
    if (priBatch.length > 0) {
      this.appendRawItems(priBatch);
      this.recordOmnibusObservation(priBatch);
    }
    if (secBatch.length > 0) {
      this.mergeIncomingSecondaryItems(secBatch);
      this.recordOmnibusObservation(secBatch);
    }
    this.stagingBuffer.committedCount = this.rawItems.length;
    this.renderStagingPill();
    return staged.length;
  }

  flushStagedItems({ refresh = true, scrollIfAbove = false } = {}) {
    const count = this.flushStagedSilently();
    if (count > 0 && refresh) {
      this.refreshView();
      if (scrollIfAbove && window.scrollY > 300) {
        try {
          this.shadow?.querySelector('.lvpp-toolbar')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch {
          // ignore
        }
      }
    }
    return count;
  }

  renderStagingPill() {
    const pill = this.shadow?.getElementById('lvpp-staging-pill');
    if (!pill) return;
    const rawStaged = this.stagingBuffer.stagedItems;
    if (rawStaged.length <= 0) {
      pill.classList.remove('is-show');
      return;
    }
    const blSet = this.bypassBlacklist
      ? new Set()
      : new Set((this.settings?.blacklistedShops || []).map((s) => canonicalShop(s) || s.toLowerCase()));
    let visibleCount = 0;
    let minStagedPrice = null;
    for (const it of rawStaged) {
      if (this.settings?.hideSponsored && it.isSponsored) continue;
      if (this.settings?.hideUsed && it.isUsed) continue;
      const sk = it.canonicalShop || canonicalShop(it.shop || '', it.shopUrl || '');
      if (blSet.has(sk)) continue;
      visibleCount++;
      const p = Number(it.price);
      if (Number.isFinite(p) && p > 0 && (minStagedPrice === null || p < minStagedPrice)) {
        minStagedPrice = p;
      }
    }
    if (visibleCount <= 0) {
      pill.classList.remove('is-show');
      return;
    }
    const currentMin =
      this.lastPipeline?.histogram?.min ?? this.lastPipeline?.stats?.loadedMinPrice ?? null;
    const cheaperBy =
      currentMin != null && Number.isFinite(currentMin) && minStagedPrice !== null && minStagedPrice < currentMin
        ? Math.round((currentMin - minStagedPrice) * 100) / 100
        : 0;
    const secAdapter = getSecondaryAdapter(this.adapter);
    const hasStagedSecondary = rawStaged.some(
      (it) => it && (it._metaOrigin === 'secondary' || it.source === secAdapter.id)
    );
    const secShort = secAdapter.id === 'kurpirkt' ? 'KurPirkt' : 'Salidzini';
    const parts = [
      hasStagedSecondary
        ? `↑ +${formatNewItemsRu(visibleCount)} (${secShort})`
        : `↑ +${formatNewItemsRu(visibleCount)}`,
    ];
    if (cheaperBy > 0.01) {
      parts.push(`дешевле на ${fmtPrice(cheaperBy)}`);
    }
    parts.push('Показать');
    pill.textContent = parts.join(' · ');
    pill.classList.add('is-show');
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
    const myEpoch = this.rawItemsEpoch;
    let lastRenderTs = Date.now();
    let pagesSinceRender = 0;
    let coalescedItems = [];

    const checkAutoMerge = (items, pageNum) => {
      const zoomOpen = Boolean(this.zoom?.isOpen?.());
      const scrollY = window.scrollY || 0;
      if (userInitiated && !zoomOpen && scrollY <= 360) return true;
      return this.stagingBuffer.shouldAutoMerge({
        incomingItems: items,
        committedItems: this.lastPipeline?.items || this.rawItems,
        sortBy: this.settings.sortBy,
        scrollY,
        zoomOpen,
        pageNum,
        source: 'primary',
      });
    };

    const flushCoalesced = (pageNum = 99) => {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
      if (myEpoch !== this.rawItemsEpoch || !this.overlayActive) {
        coalescedItems = [];
        return;
      }
      if (coalescedItems.length === 0) return;
      const batch = coalescedItems;
      coalescedItems = [];
      pagesSinceRender = 0;
      if (this.stagingBuffer.stagedItems.length === 0 && checkAutoMerge(batch, pageNum)) {
        this.appendRawItems(batch);
        this.recordOmnibusObservation(batch);
        this.stagingBuffer.committedCount = this.rawItems.length;
        lastRenderTs = Date.now();
        this.refreshView();
      } else {
        this.stagingBuffer.stage(batch, 'primary');
        this.renderStagingPill();
        this.renderToolbarStats();
      }
    };

    while (queue.length > 0 && this.overlayActive && myEpoch === this.rawItemsEpoch) {
      let stoppedErr = null;
      lastRes = await this.loader.loadPages(
        queue,
        (parsed, pageNum) => {
          if (myEpoch !== this.rawItemsEpoch) return true;
          if (!this.serverPageCapReached && parsed.totalPages > this.totalUpstreamPages) {
            this.totalUpstreamPages = parsed.totalPages;
          }
          if (parsed.totalItems > this.totalUpstreamItems) {
            this.totalUpstreamItems = parsed.totalItems;
          }

          const incoming = (parsed.items || []).filter(
            (it) => it && it.id && !this.seenPrimaryIds.has(it.id)
          );
          if (incoming.length === 0) {
            this.renderToolbarStats();
            return;
          }

          const canAuto = this.stagingBuffer.stagedItems.length === 0 && checkAutoMerge(incoming, pageNum);
          if (canAuto) {
            pagesSinceRender++;
            const dueByCadence =
              !loadAll ||
              pageNum <= 2 ||
              pagesSinceRender >= 4 ||
              Date.now() - lastRenderTs >= 1200;
            if (dueByCadence) {
              clearTimeout(this.coalesceTimer);
              this.coalesceTimer = null;
              if (coalescedItems.length > 0) {
                this.appendRawItems(coalescedItems);
                this.recordOmnibusObservation(coalescedItems);
                coalescedItems = [];
              }
              this.appendRawItems(incoming);
              this.recordOmnibusObservation(incoming);
              this.stagingBuffer.committedCount = this.rawItems.length;
              pagesSinceRender = 0;
              lastRenderTs = Date.now();
              this.refreshView();
            } else {
              coalescedItems.push(...incoming);
              if (!this.coalesceTimer) {
                this.coalesceTimer = setTimeout(() => flushCoalesced(pageNum), 1200);
              }
              this.renderToolbarStats();
            }
          } else {
            if (coalescedItems.length > 0) {
              this.stagingBuffer.stage(coalescedItems, 'primary');
              coalescedItems = [];
              pagesSinceRender = 0;
            }
            this.stagingBuffer.stage(incoming, 'primary');
            this.renderStagingPill();
            this.renderToolbarStats();
          }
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
        },
        { isUserInitiated: userInitiated }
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

    if (!lastRes.aborted && myEpoch === this.rawItemsEpoch) {
      flushCoalesced(99);
      if (
        this.stagingBuffer.stagedItems.length > 0 &&
        checkAutoMerge(this.stagingBuffer.stagedItems, 99)
      ) {
        this.flushStagedItems({ refresh: true });
      } else {
        this.renderStagingPill();
      }
    } else {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
      coalescedItems = [];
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
        const incoming = (parsed?.items || []).filter(
          (it) => it && it.id && !this.seenPrimaryIds.has(it.id)
        );
        if (incoming.length === 0) return;
        const canAuto =
          this.stagingBuffer.stagedItems.length === 0 &&
          this.stagingBuffer.shouldAutoMerge({
            incomingItems: incoming,
            committedItems: this.lastPipeline?.items || this.rawItems,
            sortBy: this.settings.sortBy,
            scrollY: window.scrollY || 0,
            zoomOpen: Boolean(this.zoom?.isOpen?.()),
            pageNum: 99,
            source: 'variants',
          });
        if (canAuto) {
          this.appendRawItems(incoming);
          this.recordOmnibusObservation(incoming);
          this.stagingBuffer.committedCount = this.rawItems.length;
          this.refreshView();
        } else {
          this.stagingBuffer.stage(incoming, 'variants');
          this.renderStagingPill();
          this.renderToolbarStats();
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
      this.serverMinPrice,
      { isUserInitiated: userInitiated }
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

  // ==================== OPT-IN DUAL-SITE META-SEARCH (S + K) ====================

  abortSecondaryMetaSearch() {
    if (this.secondaryAbort) {
      try {
        this.secondaryAbort.abort();
      } catch {
        // ignore
      }
      this.secondaryAbort = null;
    }
  }

  stopSecondaryMetaSearch({ clearData = true } = {}) {
    this.abortSecondaryMetaSearch();
    this.secondaryVerifyHandle?.cancel();
    this.secondaryVerifyHandle = null;
    if (clearData) {
      this.secondaryRawItems = [];
      this.secondaryCount = 0;
      this.secondaryState = 'off';
      this.secondaryMessage = '';
      this.secondaryUrl = '';
      if (this.stagingBuffer?.stagedItems?.length > 0) {
        const secId = getSecondaryAdapter(this.adapter).id;
        const kept = this.stagingBuffer.stagedItems.filter(
          (it) => it && it._metaOrigin !== 'secondary' && it.source !== secId
        );
        this.stagingBuffer.clear();
        if (kept.length > 0) this.stagingBuffer.stage(kept, 'primary');
        this.renderStagingPill();
      }
      this.syncCombinedRawItems();
    }
  }

  async toggleMetaSearch() {
    if (!this.metaCaps.canCrossOriginMetaFetch) return;
    const isCurrentlyActive = Boolean(
      this.settings.metaSearchEnabled &&
      this.secondaryState !== 'perm_revoked' &&
      this.secondaryState !== 'incognito'
    );

    if (isCurrentlyActive) {
      this.settings.metaSearchEnabled = false;
      this.stopSecondaryMetaSearch({ clearData: true });
      await this.persistSettings();
      this.refreshView();
      return;
    }

    const st = await checkMetaSearchStatus();
    if (st.incognito) {
      this.secondaryState = 'incognito';
      this.secondaryMessage = 'Отключено в приватном окне';
      this.renderQuickChips();
      this.showToast('Общий поиск S+K отключён в приватном окне для изоляции cookies');
      return;
    }
    if (!st.granted) {
      this.secondaryState = 'perm_revoked';
      this.secondaryMessage = 'Требуется разрешение';
      this.renderQuickChips();
      await openMetaPermissionsTab();
      this.showToast('Откройте вкладку разрешений и подтвердите доступ для Salidzini + KurPirkt', null, 6000);
      return;
    }

    this.settings.metaSearchEnabled = true;
    await this.persistSettings();
    this.renderQuickChips();
    await this.loadSecondaryMetaSearch({ userInitiated: true });
  }

  async maybeStartSecondaryMetaSearch({ userInitiated = false } = {}) {
    if (
      !this.settings?.metaSearchEnabled ||
      !this.metaCaps.canCrossOriginMetaFetch ||
      !this.baseQuery ||
      this.pageType !== 'results' ||
      !this.overlayActive
    ) {
      return;
    }

    const st = await checkMetaSearchStatus();
    if (!this.overlayActive || !this.settings?.metaSearchEnabled) return;
    if (st.incognito) {
      this.secondaryState = 'incognito';
      this.secondaryMessage = 'Приватное окно';
      this.renderQuickChips();
      return;
    }
    if (!st.granted) {
      this.secondaryState = 'perm_revoked';
      this.secondaryMessage = 'Разрешение отозвано';
      this.renderQuickChips();
      return;
    }

    const secAdapter = getSecondaryAdapter(this.adapter);
    const secHost = secAdapter.id === 'kurpirkt' ? 'www.kurpirkt.lv' : 'www.salidzini.lv';
    const secGate = getGateStatus(secHost);
    if (!userInitiated && (this.gateStatus?.gentleMode || secGate?.gentleMode)) {
      this.secondaryState = 'gentle';
      this.secondaryMessage = 'Щадящий режим (нажмите для запуска)';
      this.renderQuickChips();
      return;
    }

    await this.loadSecondaryMetaSearch({ userInitiated });
  }

  async handleMetaStatusAction(action) {
    if (action === 'perms') {
      await openMetaPermissionsTab();
      this.showToast('Откройте вкладку разрешений и подтвердите доступ для Salidzini + KurPirkt', null, 6000);
      return;
    }
    const secAdapter = getSecondaryAdapter(this.adapter);
    const defaultSecHost = secAdapter.id === 'kurpirkt' ? 'www.kurpirkt.lv' : 'www.salidzini.lv';
    const targetUrl =
      this.secondaryUrl || buildSecondarySearchUrl(this.adapter, this.baseQuery, this.serverMinPrice);
    let secHost = defaultSecHost;
    if (targetUrl) {
      try {
        secHost = new URL(targetUrl).hostname.toLowerCase() || defaultSecHost;
      } catch {
        secHost = defaultSecHost;
      }
    }
    if (action === 'challenge') {
      if (!targetUrl) return;
      if (canUseDesktopVerifyPopup()) {
        this.secondaryVerifyHandle?.cancel();
        this.secondaryVerifyHandle = openVerifyPopup(targetUrl, secAdapter.id, {
          onPopupBlocked: () => {
            this.secondaryVerifyHandle = null;
            clearHostCooldown(secHost);
            window.open(targetUrl, '_blank', 'noopener,noreferrer');
          },
          onCleared: () => {
            this.secondaryVerifyHandle = null;
            clearHostCooldown(secHost);
            this.loadSecondaryMetaSearch({ userInitiated: true, forceRefresh: true });
          },
          onManualClose: ({ elapsedMs }) => {
            this.secondaryVerifyHandle = null;
            if (elapsedMs >= 1500 && this.overlayActive && this.settings?.metaSearchEnabled) {
              clearHostCooldown(secHost);
              this.loadSecondaryMetaSearch({ userInitiated: true, forceRefresh: true });
            }
          },
        });
      } else {
        clearHostCooldown(secHost);
        window.open(targetUrl, '_blank', 'noopener,noreferrer');
        this.showToast(`Пройдите проверку на ${secAdapter.name}, затем нажмите статус S+K для повтора`, null, 6000);
      }
      return;
    }
    if (action === 'retry') {
      clearHostCooldown(secHost);
      await this.loadSecondaryMetaSearch({ userInitiated: true, forceRefresh: true });
    }
  }

  async loadSecondaryMetaSearch({ userInitiated = false, forceRefresh = false } = {}) {
    if (!this.metaCaps.canCrossOriginMetaFetch || !this.baseQuery || this.pageType !== 'results') return;

    this.abortSecondaryMetaSearch();
    const genId = this.queryGenerationId;
    const ctrl = new AbortController();
    this.secondaryAbort = ctrl;

    const secAdapter = getSecondaryAdapter(this.adapter);
    this.secondaryState = 'loading';
    this.secondaryMessage = `Загрузка ${secAdapter.name}...`;
    this.secondaryUrl = buildSecondarySearchUrl(this.adapter, this.baseQuery, this.serverMinPrice);
    this.renderQuickChips();

    const res = await fetchSecondaryAggregatorPage({
      primaryAdapter: this.adapter,
      query: this.baseQuery,
      serverMinPrice: this.serverMinPrice,
      pageNum: 1,
      signal: ctrl.signal,
      isUserInitiated: userInitiated,
      forceRefresh,
    });

    if (genId !== this.queryGenerationId || ctrl.signal.aborted || !this.overlayActive) {
      return;
    }
    if (this.secondaryAbort === ctrl) {
      this.secondaryAbort = null;
    }

    if (res.ok) {
      const freshItems = Array.isArray(res.items) ? res.items : [];
      this.secondaryCount = freshItems.length;
      this.secondaryUrl = res.finalUrl || this.secondaryUrl;
      this.secondaryState = 'ready';
      this.secondaryMessage = '';

      if (freshItems.length > 0) {
        this.recordOmnibusObservation(freshItems);
      }

      const zoomOpen = Boolean(
        typeof this.zoom?.isOpen === 'function' ? this.zoom.isOpen() : this.zoom?.isOpen
      );
      const canAutoMerge =
        !zoomOpen &&
        (userInitiated ||
          this.stagingBuffer.shouldAutoMerge({
            incomingItems: freshItems,
            committedItems: this.lastPipeline?.items || [],
            sortBy: this.settings.sortBy,
            scrollY: window.scrollY || 0,
            zoomOpen,
            pageNum: 1,
            source: 'secondary',
          }));

      if (canAutoMerge) {
        this.secondaryRawItems = freshItems;
        this.syncCombinedRawItems();
        this.stagingBuffer.committedCount = this.rawItems.length;
        this.refreshView();
      } else if (freshItems.length > 0) {
        const tagged = freshItems.map((it) => ({ ...it, _metaOrigin: 'secondary' }));
        this.stagingBuffer.stage(tagged, res.secondarySiteName || secAdapter.name);
        this.renderStagingPill();
        this.renderQuickChips();
        this.renderToolbarStats();
      } else {
        this.renderQuickChips();
      }
      return;
    }

    this.secondaryUrl = res.finalUrl || this.secondaryUrl;
    this.secondaryMessage = res.message || '';
    if (res.isChallenge) {
      this.secondaryState = 'challenge';
    } else if (res.isRateLimit) {
      this.secondaryState = 'rate_limited';
    } else if (res.errorCode === 'PERMISSION_REVOKED') {
      this.secondaryState = 'perm_revoked';
    } else if (res.errorCode === 'INCOGNITO_DISABLED') {
      this.secondaryState = 'incognito';
    } else {
      this.secondaryState = 'error';
    }
    this.renderQuickChips();
  }

  // ==================== PIPELINE & PARTIAL RENDERERS ====================

  getEffectiveDeliveryMode() {
    if (!this.adapter?.supportsPickup) return 'courier';
    if (this.settings?.onlyPickup) return 'pickup';
    return this.settings?.deliveryMode === 'pickup' ? 'pickup' : 'courier';
  }

  async resetAllFilters() {
    const localInput = this.shadow?.getElementById('lvpp-local-filter-input');
    const localBox = this.shadow?.getElementById('lvpp-local-filter-box');
    const pMin = this.shadow?.getElementById('lvpp-price-min');
    const pMax = this.shadow?.getElementById('lvpp-price-max');
    const syncLocalBoxHasValue = () => {
      localBox?.classList.toggle('has-value', Boolean((localInput?.value || '').trim()));
    };

    const snapshot = {
      localQuery: this.localQuery,
      priceMin: this.priceMin,
      priceMax: this.priceMax,
      serverMinPrice: this.serverMinPrice,
      sessionHiddenShops: [...this.sessionHiddenShops],
      sessionOnlyShops: [...this.sessionOnlyShops],
      selectedFacets: cloneFacetsMap(this.selectedFacets),
      expandedModelGroups: new Set(this.expandedModelGroups),
      bypassBlacklist: this.bypassBlacklist,
      hideAccessories: this.settings.hideAccessories,
      hideUsed: this.settings.hideUsed,
      hideVatZero: this.settings.hideVatZero,
      onlyPickup: this.settings.onlyPickup,
      hidePtacListed: this.settings.hidePtacListed,
      onlyTrustedShops: this.settings.onlyTrustedShops,
      onlyInStock: this.settings.onlyInStock,
      minRating: this.settings.minRating,
      maxPerShop: this.settings.maxPerShop,
    };

    this.localQuery = '';
    if (localInput) localInput.value = '';
    syncLocalBoxHasValue();
    this.scheduleWriteHash('');
    this.priceMin = null;
    this.priceMax = null;
    if (pMin) pMin.value = '';
    if (pMax) pMax.value = '';
    this.sessionHiddenShops = [];
    this.sessionOnlyShops = [];
    this.selectedFacets = Object.create(null);
    this.expandedModelGroups.clear();
    this.expandedShopExtras.clear();
    this.bypassBlacklist = false;
    this.settings.hideAccessories = false;
    this.settings.hideUsed = false;
    this.settings.hideVatZero = false;
    this.settings.onlyPickup = false;
    this.settings.hidePtacListed = false;
    this.settings.onlyTrustedShops = false;
    this.settings.onlyInStock = false;
    this.settings.minRating = 0;
    this.settings.maxPerShop = 0;
    this.flushStagedSilently();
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
        syncLocalBoxHasValue();
        this.scheduleWriteHash(snapshot.localQuery);
        this.priceMin = snapshot.priceMin;
        this.priceMax = snapshot.priceMax;
        if (pMin) pMin.value = snapshot.priceMin != null ? String(snapshot.priceMin) : '';
        if (pMax) pMax.value = snapshot.priceMax != null ? String(snapshot.priceMax) : '';
        this.sessionHiddenShops = [...snapshot.sessionHiddenShops];
        this.sessionOnlyShops = [...snapshot.sessionOnlyShops];
        this.selectedFacets = cloneFacetsMap(snapshot.selectedFacets);
        this.expandedModelGroups = new Set(snapshot.expandedModelGroups);
        this.bypassBlacklist = snapshot.bypassBlacklist;
        this.settings.hideAccessories = snapshot.hideAccessories;
        this.settings.hideUsed = snapshot.hideUsed;
        this.settings.hideVatZero = snapshot.hideVatZero;
        this.settings.onlyPickup = snapshot.onlyPickup;
        this.settings.hidePtacListed = snapshot.hidePtacListed;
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

  refreshView() {
    if (this.pageType !== 'results' || !this.overlayActive) return;

    const deliveryMode = this.getEffectiveDeliveryMode();
    this.lastPipeline = applyPipeline(this.rawItems, {
      localQuery: this.localQuery,
      baseQuery: this.baseQuery,
      siteSupportsRatings: Boolean(this.adapter.supportsRatings),
      siteSupportsPickup: Boolean(this.adapter.supportsPickup),
      hideSponsored: this.settings.hideSponsored,
      hideAccessories: this.settings.hideAccessories,
      hideUsed: this.settings.hideUsed,
      deduplicate: this.settings.deduplicate,
      groupByModel: Boolean(this.settings.groupByModel),
      selectedFacets: this.selectedFacets,
      maxPerShop: this.settings.maxPerShop,
      includeDeliveryInPrice: this.settings.includeDeliveryInPrice,
      deliveryMode,
      hideVatZero: Boolean(this.settings.hideVatZero),
      onlyPickup: Boolean(this.settings.onlyPickup),
      hidePtacListed: Boolean(this.settings.hidePtacListed),
      shopLegalMap: this.shopLegalMap,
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
    this.renderFacets();
    this.renderServerPriceControl();
    this.renderJunkBanner();
    this.renderShopList();
    this.renderToolbarStats();
    this.renderLoaderControls();
    this.renderStagingPill();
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
    if (this.settings.hidePtacListed) {
      addPill('Скрыты PTAC', async () => {
        this.settings.hidePtacListed = false;
        await this.persistSettings();
        this.refreshView();
      });
    }
    const facetLabelByKey = new Map();
    for (const g of this.lastPipeline.facetGroups || []) {
      facetLabelByKey.set(g.key, g.label);
    }
    for (const [key, set] of Object.entries(this.selectedFacets || {})) {
      if (!(set instanceof Set) || set.size === 0) continue;
      const groupLabel = facetLabelByKey.get(key) || FACET_LABEL_FALLBACK[key] || key;
      for (const val of set) {
        addPill(`${groupLabel}: ${val}`, () => {
          const cur = this.selectedFacets[key];
          if (cur) {
            cur.delete(val);
            if (cur.size === 0) delete this.selectedFacets[key];
          }
          this.flushStagedSilently();
          this.currentPage = 1;
          this.refreshView();
        });
      }
    }
    if (this.virtualBypass) {
      addPill('Все строки в DOM', () => {
        this.virtualBypass = false;
        this.renderActiveFilters();
        this.renderResultsList();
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
        title: 'Лимит товаров от одного магазина (группирует повторные позиции)',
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

    const vatZeroChip =
      st.vatZeroCount > 0 || this.settings.hideVatZero
        ? makeChip(
            'hideVatZero',
            'Без PVN 0%',
            'Скрыть предложения с ценой без НДС (PVN 0%)',
            this.settings.hideVatZero ? (st.vatZeroFilteredCount || st.vatZeroCount) : st.vatZeroCount,
            true
          )
        : null;

    const pickupChip =
      this.adapter.supportsPickup && (st.pickupCount > 0 || this.settings.onlyPickup)
        ? h(
            'button',
            {
              type: 'button',
              className: `lvpp-chip ${this.settings.onlyPickup ? 'is-on' : ''}`,
              dataset: { toggleSetting: 'onlyPickup' },
              title: 'Только товары с доступным самовывозом из магазина',
            },
            'Самовывоз',
            st.pickupCount > 0 ? [' ', h('span', { className: 'lvpp-chip-count' }, `(${st.pickupCount})`)] : null
          )
        : null;

    const deliveryMode = this.getEffectiveDeliveryMode();
    const deliveryModeChip =
      this.adapter.supportsPickup &&
      this.settings.includeDeliveryInPrice &&
      (st.pickupCount > 0 || deliveryMode === 'pickup')
        ? this.settings.onlyPickup
          ? h(
              'span',
              {
                className: 'lvpp-chip is-on',
                style: { cursor: 'default' },
                title: 'Включён фильтр «Самовывоз» — цена считается с учётом самовывоза',
              },
              '🏪 Самовывоз'
            )
          : h(
              'button',
              {
                type: 'button',
                className: `lvpp-chip ${deliveryMode === 'pickup' ? 'is-on' : ''}`,
                dataset: { toggleDeliveryMode: '1' },
                title: 'Способ расчёта доставки: клик переключает Курьер / Самовывоз',
              },
              deliveryMode === 'pickup' ? '🏪 Самовывоз' : '🚚 Курьер'
            )
        : null;

    const secAdapter = getSecondaryAdapter(this.adapter);
    const secShort = secAdapter.id === 'kurpirkt' ? 'KurPirkt' : 'Salidzini';
    const metaActive = Boolean(
      this.settings.metaSearchEnabled &&
      this.secondaryState !== 'perm_revoked' &&
      this.secondaryState !== 'incognito'
    );
    const metaSearchChip = this.metaCaps.canCrossOriginMetaFetch
      ? h(
          'button',
          {
            type: 'button',
            className: `lvpp-chip lvpp-meta-chip ${metaActive ? 'is-on is-active' : ''}`,
            id: 'lvpp-meta-search-chip',
            title: 'Объединить выдачу Salidzini.lv + KurPirkt.lv в одной таблице',
            'aria-pressed': String(metaActive),
          },
          'S + K (оба сайта)'
        )
      : null;

    let metaStatusChip = null;
    if (this.metaCaps.canCrossOriginMetaFetch && this.secondaryState !== 'off') {
      if (this.secondaryState === 'loading') {
        metaStatusChip = h(
          'span',
          {
            className: 'lvpp-meta-status is-loading',
            id: 'lvpp-meta-status-chip',
            title: this.secondaryMessage || `Загрузка ${secAdapter.name}`,
          },
          `S+K: загрузка ${secShort}…`
        );
      } else if (this.secondaryState === 'ready') {
        metaStatusChip = h(
          'span',
          {
            className: 'lvpp-meta-status is-ready',
            id: 'lvpp-meta-status-chip',
            title: `Добавлено с ${secAdapter.name}: ${this.secondaryCount}`,
          },
          `+${this.secondaryCount} с ${secShort}`
        );
      } else if (this.secondaryState === 'gentle') {
        metaStatusChip = h(
          'button',
          {
            type: 'button',
            className: 'lvpp-meta-status is-warn',
            id: 'lvpp-meta-status-chip',
            dataset: { metaAction: 'retry' },
            title: 'Нажмите, чтобы запустить добор со второго сайта вручную',
          },
          'S+K: Щадящий режим (запустить)'
        );
      } else if (this.secondaryState === 'challenge') {
        metaStatusChip = h(
          'button',
          {
            type: 'button',
            className: 'lvpp-meta-status is-warn',
            id: 'lvpp-meta-status-chip',
            dataset: { metaAction: 'challenge' },
            title: this.secondaryMessage || `Пройдите проверку на ${secAdapter.name}`,
          },
          `⚠ ${secShort}: пройти проверку ↗`
        );
      } else if (this.secondaryState === 'rate_limited') {
        metaStatusChip = h(
          'button',
          {
            type: 'button',
            className: 'lvpp-meta-status is-warn',
            id: 'lvpp-meta-status-chip',
            dataset: { metaAction: 'retry' },
            title: this.secondaryMessage || `${secAdapter.name} ограничил частоту запросов`,
          },
          `⏳ ${secShort}: лимит (повторить)`
        );
      } else if (this.secondaryState === 'perm_revoked') {
        metaStatusChip = h(
          'button',
          {
            type: 'button',
            className: 'lvpp-meta-status is-err',
            id: 'lvpp-meta-status-chip',
            dataset: { metaAction: 'perms' },
            title: 'Нужно подтвердить доступ к salidzini.lv и kurpirkt.lv',
          },
          '🔒 S+K: выдать доступ'
        );
      } else if (this.secondaryState === 'incognito') {
        metaStatusChip = h(
          'span',
          {
            className: 'lvpp-meta-status is-warn',
            id: 'lvpp-meta-status-chip',
            title: 'Общий поиск S+K отключён в приватном окне для изоляции cookies',
          },
          'S+K: приватное окно'
        );
      } else if (this.secondaryState === 'error') {
        metaStatusChip = h(
          'button',
          {
            type: 'button',
            className: 'lvpp-meta-status is-err',
            id: 'lvpp-meta-status-chip',
            dataset: { metaAction: 'retry' },
            title: this.secondaryMessage || `Ошибка загрузки ${secAdapter.name}`,
          },
          `⚠ ${secShort}: ошибка (повторить)`
        );
      }
    }

    mountChildren(
      mount,
      metaSearchChip,
      metaStatusChip,
      makeChip('hideSponsored', 'Без рекламы', 'Скрыть рекламные карточки (Reklama / Ieskaties)', st.sponsoredCount),
      makeChip('hideAccessories', 'Без аксессуаров', 'Скрыть чехлы, стёкла, кабели и аксессуары (настраивается в Настройках)', accDispCount, true),
      makeChip('hideUsed', 'Без б/у', 'Скрыть б/у и восстановленные товары (Lietots)', st.usedCount),
      vatZeroChip,
      makeChip('onlyInStock', 'В наличии', 'Только товары с указанным наличием'),
      pickupChip,
      makeChip('onlyTrustedShops', 'Только LV топ', 'Только избранные локальные сети из настроек'),
      makeChip('includeDeliveryInPrice', '+ Доставка', 'Прибавлять известную стоимость доставки к цене при сортировке'),
      deliveryModeChip,
      makeChip('deduplicate', 'Без дублей', 'Склеивать дубликаты', st.duplicatesRemoved),
      makeChip(
        'groupByModel',
        'По моделям',
        'Группировать одинаковые модели (1 SKU → все магазины) с защитой от слияния разных модификаций',
        st.groupedCount
      ),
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

  renderFacets() {
    const card = this.shadow?.getElementById('lvpp-facets-card');
    const mount = this.shadow?.getElementById('lvpp-facets-mount');
    const resetBtn = this.shadow?.getElementById('lvpp-facets-reset');
    if (!card || !mount || !this.lastPipeline) return;

    const groups = this.lastPipeline.facetGroups || [];
    const hasActive = Object.values(this.selectedFacets || {}).some((s) => s instanceof Set && s.size > 0);

    if (groups.length === 0) {
      card.style.display = 'none';
      mountChildren(mount);
      if (resetBtn) resetBtn.style.display = 'none';
      return;
    }

    card.style.display = '';
    if (resetBtn) resetBtn.style.display = hasActive ? '' : 'none';

    mountChildren(
      mount,
      groups.map((g) =>
        h(
          'div',
          { className: 'lvpp-facet-group' },
          h('div', { className: 'lvpp-facet-title' }, g.label),
          h(
            'div',
            { className: 'lvpp-facet-chips' },
            g.options.map((opt) =>
              h(
                'button',
                {
                  type: 'button',
                  className: `lvpp-facet-chip ${opt.selected ? 'is-on' : ''} ${opt.count === 0 && !opt.selected ? 'is-zero' : ''}`,
                  dataset: { facetKey: g.key, facetVal: opt.value },
                  'aria-pressed': String(Boolean(opt.selected)),
                  title: opt.selected
                    ? `Убрать фильтр ${g.label}: ${opt.value}`
                    : `${g.label}: ${opt.value} (${opt.count})`,
                },
                opt.value,
                ' ',
                h('span', { className: 'lvpp-facet-cnt' }, `(${opt.count})`)
              )
            )
          )
        )
      )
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
      ? allShops.filter(
          (s) =>
            s.shopKey.includes(this.shopSearch) ||
            String(s.shop || '').toLowerCase().includes(this.shopSearch)
        )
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
      const shopUrl = this.shopUrlByKey.get(s.shopKey) || '';
      const cachedLegal = this.shopLegalMap.get(s.shopKey) || getCachedShopLegal(s.shopKey);
      const ptacDot = s.ptacMatch
        ? h(
            'button',
            {
              type: 'button',
              className: `lvpp-shop-ptac-dot ${s.ptacMatch.kind === 'suspicious' ? 'is-suspicious' : ''}`,
              dataset: { ptacShop: s.shopKey, ptacTitle: s.shop },
              title: `${s.ptacMatch.title} — кликните для подробностей`,
            },
            '⚠'
          )
        : null;
      const regBtn = shopUrl
        ? h(
            'button',
            {
              type: 'button',
              className: `lvpp-shop-ptac-btn ${s.ptacMatch ? 'is-ptac' : cachedLegal?.regNr ? 'is-checked' : ''}`,
              dataset: { checkPtacShop: s.shopKey, checkPtacUrl: shopUrl },
              title: cachedLegal?.regNr
                ? `${cachedLegal.legalName || s.shop} · Reģ.nr. ${cachedLegal.regNr}`
                : 'Проверить юрлицо (Reģ.nr.) и реестр PTAC',
            },
            cachedLegal?.regNr ? '✓ Reģ' : 'Reģ'
          )
        : null;
      return h(
        'div',
        { className: rowCls },
        ptacDot,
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
        regBtn,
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

    const drawerCta = this.shadow.getElementById('lvpp-drawer-apply-btn');
    if (drawerCta) {
      drawerCta.textContent = `Показать ${st.totalVisible} товаров`;
    }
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

    const gentlePill = this.gateStatus?.gentleMode
      ? h(
          'span',
          {
            className: 'lvpp-gentle-pill',
            title: 'Сайт отвечает медленно или временно ограничил частоту запросов — паузы между запросами увеличены',
          },
          'Щадящий режим'
        )
      : null;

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
        gentlePill,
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
      mountChildren(wrap, gentlePill, h('span', { className: 'lvpp-badge lvpp-badge-green' }, 'Все стр. загружены'));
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

    mountChildren(wrap, gentlePill, ...buildButtons(false));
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
    this.renderedPageItems = pageItems;
    if (this.kbdFocusIdx >= pageItems.length) {
      this.kbdFocusIdx = pageItems.length > 0 ? pageItems.length - 1 : -1;
    }
    const pinnedSet = new Set(this.settings.pinnedItems.map((p) => p.id));
    this.pinnedIdSet = pinnedSet;

    if (items.length === 0) {
      this.virtualScroller?.setRows([]);
      this.vsHostMode = '';
      this.itemIdxToRowKey.clear();
      this.renderedPageItems = [];
      this.kbdFocusIdx = -1;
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
      if (st.vatZeroFilteredCount) reasons.push(`PVN 0%: ${st.vatZeroFilteredCount}`);
      if (st.pickupFilteredCount) reasons.push(`без самовывоза: ${st.pickupFilteredCount}`);
      if (st.ptacFilteredCount) reasons.push(`реестр PTAC: ${st.ptacFilteredCount}`);
      if (st.stockFilteredCount) reasons.push(`нет в наличии: ${st.stockFilteredCount}`);
      if (st.ratingFilteredCount) reasons.push(`рейтинг: ${st.ratingFilteredCount}`);
      if (st.blacklistedCount) reasons.push(`ЧС: ${st.blacklistedCount}`);
      if (st.trustedFilteredCount) reasons.push(`только LV топ: ${st.trustedFilteredCount}`);
      if (st.sessionShopFilteredCount) reasons.push(`выбор магазинов: ${st.sessionShopFilteredCount}`);
      if (st.facetFilteredCount) reasons.push(`характеристики: ${st.facetFilteredCount}`);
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
    if (mode === 'grid') {
      this.gridCols = this.computeGridCols();
    }
    this.ensureVirtualScroller(mode);
    const rows = this.buildLogicalRows(pageItems, mode);
    this.virtualScroller.setRows(rows, {
      viewMode: mode,
      cols: mode === 'grid' ? this.gridCols : 1,
      bypass: this.virtualBypass,
    });

    if (totalPages > 1) {
      mountChildren(pagTop, this.createPaginationNode(totalPages, items.length, start, pageItems.length));
      mountChildren(pagBot, this.createPaginationNode(totalPages, items.length, start, pageItems.length));
    } else {
      mountChildren(pagTop);
      mountChildren(pagBot);
    }
  }

  ensureVirtualScroller(mode) {
    const mount = this.shadow?.getElementById('lvpp-results-mount');
    if (!mount) return;

    if (!this.vsBodyEl) {
      this.vsBodyEl = document.createElement('div');
      this.vsBodyEl.id = 'lvpp-vs-body';
    }
    if (!this.virtualScroller) {
      this.virtualScroller = new RowVirtualScroller({
        container: this.vsBodyEl,
        renderRow: (row) => this.renderVirtualRow(row),
        estimateHeight: (row, idx, ctx) => this.estimateVirtualRowHeight(row, idx, ctx),
      });
    }

    this.vsBodyEl.className = `lvpp-vs-body is-${mode}`;
    if (mode === 'grid') {
      this.vsBodyEl.style.setProperty('--lvpp-grid-cols', String(this.gridCols));
    } else {
      this.vsBodyEl.style.removeProperty('--lvpp-grid-cols');
    }

    if (this.vsHostMode !== mode || !this.vsBodyEl.isConnected) {
      this.vsHostMode = mode;
      if (mode === 'table') {
        const tableWrap = h(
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
          this.vsBodyEl
        );
        mountChildren(mount, tableWrap);
      } else {
        mountChildren(mount, this.vsBodyEl);
      }
    }
  }

  buildLogicalRows(pageItems, mode) {
    this.itemIdxToRowKey.clear();
    const flatEntries = [];

    for (let idx = 0; idx < pageItems.length; idx++) {
      const item = pageItems[idx];
      const shopKey =
        item.canonicalShop || canonicalShop(item.shop || '', item.shopUrl || '') || (item.shop || '').toLowerCase();
      const modelOffers = item._modelOffers?.length > 1 ? item._modelOffers : null;
      const modelKey = modelOffers ? `${item.id}_${item._entityKey || 'm'}` : '';
      const extras = item._shopExtras?.length ? item._shopExtras : null;
      const extrasKey = extras ? `${item.id}_${shopKey}` : '';

      flatEntries.push({
        key: `a:${idx}:${item.id}`,
        item,
        itemIdx: idx,
        isModelChild: false,
        isExtra: false,
      });

      if (modelOffers && this.expandedModelGroups.has(modelKey)) {
        let ci = 0;
        for (const child of modelOffers) {
          if (child.id === item.id) continue;
          flatEntries.push({
            key: `mc:${idx}:${ci++}:${child.id}`,
            item: child,
            itemIdx: -1,
            isModelChild: true,
            isExtra: false,
          });
        }
      }

      if (extras && this.expandedShopExtras.has(extrasKey)) {
        for (let ei = 0; ei < extras.length; ei++) {
          const ex = extras[ei];
          flatEntries.push({
            key: `ex:${idx}:${ei}:${ex.id}`,
            item: ex,
            itemIdx: -1,
            isModelChild: false,
            isExtra: true,
          });
        }
      }
    }

    if (mode !== 'grid') {
      const rows = [];
      for (const entry of flatEntries) {
        if (entry.itemIdx >= 0) this.itemIdxToRowKey.set(entry.itemIdx, entry.key);
        rows.push({ kind: mode, ...entry });
      }
      return rows;
    }

    const cols = Math.max(1, this.gridCols || 1);
    const gridRows = [];
    for (let i = 0; i < flatEntries.length; i += cols) {
      const slice = flatEntries.slice(i, i + cols);
      const rowKey = `grid:${i}:${slice.map((c) => c.key).join('|')}`;
      for (const c of slice) {
        if (c.itemIdx >= 0) this.itemIdxToRowKey.set(c.itemIdx, rowKey);
      }
      gridRows.push({ kind: 'grid-row', key: rowKey, cells: slice });
    }
    return gridRows;
  }

  estimateVirtualRowHeight(row, _idx, ctx) {
    const mode = ctx?.viewMode || this.settings?.viewMode || 'table';
    const narrow = typeof window !== 'undefined' && window.innerWidth <= 1160;
    const mobile = typeof window !== 'undefined' && window.innerWidth <= 640;
    if (mode === 'grid') return mobile ? 296 : 346;
    if (mode === 'list') return mobile ? 186 : 138;
    const hasPills = Boolean(row?.item?._specs?.specPills?.length);
    const hasToggle = Boolean(
      !row?.isModelChild && !row?.isExtra && (row?.item?._modelOffers?.length > 1 || row?.item?._shopExtras?.length)
    );
    if (narrow) return 112 + (hasPills ? 18 : 0) + (hasToggle ? 24 : 0);
    return 74 + (hasPills ? 18 : 0) + (hasToggle ? 24 : 0);
  }

  renderVirtualRow(row) {
    if (!row) return null;
    const pinnedSet = this.pinnedIdSet;
    if (row.kind === 'grid-row') {
      const rowEl = h(
        'div',
        { className: 'lvpp-grid-vrow' },
        row.cells.map((cell) => this.createGridCardNode(cell.item, pinnedSet, cell))
      );
      rowEl.style.setProperty('--lvpp-grid-cols', String(this.gridCols));
      return rowEl;
    }
    if (row.kind === 'list') {
      return h('div', { className: 'lvpp-list-vrow' }, this.createListCardNode(row.item, pinnedSet, row));
    }
    return this.createTableRowNode(row.item, pinnedSet, row);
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
    if (
      Array.isArray(item.mergedSources) &&
      (item.mergedSources.length > 1 || item.source !== this.adapter.id || this.secondaryState === 'ready')
    ) {
      if (item.mergedSources.length > 1) {
        nodes.push(
          h(
            'span',
            {
              className: 'lvpp-source-badge is-sk',
              title: 'Найдено на обоих: Salidzini.lv + KurPirkt.lv',
            },
            'S+K'
          )
        );
      } else if (item.source === 'salidzini') {
        nodes.push(
          h('span', { className: 'lvpp-source-badge is-s', title: 'Источник: Salidzini.lv' }, 'S')
        );
      } else {
        nodes.push(
          h('span', { className: 'lvpp-source-badge is-k', title: 'Источник: KurPirkt.lv' }, 'K')
        );
      }
    }
    if (item._priceAnomaly?.kind === 'suspicious_low') {
      nodes.push(
        h(
          'span',
          {
            className: 'lvpp-anomaly-badge is-suspicious',
            title: item._priceAnomaly.tooltip || 'Подозрительно низкая цена относительно медианы',
          },
          '⚠ аномально дёшево'
        )
      );
    } else if (item._priceAnomaly?.kind === 'good_deal') {
      nodes.push(
        h(
          'span',
          {
            className: 'lvpp-anomaly-badge is-deal',
            title: item._priceAnomaly.tooltip || 'Выгодная цена относительно медианы',
          },
          item._priceAnomaly.label
        )
      );
    }
    if (item._ptacMatch) {
      const ptac = item._ptacMatch;
      const shopCanon =
        item.canonicalShop || canonicalShop(item.shop || '', item.shopUrl || '') || (item.shop || '').toLowerCase();
      nodes.push(
        h(
          'button',
          {
            type: 'button',
            className: `lvpp-ptac-badge ${ptac.kind === 'blacklist' ? 'is-blacklist' : 'is-suspicious'} ${ptac.isStaleSnapshot ? 'is-stale' : ''}`,
            dataset: { ptacShop: shopCanon, ptacTitle: item.shop || shopCanon },
            title: `${ptac.title} — кликните для подробностей`,
          },
          `⚠ ${ptac.badgeLabel}`
        )
      );
    }
    if (item._isMarketplace) {
      nodes.push(
        h(
          'span',
          {
            className: 'lvpp-badge lvpp-mkt-badge',
            title: 'Гибридный маркетплейс (возможны сторонние продавцы / партнёрские склады)',
          },
          'Marketplace'
        )
      );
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
    const deliveryMode = this.getEffectiveDeliveryMode();
    const usingPickup = deliveryMode === 'pickup' && Boolean(item.pickupAvailable);
    const fee = item.serviceFee != null && Number.isFinite(item.serviceFee) && item.serviceFee > 0 ? item.serviceFee : 0;
    const qualifiesFreeThresh =
      !usingPickup &&
      item.freeShippingThreshold != null &&
      Number.isFinite(item.freeShippingThreshold) &&
      item.price != null &&
      item.price >= item.freeShippingThreshold;

    let sub = null;
    if (includeExtra && item.price != null) {
      if (item._hasUnknownDelivery) {
        const unknownText = fee > 0
          ? `${fmtPrice(item.price)} + ?\u00a0€ + ${fmtPrice(fee)}`
          : `${fmtPrice(item.price)} + ?\u00a0€`;
        sub = h(
          'div',
          {
            className: 'lvpp-price-sub is-unknown-deliv',
            title: usingPickup
              ? 'Стоимость самовывоза не указана магазином'
              : 'Стоимость доставки не указана магазином',
          },
          unknownText
        );
      } else if (qualifiesFreeThresh) {
        const freeText = `дост. 0\u00a0€ (от ${fmtPrice(item.freeShippingThreshold)})`;
        const fullText = fee > 0 ? `${fmtPrice(item.price)} + ${fmtPrice(fee)} · ${freeText}` : freeText;
        sub = h(
          'div',
          {
            className: 'lvpp-price-sub',
            title: 'Бесплатная доставка при сумме выше порога',
          },
          fullText
        );
      } else {
        const deliv =
          item._effectiveDelivery != null && Number.isFinite(item._effectiveDelivery) && item._effectiveDelivery > 0
            ? item._effectiveDelivery
            : 0;
        if (deliv > 0 || fee > 0) {
          const parts = [fmtPrice(item.price)];
          const tipParts = ['Товар'];
          if (deliv > 0) {
            parts.push(fmtPrice(deliv));
            tipParts.push(usingPickup ? 'самовывоз' : 'доставка');
          }
          if (fee > 0) {
            parts.push(fmtPrice(fee));
            tipParts.push('комиссия (Apkalpošanas maksa)');
          }
          sub = h('div', { className: 'lvpp-price-sub', title: tipParts.join(' + ') }, parts.join(' + '));
        } else if (item._effectiveDelivery === 0) {
          sub = h(
            'div',
            { className: 'lvpp-price-sub' },
            usingPickup ? 'самовывоз 0\u00a0€' : 'дост. 0\u00a0€'
          );
        }
      }
    } else if (qualifiesFreeThresh) {
      sub = h('div', { className: 'lvpp-price-sub' }, `дост. 0\u00a0€ (от ${fmtPrice(item.freeShippingThreshold)})`);
    } else if (item.deliveryCost != null) {
      sub = h('div', { className: 'lvpp-price-sub' }, `дост. ${item.deliveryCost === 0 ? '0\u00a0€' : fmtPrice(item.deliveryCost)}`);
    }

    const unitLabel = item._unitPrice
      ? item._unitPrice.label
      : item._unitPrice === undefined
        ? (item.nativeUnitPrice?.raw || '')
        : '';
    const unitNode = unitLabel
      ? h(
          'div',
          {
            className: 'lvpp-price-unit',
            title:
              item._unitPrice?.source === 'computed'
                ? 'Расчётная цена за единицу (LV Price Pro)'
                : 'Цена за единицу измерения',
          },
          unitLabel
        )
      : null;

    const omnibusNode = this.createOmnibusNode(item);
    return [h('div', { className: 'lvpp-price-main' }, fmtPrice(eff)), sub, unitNode, omnibusNode];
  }

  createOmnibusNode(item) {
    if (!item || item.isVatZero) return null;
    const basePrice = item.price;
    if (basePrice == null || !Number.isFinite(basePrice) || basePrice <= 0) return null;
    const histSku = getHistorySkuKeyForItem(item);
    if (!histSku) return null;
    const series = getOmnibusSeries(histSku, basePrice);
    if (!series) return null;
    const badge = createOmnibusBadgeNode(series, basePrice);
    const spark = createSparklineNode(series, { width: 82, height: 20 });
    if (!badge && !spark) return null;
    return h('div', { className: 'lvpp-omnibus-wrap' }, badge, spark);
  }

  createExternalLinksNode(item, { showParityLabel = false } = {}) {
    const effPrice = item._effPrice ?? item.price;
    const parity = computeAmazonDeParity(effPrice, item);
    const amzTitle = parity ? parity.tooltip : 'Сравнить на Amazon.de';
    let amzText = 'amz.de';
    if (parity) {
      if (showParityLabel) {
        amzText = parity.qwertzWarning
          ? `amz.de < ${parity.deBreakEvenLabel} ⚠`
          : `amz.de < ${parity.deBreakEvenLabel}`;
      } else if (parity.qwertzWarning) {
        amzText = 'amz.de ⚠';
      }
    }

    return h(
      'span',
      { className: 'lvpp-ext-links' },
      h(
        'a',
        {
          className: `lvpp-ext-link ${parity?.qwertzWarning ? 'is-qwertz' : ''}`,
          href: buildAmazonUrl(item),
          target: '_blank',
          rel: 'noopener noreferrer',
          title: amzTitle,
        },
        amzText
      ),
      h(
        'a',
        {
          className: 'lvpp-ext-link',
          href: buildIdealoUrl(item),
          target: '_blank',
          rel: 'noopener noreferrer',
          title: 'Сравнить на Idealo.de',
        },
        'idealo'
      ),
      h(
        'a',
        {
          className: 'lvpp-ext-link',
          href: buildGeizhalsUrl(item),
          target: '_blank',
          rel: 'noopener noreferrer',
          title: 'Сравнить на Geizhals.eu (EU электроника)',
        },
        'geizhals'
      ),
      h(
        'a',
        {
          className: 'lvpp-ext-link',
          href: buildHagglezonUrl(item),
          target: '_blank',
          rel: 'noopener noreferrer',
          title: 'Сравнить все EU Amazon через Hagglezon',
        },
        'hagglezon'
      )
    );
  }

  createSpecPillsNode(item) {
    const pills = item?._specs?.specPills;
    if (!Array.isArray(pills) || pills.length === 0) return null;
    const clean = pills.filter(Boolean).slice(0, 4);
    if (clean.length === 0) return null;
    return h(
      'div',
      { className: 'lvpp-spec-pills' },
      clean.map((p) => h('span', { className: 'lvpp-spec-pill' }, p))
    );
  }

  createCardTogglesNode(item, opts = {}) {
    const isChild = Boolean(opts.isExtra || opts.isModelChild);
    if (isChild) return null;
    const buttons = [];

    if (item._modelOffers?.length > 1) {
      const modelKey = `${item.id}_${item._entityKey || 'm'}`;
      const isModelExpanded = this.expandedModelGroups.has(modelKey);
      const otherCount = item._modelOffers.length - 1;
      const shopCount = item._modelShopCount || item._modelOffers.length;
      const anchorPrice = item._effPrice ?? item.price;
      const rangeText =
        item._modelPriceMin != null && anchorPrice != null && item._modelPriceMin < anchorPrice - 0.005
          ? `от ${fmtPrice(item._modelPriceMin)} до ${fmtPrice(item._modelPriceMax)}`
          : `до ${fmtPrice(item._modelPriceMax)}`;
      buttons.push(
        h(
          'button',
          { type: 'button', className: 'lvpp-model-toggle', dataset: { expandModel: modelKey } },
          isModelExpanded
            ? `▾ Скрыть ${otherCount} предл. этой модели`
            : `▸ Ещё ${otherCount} предл. (${shopCount} магаз., ${rangeText})`
        )
      );
    }

    if (item._shopExtras?.length > 0) {
      const shopKey =
        item.canonicalShop || canonicalShop(item.shop || '', item.shopUrl || '') || (item.shop || '').toLowerCase();
      const extrasKey = `${item.id}_${shopKey}`;
      const isExtrasExpanded = this.expandedShopExtras.has(extrasKey);
      buttons.push(
        h(
          'button',
          { type: 'button', className: 'lvpp-extras-toggle', dataset: { expandExtras: extrasKey } },
          isExtrasExpanded ? '▾ Скрыть' : `▸ + ещё ${item._shopExtras.length} от ${item.shop}`
        )
      );
    }

    if (buttons.length === 0) return null;
    return h('div', { className: 'lvpp-card-toggles' }, buttons);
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

  createTableRowNode(item, pinnedSet, opts = {}) {
    const isExtra = Boolean(opts.isExtra);
    const isModelChild = Boolean(opts.isModelChild);
    const isChild = isExtra || isModelChild;
    const itemIdx = isChild ? -1 : (opts.itemIdx ?? -1);
    const isPinned = pinnedSet.has(item.id);
    const inCart = Boolean(this.findCartSlotForItem(item));
    const shopKey =
      item.canonicalShop || canonicalShop(item.shop || '', item.shopUrl || '') || (item.shop || '').toLowerCase();
    const isKbdFocus = !isChild && itemIdx >= 0 && itemIdx === this.kbdFocusIdx;

    return h(
      'div',
      {
        className: `lvpp-table-row ${isExtra ? 'is-extra' : ''} ${isModelChild ? 'is-model-child' : ''} ${isKbdFocus ? 'is-kbd-focus' : ''}`,
        dataset: !isChild && itemIdx >= 0 ? { itemIdx } : null,
      },
      this.createThumbNode(item, 'lvpp-thumb'),
      h(
        'div',
        { className: 'lvpp-item-title-col' },
        h('a', { className: 'lvpp-item-title', href: item.url, target: '_blank', rel: 'nofollow noopener noreferrer' }, item.title),
        this.createSpecPillsNode(item),
        h(
          'div',
          { className: 'lvpp-item-sub' },
          this.createItemBadgesAndSkus(item),
          this.createExternalLinksNode(item, { showParityLabel: false })
        ),
        this.createCardTogglesNode(item, opts)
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
            className: `lvpp-act-btn lvpp-cart-btn ${inCart ? 'is-in-cart' : ''}`,
            dataset: { cartId: item.id },
            title: inCart ? 'Убрать из корзины ISOP' : 'В корзину ISOP (оптимизация доставки)',
            'aria-pressed': String(inCart),
          },
          '🛒'
        ),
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
  }

  createListCardNode(item, pinnedSet, opts = {}) {
    const isExtra = Boolean(opts.isExtra);
    const isModelChild = Boolean(opts.isModelChild);
    const isChild = isExtra || isModelChild;
    const itemIdx = isChild ? -1 : (opts.itemIdx ?? -1);
    const isPinned = pinnedSet.has(item.id);
    const inCart = Boolean(this.findCartSlotForItem(item));
    const shopKey =
      item.canonicalShop || canonicalShop(item.shop || '', item.shopUrl || '') || (item.shop || '').toLowerCase();
    const isKbdFocus = !isChild && itemIdx >= 0 && itemIdx === this.kbdFocusIdx;

    return h(
      'div',
      {
        className: `lvpp-list-card ${isExtra ? 'is-extra' : ''} ${isModelChild ? 'is-model-child' : ''} ${isKbdFocus ? 'is-kbd-focus' : ''}`,
        dataset: !isChild && itemIdx >= 0 ? { itemIdx } : null,
      },
      this.createThumbNode(item, 'lvpp-thumb'),
      h(
        'div',
        { style: { minWidth: '0' } },
        h(
          'a',
          { className: 'lvpp-item-title', style: { fontSize: '14.5px' }, href: item.url, target: '_blank', rel: 'nofollow noopener noreferrer' },
          item.title
        ),
        this.createSpecPillsNode(item),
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
          this.createExternalLinksNode(item, { showParityLabel: true })
        ),
        this.createCardTogglesNode(item, opts)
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
            {
              type: 'button',
              className: `lvpp-act-btn lvpp-cart-btn ${inCart ? 'is-in-cart' : ''}`,
              dataset: { cartId: item.id },
              title: inCart ? 'Убрать из корзины ISOP' : 'В корзину ISOP',
              'aria-pressed': String(inCart),
            },
            '🛒'
          ),
          h(
            'button',
            { type: 'button', className: `lvpp-act-btn ${isPinned ? 'is-pinned' : ''}`, dataset: { pinId: item.id }, title: 'Отложить' },
            icon(isPinned ? 'starFilled' : 'star')
          ),
          h('a', { className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active', href: item.url, target: '_blank', rel: 'nofollow noopener noreferrer' }, 'Перейти ↗')
        )
      )
    );
  }

  createGridCardNode(item, pinnedSet, opts = {}) {
    const isExtra = Boolean(opts.isExtra);
    const isModelChild = Boolean(opts.isModelChild);
    const isChild = isExtra || isModelChild;
    const itemIdx = isChild ? -1 : (opts.itemIdx ?? -1);
    const isPinned = pinnedSet.has(item.id);
    const inCart = Boolean(this.findCartSlotForItem(item));
    const shopKey =
      item.canonicalShop || canonicalShop(item.shop || '', item.shopUrl || '') || (item.shop || '').toLowerCase();
    const isKbdFocus = !isChild && itemIdx >= 0 && itemIdx === this.kbdFocusIdx;

    return h(
      'div',
      {
        className: `lvpp-grid-card ${isExtra ? 'is-extra' : ''} ${isModelChild ? 'is-model-child' : ''} ${isKbdFocus ? 'is-kbd-focus' : ''}`,
        dataset: !isChild && itemIdx >= 0 ? { itemIdx } : null,
      },
      this.createThumbNode(item, 'lvpp-grid-img'),
      h('a', { className: 'lvpp-item-title', href: item.url, target: '_blank', rel: 'nofollow noopener noreferrer' }, item.title),
      this.createSpecPillsNode(item),
      h(
        'div',
        { className: 'lvpp-item-sub' },
        this.createItemBadgesAndSkus(item),
        this.createExternalLinksNode(item, { showParityLabel: false })
      ),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
        this.createShopLabelNode(item),
        this.createRatingNode(item)
      ),
      item.deliverySummary ? h('div', { className: 'lvpp-deliv-cell', style: { display: 'block' } }, item.deliverySummary) : null,
      this.createCardTogglesNode(item, opts),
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
            {
              type: 'button',
              className: `lvpp-act-btn lvpp-cart-btn ${inCart ? 'is-in-cart' : ''}`,
              dataset: { cartId: item.id },
              title: inCart ? 'Убрать из корзины ISOP' : 'В корзину ISOP',
              'aria-pressed': String(inCart),
            },
            '🛒'
          ),
          h(
            'button',
            { type: 'button', className: `lvpp-act-btn ${isPinned ? 'is-pinned' : ''}`, dataset: { pinId: item.id }, title: 'Отложить' },
            icon(isPinned ? 'starFilled' : 'star')
          )
        )
      )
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
    const key = canonicalShop(shopKey) || String(shopKey || '').toLowerCase().trim();
    if (!key) return;
    const exists = this.settings.blacklistedShops.some((s) => (canonicalShop(s) || s) === key);
    if (exists) {
      this.settings.blacklistedShops = this.settings.blacklistedShops.filter(
        (s) => (canonicalShop(s) || s) !== key
      );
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
        freeShippingThreshold: found.freeShippingThreshold ?? null,
        pickupAvailable: Boolean(found.pickupAvailable),
        pickupFee: found.pickupFee ?? null,
        isUsed: Boolean(found.isUsed),
        isVatZero: Boolean(found.isVatZero),
        url: found.url,
        image: found.image,
        savedAt: Date.now(),
      });
      this.settings.pinnedItems = this.settings.pinnedItems.slice(0, 50);
      nowPinned = true;
    }

    this.pinnedIdSet = new Set(this.settings.pinnedItems.map((p) => p.id));
    await this.persistSettings();
    this.pinnedIdSet = new Set(this.settings.pinnedItems.map((p) => p.id));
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

  findCartSlotForItem(item) {
    if (!item || !Array.isArray(this.cart?.slots) || this.cart.slots.length === 0) return null;
    const histKey = getHistorySkuKeyForItem(item);
    const idSlug = String(item.id || '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64);
    const itemSlotId = idSlug ? `slot_${idSlug}` : '';
    return (
      this.cart.slots.find(
        (s) =>
          (histKey && s.historySkuKey && s.historySkuKey === histKey) ||
          (itemSlotId && s.id === itemSlotId) ||
          (Array.isArray(s.offers) && s.offers.some((o) => o.id === item.id))
      ) || null
    );
  }

  findLiveItemById(itemId) {
    if (!itemId) return null;
    for (const it of this.lastPipeline?.items || []) {
      if (it.id === itemId) return it;
      if (Array.isArray(it._modelOffers)) {
        const m = it._modelOffers.find((c) => c.id === itemId);
        if (m) return m;
      }
      if (Array.isArray(it._shopExtras)) {
        const ex = it._shopExtras.find((c) => c.id === itemId);
        if (ex) return ex;
      }
    }
    return this.rawItems.find((it) => it.id === itemId) || null;
  }

  syncCartButtonsInDom() {
    if (!this.shadow) return;
    this.shadow.querySelectorAll('[data-cart-id]').forEach((btn) => {
      const id = btn.getAttribute('data-cart-id');
      const live = this.findLiveItemById(id);
      const inCart = Boolean(live && this.findCartSlotForItem(live));
      btn.classList.toggle('is-in-cart', inCart);
      btn.setAttribute('aria-pressed', String(inCart));
      btn.title = inCart ? 'Убрать из корзины ISOP' : 'В корзину ISOP (оптимизация доставки)';
    });
  }

  async toggleCartItem(itemId, _buttonEl = null) {
    const found = this.findLiveItemById(itemId);
    if (!found) return;

    const existing = this.findCartSlotForItem(found);
    if (existing) {
      this.cart = removeCartSlot(this.cart, existing.id);
      await saveCart(this.cart);
      this.updateBadges();
      this.syncCartButtonsInDom();
      this.showToast('Удалено из корзины ISOP');
      return;
    }

    const slot = buildCartSlotFromItem(found, this.getMergedRawItems());
    if (!slot) {
      this.showToast('Невозможно добавить товар без цены в корзину');
      return;
    }

    const willReplaceExisting = this.cart.slots.some(
      (s) => s.id === slot.id || (slot.historySkuKey && s.historySkuKey === slot.historySkuKey)
    );
    if (!willReplaceExisting && this.cart.slots.length >= MAX_CART_SLOTS) {
      this.showToast(`В корзине максимум ${MAX_CART_SLOTS} товаров — удалите лишний`, {
        label: 'Открыть корзину',
        onClick: () => this.openCompareModal('cart'),
      });
      return;
    }

    this.cart = upsertCartSlot(this.cart, slot);
    await saveCart(this.cart);
    this.updateBadges();
    this.syncCartButtonsInDom();
    this.showToast(`Добавлено в корзину ISOP (${slot.offers.length} предл.)`, {
      label: 'Открыть корзину',
      onClick: () => this.openCompareModal('cart'),
    });
  }

  startCartCooldownTicker() {
    clearInterval(this.cartRefreshTimer);
    this.cartRefreshTimer = setInterval(() => {
      const remaining = Math.ceil((this.cartRefreshCooldownUntil - Date.now()) / 1000);
      if (remaining <= 0) {
        clearInterval(this.cartRefreshTimer);
        this.cartRefreshTimer = null;
      }
      const compareOpen = this.shadow?.getElementById('lvpp-compare-backdrop')?.classList.contains('is-open');
      if (compareOpen && this.activeCompareTab === 'cart') {
        const btn = this.shadow.getElementById('lvpp-cart-refresh-btn');
        if (btn && !this.cartRefreshBusy) {
          btn.disabled = remaining > 0;
          btn.textContent = remaining > 0 ? `Обновить цены (${remaining}с)` : 'Обновить цены';
        }
      }
    }, 1000);
  }

  async refreshCartPrices() {
    if (this.cartRefreshBusy) return;
    if (Date.now() < this.cartRefreshCooldownUntil) return;
    const slots = [...(this.cart?.slots || [])];
    if (slots.length === 0) return;

    this.cartRefreshBusy = true;
    this.cartRefreshStatus = 'Проверка актуальности корзины…';
    this.renderCompareModalContent();

    const freshThresholdMs = 3 * 60 * 1000;
    let updatedCount = 0;
    let skippedFresh = 0;
    let attemptedFetches = 0;
    let haltedMessage = '';

    const accOpts = {
      accessoryStopwords: this.settings.accessoryStopwords,
      accessoryBrands: this.settings.accessoryBrands,
      accessoryPrepositions: this.settings.accessoryPrepositions,
      accessoryCategories: this.settings.accessoryCategories,
      accessoryCheckPrepositions: this.settings.accessoryCheckPrepositions,
      accessoryCheckCategory: this.settings.accessoryCheckCategory,
    };

    this.cartLoader?.abort();
    const loader = new PageLoader(this.adapter, this.urlObj);
    this.cartLoader = loader;

    try {
      for (let i = 0; i < slots.length; i++) {
        if (!this.overlayActive || this.cartLoader !== loader) break;
        const slot = slots[i];
        if (slot.updatedAt && Date.now() - slot.updatedAt < freshThresholdMs) {
          skippedFresh++;
          continue;
        }

        const q = (slot.query || slot.label || '').trim();
        if (!q) continue;
        const minFloor =
          slot.anchorPrice != null && Number.isFinite(slot.anchorPrice) && slot.anchorPrice >= 2
            ? Math.floor(slot.anchorPrice * 0.55)
            : null;
        const slotUrl = this.adapter.buildVariantSearchUrl(q, this.urlObj.origin, minFloor);

        this.cartRefreshStatus = `Обновление ${i + 1}/${slots.length}: ${slot.label.slice(0, 40)}…`;
        this.renderCompareModalContent();

        attemptedFetches++;
        const step = await loader.fetchSingleUrl(slotUrl, null, null, {
          isUserInitiated: true,
          forceRefresh: true,
          ttlMs: freshThresholdMs,
        });

        if (step.aborted || !this.overlayActive || this.cartLoader !== loader) {
          haltedMessage = 'Обновление прервано';
          break;
        }

        if (step.stoppedByError) {
          const err = loader.lastError;
          if (err?.isChallenge || err?.isRateLimit || err?.status === 403 || err?.status === 429) {
            haltedMessage = `⚠ Остановлено (${err.message || `HTTP ${err.status}`}) — обновлённые позиции сохранены`;
            break;
          }
          continue;
        }

        const rawFetched = (step.parsed?.items || []).filter(
          (it) => it && !it.isSponsored && Number.isFinite(it.price) && it.price > 0
        );
        if (rawFetched.length > 0) {
          this.recordOmnibusObservation(rawFetched, q);
        }

        const slotWantsUsed =
          Array.isArray(slot.offers) && slot.offers.length > 0 && slot.offers.every((o) => o.isUsed);
        const fetchedItems = rawFetched.filter(
          (it) => Boolean(it.isUsed) === slotWantsUsed && !isLikelyAccessory(it, q, accOpts)
        );

        if (fetchedItems.length > 0) {
          let anchor = null;
          let poolForRebuild = fetchedItems;

          if (slot.historySkuKey) {
            const skuMatches = fetchedItems.filter(
              (it) => getHistorySkuKeyForItem(it) === slot.historySkuKey
            );
            if (skuMatches.length === 0) {
              continue;
            }
            skuMatches.sort((a, b) => a.price - b.price);
            anchor = skuMatches[0];
            poolForRebuild = skuMatches;
          } else {
            const refItem = {
              title: slot.label,
              price: slot.anchorPrice,
              isUsed: slotWantsUsed,
              skus: [],
            };
            const matched = fetchedItems.filter(
              (cand) =>
                computeNormalizedWordOverlap(slot.label, cand.title) >= 0.45 &&
                !checkVariantVeto(refItem, cand).veto
            );
            if (matched.length === 0) {
              continue;
            }
            matched.sort((a, b) => a.price - b.price);
            anchor = matched[0];
            poolForRebuild = matched;
          }

          if (anchor && this.cart.slots.some((s) => s.id === slot.id)) {
            const rebuilt = buildCartSlotFromItem(anchor, poolForRebuild);
            if (rebuilt?.offers?.length > 0) {
              this.cart = updateCartSlotOffers(this.cart, slot.id, rebuilt.offers, Date.now());
              await saveCart(this.cart);
              updatedCount++;
              this.updateBadges();
              this.renderCompareModalContent();
            }
          }
        }
      }
    } finally {
      if (this.cartLoader === loader) {
        this.cartLoader = null;
      }
      this.cartRefreshBusy = false;
      if (attemptedFetches > 0 || updatedCount > 0 || haltedMessage) {
        this.cartRefreshCooldownUntil = Date.now() + 60000;
        this.startCartCooldownTicker();
      }
      if (haltedMessage) {
        this.cartRefreshStatus = haltedMessage;
      } else if (skippedFresh === slots.length) {
        this.cartRefreshStatus = 'Свежие позиции (< 3 мин) пропущены — цены уже актуальны.';
        this.showToast('Все товары в корзине обновлялись менее 3 мин назад');
      } else {
        const parts = [`Обновлено: ${updatedCount}`];
        if (skippedFresh > 0) parts.push(`свежие (< 3 мин) пропущены: ${skippedFresh}`);
        this.cartRefreshStatus = parts.join(' · ');
      }
      this.renderCompareModalContent();
    }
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
    const pinCount = String(this.settings.pinnedItems.length);
    const cartCount = String(this.cart?.slots?.length || 0);
    const cmp = this.shadow.getElementById('lvpp-compare-cnt');
    if (cmp) cmp.textContent = pinCount;
    const pinBadge = this.shadow.getElementById('lvpp-pin-badge');
    if (pinBadge) pinBadge.textContent = pinCount;
    const cartBadge = this.shadow.getElementById('lvpp-cart-badge');
    if (cartBadge) cartBadge.textContent = cartCount;
    const tabDiffCnt = this.shadow.getElementById('lvpp-tab-diff-cnt');
    if (tabDiffCnt) tabDiffCnt.textContent = pinCount;
    const tabCartCnt = this.shadow.getElementById('lvpp-tab-cart-cnt');
    if (tabCartCnt) tabCartCnt.textContent = cartCount;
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

  openCompareModal(tab = null) {
    const backdrop = this.shadow.getElementById('lvpp-compare-backdrop');
    if (!backdrop) return;
    if (tab === 'diff' || tab === 'cart') {
      this.activeCompareTab = tab;
    }
    this.renderCompareModalContent();
    backdrop.classList.add('is-open');
  }

  renderCompareModalContent() {
    const body = this.shadow?.getElementById('lvpp-compare-body');
    const clearBtn = this.shadow?.getElementById('lvpp-clear-pinned');
    const tabDiff = this.shadow?.getElementById('lvpp-tab-diff');
    const tabCart = this.shadow?.getElementById('lvpp-tab-cart');
    if (!body) return;

    this.updateBadges();
    tabDiff?.classList.toggle('is-active', this.activeCompareTab === 'diff');
    tabCart?.classList.toggle('is-active', this.activeCompareTab === 'cart');
    tabDiff?.setAttribute('aria-selected', String(this.activeCompareTab === 'diff'));
    tabCart?.setAttribute('aria-selected', String(this.activeCompareTab === 'cart'));

    if (clearBtn) {
      clearBtn.style.display = this.activeCompareTab === 'diff' ? '' : 'none';
      clearBtn.disabled = this.settings.pinnedItems.length === 0;
    }

    if (this.activeCompareTab === 'cart') {
      this.renderCompareCartTab(body);
    } else {
      this.renderCompareDiffTab(body);
    }
  }

  renderCompareDiffTab(body) {
    const useDelivery = Boolean(this.settings.includeDeliveryInPrice);
    const deliveryMode = this.getEffectiveDeliveryMode();
    const effPriceOf = (p) => {
      const val = getEffectivePrice(p, useDelivery, deliveryMode);
      return val != null && Number.isFinite(val) ? val : Infinity;
    };

    const liveById = new Map();
    for (const it of this.rawItems || []) {
      if (it && it.id) liveById.set(it.id, it);
    }

    const pinned = [...this.settings.pinnedItems]
      .map((p) => {
        const live = liveById.get(p.id);
        return live ? { ...live, ...p, rating: live.rating ?? null, reviews: live.reviews || '', isUsed: Boolean(live.isUsed), isVatZero: Boolean(live.isVatZero), _isMarketplace: Boolean(live._isMarketplace), _ptacMatch: live._ptacMatch || null, nativeUnitPrice: live.nativeUnitPrice || null, skus: live.skus || p.skus } : p;
      })
      .sort((a, b) => {
        const pa = effPriceOf(a);
        const pb = effPriceOf(b);
        if (useDelivery && Math.abs(pa - pb) <= 0.01) {
          const ua = isDeliveryCostUnknown(a, true, deliveryMode) ? 1 : 0;
          const ub = isDeliveryCostUnknown(b, true, deliveryMode) ? 1 : 0;
          if (ua !== ub) return ua - ub;
        }
        return pa - pb;
      });

    if (pinned.length === 0) {
      mountChildren(
        body,
        h(
          'div',
          { className: 'lvpp-empty' },
          h('div', { style: { fontWeight: '700', color: 'var(--text)' } }, 'В сравнении пока пусто'),
          h(
            'div',
            { className: 'lvpp-small' },
            'Нажимайте звёздочку ★ на карточках товаров, чтобы сравнить цены, характеристики, доставку, Amazon.de (с LV PVN 21%) и историю цен 30д.'
          )
        )
      );
      return;
    }

    const addSinglePinnedToCart = async (p) => {
      const sourceItem = liveById.get(p.id) || p;
      const slot = buildCartSlotFromItem(sourceItem, this.getMergedRawItems());
      if (!slot) {
        this.showToast('Не удалось добавить товар без цены в корзину');
        return;
      }
      const exists = this.cart.slots.some(
        (s) => s.id === slot.id || (slot.historySkuKey && s.historySkuKey === slot.historySkuKey)
      );
      if (!exists && this.cart.slots.length >= MAX_CART_SLOTS) {
        this.showToast(`В корзине максимум ${MAX_CART_SLOTS} товаров — удалите лишний`);
        return;
      }
      this.cart = upsertCartSlot(this.cart, slot);
      await saveCart(this.cart);
      this.updateBadges();
      this.syncCartButtonsInDom();
      this.showToast(`Добавлено в корзину ISOP (${slot.offers.length} предл.)`, {
        label: 'К корзине',
        onClick: () => {
          this.activeCompareTab = 'cart';
          this.renderCompareModalContent();
        },
      });
    };

    const removePinned = async (id) => {
      this.settings.pinnedItems = this.settings.pinnedItems.filter((x) => x.id !== id);
      this.diffSelectedIds = this.diffSelectedIds.filter((x) => x !== id);
      await this.persistSettings();
      this.updateBadges();
      this.renderCompareModalContent();
      if (this.pageType === 'results') this.renderResultsList();
    };

    const buildPriceBreakdownText = (p) => {
      const usingPickup = deliveryMode === 'pickup' && Boolean(p.pickupAvailable);
      const delivUnknown = isDeliveryCostUnknown(p, useDelivery, deliveryMode);
      const qualifiesFreeThresh =
        !usingPickup &&
        p.freeShippingThreshold != null &&
        Number.isFinite(p.freeShippingThreshold) &&
        p.price != null &&
        p.price >= p.freeShippingThreshold;
      const rawShip = usingPickup ? p.pickupFee : qualifiesFreeThresh ? 0 : p.deliveryCost;
      const deliv = rawShip != null && Number.isFinite(rawShip) && rawShip > 0 ? rawShip : 0;
      const fee = p.serviceFee != null && Number.isFinite(p.serviceFee) && p.serviceFee > 0 ? p.serviceFee : 0;

      if (delivUnknown && p.price != null) {
        return fee > 0 ? `${fmtPrice(p.price)} + ?\u00a0€ + ${fmtPrice(fee)}` : `${fmtPrice(p.price)} + ?\u00a0€`;
      }
      if (qualifiesFreeThresh) {
        const freeText = `дост. 0\u00a0€ (от ${fmtPrice(p.freeShippingThreshold)})`;
        return fee > 0 ? `${fmtPrice(p.price)} + ${fmtPrice(fee)} · ${freeText}` : freeText;
      }
      if (useDelivery && (deliv > 0 || fee > 0) && p.price != null) {
        const parts = [fmtPrice(p.price)];
        if (deliv > 0) parts.push(fmtPrice(deliv));
        if (fee > 0) parts.push(fmtPrice(fee));
        return parts.join(' + ');
      }
      if (rawShip === 0) return usingPickup ? 'самовывоз 0\u00a0€' : 'дост. 0\u00a0€';
      const chunks = [];
      if (p.deliveryCost != null) chunks.push(`дост. ${p.deliveryCost === 0 ? '0\u00a0€' : fmtPrice(p.deliveryCost)}`);
      if (fee > 0) chunks.push(`Apkalp. +${fmtPrice(fee)}`);
      return chunks.join(' · ');
    };

    // Single pinned item -> clean card + Add to ISOP cart
    if (pinned.length === 1) {
      const p = pinned[0];
      const thumbWrap = h(
        'div',
        { className: 'lvpp-thumb', style: { width: '52px', height: '52px' } },
        p.image
          ? h('img', {
              src: p.image,
              alt: '',
              referrerPolicy: 'no-referrer',
              onError: () => mountChildren(thumbWrap, h('span', { className: 'lvpp-thumb-empty' }, '—')),
            })
          : h('span', { className: 'lvpp-thumb-empty' }, '—')
      );
      const effVal = effPriceOf(p);
      const mainPriceStr = Number.isFinite(effVal) ? fmtPrice(effVal) : fmtPrice(p.price);
      const subTxt = buildPriceBreakdownText(p);

      mountChildren(
        body,
        h(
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
              subTxt ? h('div', { className: 'lvpp-price-sub' }, subTxt) : null
            ),
            h(
              'div',
              { style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' } },
              h(
                'button',
                {
                  type: 'button',
                  className: 'lvpp-btn lvpp-btn-sm',
                  onClick: () => addSinglePinnedToCart(p),
                },
                '+ В ISOP-корзину'
              ),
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
                  onClick: () => removePinned(p.id),
                },
                '✕'
              )
            )
          )
        ),
        h(
          'div',
          { className: 'lvpp-small lvpp-muted' },
          'Добавьте ещё хотя бы 1 товар звёздочкой ★, чтобы открыть сравнительную Diff-матрицу.'
        )
      );
      return;
    }

    // 2+ pinned items -> pick 2..4 items for Diff Matrix
    const pinnedIdOrder = new Set(pinned.map((p) => p.id));
    this.diffSelectedIds = this.diffSelectedIds.filter((id) => pinnedIdOrder.has(id));
    const targetCols = Math.min(4, pinned.length);
    if (this.diffSelectedIds.length < targetCols) {
      const chosen = new Set(this.diffSelectedIds);
      for (const p of pinned) {
        if (this.diffSelectedIds.length >= targetCols) break;
        if (!chosen.has(p.id)) {
          this.diffSelectedIds.push(p.id);
          chosen.add(p.id);
        }
      }
    } else if (this.diffSelectedIds.length > 4) {
      this.diffSelectedIds = this.diffSelectedIds.slice(0, 4);
    }
    const selectedSet = new Set(this.diffSelectedIds);
    const compared = pinned.filter((p) => selectedSet.has(p.id)).slice(0, 4);
    const remaining = pinned.filter((p) => !selectedSet.has(p.id));

    const enrichedCols = compared.map((p) => {
      const effVal = effPriceOf(p);
      const basePrice = p.price != null && Number.isFinite(p.price) && p.price > 0 ? p.price : null;
      const delivUnknown = isDeliveryCostUnknown(p, useDelivery, deliveryMode);
      const specs = p._specs || extractSpecs(p);
      const unitPrice = p._unitPrice || computeUnitPrice({ ...p, _effPrice: Number.isFinite(effVal) ? effVal : p.price }, specs);
      const parity = Number.isFinite(effVal) ? computeAmazonDeParity(effVal, p) : null;
      const histSku = getHistorySkuKeyForItem(p);
      const series = !p.isVatZero && histSku && basePrice != null ? getOmnibusSeries(histSku, basePrice) : null;
      return { p, effVal, basePrice, delivUnknown, specs, unitPrice, parity, series };
    });

    const eligibleEffVals = enrichedCols
      .filter((c) => Number.isFinite(c.effVal) && (!useDelivery || !c.delivUnknown))
      .map((c) => c.effVal);
    const minEff = eligibleEffVals.length > 0 ? Math.min(...eligibleEffVals) : Infinity;
    const unitVals = enrichedCols.map((c) => c.unitPrice).filter(Boolean);
    const sameUnitKind = unitVals.length >= 2 && unitVals.every((u) => u.unit === unitVals[0].unit);
    const minUnitVal = sameUnitKind ? Math.min(...unitVals.map((u) => u.value)) : null;

    const rows = [];
    // 1. Effective price (ALWAYS visible)
    rows.push({
      label: 'Итоговая цена',
      alwaysVisible: true,
      cells: enrichedCols.map(({ p, effVal, delivUnknown }) => {
        const isBest =
          Number.isFinite(minEff) &&
          Number.isFinite(effVal) &&
          (!useDelivery || !delivUnknown) &&
          Math.abs(effVal - minEff) <= 0.01;
        const sub = buildPriceBreakdownText(p);
        return {
          norm: Number.isFinite(effVal) ? effVal.toFixed(2) : '',
          isBest,
          node: h(
            'div',
            null,
            h('div', { className: 'lvpp-price-main', style: { fontSize: '15px' } }, Number.isFinite(effVal) ? fmtPrice(effVal) : fmtPrice(p.price)),
            sub ? h('div', { className: `lvpp-price-sub ${delivUnknown ? 'is-unknown-deliv' : ''}` }, sub) : null
          ),
        };
      }),
    });

    // 2. Unit price (if at least 1 has unit price)
    if (unitVals.length > 0) {
      rows.push({
        label: 'Цена за ед.',
        alwaysVisible: false,
        cells: enrichedCols.map(({ unitPrice }) => {
          const isBest = Boolean(
            sameUnitKind && unitPrice && minUnitVal != null && Math.abs(unitPrice.value - minUnitVal) <= 0.01
          );
          return {
            norm: unitPrice ? unitPrice.label.toLowerCase() : '—',
            isBest,
            node: unitPrice ? h('span', { style: { fontWeight: isBest ? '700' : '500' } }, unitPrice.label) : h('span', { className: 'lvpp-muted' }, '—'),
          };
        }),
      });
    }

    // 3. Shop & Rating
    rows.push({
      label: 'Магазин и рейтинг',
      alwaysVisible: false,
      cells: enrichedCols.map(({ p }) => {
        const ratingTxt = p.rating != null ? `★ ${p.rating.toFixed(1)}${p.reviews ? ` (${p.reviews})` : ''}` : '';
        const badges = [];
        if (p._isMarketplace) badges.push(h('span', { className: 'lvpp-badge lvpp-mkt-badge' }, 'Marketplace'));
        if (p._ptacMatch) {
          badges.push(
            h(
              'span',
              { className: `lvpp-badge ${p._ptacMatch.kind === 'blacklist' ? 'lvpp-badge-red' : 'lvpp-badge-amber'}` },
              `⚠ ${p._ptacMatch.badgeLabel}`
            )
          );
        }
        return {
          norm: `${(p.shop || '').toLowerCase()}|${ratingTxt}`,
          isBest: false,
          node: h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('span', { style: { fontWeight: '600' } }, p.shop || '—'),
            ratingTxt ? h('span', { className: 'lvpp-rating' }, ratingTxt) : null,
            badges.length ? h('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } }, badges) : null
          ),
        };
      }),
    });

    // 4. Delivery / Pickup
    rows.push({
      label: 'Доставка / Самовывоз',
      alwaysVisible: false,
      cells: enrichedCols.map(({ p }) => {
        const bits = [];
        if (p.freeShippingThreshold != null && p.price != null && p.price >= p.freeShippingThreshold) {
          bits.push(`Дост. 0\u00a0€ (от ${fmtPrice(p.freeShippingThreshold)})`);
        } else if (p.deliveryCost != null) {
          bits.push(`Дост. ${p.deliveryCost === 0 ? '0\u00a0€' : fmtPrice(p.deliveryCost)}`);
        } else {
          bits.push('Дост. ?\u00a0€');
        }
        if (p.pickupAvailable) {
          bits.push(`Самовывоз ${p.pickupFee != null ? (p.pickupFee === 0 ? '0\u00a0€' : fmtPrice(p.pickupFee)) : 'да'}`);
        }
        if (p.serviceFee != null && p.serviceFee > 0) {
          bits.push(`Apkalp. +${fmtPrice(p.serviceFee)}`);
        }
        const text = bits.join(' · ');
        return {
          norm: text.toLowerCase(),
          isBest: false,
          node: h('span', { className: text.includes('?\u00a0€') ? 'lvpp-price-sub is-unknown-deliv' : '' }, text),
        };
      }),
    });

    // 5. Amazon.de OSS VAT parity
    rows.push({
      label: 'Amazon.de (с LV PVN 21%)',
      alwaysVisible: false,
      cells: enrichedCols.map(({ p, parity }) => {
        if (!parity) {
          return { norm: '—', isBest: false, node: h('span', { className: 'lvpp-muted' }, '—') };
        }
        return {
          norm: `${parity.deBreakEvenEur}|${parity.qwertzWarning ? 'q' : ''}`,
          isBest: false,
          node: h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '3px' }, title: parity.tooltip },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' } },
              h('span', { style: { fontWeight: '600' } }, `< ${parity.deBreakEvenLabel}`),
              h(
                'a',
                { className: 'lvpp-ext-link', href: buildAmazonUrl(p), target: '_blank', rel: 'noopener noreferrer' },
                'amz.de ↗'
              )
            ),
            h(
              'span',
              { className: 'lvpp-small lvpp-muted' },
              parity.freeShipEligible ? 'Беспл. дост. в ЛВ (≥ 59 €)' : 'До 59 € — учтите доставку'
            ),
            parity.qwertzWarning
              ? h('span', { className: 'lvpp-badge lvpp-badge-amber', style: { alignSelf: 'flex-start' } }, '⚠ DE = QWERTZ')
              : null
          ),
        };
      }),
    });

    // 6. Omnibus 30d history (if at least 1 has series)
    if (enrichedCols.some((c) => c.series)) {
      rows.push({
        label: 'История 30д (Omnibus)',
        alwaysVisible: false,
        cells: enrichedCols.map(({ p, basePrice, series }) => {
          if (!series || p.isVatZero) {
            return { norm: '—', isBest: false, node: h('span', { className: 'lvpp-muted' }, '—') };
          }
          const badge = createOmnibusBadgeNode(series, basePrice);
          const spark = createSparklineNode(series, { width: 82, height: 20 });
          return {
            norm: `${series.min30All}|${series.daysCount}`,
            isBest: Boolean(series.isNewLow30d),
            node: h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
              h('span', { className: 'lvpp-small' }, `Мин. ${fmtPrice(series.min30All)} (${series.daysCount} дн.)`),
              badge || spark ? h('div', { className: 'lvpp-omnibus-wrap is-left' }, badge, spark) : null
            ),
          };
        }),
      });
    }

    // 7. Condition / PVN
    rows.push({
      label: 'Состояние / PVN',
      alwaysVisible: false,
      cells: enrichedCols.map(({ p }) => {
        const cond = p.isUsed ? 'Б/у' : 'Новый';
        const pvn = p.isVatZero ? ' · PVN 0%' : '';
        return {
          norm: `${cond}${pvn}`.toLowerCase(),
          isBest: false,
          node: h(
            'div',
            { style: { display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center' } },
            h('span', { className: `lvpp-badge ${p.isUsed ? 'lvpp-badge-red' : 'lvpp-badge-green'}` }, cond),
            p.isVatZero ? h('span', { className: 'lvpp-badge lvpp-badge-amber' }, 'PVN 0%') : null
          ),
        };
      }),
    });

    // 8. Dynamic Spec rows from union of facets keys
    const specKeysOrder = [];
    const specKeySet = new Set();
    for (const key of Object.keys(DIFF_SPEC_LABELS)) {
      if (enrichedCols.some((c) => c.specs?.facets?.[key])) {
        specKeysOrder.push(key);
        specKeySet.add(key);
      }
    }
    for (const col of enrichedCols) {
      for (const key of Object.keys(col.specs?.facets || {})) {
        if (!specKeySet.has(key) && col.specs.facets[key]) {
          specKeysOrder.push(key);
          specKeySet.add(key);
        }
      }
    }
    for (const key of specKeysOrder) {
      rows.push({
        label: DIFF_SPEC_LABELS[key] || FACET_LABEL_FALLBACK[key] || key,
        alwaysVisible: false,
        cells: enrichedCols.map(({ specs }) => {
          const val = specs?.facets?.[key] || '';
          return {
            norm: String(val || '—').trim().toLowerCase(),
            isBest: false,
            node: val ? h('span', null, val) : h('span', { className: 'lvpp-muted' }, '—'),
          };
        }),
      });
    }

    let hiddenRowsCount = 0;
    const visibleRows = [];
    for (const row of rows) {
      const firstNorm = row.cells[0]?.norm ?? '';
      const allSame = row.cells.every((c) => c.norm === firstNorm);
      if (this.diffOnlyMode && !row.alwaysVisible && allSame) {
        hiddenRowsCount++;
        continue;
      }
      visibleRows.push(row);
    }

    const controlsBar = h(
      'div',
      { className: 'lvpp-diff-controls' },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
        h(
          'label',
          { className: 'lvpp-diff-toggle' },
          h('input', {
            type: 'checkbox',
            checked: this.diffOnlyMode,
            onChange: (e) => {
              this.diffOnlyMode = Boolean(e.target.checked);
              this.renderCompareModalContent();
            },
          }),
          h('span', null, 'Только отличия')
        ),
        h('span', { className: 'lvpp-small lvpp-muted' }, `В матрице: ${compared.length} из ${pinned.length}`)
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
          onClick: async () => {
            let added = 0;
            for (const p of pinned) {
              if (this.cart.slots.length >= MAX_CART_SLOTS) break;
              const src = liveById.get(p.id) || p;
              const slot = buildCartSlotFromItem(src, this.getMergedRawItems());
              if (!slot) continue;
              const prevLen = this.cart.slots.length;
              this.cart = upsertCartSlot(this.cart, slot);
              if (this.cart.slots.length > prevLen) added++;
            }
            await saveCart(this.cart);
            this.updateBadges();
            this.syncCartButtonsInDom();
            this.activeCompareTab = 'cart';
            this.renderCompareModalContent();
            this.showToast(added > 0 ? `Добавлено в корзину ISOP: ${added}` : 'Все отложенные товары уже в корзине');
          },
        },
        'Все в корзину 🛒'
      )
    );

    const diffTable = h(
      'div',
      { className: 'lvpp-diff-wrap' },
      h(
        'table',
        { className: 'lvpp-diff-table' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { className: 'lvpp-diff-key' }, 'Параметр'),
            enrichedCols.map(({ p }) => {
              const thumbWrap = h(
                'div',
                { className: 'lvpp-thumb', style: { width: '44px', height: '44px' } },
                p.image
                  ? h('img', {
                      src: p.image,
                      alt: '',
                      referrerPolicy: 'no-referrer',
                      onError: () => mountChildren(thumbWrap, h('span', { className: 'lvpp-thumb-empty' }, '—')),
                    })
                  : h('span', { className: 'lvpp-thumb-empty' }, '—')
              );
              return h(
                'th',
                null,
                h(
                  'div',
                  { className: 'lvpp-diff-head-card' },
                  thumbWrap,
                  h(
                    'a',
                    {
                      className: 'lvpp-item-title lvpp-diff-title',
                      href: p.url,
                      target: '_blank',
                      rel: 'nofollow noopener noreferrer',
                      title: p.title,
                    },
                    p.title
                  ),
                  h(
                    'div',
                    { className: 'lvpp-diff-head-actions' },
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
                        className: 'lvpp-btn lvpp-btn-sm',
                        title: 'Добавить в корзину ISOP',
                        onClick: () => addSinglePinnedToCart(p),
                      },
                      '🛒'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger',
                        title: 'Убрать из сравнения',
                        onClick: () => removePinned(p.id),
                      },
                      '✕'
                    )
                  )
                )
              );
            })
          )
        ),
        h(
          'tbody',
          null,
          visibleRows.map((row) =>
            h(
              'tr',
              null,
              h('th', { className: 'lvpp-diff-key', scope: 'row' }, row.label),
              row.cells.map((cell) => h('td', { className: cell.isBest ? 'is-best' : '' }, cell.node))
            )
          )
        )
      )
    );

    const hiddenNote =
      this.diffOnlyMode && hiddenRowsCount > 0
        ? h('div', { className: 'lvpp-small lvpp-muted' }, `Скрыто ${hiddenRowsCount} совпадающих параметров.`)
        : null;

    const remainingSection =
      remaining.length > 0
        ? h(
            'div',
            { className: 'lvpp-field-group' },
            h('div', { className: 'lvpp-field-label' }, `Ещё отложенные (${remaining.length}) — нажмите «Сравнить», чтобы заменить последний столбец:`),
            remaining.map((p) =>
              h(
                'div',
                { className: 'lvpp-compare-row' },
                h(
                  'div',
                  { className: 'lvpp-compare-info' },
                  h('a', { className: 'lvpp-item-title', href: p.url, target: '_blank', rel: 'nofollow noopener noreferrer' }, p.title),
                  h('div', { className: 'lvpp-small lvpp-muted' }, `${p.shop} · ${fmtPrice(effPriceOf(p))}`)
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: '4px', alignItems: 'center' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
                      onClick: () => {
                        const keepCount = Math.max(1, Math.min(3, this.diffSelectedIds.length - 1));
                        const base = this.diffSelectedIds.slice(0, keepCount);
                        base.push(p.id);
                        this.diffSelectedIds = base;
                        this.renderCompareModalContent();
                      },
                    },
                    'Сравнить'
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger',
                      title: 'Удалить',
                      onClick: () => removePinned(p.id),
                    },
                    '✕'
                  )
                )
              )
            )
          )
        : null;

    mountChildren(body, controlsBar, diffTable, hiddenNote, remainingSection);
  }

  renderCompareCartTab(body) {
    const slots = this.cart?.slots || [];

    if (slots.length === 0) {
      mountChildren(
        body,
        h(
          'div',
          { className: 'lvpp-empty' },
          h('div', { style: { fontWeight: '700', color: 'var(--text)' } }, 'Корзина ISOP пока пуста'),
          h(
            'div',
            { className: 'lvpp-small', style: { maxWidth: '520px' } },
            'Добавьте от 2 до 8 товаров кнопкой 🛒 на карточках — оптимизатор ISOP посчитает самый дешёвый способ купить всё (с учётом доставки, порогов бесплатной доставки и Apkalpošanas maksa).'
          )
        )
      );
      return;
    }

    const deliveryMode = this.getEffectiveDeliveryMode();
    const isPickup = deliveryMode === 'pickup';
    const cooldownSec = Math.max(0, Math.ceil((this.cartRefreshCooldownUntil - Date.now()) / 1000));

    const toolbar = h(
      'div',
      { className: 'lvpp-cart-toolbar' },
      h(
        'div',
        { className: 'lvpp-segmented', role: 'group', title: 'Режим доставки для расчёта ISOP' },
        h(
          'button',
          {
            type: 'button',
            className: `lvpp-seg-btn ${!isPickup ? 'is-active' : ''}`,
            onClick: async () => {
              this.settings.deliveryMode = 'courier';
              if (this.settings.onlyPickup) this.settings.onlyPickup = false;
              await this.persistSettings();
              this.renderCompareModalContent();
              if (this.pageType === 'results') this.refreshView();
            },
          },
          '🚚 Курьер'
        ),
        h(
          'button',
          {
            type: 'button',
            className: `lvpp-seg-btn ${isPickup ? 'is-active' : ''}`,
            onClick: async () => {
              this.settings.deliveryMode = 'pickup';
              await this.persistSettings();
              this.renderCompareModalContent();
              if (this.pageType === 'results') this.refreshView();
            },
          },
          '🏪 Самовывоз'
        )
      ),
      h(
        'div',
        { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
            id: 'lvpp-cart-refresh-btn',
            disabled: this.cartRefreshBusy || cooldownSec > 0,
            title: 'Обновить предложения для всех товаров корзины (по 1 странице на товар, свежие < 3 мин пропускаются)',
            onClick: () => this.refreshCartPrices(),
          },
          this.cartRefreshBusy
            ? 'Обновление…'
            : cooldownSec > 0
              ? `Обновить цены (${cooldownSec}с)`
              : 'Обновить цены'
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger',
            disabled: this.cartRefreshBusy,
            onClick: async () => {
              const backup = exportCartSnapshot(this.cart);
              this.cart = await clearCart();
              this.cartRefreshStatus = '';
              this.updateBadges();
              this.syncCartButtonsInDom();
              this.renderCompareModalContent();
              this.showToast(`Корзина очищена (${backup.slots.length})`, {
                label: 'Отменить',
                onClick: async () => {
                  this.cart = await importCartSnapshot(backup);
                  this.updateBadges();
                  this.syncCartButtonsInDom();
                  if (this.shadow?.getElementById('lvpp-compare-backdrop')?.classList.contains('is-open')) {
                    this.renderCompareModalContent();
                  }
                },
              });
            },
          },
          'Очистить'
        )
      )
    );

    const statusLine = this.cartRefreshStatus
      ? h('div', { className: 'lvpp-small lvpp-cart-status' }, this.cartRefreshStatus)
      : null;

    const slotsList = h(
      'div',
      { className: 'lvpp-cart-slots' },
      slots.map((slot) => {
        const thumbWrap = h(
          'div',
          { className: 'lvpp-thumb', style: { width: '36px', height: '36px' } },
          slot.image
            ? h('img', {
                src: slot.image,
                alt: '',
                referrerPolicy: 'no-referrer',
                onError: () => mountChildren(thumbWrap, h('span', { className: 'lvpp-thumb-empty' }, '—')),
              })
            : h('span', { className: 'lvpp-thumb-empty' }, '—')
        );
        return h(
          'div',
          { className: 'lvpp-cart-slot' },
          thumbWrap,
          h(
            'div',
            { className: 'lvpp-cart-slot-info' },
            h('div', { className: 'lvpp-cart-slot-label', title: slot.label }, slot.label),
            h(
              'div',
              { className: 'lvpp-small lvpp-muted' },
              `${slot.offers.length} маг.`,
              slot.anchorPrice != null ? ` · от ${fmtPrice(slot.anchorPrice)}` : '',
              ` · ${formatRelativeAgeRu(slot.updatedAt)}`
            )
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger',
              disabled: this.cartRefreshBusy,
              title: 'Убрать из корзины',
              onClick: async () => {
                if (this.cartRefreshBusy) return;
                this.cart = removeCartSlot(this.cart, slot.id);
                await saveCart(this.cart);
                this.updateBadges();
                this.syncCartButtonsInDom();
                this.renderCompareModalContent();
              },
            },
            '✕'
          )
        );
      })
    );

    const isopRes = solveBasketIsop(slots, {
      pickupMode: isPickup,
      blacklistedShops: this.bypassBlacklist ? [] : this.settings.blacklistedShops,
      trustedShops: this.settings.trustedShops,
      hideUsed: Boolean(this.settings.hideUsed),
      onlyInStock: Boolean(this.settings.onlyInStock),
      minRating: this.adapter.supportsRatings ? this.settings.minRating : 0,
    });

    const isHeuristic =
      (isopRes.minTotal.feasible && !isopRes.minTotal.isExactOptimal) ||
      (isopRes.trustedOnly.feasible && !isopRes.trustedOnly.isExactOptimal);
    const metaLine = h(
      'div',
      { className: 'lvpp-small lvpp-muted lvpp-isop-meta' },
      `Оптимизатор ISOP · товаров: ${isopRes.slotCount} · посчитано за ${isopRes.elapsedMs.toFixed(1)} мс`,
      isHeuristic ? ' · быстрая эвристика' : ' · точный оптимум'
    );

    const renderPresetCard = (title, subtitle, preset, opts = {}) => {
      const isBest = Boolean(opts.isBest && preset.feasible);
      const savings = opts.savingsCents > 0 ? opts.savingsCents : 0;

      if (!preset.feasible) {
        let emptyReason = `Не удалось покрыть все товары (${preset.coveredCount}/${preset.totalSlots})`;
        if (opts.kind === 'oneShop') {
          emptyReason =
            preset.coveredCount > 0
              ? `Нет 1 магазина со всеми ${preset.totalSlots} товарами (макс. ${preset.coveredCount}/${preset.totalSlots}${preset.bestPartialShop ? ` — ${preset.bestPartialShop}` : ''})`
              : `Нет 1 магазина со всеми ${preset.totalSlots} товарами`;
        } else if (opts.kind === 'trustedOnly') {
          emptyReason = `Не все товары найдены в доверенных магазинах (${preset.coveredCount}/${preset.totalSlots})`;
        }
        return h(
          'div',
          { className: 'lvpp-isop-card is-infeasible' },
          h('div', { className: 'lvpp-isop-card-title' }, title),
          subtitle ? h('div', { className: 'lvpp-small lvpp-muted' }, subtitle) : null,
          h('div', { className: 'lvpp-small lvpp-muted', style: { marginTop: '8px' } }, emptyReason)
        );
      }

      const breakdownBits = [
        `Товары ${fmtPrice(preset.itemsCents / 100)}`,
        `Доставка ${fmtPrice(preset.shippingCents / 100)}`,
      ];
      if (preset.serviceFeeCents > 0) {
        breakdownBits.push(`Apkalp. ${fmtPrice(preset.serviceFeeCents / 100)}`);
      }

      return h(
        'div',
        { className: `lvpp-isop-card ${isBest ? 'is-best' : ''}` },
        h(
          'div',
          { className: 'lvpp-isop-card-head' },
          h(
            'div',
            null,
            h('div', { className: 'lvpp-isop-card-title' }, title),
            subtitle ? h('div', { className: 'lvpp-small lvpp-muted' }, subtitle) : null
          ),
          isBest ? h('span', { className: 'lvpp-badge lvpp-badge-green' }, 'Оптимум') : null
        ),
        h('div', { className: 'lvpp-isop-total' }, fmtPrice(preset.totalCents / 100)),
        h('div', { className: 'lvpp-small lvpp-muted' }, `${breakdownBits.join(' + ')} · ${preset.shopCount} маг.`),
        savings > 0
          ? h(
              'div',
              { className: 'lvpp-isop-savings' },
              `Выгода ${fmtPrice(savings / 100)} vs 1 магазин`
            )
          : null,
        preset.hasUnknownDelivery
          ? h('div', { className: 'lvpp-small lvpp-isop-unknown' }, '⚠ доставка уточняется у части магазинов')
          : null,
        h(
          'div',
          { className: 'lvpp-isop-shops' },
          preset.shops.map((sh) => {
            let shipText = '';
            if (sh.usedPickup) {
              shipText = sh.hasUnknownDelivery
                ? 'самовывоз: уточняется'
                : `самовывоз ${fmtPrice(sh.shippingCents / 100)}`;
            } else if (sh.freeThresholdMet) {
              shipText = `доставка 0,00\u00a0€ от порога ${fmtPrice(sh.freeThresholdCents / 100)}`;
            } else if (sh.hasUnknownDelivery) {
              shipText = '⚠ доставка уточняется';
            } else {
              shipText = `доставка ${fmtPrice(sh.shippingCents / 100)}`;
            }
            if (sh.serviceFeeCents > 0) {
              shipText += ` · Apkalp. +${fmtPrice(sh.serviceFeeCents / 100)}`;
            }

            return h(
              'div',
              { className: 'lvpp-isop-shop-block' },
              h(
                'div',
                { className: 'lvpp-isop-shop-head' },
                h('strong', null, sh.shopLabel),
                h('span', { className: 'lvpp-isop-shop-sub' }, fmtPrice(sh.subtotalCents / 100))
              ),
              h(
                'div',
                { className: `lvpp-small ${sh.hasUnknownDelivery ? 'lvpp-isop-unknown' : 'lvpp-muted'}` },
                shipText
              ),
              h(
                'div',
                { className: 'lvpp-isop-items' },
                sh.items.map((it) =>
                  h(
                    'div',
                    { className: 'lvpp-isop-item-line' },
                    it.url
                      ? h(
                          'a',
                          {
                            href: it.url,
                            target: '_blank',
                            rel: 'nofollow noopener noreferrer',
                            title: it.title || it.slotLabel,
                          },
                          `${it.title || it.slotLabel} ↗`
                        )
                      : h('span', { title: it.title || it.slotLabel }, it.title || it.slotLabel),
                    h('span', { className: 'lvpp-isop-item-price' }, fmtPrice(it.priceCents / 100))
                  )
                )
              )
            );
          })
        )
      );
    };

    const presetsGrid = h(
      'div',
      { className: 'lvpp-isop-presets' },
      renderPresetCard('1 магазин', 'Всё в одном заказе', isopRes.oneShop, { kind: 'oneShop' }),
      renderPresetCard('Минимум Итого', 'Оптимальная комбинация магазинов', isopRes.minTotal, {
        kind: 'minTotal',
        isBest: true,
        savingsCents: isopRes.minTotal.savingsVsOneShopCents || 0,
      }),
      renderPresetCard('Только доверенные', 'LV топ + рейтинг ≥ 4.0★', isopRes.trustedOnly, {
        kind: 'trustedOnly',
      })
    );

    mountChildren(body, toolbar, statusLine, slotsList, metaLine, presetsGrid);
  }

  openPtacModal(ptac, shopLabel, legalInfo = null) {
    const backdrop = this.shadow?.getElementById('lvpp-ptac-backdrop');
    const titleEl = this.shadow?.getElementById('lvpp-ptac-title');
    const body = this.shadow?.getElementById('lvpp-ptac-body');
    if (!backdrop || !body || !ptac) return;

    if (titleEl) titleEl.textContent = ptac.title || 'Сведения реестра PTAC';
    const regNr = ptac.regNr || legalInfo?.regNr || null;
    const legalName = ptac.legalName || legalInfo?.legalName || null;

    const metaRows = [];
    const addMeta = (k, v) => {
      metaRows.push(h('div', { className: 'lvpp-ptac-meta-key' }, k));
      metaRows.push(h('div', { className: 'lvpp-ptac-meta-val' }, v));
    };

    addMeta('Магазин', shopLabel || '—');
    if (legalName) addMeta('Юрлицо', legalName);
    if (regNr) {
      addMeta('Reģ.nr.', [
        h('code', null, regNr),
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-btn lvpp-btn-sm',
            onClick: async () => {
              try {
                await navigator.clipboard.writeText(regNr);
                this.showToast(`Reģ.nr. ${regNr} скопирован`);
              } catch {
                this.showToast(`Reģ.nr.: ${regNr}`);
              }
            },
          },
          'Копировать'
        ),
      ]);
    }
    if (ptac.docNo || ptac.docDate) {
      const docBits = [];
      if (ptac.docNo) docBits.push(`№ ${ptac.docNo}`);
      if (ptac.docDate) docBits.push(`от ${ptac.docDate}`);
      addMeta('Документ / дата', docBits.join(' '));
    }
    if (ptac.snapshotDate) {
      addMeta(
        'Срез данных',
        ptac.isStaleSnapshot
          ? `${ptac.snapshotDate} (старше 90 дн. — перепроверьте в реестре)`
          : ptac.snapshotDate
      );
    }

    mountChildren(
      body,
      h(
        'div',
        { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
        h(
          'span',
          {
            className: `lvpp-badge ${ptac.kind === 'blacklist' ? 'lvpp-badge-red' : 'lvpp-badge-amber'}`,
          },
          `⚠ ${ptac.badgeLabel}`
        ),
        ptac.isStaleSnapshot
          ? h('span', { className: 'lvpp-badge lvpp-badge-muted' }, 'Срез > 90 дн.')
          : null
      ),
      h('div', { className: 'lvpp-ptac-summary' }, ptac.summaryRu),
      h('div', { className: 'lvpp-ptac-meta' }, metaRows),
      h(
        'div',
        { className: 'lvpp-ptac-actions' },
        h(
          'a',
          {
            className: 'lvpp-btn lvpp-btn-sm lvpp-btn-primary',
            style: { height: '32px' },
            href: ptac.registryUrl || 'https://registri.ptac.gov.lv/',
            target: '_blank',
            rel: 'noopener noreferrer',
          },
          'Проверить на registri.ptac.gov.lv ↗'
        ),
        h(
          'a',
          {
            className: 'lvpp-btn lvpp-btn-sm',
            style: { height: '32px' },
            href: ptac.datasetUrl || 'https://data.gov.lv/',
            target: '_blank',
            rel: 'noopener noreferrer',
          },
          'Открытые данные data.gov.lv ↗'
        )
      )
    );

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
      placeholder: 'Например: joom.com или temu.com',
      style: { height: '34px', paddingLeft: '10px' },
    });

    // Update ONLY the blacklist tags in-place so unsaved textarea edits are NEVER wiped!
    const refreshBlacklistSection = () => {
      blLabel.textContent = `Чёрный список магазинов (${this.settings.blacklistedShops.length})`;
      const canonBl = new Set(this.settings.blacklistedShops.map((s) => canonicalShop(s) || s));
      const suggestions = DEFAULT_BLACKLIST_SUGGESTIONS.filter(
        (s) => !canonBl.has(canonicalShop(s) || s)
      );
      if (suggestions.length) {
        blSuggestionsWrap.style.display = 'flex';
        mountChildren(
          blSuggestionsWrap,
          h('span', { className: 'lvpp-small lvpp-muted' }, 'Зарубежные маркетплейсы:'),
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
        .map((s) => canonicalShop(s) || s.toLowerCase().trim())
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
        const imported = parseImportedBackupJson(jsonText || '');
        const rev = ++this.settingsRevision;
        const saved = await saveSettings(imported.settings);
        if (rev === this.settingsRevision) {
          this.settings = saved;
        }
        const restoredParts = ['настройки'];
        if (imported.cart) {
          this.cart = await importCartSnapshot(imported.cart);
          restoredParts.push(`корзина (${this.cart.slots.length})`);
        }
        if (imported.omnibus) {
          const omni = await importOmnibusSnapshot(imported.omnibus);
          const skuCnt = Object.keys(omni?.skus || {}).length;
          restoredParts.push(`история цен (${skuCnt} SKU)`);
        }
        syncBootCache(this.settings.enabled, this.settings.theme);
        this.applyHostTheme(this.settings.theme);
        this.syncShellControls();
        if (!this.settings.enabled) {
          this.disableOverlay();
          return;
        }
        if (
          !this.settings.metaSearchEnabled &&
          (this.secondaryRawItems.length > 0 || this.secondaryState !== 'off')
        ) {
          this.stopSecondaryMetaSearch({ clearData: true });
          this.secondaryRawItems = [];
          this.syncCombinedRawItems();
        } else if (
          this.pageType === 'results' &&
          this.settings.metaSearchEnabled &&
          this.metaCaps.canCrossOriginMetaFetch &&
          this.baseQuery &&
          this.secondaryState === 'off'
        ) {
          this.maybeStartSecondaryMetaSearch({ userInitiated: true });
        }
        this.openSettingsModal();
        if (this.pageType === 'results') this.refreshView();
        else this.updateBadges();
        this.showToast(`Импортировано: ${restoredParts.join(', ')}`, null, 5000);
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

    const trustedSummary = h('summary', null, `Избранные локальные сети (${this.settings.trustedShops.length})`);
    const omniStats = getOmnibusStats();
    const omniKb = (omniStats.approxBytes / 1024).toFixed(1);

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
        ),
        h(
          'label',
          { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', marginTop: '4px' } },
          h('input', {
            type: 'checkbox',
            id: 'lvpp-hide-ptac-chk',
            checked: Boolean(this.settings.hidePtacListed),
            onChange: async (e) => {
              this.settings.hidePtacListed = e.target.checked;
              await this.persistSettings();
              if (this.pageType === 'results') this.refreshView();
            },
          }),
          h('span', null, 'Скрывать магазины из активного реестра PTAC')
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
                  trustedSummary.textContent = `Избранные локальные сети (${this.settings.trustedShops.length})`;
                  await this.persistSettings();
                  this.showToast(`Сохранено избранных сетей: ${this.settings.trustedShops.length}`);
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
                  trustedSummary.textContent = `Избранные локальные сети (${this.settings.trustedShops.length})`;
                  await this.persistSettings();
                  if (this.pageType === 'results') this.refreshView();
                  this.showToast('Избранные сети сброшены по умолчанию');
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
        h('div', { className: 'lvpp-field-label' }, 'Резервная копия v2 (экспорт / импорт между ПК и телефоном)'),
        h(
          'div',
          { className: 'lvpp-small lvpp-muted' },
          `История цен 30д: ${omniStats.skuCount} SKU (~${omniKb} КБ) · В корзине ISOP: ${this.cart.slots.length} поз.`
        ),
        h(
          'div',
          { className: 'lvpp-small lvpp-muted' },
          'Backup v2 сохраняет настройки, чёрный список, ISOP-корзину и 30-дневную историю цен в одном JSON.'
        ),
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
                const json = exportSettingsJson(this.settings, {
                  cart: exportCartSnapshot(this.cart),
                  omnibus: exportOmnibusSnapshot(),
                });
                try {
                  await navigator.clipboard.writeText(json);
                  this.showToast('JSON (Backup v2) скопирован в буфер обмена');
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
                const json = exportSettingsJson(this.settings, {
                  cart: exportCartSnapshot(this.cart),
                  omnibus: exportOmnibusSnapshot(),
                });
                const blob = new Blob([json], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = 'lv-price-pro-backup-v2.json';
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
