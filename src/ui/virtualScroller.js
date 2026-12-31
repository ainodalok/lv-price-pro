// Adaptive Row-Based Virtual Scroller for Shadow DOM (60fps on 5,000+ cards)
// - Direct render <= VIRTUAL_ROW_THRESHOLD (80) or bypass (capped at MOBILE_BYPASS_ROW_CAP on coarse pointers)
// - Float32Array prefix sums + O(log R) binary search + above-viewport scroll compensation
// - WebKit GPU <img> texture release (BLANK_GIF + removeAttribute) & fling velocity gate (> 2.5 px/ms)

export const VIRTUAL_ROW_THRESHOLD = 80;
export const MOBILE_BYPASS_ROW_CAP = 1500;
export const BLANK_GIF =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const MEASURED_CACHE_MAX = 4000;
const VELOCITY_DEFER_PX_MS = 2.5;
const VELOCITY_HYDRATE_PX_MS = 1.0;
const VELOCITY_IDLE_MS = 100;

function detectCoarsePointer() {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false;
  } catch {
    return false;
  }
}

const getScrollY = () => (typeof window === 'undefined' ? 0 : window.scrollY ?? window.pageYOffset ?? 0);
const getViewportH = () =>
  typeof window === 'undefined' ? 800 : window.visualViewport?.height || window.innerHeight || 800;
const nowMs = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

/** Release decoded WebKit GPU image textures before removing a row from the DOM. */
export function releaseRowImages(el) {
  if (!el || typeof el.querySelectorAll !== 'function') return;
  for (const img of el.querySelectorAll('img')) {
    img.onload = null;
    img.onerror = null;
    img.removeAttribute('data-deferred-src');
    try {
      img.src = BLANK_GIF;
      img.removeAttribute('src');
    } catch {
      // ignore detached node errors
    }
  }
}

function deferRowImages(el) {
  if (!el || typeof el.querySelectorAll !== 'function') return;
  for (const img of el.querySelectorAll('img')) {
    if (img.hasAttribute('data-deferred-src')) continue;
    const src = img.getAttribute('src');
    if (src && src !== BLANK_GIF) {
      img.setAttribute('data-deferred-src', src);
      img.src = BLANK_GIF;
    }
  }
}

function hydrateRowImages(el) {
  if (!el || typeof el.querySelectorAll !== 'function') return;
  for (const img of el.querySelectorAll('img[data-deferred-src]')) {
    const src = img.getAttribute('data-deferred-src');
    img.removeAttribute('data-deferred-src');
    if (src) img.setAttribute('src', src);
  }
}

export class RowVirtualScroller {
  constructor({ container, renderRow, estimateHeight, onVisibleRangeChange } = {}) {
    this.container = container || null;
    this.renderRow = typeof renderRow === 'function' ? renderRow : () => null;
    this.estimateHeight = typeof estimateHeight === 'function' ? estimateHeight : null;
    this.onVisibleRangeChange =
      typeof onVisibleRangeChange === 'function' ? onVisibleRangeChange : null;

    this.rows = [];
    this.rowIndexByKey = new Map();
    this.viewMode = 'list';
    this.cols = 1;
    this.bypass = false;
    this.virtualized = false;
    this.isCoarsePointer = detectCoarsePointer();

    this.heights = new Float32Array(0);
    this.offsets = new Float32Array(1);
    this.totalHeight = 0;
    this.measuredCache = new Map();

    this.spacerEl = null;
    this.mounted = new Map();
    this.wrapperToMeta = new WeakMap();
    this.directEls = [];
    this._mountGen = 0;

    this.rafId = null;
    this.idleTimer = null;
    this.resizeTimer = null;
    this.lastContainerWidth = this.container ? Math.round(this.container.getBoundingClientRect().width) : 0;
    this.adjustingScroll = false;
    this.lastScrollY = getScrollY();
    this.lastScrollTs = nowMs();
    this.velocity = 0;
    this.deferImages = false;
    this.lastRangeSig = '';
    this.destroyed = false;

    this._onScroll = this._handleScroll.bind(this);
    this._onResize = this._handleResize.bind(this);
    this._resizeObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver((entries) => this._handleRowResizes(entries))
        : null;

    if (typeof window !== 'undefined') {
      window.addEventListener('scroll', this._onScroll, { passive: true });
      window.addEventListener('resize', this._onResize, { passive: true });
    }
  }

  isVirtualized() {
    return Boolean(this.virtualized);
  }

  setBypass(bool) {
    const next = Boolean(bool);
    if (next === this.bypass) return;
    this.bypass = next;
    this._applyModeAndRender();
  }

