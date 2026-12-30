// LV Price Pro — Main Shadow DOM Application (Homepage + Search Results)
// Built 100% with safe DOM APIs (zero innerHTML -> AMO addons-linter clean)

import {
  ACCESSORY_BRANDS,
  ACCESSORY_STOPWORDS,
  DEFAULT_BLACKLIST_SUGGESTIONS,
  HASH_PREFIX,
  TRUSTED_LV_SHOPS,
} from '../core/constants.js';
import { PageLoader } from '../core/fetcher.js';
import { applyPipeline } from '../core/filterEngine.js';
import { extractMinPriceFromQuery, extractUpstreamQuery, parseQuery } from '../core/queryParser.js';
import {
  exportSettingsJson,
  loadSettings,
  parseImportedSettingsJson,
  saveSettings,
} from '../core/storage.js';
import { generateQueryVariants } from '../core/tokenizer.js';
import { h, mountChildren } from './dom.js';
import { HoverZoomController } from './hoverZoom.js';
import { icon } from './icons.js';
import { renderHistogramNode } from './priceHistogram.js';

const HANDOFF_KEY = 'lvpp_pending_filter_v1';

function fmtPrice(val) {
  if (val == null || !Number.isFinite(val)) return '—';
  return `${val.toFixed(2).replace('.', ',')} €`;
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
  return `${HASH_PREFIX}${encodeURIComponent(filterText.trim())}`;
}

