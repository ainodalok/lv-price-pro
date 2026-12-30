// Hardened live DOM & HTML parser + URL builder for kurpirkt.lv

import { extractSkus } from '../core/tokenizer.js';
import { parseEuroNumber } from './salidzini.js';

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

function extractShippingCost(text) {
  if (!text) return null;
  const s = String(text).replace(/\u00a0/g, ' ');
  if (/bezmaksas/i.test(s)) {
    if (/bezmaksas(?:\s+pieg[aā]de)?\s+(?:no|virs|pas[uū]t[iī]jumiem\s+virs)\s+\d/i.test(s)) {
      return null;
    }
    return 0;
  }
  const m = s.match(/(\d+(?:[.,]\d{1,2})?)\s*(?:€|eur\b)/i) || s.match(/€\s*(\d+(?:[.,]\d{1,2})?)/);
  if (!m) return null;
  const val = Number(m[1].replace(',', '.'));
  return Number.isFinite(val) && val >= 0 ? val : null;
}

const USED_TITLE_RE =
  /(?:^|[^a-zа-яāčēģīķļņšūž0-9])(?:lietot[aāisu]|atjaunot[aāisu]|used|refurbished|renewed|b\/u|б\/у)(?=$|[^a-zа-яāčēģīķļņšūž0-9])/i;

export const kurpirktAdapter = {
  id: 'kurpirkt',
  name: 'KurPirkt.lv',
  supportsRatings: false,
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

    if ((path === '/' || path === '' || path === '/index.php') && !urlObj.searchParams.get('q')) {
      return 'home';
    }
    if (/^\/cena\.php/i.test(path) || doc.querySelector('.main_container .precebloks')) {
      return 'results';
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
    const p1 = Number(urlObj.searchParams.get('p1') || '');
    return Number.isFinite(p1) && p1 > 0 ? p1 : null;
  },

  buildSearchUrl(query, hashPayload = '', serverMinPrice = null) {
    let url = `/cena.php?q=${encodeURIComponent(query)}`;
    if (serverMinPrice != null && serverMinPrice >= 1) {
      url += `&p1=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  buildServerMinPriceUrl(minPrice, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    u.searchParams.delete('page');
    if (minPrice != null && minPrice >= 1) {
      u.searchParams.set('p1', String(Math.floor(minPrice)));
    } else {
      u.searchParams.delete('p1');
    }
    return u.toString();
  },

  buildPageUrl(pageNumber, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    if (pageNumber <= 1) {
      u.searchParams.delete('page');
    } else {
      u.searchParams.set('page', String(pageNumber));
    }
    return u.toString();
  },

  buildVariantSearchUrl(variantQuery, origin = 'https://www.kurpirkt.lv', serverMinPrice = null) {
    let url = `${origin}/cena.php?q=${encodeURIComponent(variantQuery)}`;
    if (serverMinPrice != null && serverMinPrice >= 1) {
      url += `&p1=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return url;
  },

  buildCrossSiteUrl(query, hashPayload = '', serverMinPrice = null) {
    let url = `https://www.salidzini.lv/cena?q=${encodeURIComponent(query)}`;
    if (serverMinPrice != null && serverMinPrice >= 1) {
      url += `&cn=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  parseDocument(doc, sourceUrl = window.location.href) {
    const urlObj = new URL(sourceUrl);
    const origin = urlObj.origin;
    const currentPageNum = this.getCurrentPageNumber(doc, urlObj);
    const blocks = doc.querySelectorAll('.precebloks');
    const items = [];

    blocks.forEach((block) => {
      const card = block.querySelector('.oneproduct') || block;
      const productLink = card.querySelector(':scope > a[href]') || card.querySelector('a[href*="/out.php"]');
      if (!productLink) return;

      const href = productLink.getAttribute('href') || '';
      const h2 = productLink.querySelector('.title h2') || productLink.querySelector('h2');
      if (!h2) return;

      const hasRedUsed = Array.from(h2.querySelectorAll('span')).some((sp) =>
        /lietot/i.test(sp.textContent || '')
      );
      const title = (h2.textContent || '').replace(/\s+/g, ' ').trim();
      if (!title) return;

      const isUsed = hasRedUsed || USED_TITLE_RE.test(title);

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
      const price = parseEuroNumber(priceSpan?.textContent?.trim() || priceContainer?.textContent);

      const imgEl = productLink.querySelector('.image img.resimg, img.resimg');
      const rawImg = imgEl?.getAttribute('src') || '';
      const image = rawImg && !rawImg.includes('no_image') ? absUrl(rawImg, origin, true) : '';

      const stockEl = shopWrap?.querySelector('.stock');
      let stockText = '';
      let inStock = false;
      if (stockEl) {
        const rawStock = (stockEl.textContent || '').replace(/^Noliktavā:\s*/i, '').replace(/\s+/g, ' ').trim();
        if (rawStock) {
          stockText = rawStock;
          inStock = !/^(?:0(?=$|[^0-9])|nav(?=$|[^a-zа-я])|p[eē]c\s+pas[uū]t|out\s+of\s+stock)/i.test(rawStock);
        }
      }

      const delivEl = shopWrap?.querySelector('.delivery');
      let deliveryCost = null;
      const summaryParts = [];
      if (delivEl) {
        const delivText = (delivEl.textContent || '').replace(/\s+/g, ' ').trim();
        deliveryCost = extractShippingCost(delivText);
        if (deliveryCost != null) {
          summaryParts.push(
            deliveryCost === 0
              ? '🚚 0€'
              : `🚚 no ${deliveryCost.toFixed(2).replace(/\.00$/, '')}€`
          );
        }
      }
      if (stockText) {
        summaryParts.push(`📦 ${stockText}`);
      }
      const deliverySummary = summaryParts.join('  ');

      const badges = [];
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
        rating: null,
        reviews: '',
        price,
        badges,
        category,
        image,
        fullImage: image,
        isSponsored,
        isRecommended: false,
        isUsed,
        skus: extractSkus(title),
        deliveryCost,
        stockText,
        inStock,
        deliverySpeed: null,
        deliverySummary,
      });
    });

    let totalItems = items.length;
    let totalPages = currentPageNum;
    let siteLowPrice = null;
    let siteHighPrice = null;

    const headCount = doc.querySelector('#head_resultcount');
    if (headCount) {
      const offerCount = headCount.querySelector('[itemprop="offerCount"]')?.textContent;
      if (offerCount) totalItems = Number(offerCount.replace(/\s+/g, '')) || totalItems;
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
      if (kopaMatch && totalItems === items.length) {
        totalItems = Number(kopaMatch[1].replace(/\s+/g, '')) || totalItems;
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
      if (href) nativeToggles.push({ label: 'Parādīt aksesuārus (KurPirkt)', href });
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