  setRows(rows, { viewMode, cols = 1, bypass, resetMeasurements = false } = {}) {
    if (this.destroyed) return;
    this.rows = Array.isArray(rows) ? rows : [];
    if (viewMode !== undefined) this.viewMode = String(viewMode || 'list');
    this.cols = Math.max(1, Number(cols) || 1);
    if (bypass !== undefined) this.bypass = Boolean(bypass);
    if (resetMeasurements) this.measuredCache.clear();
    this.isCoarsePointer = detectCoarsePointer();

    this.rowIndexByKey.clear();
    for (let i = 0; i < this.rows.length; i++) {
      this.rowIndexByKey.set(this.rows[i]?.key != null ? String(this.rows[i].key) : String(i), i);
    }
    this._applyModeAndRender();
  }

  findStartIndex(relScrollTop) {
    const len = this.rows.length;
    if (len === 0 || relScrollTop <= 0) return 0;
    let lo = 0;
    let hi = len - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.offsets[mid + 1] <= relScrollTop) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  scrollToRowKey(key, options = {}) {
    const idx = this.rowIndexByKey.get(String(key));
    return idx === undefined ? false : this.scrollToRowIndex(idx, options);
  }

  scrollToRowIndex(idx, { align = 'nearest', behavior = 'auto', topOffset = 120 } = {}) {
    if (this.destroyed || !this.container || !Number.isInteger(idx) || idx < 0 || idx >= this.rows.length) {
      return false;
    }
    if (!this.virtualized) {
      const el = this.directEls[idx];
      if (!el || typeof el.scrollIntoView !== 'function') return false;
      el.scrollIntoView({
        block: align === 'start' ? 'start' : align === 'center' ? 'center' : 'nearest',
        behavior,
      });
      return true;
    }

    const scrollY = getScrollY();
    const viewportH = getViewportH();
    const containerTop = this.container.getBoundingClientRect().top + scrollY;
    const rowTop = containerTop + this.offsets[idx];
    const rowH = this.heights[idx] || 64;
    const rowBottom = rowTop + rowH;

    let targetY = null;
    if (align === 'start') targetY = Math.max(0, rowTop - topOffset);
    else if (align === 'center') targetY = Math.max(0, rowTop - (viewportH - rowH) / 2);
    else if (rowTop < scrollY + topOffset) targetY = Math.max(0, rowTop - topOffset);
    else if (rowBottom > scrollY + viewportH - 16) targetY = Math.max(0, rowBottom - viewportH + 16);

    if (targetY !== null && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: Math.round(targetY), behavior });
      this.lastScrollY = getScrollY();
    }
    this.deferImages = false;
    this._renderWindow();
    return true;
  }

  getRowElement(idx) {
    if (!this.virtualized) return this.directEls[idx] || null;
    const entry = this.mounted.get(idx);
    return entry ? entry.wrapper.firstElementChild || entry.wrapper : null;
  }

  remeasure() {
    if (this.destroyed || !this.container) return;
    this.isCoarsePointer = detectCoarsePointer();
    this.measuredCache.clear();
    this.deferImages = false;
    this.velocity = 0;
    if (!this.rows.length || !this.virtualized) return;

    for (const [, entry] of this.mounted.entries()) {
      const rectH = entry.wrapper.getBoundingClientRect().height;
      if (rectH > 0) this._setMeasured(entry.cacheKey, rectH);
    }
    this._rebuildMetrics();
    if (this.spacerEl) this.spacerEl.style.height = `${Math.ceil(this.totalHeight)}px`;
    for (const [idx, entry] of this.mounted.entries()) {
      entry.wrapper.style.transform = `translate3d(0, ${this.offsets[idx]}px, 0)`;
    }
    this.hydrateDeferredImages();
    this._renderWindow();
  }

  hydrateDeferredImages() {
    for (const entry of this.mounted.values()) hydrateRowImages(entry.wrapper);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafId);
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    if (this.resizeTimer !== null) clearTimeout(this.resizeTimer);
    this.rafId = null;
    this.idleTimer = null;
    this.resizeTimer = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('scroll', this._onScroll);
      window.removeEventListener('resize', this._onResize);
    }
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    this._clearMounted();
    this.rows = [];
    this.rowIndexByKey.clear();
    this.measuredCache.clear();
    this.heights = new Float32Array(0);
    this.offsets = new Float32Array(1);
    this.totalHeight = 0;
  }

  _cacheKey(row, idx) {
    return `${this.viewMode}:${this.cols}:${row?.key != null ? String(row.key) : String(idx)}`;
  }

  _estimateRowHeight(row, idx) {
    let est = this.estimateHeight
      ? Number(this.estimateHeight(row, idx, { viewMode: this.viewMode, cols: this.cols }))
      : 0;
    if (!(est > 0)) est = Number(row?.estimatedHeight) || 64;
    return Math.max(16, est);
  }

  _setMeasured(cacheKey, height) {
    if (!cacheKey || !(height > 0)) return;
    if (this.measuredCache.has(cacheKey)) {
      this.measuredCache.delete(cacheKey);
    } else if (this.measuredCache.size >= MEASURED_CACHE_MAX) {
      const oldest = this.measuredCache.keys().next().value;
      if (oldest !== undefined) this.measuredCache.delete(oldest);
    }
    this.measuredCache.set(cacheKey, height);
  }

  _rebuildMetrics() {
    const len = this.rows.length;
    this.heights = new Float32Array(len);
    this.offsets = new Float32Array(len + 1);
    let acc = 0;
    for (let i = 0; i < len; i++) {
      const cached = this.measuredCache.get(this._cacheKey(this.rows[i], i));
      const h = cached > 0 ? cached : this._estimateRowHeight(this.rows[i], i);
      this.heights[i] = h;
      this.offsets[i] = acc;
      acc += h;
    }
    this.offsets[len] = acc;
    this.totalHeight = acc;
  }

  _recomputeOffsetsFrom(fromIdx) {
    const len = this.rows.length;
    let acc = this.offsets[fromIdx];
    for (let i = fromIdx; i < len; i++) {
      acc += this.heights[i];
      this.offsets[i + 1] = acc;
    }
    this.totalHeight = acc;
    if (this.spacerEl) this.spacerEl.style.height = `${Math.ceil(this.totalHeight)}px`;
  }

  _clearMounted() {
    this._mountGen++;
    for (const entry of this.mounted.values()) {
      this._resizeObserver?.unobserve(entry.wrapper);
      releaseRowImages(entry.wrapper);
      entry.wrapper.remove();
    }
    this.mounted.clear();
    if (this.container) {
      releaseRowImages(this.container);
      this.container.textContent = '';
    }
    this.spacerEl = null;
    this.directEls = [];
    this.lastRangeSig = '';
  }

  _applyModeAndRender() {
    if (this.destroyed || !this.container) return;
    this._clearMounted();

    const len = this.rows.length;
    this.virtualized = len > VIRTUAL_ROW_THRESHOLD && !this.bypass;

    if (!this.virtualized) {
      const limit = this.bypass && this.isCoarsePointer ? Math.min(len, MOBILE_BYPASS_ROW_CAP) : len;
      const frag = document.createDocumentFragment();
      this.directEls = new Array(limit);
      for (let i = 0; i < limit; i++) {
        const el = this.renderRow(this.rows[i], i, { deferImages: false });
        if (el instanceof Node) {
          this.directEls[i] = el;
          frag.appendChild(el);
        }
      }
      this.container.appendChild(frag);
      this._emitRange(0, limit - 1);
      return;
    }

    this._rebuildMetrics();
    const spacer = document.createElement('div');
    spacer.className = 'lvpp-vs-spacer';
    Object.assign(spacer.style, {
      position: 'relative',
      width: '100%',
      boxSizing: 'border-box',
      height: `${Math.ceil(this.totalHeight)}px`,
    });
    this.spacerEl = spacer;
    this.container.appendChild(spacer);
    this._renderWindow();
  }

  _scheduleRender() {
    if (this.destroyed || this.rafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this._renderWindow();
      });
    } else {
      this._renderWindow();
    }
  }

  _renderWindow() {
    if (this.destroyed || !this.virtualized || !this.spacerEl || !this.container) return;
    const len = this.rows.length;
    if (len === 0) return;

    const overscan = this.isCoarsePointer ? 3 : 5;
    const scrollY = getScrollY();
    const viewportH = getViewportH();
    const containerTop = this.container.getBoundingClientRect().top + scrollY;
    const relTop = Math.max(0, scrollY - containerTop);
    const relBottom = Math.max(relTop, scrollY + viewportH - containerTop);

    const start = Math.max(0, this.findStartIndex(relTop) - overscan);
    const end = Math.min(len - 1, this.findStartIndex(Math.max(0, relBottom - 1)) + overscan);

    for (const [idx, entry] of this.mounted.entries()) {
      if (idx < start || idx > end) {
        this._resizeObserver?.unobserve(entry.wrapper);
        releaseRowImages(entry.wrapper);
        entry.wrapper.remove();
        this.mounted.delete(idx);
      }
    }

    const frag = document.createDocumentFragment();
    const newlyMounted = [];
    const gen = this._mountGen;

    for (let idx = start; idx <= end; idx++) {
      if (this.mounted.has(idx)) continue;
      const row = this.rows[idx];
      const key = row?.key != null ? String(row.key) : String(idx);
      const cacheKey = this._cacheKey(row, idx);
      const wrapper = document.createElement('div');
      wrapper.className = 'lvpp-vs-row';
      wrapper.setAttribute('data-lvpp-row-idx', String(idx));
      wrapper.setAttribute('data-lvpp-row-key', key);
      Object.assign(wrapper.style, {
        position: 'absolute',
        top: '0',
        left: '0',
        width: '100%',
        boxSizing: 'border-box',
        contain: 'layout style',
        transform: `translate3d(0, ${this.offsets[idx]}px, 0)`,
      });

      const content = this.renderRow(row, idx, { deferImages: this.deferImages });
      if (content instanceof Node) wrapper.appendChild(content);
      if (this.deferImages) deferRowImages(wrapper);
      else hydrateRowImages(wrapper);

      const meta = { idx, key, cacheKey, gen, wrapper };
      this.mounted.set(idx, meta);
      this.wrapperToMeta.set(wrapper, meta);
      frag.appendChild(wrapper);
      newlyMounted.push(wrapper);
    }

    if (newlyMounted.length > 0) {
      this.spacerEl.appendChild(frag);
      if (this._resizeObserver) {
        for (const w of newlyMounted) this._resizeObserver.observe(w);
      }
    }
    this._emitRange(start, end);
  }

  _emitRange(start, end) {
    if (!this.onVisibleRangeChange) return;
    const sig = `${start}:${end}:${this.rows.length}:${this.virtualized ? 1 : 0}:${this.bypass ? 1 : 0}`;
    if (sig === this.lastRangeSig) return;
    this.lastRangeSig = sig;
    this.onVisibleRangeChange({
      start,
      end,
      total: this.rows.length,
      virtualized: this.virtualized,
      bypass: this.bypass,
    });
  }

  _handleRowResizes(entries) {
    if (this.destroyed || !this.virtualized || !this.container) return;
    const scrollY = getScrollY();
    const containerTop = this.container.getBoundingClientRect().top + scrollY;
    let minChangedIdx = this.rows.length;
    let scrollDelta = 0;

    for (const entry of entries) {
      const meta = this.wrapperToMeta.get(entry.target);
      if (!meta || meta.gen !== this._mountGen) continue;
      const mounted = this.mounted.get(meta.idx);
      if (!mounted || mounted.wrapper !== entry.target) continue;

      let measuredH = entry.borderBoxSize?.[0]?.blockSize || 0;
      if (!(measuredH > 0)) {
        measuredH = entry.target.getBoundingClientRect().height || entry.contentRect?.height || 0;
      }
      if (!(measuredH > 0)) continue;

      const delta = measuredH - this.heights[meta.idx];
      if (Math.abs(delta) <= 0.5) continue;

      this.heights[meta.idx] = measuredH;
      this._setMeasured(meta.cacheKey, measuredH);
      if (containerTop + this.offsets[meta.idx] < scrollY) scrollDelta += delta;
      if (meta.idx < minChangedIdx) minChangedIdx = meta.idx;
    }

    if (minChangedIdx < this.rows.length) {
      this._recomputeOffsetsFrom(minChangedIdx);
      for (const [idx, entry] of this.mounted.entries()) {
        if (idx > minChangedIdx) entry.wrapper.style.transform = `translate3d(0, ${this.offsets[idx]}px, 0)`;
      }
      if (Math.abs(scrollDelta) > 0.5 && scrollY > 0 && typeof window !== 'undefined') {
        this.adjustingScroll = true;
        try {
          window.scrollBy(0, scrollDelta);
          this.lastScrollY = getScrollY();
        } finally {
          this.adjustingScroll = false;
        }
      }
      this._scheduleRender();
    }
  }

  _handleScroll() {
    if (this.destroyed || !this.virtualized || this.adjustingScroll) return;
    const now = nowMs();
    const curY = getScrollY();
    const vel = Math.abs(curY - this.lastScrollY) / Math.max(1, now - this.lastScrollTs);
    this.lastScrollY = curY;
    this.lastScrollTs = now;
    this.velocity = vel;

    if (vel > VELOCITY_DEFER_PX_MS) {
      this.deferImages = true;
    } else if (vel < VELOCITY_HYDRATE_PX_MS && this.deferImages) {
      this.deferImages = false;
      this.hydrateDeferredImages();
    }

    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.velocity = 0;
      if (this.deferImages) {
        this.deferImages = false;
        this.hydrateDeferredImages();
      }
    }, VELOCITY_IDLE_MS);

    this._scheduleRender();
  }

  _handleResize() {
    if (this.destroyed || !this.virtualized) return;
    this.isCoarsePointer = detectCoarsePointer();
    const curW = this.container ? Math.round(this.container.getBoundingClientRect().width) : 0;
    if (curW > 0 && Math.abs(curW - this.lastContainerWidth) > 8) {
      this.lastContainerWidth = curW;
      if (this.resizeTimer !== null) clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => {
        this.resizeTimer = null;
        if (!this.destroyed && this.virtualized) this.remeasure();
      }, 120);
      return;
    }
    this._scheduleRender();
  }
}