function readInitialLocalFilter() {
  try {
    const hash = window.location.hash || '';
    const idx = hash.indexOf(HASH_PREFIX);
    if (idx !== -1) {
      return decodeURIComponent(hash.slice(idx + HASH_PREFIX.length));
    }
  } catch {
    // ignore
  }
  try {
    const raw = window.sessionStorage.getItem(HANDOFF_KEY);
    if (raw) {
      window.sessionStorage.removeItem(HANDOFF_KEY);
      const parsed = JSON.parse(raw);
      if (parsed && Date.now() - parsed.ts < 15000 && parsed.filter) {
        return parsed.filter;
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function writeHashFilter(filterText) {
  try {
    const base = window.location.href.split('#')[0];
    const encoded = encodeHashFilter(filterText);
    const nextUrl = encoded ? `${base}#${encoded}` : base;
    if (nextUrl !== window.location.href) {
      window.history.replaceState(null, '', nextUrl);
    }
  } catch {
    // ignore
  }
}

export class LvPriceProApp {
  constructor(adapter, pageType, initialParsed, stylesCss) {
    this.adapter = adapter;
    this.pageType = pageType; // 'home' | 'results'
    this.stylesCss = stylesCss;

    this.urlObj = new URL(window.location.href);
    this.baseQuery = adapter.getCurrentQuery(document, this.urlObj);
    this.initialPageNum = adapter.getCurrentPageNumber(document, this.urlObj);

    this.rawItems = initialParsed?.items ? [...initialParsed.items] : [];
    this.totalUpstreamItems = initialParsed?.totalItems || this.rawItems.length;
    this.totalUpstreamPages = initialParsed?.totalPages || 1;
    this.totalUpstreamShops = initialParsed?.totalShops || null;
    this.siteLowPrice = initialParsed?.siteLowPrice ?? null;
    this.siteHighPrice = initialParsed?.siteHighPrice ?? null;
    this.serverMinPrice = adapter.getServerMinPrice ? adapter.getServerMinPrice(this.urlObj) : null;
    this.relatedSearches = initialParsed?.relatedSearches || [];
    this.nativeToggles = initialParsed?.nativeToggles || [];

    this.loader = new PageLoader(adapter, this.urlObj);
    if (pageType === 'results') {
      this.loader.markPageLoaded(this.initialPageNum);
    }

    this.settings = null;
    this.localQuery = readInitialLocalFilter();
    this.priceMin = this.serverMinPrice;
    this.priceMax = null;
    this.shopSearch = '';
    this.sessionHiddenShops = [];
    this.sessionOnlyShops = [];
    this.currentPage = 1;
    this.expandedShopExtras = new Set();
    this.loadStatus = '';
    this.loadProgress = 0;
    this.variantsFetched = [];
    this.autoRescued = false;
    this.fetchWarning = null;
    this.serverPageCapReached = false;

    this.hostEl = null;
    this.shadow = null;
    this.zoom = null;
    this.toastTimer = null;
    this.lastPipeline = null;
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
      }
      #lvpp-root {
        display: block;
        position: relative;
        z-index: 2147483000;
      }
    `;
    (document.head || document.documentElement).appendChild(s);
  }

  enableOverlay() {
    document.documentElement.classList.add('lvpp-active');
    this.hostEl.setAttribute('data-theme', this.settings.theme || 'dark');
    if (this.pageType === 'home') {
      this.renderHome();
    } else {
      this.renderResultsShell();
      this.refreshView();
      this.startAutoPreload();
    }
  }

  disableOverlay() {
    document.documentElement.classList.remove('lvpp-active');
    this.loader.abort();
    const restoreBtn = h(
      'button',
      {
        type: 'button',
        className: 'lvpp-restore-pill',
        dataset: { action: 'enable-overlay' },
        onClick: async () => {
          this.settings.enabled = true;
          await saveSettings(this.settings);
          this.enableOverlay();
        },
      },
      icon('sparkles'),
      ' Включить LV Price Pro'
    );
    mountChildren(this.container, restoreBtn);
  }

  async persistSettings() {
    this.settings = await saveSettings(this.settings);
  }

  navigateToSearch(rawInput, targetSite = null) {
    const raw = String(rawInput || '').trim();
    if (!raw) return;

    const parsed = parseQuery(raw);
    const upstream = extractUpstreamQuery(raw) || raw;
    const serverMin = extractMinPriceFromQuery(raw);
    const extraFilter = parsed.hasOperators ? raw : '';

    if (extraFilter) {
      try {
        window.sessionStorage.setItem(
          HANDOFF_KEY,
          JSON.stringify({ filter: extraFilter, ts: Date.now() })
        );
      } catch {
        // ignore
      }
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
      placeholder: 'Например: rtx 4070 -super price:450..750 -shop:joom',
      autofocus: true,
      style: { height: '44px', fontSize: '15px' },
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
      h('div', { className: 'lvpp-input-wrap' }, h('span', { className: 'lvpp-input-icon' }, icon('search')), homeInput),
      h('button', { type: 'submit', className: 'lvpp-btn lvpp-btn-primary', style: { height: '44px' } }, 'Найти')
    );

    const savedSection =
      this.settings.savedSearches.length > 0
        ? h(
            'div',
            null,
            h('div', { className: 'lvpp-small lvpp-muted', style: { marginBottom: '6px' } }, 'Сохранённые поиски:'),
            h(
              'div',
              { className: 'lvpp-home-examples' },
              this.settings.savedSearches.map((q, i) =>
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
                        this.settings.savedSearches.splice(i, 1);
                        await this.persistSettings();
                        this.renderHome();
                      },
                    },
                    '×'
                  )
                )
              )
            )
          )
        : null;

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
          h('a', { className: 'lvpp-btn', href: otherUrl }, icon('swap'), ` ${otherName}`),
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
            ' Настройки / ЧС (',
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
            h('b', null, this.settings.blacklistedShops.length),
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
    this.bindCommonHeaderEvents();
    this.bindModalEvents();
  }

  // ==================== RESULTS VIEW SHELL ====================

  renderResultsShell() {
    const otherName = this.adapter.id === 'salidzini' ? 'KurPirkt' : 'Salidzini';

    const helpOps = [
      ['"точная фраза"', 'Точная фраза', '"ddr5 6000"'],
      ['-word', 'Исключить слово', '-sodimm -case'],
      ['( | )', 'Логическое ИЛИ', '(6000 | 5600)'],
      ['price:50..300', 'Диапазон цены', 'price:50..300'],
      ['-shop:', 'Скрыть магазин', '-shop:joom,anete'],
      ['shop:', 'Только магазины', 'shop:dateks,1a'],
      ['rating>=4', 'Мин. рейтинг', 'rating>=4'],
      ['/cl3[0-6]/i', 'Регулярное выр.', '/cl3[0-6]/i'],
    ];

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
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'save-search' }, title: 'Сохранить текущий поиск' },
            icon('bookmark')
          ),
          h(
            'button',
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'open-compare' }, id: 'lvpp-compare-btn' },
            icon('star'),
            ' ',
            h('span', { id: 'lvpp-compare-cnt' }, this.settings.pinnedItems.length)
          ),
          h(
            'button',
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'open-settings' } },
            icon('settings'),
            ' ЧС (',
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
            { type: 'button', className: 'lvpp-btn', dataset: { action: 'disable-overlay' }, title: 'Показать оригинальную страницу' },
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
              placeholder: 'Фильтр выдачи (0 мс): "ddr5" -sodimm (6000 | 5600) price:100..350 -shop:joom',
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
            h('b', null, 'Операторы фильтра (клик добавит в строку):'),
            ' поиск сам режет знаки препинания (',
            h('code', null, '16GB(2x8GB)/DDR5'),
            ', ',
            h('code', null, '8/256GB'),
            ', ',
            h('code', null, 'ROG-STRIX-RTX4070'),
            '), понимает ',
            h('code', null, '8 гб'),
            ' = ',
            h('code', null, '8gb'),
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

    const ratingPanel =
      this.adapter.id === 'salidzini'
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
          }),
          h('span', { className: 'lvpp-muted' }, '–'),
          h('input', { type: 'number', step: 'any', min: '0', className: 'lvpp-num-input', id: 'lvpp-price-max', placeholder: 'До €' })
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
        h('input', { type: 'text', className: 'lvpp-shop-search', id: 'lvpp-shop-search', placeholder: 'Найти магазин...' }),
        h('div', { className: 'lvpp-small lvpp-muted', style: { marginBottom: '6px' } }, 'Клик — только он · 👁 скрыть · ⊘ вечный ЧС'),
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
      ...(this.adapter.id === 'salidzini' ? [['rating_desc', 'Рейтинг ↓']] : []),
      ['shop_asc', 'Магазин A–Z'],
    ];
    const sortSelect = h(
      'select',
      { className: 'lvpp-select', id: 'lvpp-sort-select', title: 'Сортировка' },
      sortOptions.map(([v, lbl]) => h('option', { value: v, selected: this.settings.sortBy === v }, lbl))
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
            ' Магазины и цена'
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
      h('div', { id: 'lvpp-fetch-warning-mount' }),
      h('div', { id: 'lvpp-junk-banner-mount' }),
      h('div', { id: 'lvpp-pagination-top' }),
      h('div', { id: 'lvpp-results-mount' }),
      h('div', { id: 'lvpp-pagination-bottom' }),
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

    return [settingsModal, compareModal];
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
      const q = mainInput?.value?.trim() || this.baseQuery;
      const hash = encodeHashFilter(this.localQuery);
      const minP = this.priceMin || extractMinPriceFromQuery(this.localQuery) || this.serverMinPrice;
      const url = this.adapter.buildCrossSiteUrl(extractUpstreamQuery(q) || q, hash, minP);
      if (this.localQuery) {
        try {
          window.sessionStorage.setItem(HANDOFF_KEY, JSON.stringify({ filter: this.localQuery, ts: Date.now() }));
        } catch {
          // ignore
        }
      }
      window.open(url, '_blank', 'noopener');
    });

    this.shadow.querySelector('[data-action="save-search"]')?.addEventListener('click', async () => {
      const full = [this.baseQuery, this.localQuery].filter(Boolean).join(' ').trim();
      if (!full) return;
      if (!this.settings.savedSearches.includes(full)) {
        this.settings.savedSearches.unshift(full);
        this.settings.savedSearches = this.settings.savedSearches.slice(0, 30);
        await this.persistSettings();
        this.showToast(`Поиск сохранён: «${full}»`);
      } else {
        this.showToast('Этот поиск уже сохранён');
      }
    });

    // Live instant local filter (0 ms)
    const localInput = this.shadow.getElementById('lvpp-local-filter-input');
    const localClear = this.shadow.getElementById('lvpp-local-filter-clear');
    localInput?.addEventListener('input', () => {
      this.localQuery = localInput.value;
      this.currentPage = 1;
      writeHashFilter(this.localQuery);
      this.refreshView();
    });
    localClear?.addEventListener('click', () => {
      this.localQuery = '';
      localInput.value = '';
      this.currentPage = 1;
      writeHashFilter('');
      this.refreshView();
      localInput.focus();
    });

    // Operator help panel
    const helpBtn = this.shadow.getElementById('lvpp-help-toggle');
    const helpPanel = this.shadow.getElementById('lvpp-help-panel');
    helpBtn?.addEventListener('click', () => {
      helpPanel?.classList.toggle('is-open');
    });
    helpPanel?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-insert-op]');
      if (!btn || !localInput) return;
      const op = btn.getAttribute('data-insert-op');
      const cur = localInput.value.trim();
      localInput.value = cur ? `${cur} ${op}` : op;
      this.localQuery = localInput.value;
      this.currentPage = 1;
      writeHashFilter(this.localQuery);
      this.refreshView();
      localInput.focus();
    });

    // Price inputs & reset
    const pMin = this.shadow.getElementById('lvpp-price-min');
    const pMax = this.shadow.getElementById('lvpp-price-max');
    const onPriceChange = () => {
      const minV = pMin.value.trim() === '' ? null : Number(pMin.value);
      const maxV = pMax.value.trim() === '' ? null : Number(pMax.value);
      this.priceMin = Number.isFinite(minV) ? minV : null;
      this.priceMax = Number.isFinite(maxV) ? maxV : null;
      this.currentPage = 1;
      this.refreshView();
    };
    pMin?.addEventListener('input', onPriceChange);
    pMin?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && this.priceMin != null && this.priceMin > 0) {
        e.preventDefault();
        this.jumpToServerMinPrice(this.priceMin);
      }
    });
    pMax?.addEventListener('input', onPriceChange);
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
          this.priceMin = val;
          if (pMin) pMin.value = String(val);
          this.currentPage = 1;
          this.refreshView();
          this.showToast(`Отсекли товары дешевле ${val} €`);
        }
        return;
      }
      const bar = e.target.closest('[data-hist-from]');
      if (bar) {
        const fromVal = Number(bar.getAttribute('data-hist-from'));
        if (Number.isFinite(fromVal)) {
          this.priceMin = fromVal;
          if (pMin) pMin.value = String(fromVal);
          this.currentPage = 1;
          this.refreshView();
        }
      }
    });

    // Rating filter
    this.shadow.getElementById('lvpp-rating-seg')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-min-rating]');
      if (!btn) return;
      this.settings.minRating = Number(btn.getAttribute('data-min-rating')) || 0;
      await this.persistSettings();
      this.shadow.querySelectorAll('#lvpp-rating-seg .lvpp-seg-btn').forEach((b) => {
        b.classList.toggle('is-active', Number(b.getAttribute('data-min-rating')) === this.settings.minRating);
      });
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
        if (this.sessionOnlyShops.includes(key)) {
          this.sessionOnlyShops = this.sessionOnlyShops.filter((s) => s !== key);
        } else {
          this.sessionOnlyShops = [...this.sessionOnlyShops, key];
        }
        this.currentPage = 1;
        this.refreshView();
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
      this.shadow.querySelectorAll('#lvpp-view-seg .lvpp-seg-btn').forEach((b) => {
        b.classList.toggle('is-active', b.getAttribute('data-view') === this.settings.viewMode);
      });
      this.renderResultsList();
    });

    // Mobile filter drawer
    const sidebar = this.shadow.getElementById('lvpp-sidebar');
    const drawerBg = this.shadow.getElementById('lvpp-drawer-backdrop');
    const toggleDrawer = (open) => {
      sidebar?.classList.toggle('is-drawer-open', open);
      drawerBg?.classList.toggle('is-open', open);
    };
    this.shadow.getElementById('lvpp-mobile-filter-btn')?.addEventListener('click', () => toggleDrawer(true));
    this.shadow.getElementById('lvpp-drawer-close-btn')?.addEventListener('click', () => toggleDrawer(false));
    drawerBg?.addEventListener('click', () => toggleDrawer(false));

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
        await this.togglePinItem(pinBtn.getAttribute('data-pin-id'));
        return;
      }

      const skuBtn = e.target.closest('[data-sku-search]');
      if (skuBtn) {
        e.preventDefault();
        e.stopPropagation();
        this.navigateToSearch(skuBtn.getAttribute('data-sku-search'));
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

      const resetAll = e.target.closest('[data-action="reset-all-filters"]');
      if (resetAll) {
        this.localQuery = '';
        if (localInput) localInput.value = '';
        writeHashFilter('');
        this.priceMin = null;
        this.priceMax = null;
        if (pMin) pMin.value = '';
        if (pMax) pMax.value = '';
        this.sessionHiddenShops = [];
        this.sessionOnlyShops = [];
        this.settings.hideAccessories = false;
        this.settings.hideUsed = false;
        this.settings.onlyTrustedShops = false;
        this.settings.onlyInStock = false;
        this.settings.minRating = 0;
        this.currentPage = 1;
        await this.persistSettings();
        this.refreshView();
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

    this.shadow.getElementById('lvpp-clear-pinned')?.addEventListener('click', async () => {
      this.settings.pinnedItems = [];
      await this.persistSettings();
      this.updateBadges();
      this.openCompareModal();
      if (this.pageType === 'results') this.renderResultsList();
    });
  }

  // ==================== MULTI-PAGE & VARIANT LOADING ====================

  async startAutoPreload() {
    const targetPages = Math.min(this.settings.autoLoadPages || 1, this.totalUpstreamPages);
    const pages = [];
    for (let p = 1; p <= targetPages; p++) {
      if (!this.loader.loadedPages.has(p)) pages.push(p);
    }
    if (pages.length > 0) {
      await this.loadUpstreamPages(pages);
    } else {
      this.renderLoaderControls();
    }

    // Smart Auto-Rescue: if initial preload yielded 0 visible items (e.g. KurPirkt "iphone 18"
    // where pages 1-4 are 100% €1 cases), automatically punch through the junk wall!
    await this.maybeAutoRescueEmpty();
  }

  async maybeAutoRescueEmpty() {
    if (this.autoRescued || this.pageType !== 'results' || !this.lastPipeline) return;
    const st = this.lastPipeline.stats;
    if (st.totalVisible > 0) return;
    this.autoRescued = true;

    const queryMin = extractMinPriceFromQuery(this.localQuery);
    const desiredMin = Math.max(this.priceMin || 0, queryMin || 0);

    // 1. User asked for a min price above what's loaded -> jump directly on server!
    if (desiredMin > 0 && (st.loadedMaxPrice == null || desiredMin > st.loadedMaxPrice) && desiredMin !== this.serverMinPrice) {
      this.showToast(`На первых страницах цены ниже ${desiredMin} € — загружаем с сервера от ${desiredMin} €...`);
      await this.jumpToServerMinPrice(desiredMin);
      return;
    }

    // 2. Site reports a real product floor (KurPirkt lowPrice) way above loaded cheap accessories -> jump!
    if (
      this.siteLowPrice != null &&
      this.siteLowPrice >= 40 &&
      (st.loadedMaxPrice == null || st.loadedMaxPrice < this.siteLowPrice * 0.85) &&
      (this.serverMinPrice == null || this.serverMinPrice < Math.floor(this.siteLowPrice))
    ) {
      const jump = Math.floor(this.siteLowPrice);
      this.showToast(`Первые страницы забиты мелочью (< ${jump} €) — подгружаем с сервера от ${jump} €...`);
      await this.jumpToServerMinPrice(jump);
      return;
    }

    // 3. Otherwise dig up to 4 more pages stopping early as soon as results appear
    await this.digUntilFound(4, 10);
  }

  /**
   * Switch upstream URL to server-side minimum price (?p1=X on KurPirkt / ?cn=X on Salidzini)
   * and fetch pages starting directly at that price without full page reload.
   */
  async jumpToServerMinPrice(minPrice) {
    if (!this.adapter.buildServerMinPriceUrl) return;
    const cleanMin = minPrice != null && Number(minPrice) > 0 ? Math.floor(Number(minPrice)) : null;
    const newUrl = this.adapter.buildServerMinPriceUrl(cleanMin, this.urlObj);

    this.urlObj = new URL(newUrl);
    this.serverMinPrice = cleanMin;
    this.priceMin = cleanMin;
    const pMinEl = this.shadow.getElementById('lvpp-price-min');
    if (pMinEl) pMinEl.value = cleanMin != null ? String(cleanMin) : '';
    this.currentPage = 1;

    // Reflect updated URL in browser bar (preserving local #lvpp=... filter hash)
    try {
      const hash = encodeHashFilter(this.localQuery);
      window.history.replaceState(null, '', hash ? `${newUrl}#${hash}` : newUrl);
    } catch {
      // ignore
    }

    this.loader.setBaseUrl(newUrl);

    const bar = this.shadow.getElementById('lvpp-progress-bar');
    const fill = this.shadow.getElementById('lvpp-progress-fill');
    bar?.classList.add('is-active');

    let newTotalPages = 1;
    this.serverPageCapReached = false;
    this.fetchWarning = null;
    this.renderFetchWarning();
    // Step 1: Fetch page 1 at new server min price
    const step1 = await this.loader.loadPages(
      [1],
      (parsed) => {
        if (parsed.items?.length) {
          this.rawItems.push(...parsed.items);
        }
        newTotalPages = parsed.totalPages || 1;
        this.totalUpstreamPages = newTotalPages;
        if (parsed.totalItems) this.totalUpstreamItems = parsed.totalItems;
        this.refreshView();
      },
      (prog) => {
        this.loadStatus = cleanMin ? `Загрузка с сервера от ${cleanMin} €...` : 'Загрузка с сервера...';
        if (fill) fill.style.width = `${Math.max(25, Math.round((prog.current / Math.max(1, prog.total)) * 50))}%`;
        this.renderLoaderControls();
      },
      (err) => this.handleFetchError(err)
    );

    // Step 2: Fetch up to 2 extra pages at this server min price if available
    const extraCount = step1?.stoppedByError ? 1 : Math.min(newTotalPages, Math.max(2, Math.min(3, this.settings.autoLoadPages || 3)));
    const morePages = [];
    for (let p = 2; p <= extraCount; p++) morePages.push(p);
    if (morePages.length > 0) {
      await this.loadUpstreamPages(morePages);
    } else {
      bar?.classList.remove('is-active');
      this.loadStatus = '';
      this.renderLoaderControls();
    }
  }

  /**
   * Auto-dig forward through remaining upstream pages until at least `targetVisible`
   * matching items survive active filters (or `maxExtraPages` pages are scanned).
   */
  async digUntilFound(maxExtraPages = 6, targetVisible = 15) {
    const remaining = [];
    for (let p = 1; p <= this.totalUpstreamPages; p++) {
      if (!this.loader.loadedPages.has(p)) remaining.push(p);
    }
    const batch = remaining.slice(0, maxExtraPages);
    if (batch.length === 0) return;

    const bar = this.shadow.getElementById('lvpp-progress-bar');
    const fill = this.shadow.getElementById('lvpp-progress-fill');
    bar?.classList.add('is-active');

    let scanned = 0;
    for (const pageNum of batch) {
      const res = await this.loader.loadPages(
        [pageNum],
        (parsed) => {
          if (parsed.items?.length) this.rawItems.push(...parsed.items);
          if (!this.serverPageCapReached && parsed.totalPages > this.totalUpstreamPages) this.totalUpstreamPages = parsed.totalPages;
          this.refreshView();
        },
        () => {
          this.loadStatus = `Ищем дальше: стр. ${pageNum} (${scanned + 1}/${batch.length})...`;
          if (fill) fill.style.width = `${Math.round(((scanned + 1) / batch.length) * 100)}%`;
          this.renderLoaderControls();
        },
        (err) => this.handleFetchError(err)
      );
      if (res?.stoppedByError || res?.reachedEnd) break;
      scanned++;
      if ((this.lastPipeline?.stats?.totalVisible || 0) >= targetVisible) {
        this.showToast(`Нашли ${this.lastPipeline.stats.totalVisible} товаров на стр. ${pageNum}!`);
        break;
      }
    }

    bar?.classList.remove('is-active');
    this.loadStatus = '';
    this.renderLoaderControls();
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

  handleFetchError(err) {
    if (!err) return;
    this.fetchWarning = err;
    if (err.isPageCap && err.pageNum) {
      this.serverPageCapReached = true;
      this.totalUpstreamPages = Math.min(this.totalUpstreamPages, Math.max(1, err.pageNum - 1));
    }
    this.renderFetchWarning();
    this.renderLoaderControls();
  }

  renderFetchWarning() {
    const mount = this.shadow.getElementById('lvpp-fetch-warning-mount');
    if (!mount) return;
    const w = this.fetchWarning;
    if (!w) {
      mountChildren(mount);
      return;
    }

    const isChallenge = Boolean(w.isChallenge);
    const title = isChallenge
      ? `🛡 Сайт запросил проверку безопасности / лимит запросов на стр. ${w.pageNum || '?'} (${w.message})`
      : `⚠ ${w.message}`;
    const hint = isChallenge
      ? 'Фоновая подгрузка остановлена. Открой страницу в новой вкладке, пройди проверку (аддон её не скроет), затем нажми «Повторить».'
      : w.isPageCap
        ? 'Дальше сайт больше не отдаёт товары. Используй фильтр «От € с сервера», чтобы пропустить дешёвые страницы и увидеть дорогие товары.'
        : 'Попробуй чуть позже или открой страницу напрямую.';

    mountChildren(
      mount,
      h(
        'div',
        { className: `lvpp-junk-banner ${isChallenge ? 'is-danger' : ''}` },
        h('div', { className: 'lvpp-junk-banner-text' }, h('b', null, title), ' — ', hint),
        h(
          'div',
          { className: 'lvpp-junk-banner-actions' },
          w.url && !w.isPageCap
            ? h(
                'a',
                {
                  className: 'lvpp-btn lvpp-btn-sm lvpp-btn-primary',
                  style: { height: '28px' },
                  href: w.url,
                  target: '_blank',
                  rel: 'noopener',
                },
                `Открыть стр. ${w.pageNum || ''} ↗`
              )
            : null,
          w.pageNum && !w.isPageCap
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'lvpp-btn lvpp-btn-sm',
                  onClick: () => {
                    const p = w.pageNum;
                    this.fetchWarning = null;
                    this.renderFetchWarning();
                    this.loadUpstreamPages([p]);
                  },
                },
                'Повторить'
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              onClick: () => {
                this.fetchWarning = null;
                this.renderFetchWarning();
              },
            },
            '✕'
          )
        )
      )
    );
  }

  async loadUpstreamPages(pageNumbers) {
    const bar = this.shadow.getElementById('lvpp-progress-bar');
    const fill = this.shadow.getElementById('lvpp-progress-fill');
    bar?.classList.add('is-active');
    this.fetchWarning = null;
    this.renderFetchWarning();

    await this.loader.loadPages(
      pageNumbers,
      (parsed) => {
        if (parsed.items?.length) {
          this.rawItems.push(...parsed.items);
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
        this.loadStatus = prog.status || '';
        const pct = prog.total > 0 ? Math.round((prog.current / prog.total) * 100) : 100;
        this.loadProgress = pct;
        if (fill) fill.style.width = `${pct}%`;
        this.renderLoaderControls();
      },
      (err) => this.handleFetchError(err)
    );

    bar?.classList.remove('is-active');
    this.loadStatus = '';
    this.renderLoaderControls();
  }

  async fetchSmartVariants() {
    const btn = this.shadow.getElementById('lvpp-variants-btn');
    if (btn) btn.disabled = true;
    const bar = this.shadow.getElementById('lvpp-progress-bar');
    const fill = this.shadow.getElementById('lvpp-progress-fill');
    bar?.classList.add('is-active');

    const res = await this.loader.loadQueryVariants(
      this.baseQuery,
      (parsed) => {
        if (parsed.items?.length) {
          this.rawItems.push(...parsed.items);
          this.refreshView();
        }
      },
      (prog) => {
        this.loadStatus = prog.status || '';
        const pct = prog.total > 0 ? Math.round((prog.current / prog.total) * 100) : 100;
        if (fill) fill.style.width = `${pct}%`;
        this.renderLoaderControls();
      }
    );

    bar?.classList.remove('is-active');
    this.loadStatus = '';
    if (res.variants.length > 0) {
      this.variantsFetched.push(...res.variants);
      this.showToast(`Добрали варианты: ${res.variants.map((v) => `«${v}»`).join(', ')}`);
      this.renderQuickChips();
    } else {
      this.showToast('Все варианты уже загружены');
    }
    this.renderLoaderControls();
  }

  // ==================== PIPELINE & PARTIAL RENDERERS ====================

  refreshView() {
    if (this.pageType !== 'results') return;

    this.lastPipeline = applyPipeline(this.rawItems, {
      localQuery: this.localQuery,
      baseQuery: this.baseQuery,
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
      blacklistedShops: this.settings.blacklistedShops,
      trustedShops: this.settings.trustedShops,
      sessionHiddenShops: this.sessionHiddenShops,
      sessionOnlyShops: this.sessionOnlyShops,
      accessoryStopwords: this.settings.accessoryStopwords,
      accessoryBrands: this.settings.accessoryBrands,
      accessoryCheckPrepositions: this.settings.accessoryCheckPrepositions,
      accessoryCheckCategory: this.settings.accessoryCheckCategory,
      sortBy: this.settings.sortBy,
    });

    this.renderQuickChips();
    this.renderHistogram();
    this.renderServerPriceControl();
    this.renderJunkBanner();
    this.renderShopList();
    this.renderToolbarStats();
    this.renderLoaderControls();
    this.renderResultsList();
    this.renderRelated();
    this.updateBadges();
  }

  renderServerPriceControl() {
    const mount = this.shadow.getElementById('lvpp-server-price-mount');
    if (!mount || !this.lastPipeline) return;

    const nodes = [];
    const st = this.lastPipeline.stats;

    if (this.priceMin != null && this.priceMin > 0 && Math.floor(this.priceMin) !== this.serverMinPrice) {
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
          `🚀 Загрузить с сервера от ${Math.floor(this.priceMin)} €`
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
          h('span', null, `Сервер: от ${this.serverMinPrice} €`),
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

    // Show smart jump banner when loaded pages are stuck in cheap accessories well below site's own lowPrice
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
          h('b', null, '⚠ Первые страницы забиты мелочью '),
          `(${fmtPrice(st.loadedMinPrice)} – ${fmtPrice(st.loadedMaxPrice)}), хотя на сайте есть товары от ${fmtPrice(this.siteLowPrice)} до ${fmtPrice(this.siteHighPrice)}. Прыгнуть к реальным ценам:`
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
              `От ${v} € с сервера`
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

    const makeChip = (settingKey, label, title, count = 0) =>
      h(
        'button',
        {
          type: 'button',
          className: `lvpp-chip ${this.settings[settingKey] ? 'is-on' : ''}`,
          dataset: { toggleSetting: settingKey },
          title,
        },
        label,
        count > 0 ? [' ', h('span', { className: 'lvpp-chip-count' }, `-${count}`)] : null
      );

    const maxPerShopSelect = h(
      'select',
      {
        className: 'lvpp-select',
        id: 'lvpp-maxpershop-select',
        title: 'Лимит товаров от одного магазина (схлопывает спам)',
      },
      [
        [0, 'От магаза: все'],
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
              title: 'Подгрузить варианты слитного/раздельного написания (например 8gb + 8 gb)',
            },
            icon('sparkles'),
            this.variantsFetched.length ? ` Варианты (+${this.variantsFetched.length})` : ' Добор вариантов'
          )
        : null;

    mountChildren(
      mount,
      makeChip('hideSponsored', 'Без рекламы', 'Скрыть рекламные карточки (Reklama / Ieskaties)', st.sponsoredCount),
      makeChip('hideAccessories', 'Без аксессуаров', 'Скрыть чехлы, стёкла, кабели и аксессуары (LV/EN/RU)', st.accessoryCount),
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
      return h(
        'div',
        { className: rowCls },
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-shop-name',
            dataset: { shopOnly: s.shopKey },
            title: `${s.shop} (от ${fmtPrice(s.minPrice)}) — клик: показать только его`,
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

  renderToolbarStats() {
    const el = this.shadow.getElementById('lvpp-stats-line');
    if (!el || !this.lastPipeline) return;
    const st = this.lastPipeline.stats;
    const loadedPagesCount = this.loader.loadedPages.size;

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
    if (!wrap) return;

    const remaining = [];
    for (let p = 1; p <= this.totalUpstreamPages; p++) {
      if (!this.loader.loadedPages.has(p)) remaining.push(p);
    }

    if (this.loader.isLoading) {
      mountChildren(
        wrap,
        h('span', { className: 'lvpp-small lvpp-muted' }, this.loadStatus || 'Загрузка...'),
        h(
          'button',
          {
            type: 'button',
            className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger',
            id: 'lvpp-stop-load',
            onClick: () => {
              this.loader.abort();
              this.shadow.getElementById('lvpp-progress-bar')?.classList.remove('is-active');
              this.renderLoaderControls();
            },
          },
          'Стоп'
        )
      );
      return;
    }

    if (remaining.length === 0) {
      mountChildren(wrap, h('span', { className: 'lvpp-badge lvpp-badge-green' }, 'Все стр. загружены'));
      return;
    }

    const nextBatch = remaining.slice(0, 3);
    const maxAll = remaining.slice(0, 6);
    mountChildren(
      wrap,
      h(
        'button',
        {
          type: 'button',
          className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
          id: 'lvpp-load-more',
          onClick: () => this.loadUpstreamPages(nextBatch),
        },
        icon('download'),
        ` + ещё ${nextBatch.length} стр.`
      ),
      remaining.length > 3
        ? h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm',
              id: 'lvpp-load-many',
              title: `Подгрузить до ${maxAll.length} следующих страниц`,
              onClick: () => this.loadUpstreamPages(maxAll),
            },
            `Догрузить ${maxAll.length} стр.`
          )
        : null
    );
  }

  renderResultsList() {
    const mount = this.shadow.getElementById('lvpp-results-mount');
    const pagTop = this.shadow.getElementById('lvpp-pagination-top');
    const pagBot = this.shadow.getElementById('lvpp-pagination-bottom');
    if (!mount || !this.lastPipeline) return;

    const items = this.lastPipeline.items;
    const perPage = this.settings.perPage;
    const totalPages = perPage > 0 ? Math.max(1, Math.ceil(items.length / perPage)) : 1;
    if (this.currentPage > totalPages) this.currentPage = totalPages;

    const start = perPage > 0 ? (this.currentPage - 1) * perPage : 0;
    const pageItems = perPage > 0 ? items.slice(start, start + perPage) : items;
    const pinnedSet = new Set(this.settings.pinnedItems.map((p) => p.id));

    if (items.length === 0) {
      const st = this.lastPipeline.stats;
      const remainingCount = Math.max(0, this.totalUpstreamPages - this.loader.loadedPages.size);
      const reasons = [];
      if (st.sponsoredCount) reasons.push(`реклама: ${st.sponsoredCount}`);
      if (st.accessoryCount) reasons.push(`аксессуары: ${st.accessoryCount}`);
      if (st.usedCount) reasons.push(`б/у: ${st.usedCount}`);
      if (st.blacklistedCount) reasons.push(`ЧС: ${st.blacklistedCount}`);
      if (st.localQueryFilteredCount) reasons.push(`фильтр: ${st.localQueryFilteredCount}`);

      const loadedPriceInfo =
        st.loadedMinPrice != null && st.loadedMaxPrice != null
          ? ` (цены в загруж.: ${fmtPrice(st.loadedMinPrice)} – ${fmtPrice(st.loadedMaxPrice)})`
          : '';

      const queryMin = extractMinPriceFromQuery(this.localQuery);
      const explicitMin = Math.max(this.priceMin || 0, queryMin || 0);
      const jumps = this.computePriceJumpSuggestions();
      if (explicitMin > 0 && explicitMin !== this.serverMinPrice && !jumps.includes(Math.floor(explicitMin))) {
        jumps.unshift(Math.floor(explicitMin));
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
                  (this.siteHighPrice ? ` (диапазон цен на сайте до ${fmtPrice(this.siteHighPrice)})` : '') +
                  ' — нужные товары, скорее всего, на следующих страницах или выше по цене!'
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
                `🚀 Загрузить с сервера от ${v} €`
              )
            ),
            remainingCount > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'lvpp-btn lvpp-btn-active',
                    style: { height: '38px' },
                    onClick: () => this.digUntilFound(6, 15),
                  },
                  `🔎 Копать дальше (+${Math.min(6, remainingCount)} стр.)`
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
    return h(
      'div',
      {
        className: cls,
        dataset: {
          zoomSrc: item.fullImage || item.image,
          zoomTitle: item.title,
          zoomPrice: priceStr,
          zoomShop: item.shop,
          zoomUrl: item.url,
        },
        title: 'Наведите для увеличения · Клик для просмотра',
      },
      h('img', { src: item.image, alt: '', loading: 'lazy', decoding: 'async' })
    );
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
    if (item.skus?.length) {
      for (const sku of item.skus) {
        nodes.push(
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-sku-pill',
              dataset: { skuSearch: sku },
              title: `Искать точно этот артикул ${sku}`,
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
    const hasAddedDelivery =
      this.settings.includeDeliveryInPrice && item.deliveryCost != null && item.deliveryCost > 0;
    const sub = hasAddedDelivery
      ? h('div', { className: 'lvpp-price-sub' }, `${fmtPrice(item.price)} + ${fmtPrice(item.deliveryCost)}`)
      : item.deliveryCost != null
        ? h('div', { className: 'lvpp-price-sub' }, `дост. ${item.deliveryCost === 0 ? '0 €' : fmtPrice(item.deliveryCost)}`)
        : null;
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
        h('a', { className: 'lvpp-item-title', href: item.url, target: '_blank', rel: 'nofollow noopener' }, item.title),
        h(
          'div',
          { className: 'lvpp-item-sub' },
          this.createItemBadgesAndSkus(item),
          h('a', { className: 'lvpp-ext-link', href: buildAmazonUrl(item), target: '_blank', rel: 'noopener', title: 'Сравнить на Amazon.de' }, 'amz.de'),
          h('a', { className: 'lvpp-ext-link', href: buildIdealoUrl(item), target: '_blank', rel: 'noopener', title: 'Сравнить на Idealo.de' }, 'idealo')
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
          item.shopUrl
            ? h('a', { className: 'lvpp-shop-label', href: item.shopUrl, target: '_blank', rel: 'noopener', title: item.shop }, item.shop)
            : h('span', { className: 'lvpp-shop-label' }, item.shop),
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
        this.createRatingNode(item)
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
          { className: 'lvpp-act-btn', href: item.url, target: '_blank', rel: 'nofollow noopener', title: 'Открыть в магазине' },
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

  createListView(pageItems, pinnedSet) {
    return h(
      'div',
      { className: 'lvpp-list-wrap' },
      pageItems.flatMap((item) => {
        const isPinned = pinnedSet.has(item.id);
        const shopKey = (item.shop || '').toLowerCase();
        const extras = item._shopExtras?.length ? item._shopExtras : [];
        const extrasKey = `${item.id}_${shopKey}`;
        const isExpanded = this.expandedShopExtras.has(extrasKey);

        const card = h(
          'div',
          { className: 'lvpp-list-card' },
          this.createThumbNode(item, 'lvpp-thumb'),
          h(
            'div',
            { style: { minWidth: '0' } },
            h(
              'a',
              { className: 'lvpp-item-title', style: { fontSize: '14.5px' }, href: item.url, target: '_blank', rel: 'nofollow noopener' },
              item.title
            ),
            item.category ? h('div', { className: 'lvpp-list-cat' }, item.category) : null,
            h(
              'div',
              { className: 'lvpp-item-sub', style: { marginTop: '6px' } },
              h('span', { className: 'lvpp-shop-label' }, item.shop),
              this.createRatingNode(item),
              item.deliverySummary ? h('span', { className: 'lvpp-small lvpp-muted' }, item.deliverySummary) : null
            ),
            h(
              'div',
              { className: 'lvpp-item-sub', style: { marginTop: '5px' } },
              this.createItemBadgesAndSkus(item),
              h('a', { className: 'lvpp-ext-link', href: buildAmazonUrl(item), target: '_blank', rel: 'noopener' }, 'amz.de'),
              h('a', { className: 'lvpp-ext-link', href: buildIdealoUrl(item), target: '_blank', rel: 'noopener' }, 'idealo')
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
              h('a', { className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active', href: item.url, target: '_blank', rel: 'nofollow noopener' }, 'Перейти ↗')
            )
          )
        );

        if (isExpanded && extras.length > 0) {
          return [
            card,
            h(
              'div',
              { style: { paddingLeft: '20px', display: 'flex', flexDirection: 'column', gap: '6px' } },
              this.createTableView(extras, pinnedSet)
            ),
          ];
        }
        return [card];
      })
    );
  }

  createGridView(pageItems, pinnedSet) {
    return h(
      'div',
      { className: 'lvpp-grid-wrap' },
      pageItems.map((item) => {
        const isPinned = pinnedSet.has(item.id);
        const shopKey = (item.shop || '').toLowerCase();
        return h(
          'div',
          { className: 'lvpp-grid-card' },
          this.createThumbNode(item, 'lvpp-grid-img'),
          h('a', { className: 'lvpp-item-title', href: item.url, target: '_blank', rel: 'nofollow noopener' }, item.title),
          h('div', { className: 'lvpp-item-sub' }, this.createItemBadgesAndSkus(item)),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
            h('span', { className: 'lvpp-shop-label' }, item.shop),
            item.rating != null ? h('span', { className: 'lvpp-rating' }, `★ ${item.rating.toFixed(1)}`) : null
          ),
          item.deliverySummary ? h('div', { className: 'lvpp-deliv-cell', style: { display: 'block' } }, item.deliverySummary) : null,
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
      })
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

  async togglePinItem(itemId) {
    const idx = this.settings.pinnedItems.findIndex((p) => p.id === itemId);
    if (idx !== -1) {
      this.settings.pinnedItems.splice(idx, 1);
      await this.persistSettings();
      this.updateBadges();
      this.renderResultsList();
      return;
    }
    const found = this.rawItems.find((it) => it.id === itemId);
    if (!found) return;
    this.settings.pinnedItems.unshift({
      id: found.id,
      source: found.source,
      title: found.title,
      shop: found.shop,
      price: found.price,
      deliveryCost: found.deliveryCost,
      url: found.url,
      image: found.image,
      savedAt: Date.now(),
    });
    this.settings.pinnedItems = this.settings.pinnedItems.slice(0, 50);
    await this.persistSettings();
    this.updateBadges();
    this.renderResultsList();
    this.showToast('Добавлено в «Отложенные / Сравнение»');
  }

  updateBadges() {
    const cmp = this.shadow.getElementById('lvpp-compare-cnt');
    if (cmp) cmp.textContent = String(this.settings.pinnedItems.length);
    const bl = this.shadow.getElementById('lvpp-bl-cnt');
    if (bl) bl.textContent = String(this.settings.blacklistedShops.length);
  }

  openCompareModal() {
    const backdrop = this.shadow.getElementById('lvpp-compare-backdrop');
    const body = this.shadow.getElementById('lvpp-compare-body');
    if (!backdrop || !body) return;

    const pinned = [...this.settings.pinnedItems].sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));
    if (pinned.length === 0) {
      mountChildren(
        body,
        h('div', { className: 'lvpp-muted' }, 'Пока пусто. Нажимайте звёздочку ★ рядом с товарами, чтобы собрать шортлист для сравнения.')
      );
    } else {
      mountChildren(
        body,
        pinned.map((p) =>
          h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
                padding: '8px',
                border: '1px solid var(--border)',
                borderRadius: '8px',
                background: 'var(--bg-card)',
              },
            },
            h(
              'div',
              { className: 'lvpp-thumb', style: { width: '48px', height: '48px' } },
              p.image ? h('img', { src: p.image, alt: '' }) : h('span', { className: 'lvpp-thumb-empty' }, '—')
            ),
            h(
              'div',
              { style: { flex: '1', minWidth: '0' } },
              h('a', { className: 'lvpp-item-title', href: p.url, target: '_blank', rel: 'nofollow noopener' }, p.title),
              h('div', { className: 'lvpp-small lvpp-muted' }, `${p.shop} · ${p.source === 'kurpirkt' ? 'KurPirkt' : 'Salidzini'}`)
            ),
            h(
              'div',
              { style: { textAlign: 'right' } },
              h('div', { className: 'lvpp-price-main' }, fmtPrice(p.price)),
              p.deliveryCost != null ? h('div', { className: 'lvpp-price-sub' }, `+${fmtPrice(p.deliveryCost)}`) : null
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'lvpp-btn lvpp-btn-sm lvpp-btn-danger',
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
    }
    backdrop.classList.add('is-open');
  }

  openSettingsModal() {
    const backdrop = this.shadow.getElementById('lvpp-settings-backdrop');
    const body = this.shadow.getElementById('lvpp-settings-body');
    if (!backdrop || !body) return;

    const suggestions = DEFAULT_BLACKLIST_SUGGESTIONS.filter(
      (s) => !this.settings.blacklistedShops.includes(s)
    );

    const addBlInput = h('input', {
      type: 'text',
      className: 'lvpp-input',
      id: 'lvpp-add-bl-input',
      placeholder: 'Например: joom.com или anete.lv',
      style: { height: '34px', paddingLeft: '10px' },
    });

    const addBl = async (raw) => {
      const items = String(raw || '')
        .split(/[,\s]+/)
        .map((s) => s.toLowerCase().trim())
        .filter(Boolean);
      if (!items.length) return;
      this.settings.blacklistedShops = [...new Set([...this.settings.blacklistedShops, ...items])];
      await this.persistSettings();
      this.openSettingsModal();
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
          onClick: async () => {
            try {
              this.settings = await saveSettings(parseImportedSettingsJson(importTextarea.value || ''));
              this.hostEl.setAttribute('data-theme', this.settings.theme || 'dark');
              this.openSettingsModal();
              if (this.pageType === 'results') this.refreshView();
              this.showToast('Настройки и ЧС успешно импортированы!');
            } catch (err) {
              this.showToast(`Ошибка импорта: ${err.message}`);
            }
          },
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

    mountChildren(
      body,
      h(
        'div',
        { className: 'lvpp-field-group' },
        h('div', { className: 'lvpp-field-label' }, `Чёрный список магазинов (${this.settings.blacklistedShops.length})`),
        h(
          'div',
          { style: { display: 'flex', gap: '6px' } },
          addBlInput,
          h('button', { type: 'button', className: 'lvpp-btn lvpp-btn-primary', style: { height: '34px' }, onClick: () => addBl(addBlInput.value) }, 'Добавить')
        ),
        suggestions.length
          ? h(
              'div',
              { style: { display: 'flex', gap: '5px', flexWrap: 'wrap', alignItems: 'center' } },
              h('span', { className: 'lvpp-small lvpp-muted' }, 'Часто банят:'),
              suggestions.map((s) =>
                h('button', { type: 'button', className: 'lvpp-chip', onClick: () => addBl(s) }, `+ ${s}`)
              )
            )
          : null,
        h(
          'div',
          { className: 'lvpp-tag-list', style: { marginTop: '4px' } },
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
                        this.openSettingsModal();
                        if (this.pageType === 'results') this.refreshView();
                        else this.updateBadges();
                      },
                    },
                    '×'
                  )
                )
              )
            : h('span', { className: 'lvpp-small lvpp-muted' }, 'Чёрный список пуст')
        )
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
        'div',
        { className: 'lvpp-field-group' },
        h('div', { className: 'lvpp-field-label' }, 'Фильтр «Без аксессуаров» — правила и свои стоп-слова / бренды'),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: this.settings.accessoryCheckPrepositions,
              onChange: async (e) => {
                this.settings.accessoryCheckPrepositions = e.target.checked;
                await this.persistSettings();
                if (this.pageType === 'results') this.refreshView();
              },
            }),
            h('span', null, 'Отсекать по предлогам совместимости (for / priekš / do / na / für / для + запрос)')
          ),
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: this.settings.accessoryCheckCategory,
              onChange: async (e) => {
                this.settings.accessoryCheckCategory = e.target.checked;
                await this.persistSettings();
                if (this.pageType === 'results') this.refreshView();
              },
            }),
            h('span', null, 'Отсекать по конечной категории товара (Vāciņi, Stikli, Aksesuāri, Rezerves daļas…)')
          )
        ),
        h('div', { className: 'lvpp-small lvpp-muted', style: { marginTop: '4px' } }, 'Стоп-слова аксессуаров (через запятую, * в конце = префикс, напр. aizsarg*):'),
        accWordsTextarea,
        h('div', { className: 'lvpp-small lvpp-muted', style: { marginTop: '4px' } }, 'Чисто аксессуарные бренды (через запятую — отключаются, если сам ищешь бренд):'),
        accBrandsTextarea,
        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h(
            'button',
            {
              type: 'button',
              className: 'lvpp-btn lvpp-btn-sm lvpp-btn-active',
              id: 'lvpp-save-acc-rules',
              onClick: async () => {
                const parseList = (txt) =>
                  [...new Set(String(txt || '').split(/[,\n]+/).map((s) => s.toLowerCase().trim()).filter(Boolean))];
                this.settings.accessoryStopwords = parseList(accWordsTextarea.value);
                this.settings.accessoryBrands = parseList(accBrandsTextarea.value);
                await this.persistSettings();
                this.showToast(
                  `Сохранено: ${this.settings.accessoryStopwords.length} слов, ${this.settings.accessoryBrands.length} брендов`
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
                this.settings.accessoryStopwords = [...ACCESSORY_STOPWORDS];
                this.settings.accessoryBrands = [...ACCESSORY_BRANDS];
                this.settings.accessoryCheckPrepositions = true;
                this.settings.accessoryCheckCategory = true;
                await this.persistSettings();
                this.openSettingsModal();
                if (this.pageType === 'results') this.refreshView();
                this.showToast('Правила аксессуаров сброшены по умолчанию');
              },
            },
            'По умолчанию'
          )
        )
      ),
      h(
        'div',
        { className: 'lvpp-field-group' },
        h('div', { className: 'lvpp-field-label' }, 'Доверенные LV-магазины (для кнопки «Только LV топ», через запятую)'),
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
                await this.persistSettings();
                this.openSettingsModal();
                if (this.pageType === 'results') this.refreshView();
              },
            },
            'По умолчанию'
          )
        )
      ),
      h(
        'div',
        { className: 'lvpp-field-group' },
        h('div', { className: 'lvpp-field-label' }, 'Экспорт / Импорт настроек и ЧС (перенос между ПК и телефоном)'),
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
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 2000);
              },
            },
            'Скачать .json'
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

  showToast(message, action = null) {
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
              onClick: () => {
                toast.classList.remove('is-show');
                action.onClick?.();
              },
            },
            action.label
          )
        : null
    );
    toast.classList.add('is-show');
    this.toastTimer = setTimeout(() => toast.classList.remove('is-show'), 4000);
  }
}
