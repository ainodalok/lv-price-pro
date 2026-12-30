// Hardened live DOM & HTML parser + URL builder for kurpirkt.lv

import { canonicalShop } from '../core/shopNormalizer.js';
import { extractSkus } from '../core/tokenizer.js';
import {
  OUT_OF_STOCK_RE,
  parseDaysRange,
  parseEuroNumber,
  parseShippingDetails,
  stripCfChallengeParams,
  USED_BADGE_RE,
  USED_TITLE_RE,
  validMinPrice,
} from './salidzini.js';

const PAGE_SIZE = 38;

function absUrl(href, origin = 'https://www.kurpirkt.lv', allowDataImage = false) {
  const s = String(href || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (allowDataImage && /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);/i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/') && !s.startsWith('/\\')) return `${origin}${s}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return '';
  return `${origin}/${s}`;
}

function stableHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

const EXCLUDED_KURPIRKT_ROUTES_RE =
  /^\/(?:veikals(?:\.php)?|veikali(?:\.php)?|info(?:\.php)?|kontakti(?:\.php)?|noteikumi(?:\.php)?|privatums(?:\.php)?|reklama(?:\.php)?|par-mums(?:\.php)?|palidziba(?:\.php)?|katalogs(?:\.php)?)(?:\/|$)/i;

export const kurpirktAdapter = {
  id: 'kurpirkt',
  name: 'KurPirkt.lv',
  supportsRatings: false,
  supportsPickup: false,
  pageSize: PAGE_SIZE,

  matchesHost(hostname) {
    return /(^|\.)kurpirkt\.lv$/i.test(hostname);
  },

  detectPageType(doc, urlObj) {
    const path = urlObj.pathname || '/';
    const hasSiteDom = Boolean(
      doc.querySelector('form#headsearchform, input#q, input.headsearchfield, .main_container')
    );
    if (!hasSiteDom) return 'other';

    // Explicitly exclude shop profile & static/info pages (never hijack /veikals.php?shop=...)
    if (EXCLUDED_KURPIRKT_ROUTES_RE.test(path)) {
      return 'other';
    }

    if ((path === '/' || path === '' || path === '/index.php') && !urlObj.searchParams.get('q')) {
      return 'home';
    }

    // Return 'results' ONLY on /cena.php when a query or product blocks exist
    if (/^\/cena\.php$/i.test(path)) {
      const hasQuery = Boolean(
        (urlObj.searchParams.get('q') || '').trim() ||
        (doc.querySelector('input#q, input.headsearchfield')?.value || '').trim()
      );
      if (hasQuery || doc.querySelector('.main_container .precebloks, .precebloks')) {
        return 'results';
      }
    }

    return 'other';
  },

  getCurrentQuery(doc, urlObj) {
    const qParam = urlObj.searchParams.get('q');
    if (qParam && qParam.trim()) return qParam.trim();
    const input = doc.querySelector('input#q, input.headsearchfield');
    if (input && input.value && input.value.trim()) return input.value.trim();
    return '';
  },

  getCurrentPageNumber(doc, urlObj) {
    const p = Number(urlObj.searchParams.get('page') || '1');
    return Number.isFinite(p) && p >= 1 ? Math.floor(p) : 1;
  },

  getServerMinPrice(urlObj) {
    const raw = (urlObj.searchParams.get('p1') || '').trim().replace(',', '.');
    if (!raw) return null;
    const p1 = Number(raw);
    return Number.isFinite(p1) && p1 > 0 ? p1 : null;
  },

  buildSearchUrl(query, hashPayload = '', serverMinPrice = null) {
    const cleanQuery = String(query ?? '').trim();
    if (!cleanQuery) return '/';
    let url = `/cena.php?q=${encodeURIComponent(cleanQuery)}`;
    const floor = validMinPrice(serverMinPrice);
    if (floor != null) {
      url += `&p1=${encodeURIComponent(floor)}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  buildServerMinPriceUrl(minPrice, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    u.searchParams.delete('page');
    stripCfChallengeParams(u);
    const floor = validMinPrice(minPrice);
    if (floor != null) {
      u.searchParams.set('p1', String(floor));
    } else {
      u.searchParams.delete('p1');
    }
    return u.toString();
  },

  buildPageUrl(pageNumber, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    stripCfChallengeParams(u);
    if (pageNumber <= 1) {
      u.searchParams.delete('page');
    } else {
      u.searchParams.set('page', String(pageNumber));
    }
    return u.toString();
  },

  buildVariantSearchUrl(variantQuery, origin = 'https://www.kurpirkt.lv', serverMinPrice = null) {
    const cleanQuery = String(variantQuery ?? '').trim();
    if (!cleanQuery) return `${origin}/`;
    let url = `${origin}/cena.php?q=${encodeURIComponent(cleanQuery)}`;
    const floor = validMinPrice(serverMinPrice);
    if (floor != null) {
      url += `&p1=${encodeURIComponent(floor)}`;
    }
    return url;
  },

  buildCrossSiteUrl(query, hashPayload = '', serverMinPrice = null) {
    const cleanQuery = String(query ?? '').trim();
    if (!cleanQuery) return 'https://www.salidzini.lv/';
    let url = `https://www.salidzini.lv/cena?q=${encodeURIComponent(cleanQuery)}`;
    const floor = validMinPrice(serverMinPrice);
    if (floor != null) {
      url += `&cn=${encodeURIComponent(floor)}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  parseDocument(doc, sourceUrl = window.location.href) {
    const urlObj = new URL(sourceUrl);
    const origin = urlObj.origin;
    const currentPageNum = this.getCurrentPageNumber(doc, urlObj);
    const queryWords = new Set(
      this.getCurrentQuery(doc, urlObj)
        .toLowerCase()
        .split(/[^a-zа-яёāčēģīķļņšūž0-9]+/i)
        .filter(Boolean)
    );
    const blocks = doc.querySelectorAll('.precebloks');
    const items = [];

    blocks.forEach((block) => {
      const card = block.querySelector('.oneproduct') || block;
      const productLink = card.querySelector(':scope > a[href]') || card.querySelector('a[href*="/out.php"]');
      if (!productLink) return;

      const href = productLink.getAttribute('href') || '';
      const h2 = productLink.querySelector('.title h2') || productLink.querySelector('h2');
      if (!h2) return;

      const hasUsedBadge = Array.from(h2.querySelectorAll('span, b')).some((el) => {
        const txt = (el.textContent || '').trim();
        if (!USED_BADGE_RE.test(txt)) return false;
        if (el.tagName === 'B' && queryWords.has(txt.toLowerCase())) return false;
        return true;
      });
      const title = (h2.textContent || '').replace(/\s+/g, ' ').trim();
      if (!title) return;

      const isUsed = hasUsedBadge || USED_TITLE_RE.test(title);

      const isSponsored =
        Boolean(block.querySelector('img[src*="ieskaties"]')) ||
        Boolean(card.querySelector('.campaignprice, .campaignname, .campaignimage')) ||
        (!block.hasAttribute('itemprop') && /[?&]cid=/.test(href));

      const pathEl = productLink.querySelector('.path');
      const category = (pathEl?.textContent || '').replace(/\s+/g, ' ').trim();

      const shopWrap = card.querySelector('.shop');
      const sellerSpan = shopWrap?.querySelector('span[itemprop="seller"]');
      const shopAnchor =
        shopWrap?.querySelector('.name a') ||
        shopWrap?.querySelector('.campaignname a');
      const shop = (sellerSpan?.textContent || shopAnchor?.textContent || '')
        .replace(/\s+/g, ' ')
        .trim() || 'Nezināms';
      const shopUrl = absUrl(shopAnchor?.getAttribute('href') || '', origin, false);

      const priceSpan = card.querySelector('.price [itemprop="price"]');
      const priceContainer = card.querySelector('.price, .campaignprice');
      const priceText = priceContainer?.textContent || '';
      const price = parseEuroNumber(priceSpan?.textContent?.trim() || priceText);
      const isVatZero = /PVN\s*0%/i.test(priceText);

      const imgEl = productLink.querySelector('.image img.resimg, img.resimg, .image img');
      const imgCandidates = [
        imgEl?.getAttribute('data-src'),
        imgEl?.getAttribute('data-original'),
        imgEl?.getAttribute('src'),
      ]
        .map((v) => String(v || '').trim())
        .filter((v) => v && !/no[_-]?image/i.test(v) && !/^data:image\/gif;base64,R0lGOD/i.test(v));
      const image = imgCandidates.length ? absUrl(imgCandidates[0], origin, true) : '';

      const stockEl = shopWrap?.querySelector('.stock');
      let stockText = '';
      let inStock = false;
      if (stockEl) {
        const rawStock = (stockEl.textContent || '')
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/^Noliktavā:\s*/i, '')
          .trim();
        if (rawStock) {
          stockText = rawStock;
          inStock = !OUT_OF_STOCK_RE.test(rawStock);
        }
      }

      const delivEl = shopWrap?.querySelector('.delivery');
      let deliveryCost = null;
      let freeShippingThreshold = null;
      let deliveryDaysMin = null;
      let deliveryDaysMax = null;
      const summaryParts = [];
      if (delivEl) {
        const delivText = (delivEl.textContent || '').replace(/\s+/g, ' ').trim();
        const ship = parseShippingDetails(delivText);
        deliveryCost = ship.deliveryCost;
        freeShippingThreshold = ship.freeShippingThreshold;
        const days = parseDaysRange(delivText);
        deliveryDaysMin = days.min;
        deliveryDaysMax = days.max;
        if (deliveryCost != null) {
          summaryParts.push(
            deliveryCost === 0
              ? '🚚 0€'
              : `🚚 no ${deliveryCost.toFixed(2).replace(/\.00$/, '')}€`
          );
        } else if (delivText) {
          summaryParts.push(`🚚 ${delivText.replace(/^Piegāde:\s*/i, '').trim() || delivText}`);
        }
      }
      if (stockText) {
        summaryParts.push(`📦 ${stockText}`);
      }
      const deliverySummary = summaryParts.join('  ');

      const badges = [];
      if (isVatZero) {
        badges.push({
          label: 'PVN 0%',
          title: 'PVN 0% — проверьте, включён ли 21% НДС для физлица',
          tone: 'warn',
        });
      }
      if (isUsed) {
        badges.push({ label: 'Lietots', title: 'Lietota prece (б/у)', tone: 'danger' });
      }

      const pidMatch = href.match(/[?&]pid=(\d+)/i);
      const id = pidMatch
        ? `${isSponsored ? 'k_ad_' : 'k_'}${pidMatch[1]}`
        : `k_${stableHash(`${shop}|${href}|${title}|${price}`)}`;

      items.push({
        id,
        source: 'kurpirkt',
        title,
        url: absUrl(href, origin, false),
        shop,
        shopUrl,
        canonicalShop: canonicalShop(shop, shopUrl),
        rating: null,
        reviews: '',
        price,
        serviceFee: null,
        isVatZero,
        nativeUnitPrice: null,
        badges,
        category,
        image,
        fullImage: image,
        isSponsored,
        isRecommended: false,
        isUsed,
        skus: extractSkus(title),
        deliveryCost,
        freeShippingThreshold,
        deliveryDaysMin,
        deliveryDaysMax,
        pickupAvailable: false,
        pickupFee: null,
        pickupDaysMin: null,
        pickupDaysMax: null,
        stockText,
        inStock,
        deliverySpeed: null,
        deliverySummary,
      });
    });

    let totalItems = items.length;
    let hasExplicitTotal = false;
    let totalPages = currentPageNum;
    let siteLowPrice = null;
    let siteHighPrice = null;

    const headCount = doc.querySelector('#head_resultcount');
    if (headCount) {
      const offerCount = headCount.querySelector('[itemprop="offerCount"]')?.textContent;
      if (offerCount != null && offerCount.trim() !== '') {
        const parsedTotal = Number(offerCount.replace(/\s+/g, ''));
        if (Number.isFinite(parsedTotal) && parsedTotal >= 0) {
          totalItems = parsedTotal;
          hasExplicitTotal = true;
        }
      }
      const lowEl = headCount.querySelector('[itemprop="lowPrice"]');
      const highEl = headCount.querySelector('[itemprop="highPrice"]');
      if (lowEl) siteLowPrice = parseEuroNumber(lowEl.textContent);
      if (highEl) siteHighPrice = parseEuroNumber(highEl.textContent);
    }

    const pagingEl = doc.querySelector('.paging');
    if (pagingEl) {
      const pagingText = pagingEl.textContent || '';
      const pagesMatch = pagingText.match(/\((\d+)\s*lapa/i);
      if (pagesMatch) {
        totalPages = Math.max(currentPageNum, Number(pagesMatch[1]));
      } else {
        let maxPage = currentPageNum;
        pagingEl.querySelectorAll('a[href*="page="]').forEach((a) => {
          const m = (a.getAttribute('href') || '').match(/page=(\d+)/);
          if (m) maxPage = Math.max(maxPage, Number(m[1]));
        });
        totalPages = maxPage;
      }
      const kopaMatch = pagingText.match(/kopā:\s*(\d+(?:\s+\d+)*)/i);
      if (kopaMatch && !hasExplicitTotal) {
        const parsedTotal = Number(kopaMatch[1].replace(/\s+/g, ''));
        if (Number.isFinite(parsedTotal) && parsedTotal >= 0) {
          totalItems = parsedTotal;
          hasExplicitTotal = true;
        }
      }
    }

    const relatedSearches = [];
    doc.querySelectorAll('.othersearch a[href]').forEach((a) => {
      const label = (a.textContent || '').trim();
      const href = absUrl(a.getAttribute('href') || '', origin, false);
      if (label && href) relatedSearches.push({ label, href });
    });

    const nativeToggles = [];
    doc.querySelectorAll('#head_showacc a[href]').forEach((a) => {
      const href = absUrl(a.getAttribute('href') || '', origin, false);
      const label = (a.textContent || '').replace(/\s+/g, ' ').trim() || 'Parādīt aksesuārus (KurPirkt)';
      if (href) nativeToggles.push({ label, href });
    });

    return {
      items,
      totalItems,
      totalPages,
      siteLowPrice,
      siteHighPrice,
      relatedSearches: relatedSearches.slice(0, 12),
      nativeToggles,
    };
  },
};
