// Live DOM & HTML parser + URL builder for kurpirkt.lv

import { extractSkus } from '../core/tokenizer.js';

const PAGE_SIZE = 38;

function absUrl(href, origin = 'https://www.kurpirkt.lv') {
  if (!href) return '';
  if (/^(?:https?:|data:)/i.test(href)) return href;
  if (href.startsWith('//')) return `https:${href}`;
  if (href.startsWith('/')) return `${origin}${href}`;
  return `${origin}/${href}`;
}

function parseEuroNumber(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/\u00a0/g, ' ').replace(/\s+/g, '');
  const m = cleaned.match(/(\d+(?:[.,]\d{1,2})?)/);
  if (!m) return null;
  const val = Number(m[1].replace(',', '.'));
  return Number.isFinite(val) ? val : null;
}

export const kurpirktAdapter = {
  id: 'kurpirkt',
  name: 'KurPirkt.lv',
  shortBadge: 'K',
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
    if (serverMinPrice != null && serverMinPrice > 0) {
      url += `&p1=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  buildServerMinPriceUrl(minPrice, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    u.searchParams.delete('page');
    if (minPrice != null && minPrice > 0) {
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

  buildVariantSearchUrl(variantQuery, origin = 'https://www.kurpirkt.lv') {
    return `${origin}/cena.php?q=${encodeURIComponent(variantQuery)}`;
  },

  buildCrossSiteUrl(query, hashPayload = '', serverMinPrice = null) {
    let url = `https://www.salidzini.lv/cena?q=${encodeURIComponent(query)}`;
    if (serverMinPrice != null && serverMinPrice > 0) {
      url += `&cn=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  parseDocument(doc, sourceUrl = window.location.href) {
    const origin = new URL(sourceUrl).origin;
    const blocks = doc.querySelectorAll('.main_container .precebloks, .precebloks');
    const seenBlocks = new Set();
    const items = [];

    blocks.forEach((block, idx) => {
      if (seenBlocks.has(block)) return;
      seenBlocks.add(block);

      const card = block.querySelector('.oneproduct') || block;
      const productLink = card.querySelector(':scope > a[href]') || card.querySelector('a[href*="/out.php"]');
      if (!productLink) return;

      const href = productLink.getAttribute('href') || '';
      const h2 = productLink.querySelector('.title h2') || productLink.querySelector('h2');
      if (!h2) return;

      // Detect "Lietots" (used) red span inside h2 or text
      const hasRedUsed = Array.from(h2.querySelectorAll('span')).some((sp) =>
        /lietot/i.test(sp.textContent || '')
      );
      const title = (h2.textContent || '').replace(/\s+/g, ' ').trim();
      if (!title) return;

      const isUsed = hasRedUsed || /\blietot[as]\b|\bused\b|\brefurbished\b|\batjaunot[as]\b/i.test(title);

      // Promoted ("Ieskaties") detection
      const isSponsored =
        Boolean(block.querySelector('img[src*="ieskaties"]')) ||
        Boolean(card.querySelector('.campaignprice, .campaignname, .campaignimage')) ||
        (!block.hasAttribute('itemprop') && /[?&]cid=/.test(href));

      // Category breadcrumb
      const pathEl = productLink.querySelector('.path');
      const category = (pathEl?.textContent || '').replace(/\s+/g, ' ').trim();

      // Shop name & URL & logo
      const shopWrap = card.querySelector('.shop');
      const sellerSpan = shopWrap?.querySelector('span[itemprop="seller"]');
      const shopAnchor =
        shopWrap?.querySelector('.name a') ||
        shopWrap?.querySelector('.campaignname a');
      const shop = (sellerSpan?.textContent || shopAnchor?.textContent || '')
        .replace(/\s+/g, ' ')
        .trim() || 'Nezināms';
      const shopUrl = absUrl(shopAnchor?.getAttribute('href') || '', origin);
      const logoImg = shopWrap?.querySelector('img.veikals_logo');
      const shopLogo = logoImg ? absUrl(logoImg.getAttribute('src') || '', origin) : '';

      // Price
      const priceSpan = card.querySelector('.price [itemprop="price"]');
      const priceContainer = card.querySelector('.price, .campaignprice');
      const price = parseEuroNumber(priceSpan?.textContent || priceContainer?.textContent);

      // Image
      const imgEl = productLink.querySelector('.image img.resimg, img.resimg');
      const rawImg = imgEl?.getAttribute('src') || '';
      const image = rawImg && !rawImg.includes('no_image') ? absUrl(rawImg, origin) : '';

      // Stock
      const stockEl = shopWrap?.querySelector('.stock');
      let stockText = '';
      let inStock = false;
      if (stockEl) {
        const rawStock = (stockEl.textContent || '').replace(/^Noliktavā:\s*/i, '').replace(/\s+/g, ' ').trim();
        if (rawStock) {
          stockText = rawStock;
          inStock = !/^0$|^nav$/i.test(rawStock);
        }
      }

      // Delivery
      const delivEl = shopWrap?.querySelector('.delivery');
      let deliveryCost = null;
      let deliverySummary = '';
      const summaryParts = [];
      if (delivEl) {
        const delivText = (delivEl.textContent || '').replace(/\s+/g, ' ').trim();
        const costMatch = delivText.match(/(\d+(?:[.,]\d{1,2})?)\s*€/);
        if (costMatch) {
          deliveryCost = Number(costMatch[1].replace(',', '.'));
          summaryParts.push(`🚚 no ${deliveryCost.toFixed(2).replace(/\.00$/, '')}€`);
        } else if (/bezmaksas/i.test(delivText)) {
          deliveryCost = 0;
          summaryParts.push('🚚 0€');
        }
      }
      if (stockText) {
        summaryParts.push(`📦 ${stockText}`);
      }
      deliverySummary = summaryParts.join('  ');

      const badges = [];
      if (isUsed) {
        badges.push({ label: 'Lietots', title: 'Lietota prece (б/у)', tone: 'danger' });
      }

      const pidMatch = href.match(/[?&]pid=(\d+)/i);
      const id = pidMatch ? `k_${pidMatch[1]}` : `k_${idx}_${shop}_${price}`;

      items.push({
        id,
        source: 'kurpirkt',
        title,
        url: absUrl(href, origin),
        shop,
        shopUrl,
        shopLogo,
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
        deliveryDays: null,
        pickupDays: null,
        stockText,
        inStock,
        deliverySpeed: null,
        deliverySummary,
      });
    });

    // Totals, price range hints & pagination
    let totalItems = items.length;
    let totalPages = 1;
    let totalShops = null;
    let siteLowPrice = null;
    let siteHighPrice = null;

    const headCount = doc.querySelector('#head_resultcount');
    if (headCount) {
      const offerCount = headCount.querySelector('[itemprop="offerCount"]')?.textContent;
      if (offerCount) totalItems = Number(offerCount.replace(/\s+/g, '')) || totalItems;
      const shopsMatch = (headCount.textContent || '').match(/(\d[\d\s]*)\s*veikal/i);
      if (shopsMatch) totalShops = Number(shopsMatch[1].replace(/\s+/g, '')) || null;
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
        totalPages = Math.max(1, Number(pagesMatch[1]));
      } else {
        let maxPage = 1;
        pagingEl.querySelectorAll('a[href*="page="]').forEach((a) => {
          const m = (a.getAttribute('href') || '').match(/page=(\d+)/);
          if (m) maxPage = Math.max(maxPage, Number(m[1]));
        });
        totalPages = maxPage;
      }
      // Kurpirkt caps paginated count (e.g. kopā: 1000 -> 26 lapas)
      const kopaMatch = pagingText.match(/kopā:\s*(\d[\d\s]*)/i);
      if (kopaMatch && totalItems === items.length) {
        totalItems = Number(kopaMatch[1].replace(/\s+/g, '')) || totalItems;
      }
    }

    // Related searches
    const relatedSearches = [];
    doc.querySelectorAll('.othersearch a[href]').forEach((a) => {
      const label = (a.textContent || '').trim();
      const href = absUrl(a.getAttribute('href') || '', origin);
      if (label && href) relatedSearches.push({ label, href });
    });

    // Native toggles (e.g., show accessories #head_showacc)
    const nativeToggles = [];
    doc.querySelectorAll('#head_showacc a[href]').forEach((a) => {
      const href = absUrl(a.getAttribute('href') || '', origin);
      if (href) nativeToggles.push({ label: 'Parādīt aksesuārus (KurPirkt)', href });
    });

    return {
      items,
      totalItems,
      totalPages,
      totalShops,
      siteLowPrice,
      siteHighPrice,
      relatedSearches: relatedSearches.slice(0, 12),
      nativeToggles,
    };
  },
};
