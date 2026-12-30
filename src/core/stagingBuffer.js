// Zero-CLS Staging Buffer FSM
// Prevents layout jumps during background pagination & meta-search by buffering incoming batches
// behind an out-of-flow floating pill whenever merging would disturb the user's viewport.

function validPrice(it) {
  const n = Number(it?.price);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isStrictTailAppend(incomingItems, committedItems, sortBy) {
  if (!Array.isArray(incomingItems) || incomingItems.length === 0) return true;
  if (!Array.isArray(committedItems) || committedItems.length === 0) return true;

  if (sortBy === 'price_asc') {
    let maxCommitted = null;
    for (const it of committedItems) {
      const p = validPrice(it);
      if (p !== null && (maxCommitted === null || p > maxCommitted)) {
        maxCommitted = p;
      }
    }
    if (maxCommitted === null) return true;
    for (const it of incomingItems) {
      const p = validPrice(it);
      if (p !== null && p < maxCommitted) return false;
    }
    return true;
  }

  if (sortBy === 'price_desc') {
    let minCommitted = null;
    for (const it of committedItems) {
      const p = validPrice(it);
      if (p !== null && (minCommitted === null || p < minCommitted)) {
        minCommitted = p;
      }
    }
    if (minCommitted === null) return true;
    for (const it of incomingItems) {
      const p = validPrice(it);
      if (p !== null && p > minCommitted) return false;
    }
    return true;
  }

  if (sortBy === 'rating_desc') {
    let minRating = null;
    for (const it of committedItems) {
      const r = Number(it?.rating);
      if (Number.isFinite(r) && r > 0 && (minRating === null || r < minRating)) {
        minRating = r;
      }
    }
    if (minRating === null) return true;
    for (const it of incomingItems) {
      const r = Number(it?.rating);
      if (Number.isFinite(r) && r > minRating) return false;
    }
    return true;
  }

  if (sortBy === 'shop_asc') {
    let maxShop = '';
    for (const it of committedItems) {
      const s = String(it?.shop || '').toLowerCase();
      if (s > maxShop) maxShop = s;
    }
    for (const it of incomingItems) {
      const s = String(it?.shop || '').toLowerCase();
      if (s && s < maxShop) return false;
    }
    return true;
  }

  // Relevance or unknown sort cannot guarantee tail-only placement without re-scoring
  return false;
}

export class StagingBuffer {
  constructor({ committedCount = 0 } = {}) {
    this.state = 'IDLE';
    this.stagedItems = [];
    this._stagedIds = new Set();
    this.committedCount = Math.max(0, Number(committedCount) || 0);
    this.mountTs = Date.now();
    this.lastInteractionTs = 0;
    this.minStagedPrice = null;
    this.sourceCounts = Object.create(null);
  }

  markInteraction() {
    this.lastInteractionTs = Date.now();
  }

  shouldAutoMerge({
    incomingItems = [],
    committedItems = [],
    sortBy = 'price_asc',
    scrollY = 0,
    zoomOpen = false,
    pageNum = 1,
    source = 'primary',
  } = {}) {
    const now = Date.now();
    const y = Number.isFinite(Number(scrollY)) ? Number(scrollY) : 0;
    if (y > 140) return false;
    if (now - this.lastInteractionTs <= 2500) return false;
    if (zoomOpen) return false;

    const committedList = Array.isArray(committedItems) ? committedItems : [];
    if (committedList.length === 0) return true;

    const pNum = Number(pageNum);
    if (now - this.mountTs <= 4000 && source === 'primary' && Number.isFinite(pNum) && pNum <= 2) {
      return true;
    }

    return isStrictTailAppend(incomingItems, committedList, sortBy);
  }

  stage(items, source = 'primary') {
    const srcKey = String(source || 'primary');
    let added = 0;

    for (const it of items || []) {
      if (!it || typeof it !== 'object') continue;
      if (it.id) {
        if (this._stagedIds.has(it.id)) continue;
        this._stagedIds.add(it.id);
      }
      this.stagedItems.push(it);
      this.sourceCounts[srcKey] = (this.sourceCounts[srcKey] || 0) + 1;
      const p = validPrice(it);
      if (p !== null) {
        this.minStagedPrice = this.minStagedPrice === null ? p : Math.min(this.minStagedPrice, p);
      }
      added++;
    }

    if (this.stagedItems.length > 0) {
      this.state = 'STAGED';
    }
    return added;
  }

  flush() {
    const out = this.stagedItems.slice();
    this.committedCount += out.length;
    this.clear();
    return out;
  }

  clear() {
    this.state = 'IDLE';
    this.stagedItems = [];
    this._stagedIds.clear();
    this.minStagedPrice = null;
    this.sourceCounts = Object.create(null);
  }

  getSummary(currentMinPrice = null) {
    const count = this.stagedItems.length;
    let cheaperBy = 0;
    const curMin = currentMinPrice != null ? Number(currentMinPrice) : null;
    if (
      curMin !== null &&
      Number.isFinite(curMin) &&
      this.minStagedPrice !== null &&
      this.minStagedPrice < curMin
    ) {
      cheaperBy = Math.round((curMin - this.minStagedPrice) * 100) / 100;
    }
    return {
      count,
      cheaperBy,
      sources: { ...this.sourceCounts },
    };
  }
}
