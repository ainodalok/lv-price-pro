// Live DOM & HTML parser + URL builder for salidzini.lv

import { extractSkus } from '../core/tokenizer.js';

const PAGE_SIZE = 38;

function absUrl(href, origin = 'https://www.salidzini.lv') {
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

/**
 * Extract leading numeric price from `<data>` without reading child text like `PVN 0%` or `i`.
 */
function parsePriceElement(dataEl) {
  if (!dataEl) return { price: null, badges: [] };
  const badges = [];
  let leadText = '';

  for (const node of dataEl.childNodes) {
    if (node.nodeType === 3) {
      leadText += node.textContent;
    } else if (node.nodeType === 1) {
      const txt = (node.textContent || '').trim();
      const title = node.getAttribute('title') || '';
      if (/PVN\s*0%/i.test(txt)) {
        badges.push({ label: 'PVN 0%', title: 'Cena bez PVN / PVN 0%', tone: 'warn' });
      }
      if (/lojalit/i.test(title) || node.querySelector?.('img[alt*="loyalty"]')) {
        badges.push({ label: 'Lojalitātes', title: title || 'Lojalitātes pircēju cena', tone: 'info' });
      }
      if (node.tagName === 'IMG' && /flags\//i.test(node.getAttribute('src') || '')) {
        const flag = (node.getAttribute('alt') || '').toUpperCase();
        if (flag) badges.push({ label: flag, title: title || flag, tone: 'neutral' });
      }
    }
  }

  const price = parseEuroNumber(leadText || dataEl.textContent);
  return { price, badges };
}

function parseDelivery(deliveryEl) {
  if (!deliveryEl) {
    return {
      deliveryCost: null,
      deliveryDays: null,
      pickupDays: null,
      stockText: '',
      inStock: false,
      deliverySpeed: null,
      deliverySummary: '',
    };
  }

  let deliverySpeed = null;
  if (deliveryEl.querySelector('.delivery-fast')) deliverySpeed = 'fast';
  else if (deliveryEl.querySelector('.delivery-medium')) deliverySpeed = 'medium';

  let deliveryCost = null;
  let deliveryDays = null;
  let pickupDays = null;
  let stockText = '';
  let inStock = false;
  const parts = [];

  const truck = deliveryEl.querySelector('.fa-truck');
  if (truck) {
    const title = truck.getAttribute('title') || '';
    const daysMatch = title.match(/(\d+)\s*darb/i);
    if (daysMatch) deliveryDays = Number(daysMatch[1]);
    const costMatch = title.match(/(\d+(?:[.,]\d{1,2})?)\s*€/);
    if (costMatch) deliveryCost = Number(costMatch[1].replace(',', '.'));
    else if (/bezmaksas|0\s*€/i.test(title)) deliveryCost = 0;

    // Build compact label
    const lbl = [];
    if (deliveryDays != null) lbl.push(`${deliveryDays}d`);
    if (deliveryCost != null) lbl.push(deliveryCost === 0 ? '0€' : `${deliveryCost.toFixed(2).replace(/\.00$/, '')}€`);
    if (lbl.length) parts.push(`🚚 ${lbl.join(' · ')}`);
    else if (title) parts.push(`🚚 ${title.replace(/^Piegāde:\s*/i, '')}`);
  }

  const shopIcon = deliveryEl.querySelector('.fa-shop');
  if (shopIcon) {
    const title = shopIcon.getAttribute('title') || '';
    const daysMatch = title.match(/(\d+)\s*darb/i);
    if (daysMatch) {
      pickupDays = Number(daysMatch[1]);
      parts.push(`🏪 ${pickupDays}d`);
    } else if (title) {
      parts.push(`🏪 ${title.replace(/^Saņemšana veikalā:\s*/i, '')}`);
    }
  }

  const boxIcon = deliveryEl.querySelector('.fa-box');
  if (boxIcon) {
    const title = boxIcon.getAttribute('title') || '';
    const cleanStock = title.replace(/^Noliktavā:\s*/i, '').trim();
    if (cleanStock) {
      stockText = cleanStock;
      inStock = !/^0$|^nav$/i.test(cleanStock);
      parts.push(`📦 ${cleanStock}`);
    } else {
      inStock = true;
      stockText = 'Ir';
      parts.push('📦 Ir');
    }
  }

  return {
    deliveryCost,
    deliveryDays,
    pickupDays,
    stockText,
    inStock,
    deliverySpeed,
    deliverySummary: parts.join('  '),
  };
}

function parseRating(shopEl) {
  if (!shopEl) return { rating: null, reviews: '' };
  const ratingEl = shopEl.querySelector('span[class*="rating-"]');
  if (!ratingEl) return { rating: null, reviews: '' };
  const cls = ratingEl.className || '';
  const m = cls.match(/rating-(\d+)/);
  let rating = null;
  if (m) {
    const code = m[1];
    // rating-0 -> 0, rating-05 -> 0.5, rating-4 -> 4, rating-45 -> 4.5, rating-5 -> 5
    if (code.length === 2) rating = Number(code) / 10;
    else rating = Number(code);
  }
  const reviews = (ratingEl.textContent || '').trim();
  return { rating, reviews };
}

function extractShopLogo(shopEl, origin) {
  if (!shopEl) return '';
  const style = shopEl.getAttribute('style') || '';
  const m = style.match(/--shop-logo\s*:\s*url\(['"]?([^'")]+)['"]?\)/i);
  if (!m) return '';
  return absUrl(m[1], origin);
}

function extractHighResImage(imgEl, origin) {
  if (!imgEl) return { image: '', fullImage: '' };
  const rawSrc = imgEl.getAttribute('src') || '';
  if (!rawSrc || rawSrc.includes('noimage_')) {
    return { image: '', fullImage: '' };
  }
  const image = absUrl(rawSrc, origin);
  let fullImage = image;
  // Sponsored images often embed original full-res URL in ?d=...
  if (image.includes('/item_image.jpg?')) {
    try {
      const u = new URL(image);
      const d = u.searchParams.get('d');
      if (d && /^https?:\/\//i.test(d)) fullImage = d;
    } catch {
      // ignore
    }
  }
  return { image, fullImage };
}

export const salidziniAdapter = {
  id: 'salidzini',
  name: 'Salidzini.lv',
  shortBadge: 'S',
  pageSize: PAGE_SIZE,

  matchesHost(hostname) {
    return /(^|\.)salidzini\.lv$/i.test(hostname);
  },

  detectPageType(doc, urlObj) {
    const path = urlObj.pathname || '/';
    const hasSiteDom = Boolean(
      doc.querySelector('form#search_form, input#q, main > article, main > .search-stats')
    );
    if (!hasSiteDom) return 'other';

    if (path === '/' || path === '') {
      // Homepage has #search_form and no main > article
      if (!doc.querySelector('main > article')) return 'home';
    }
    // Non-search informational / shop pages
    if (/^\/(veikals|veikali|kontakti|par-mums|noteikumi|privatums|reklama|jaunumi|palidziba)\b/i.test(path)) {
      return 'other';
    }
    if (doc.querySelector('main > article') || doc.querySelector('main > .search-stats') || doc.querySelector('form#search_form input#q')) {
      if (path === '/' && !urlObj.searchParams.get('q')) return 'home';
      return 'results';
    }
    return 'other';
  },

  getCurrentQuery(doc, urlObj) {
    const input = doc.querySelector('input#q');
    if (input && input.value && input.value.trim()) return input.value.trim();
    const qParam = urlObj.searchParams.get('q');
    if (qParam) return qParam.trim();
    const path = (urlObj.pathname || '/').replace(/^\/+|\/+$/g, '');
    if (path && path !== 'cena') {
      return decodeURIComponent(path).replace(/-/g, ' ').trim();
    }
    return '';
  },

  getCurrentPageNumber(doc, urlObj) {
    const offset = Number(urlObj.searchParams.get('offset') || '0');
    if (Number.isFinite(offset) && offset > 0) {
      return Math.floor(offset / PAGE_SIZE) + 1;
    }
    return 1;
  },

  getServerMinPrice(urlObj) {
    const cn = Number(urlObj.searchParams.get('cn') || '');
    return Number.isFinite(cn) && cn > 0 ? cn : null;
  },

  buildSearchUrl(query, hashPayload = '', serverMinPrice = null) {
    let url = `/cena?q=${encodeURIComponent(query)}`;
    if (serverMinPrice != null && serverMinPrice > 0) {
      url += `&cn=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  buildServerMinPriceUrl(minPrice, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    u.searchParams.delete('offset');
    if (minPrice != null && minPrice > 0) {
      u.searchParams.set('cn', String(Math.floor(minPrice)));
    } else {
      u.searchParams.delete('cn');
    }
    return u.toString();
  },

  buildPageUrl(pageNumber, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    if (pageNumber <= 1) {
      u.searchParams.delete('offset');
    } else {
      u.searchParams.set('offset', String((pageNumber - 1) * PAGE_SIZE));
    }
    return u.toString();
  },

  buildVariantSearchUrl(variantQuery, origin = 'https://www.salidzini.lv') {
    return `${origin}/cena?q=${encodeURIComponent(variantQuery)}`;
  },

  buildCrossSiteUrl(query, hashPayload = '', serverMinPrice = null) {
    let url = `https://www.kurpirkt.lv/cena.php?q=${encodeURIComponent(query)}`;
    if (serverMinPrice != null && serverMinPrice > 0) {
      url += `&p1=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  parseDocument(doc, sourceUrl = window.location.href) {
    const origin = new URL(sourceUrl).origin;
    const articles = doc.querySelectorAll('main > article');
    const items = [];

    articles.forEach((article, idx) => {
      const shopLink = article.querySelector('a.shop');
      const productLink = article.querySelector('a.product');
      if (!productLink) return;

      const href = productLink.getAttribute('href') || '';
      const titleEl = productLink.querySelector('h2');
      const title = (titleEl?.textContent || '').replace(/\s+/g, ' ').trim();
      if (!title) return;

      // Sponsored check: green "Reklama" badge div, /re... redirect, or item_image.jpg
      let isSponsored = /^\/re[a-z0-9]/i.test(href);
      if (!isSponsored) {
        const directDivs = productLink.querySelectorAll(':scope > div');
        for (const d of directDivs) {
          if ((d.textContent || '').trim().toLowerCase() === 'reklama') {
            isSponsored = true;
            break;
          }
        }
      }

      const shopNameEl = shopLink?.querySelector('strong');
      const shop = (shopNameEl?.textContent || '').trim() || 'Nezināms';
      const shopUrl = absUrl(shopLink?.getAttribute('href') || '', origin);
      const shopLogo = extractShopLogo(shopLink, origin);
      const { rating, reviews } = parseRating(shopLink);

      // Category breadcrumb: direct `span` child of `a.product`
      let category = '';
      for (const child of productLink.children) {
        if (child.tagName === 'SPAN') {
          category = (child.textContent || '').replace(/\s+/g, ' ').trim();
          break;
        }
      }

      const dataEl = productLink.querySelector('data');
      const { price, badges } = parsePriceElement(dataEl);
      const imgEl = productLink.querySelector('img.main');
      const { image, fullImage } = extractHighResImage(imgEl, origin);
      const delivery = parseDelivery(productLink.querySelector('div.delivery'));

      const isRecommended = productLink.classList.contains('recommended');
      const hasUsedBadge = Array.from(titleEl?.querySelectorAll('b, span') || []).some((el) =>
        /^lietot/i.test((el.textContent || '').trim())
      );
      const isUsed = hasUsedBadge || /\blietot[as]\b|\bused\b|\brefurbished\b|\batjaunot[as]\b/i.test(title);
      if (isUsed && !badges.some((b) => b.label === 'Lietots')) {
        badges.push({ label: 'Lietots', title: 'Lietota prece (б/у)', tone: 'danger' });
      }

      // Extract itemid if present for stable unique ID
      const itemIdMatch = href.match(/[?&](?:itemid|id)=([^&]+)/i);
      const id = itemIdMatch ? `s_${itemIdMatch[1]}` : `s_${idx}_${shop}_${price}`;

      items.push({
        id,
        source: 'salidzini',
        title,
        url: absUrl(href, origin),
        shop,
        shopUrl,
        shopLogo,
        rating,
        reviews,
        price,
        badges,
        category,
        image,
        fullImage,
        isSponsored,
        isRecommended,
        isUsed,
        skus: extractSkus(title),
        ...delivery,
      });
    });

    // Total counts & pagination info
    let totalItems = items.length;
    let totalPages = 1;
    let totalShops = null;

    const statsEl = doc.querySelector('main > .search-stats');
    if (statsEl) {
      const text = statsEl.textContent || '';
      const precesMatch = text.match(/(\d[\d\s]*)\s*prece/i);
      if (precesMatch) totalItems = Number(precesMatch[1].replace(/\s+/g, '')) || totalItems;
      const shopsMatch = text.match(/(\d[\d\s]*)\s*veikal/i);
      if (shopsMatch) totalShops = Number(shopsMatch[1].replace(/\s+/g, '')) || null;
    }

    const pagingEl = doc.querySelector('main > div.paging');
    if (pagingEl) {
      const pagingText = pagingEl.textContent || '';
      const pagesMatch = pagingText.match(/\((\d+)\s*lapa/i);
      if (pagesMatch) {
        totalPages = Math.max(1, Number(pagesMatch[1]));
      } else {
        // Fallback: inspect max offset link
        let maxOffset = 0;
        pagingEl.querySelectorAll('a.page[href*="offset="]').forEach((a) => {
          const m = (a.getAttribute('href') || '').match(/offset=(\d+)/);
          if (m) maxOffset = Math.max(maxOffset, Number(m[1]));
        });
        if (maxOffset > 0) totalPages = Math.floor(maxOffset / PAGE_SIZE) + 1;
      }
      const noMatch = pagingText.match(/no\s+(\d[\d\s]*)/i);
      if (noMatch) {
        totalItems = Number(noMatch[1].replace(/\s+/g, '')) || totalItems;
      }
    }

    // Related searches
    const relatedSearches = [];
    doc.querySelectorAll('main > div.related-search > a').forEach((a) => {
      const label = (a.textContent || '').trim();
      const href = absUrl(a.getAttribute('href') || '', origin);
      if (label && href) relatedSearches.push({ label, href });
    });

    // Native toggle links (e.g., show accessories acc=1, show used su=1)
    const nativeToggles = [];
    if (statsEl) {
      statsEl.querySelectorAll('a[href*="acc="], a[href*="su="]').forEach((a) => {
        const label = (a.textContent || '').trim();
        const href = absUrl(a.getAttribute('href') || '', origin);
        if (label && href) nativeToggles.push({ label, href });
      });
    }

    return {
      items,
      totalItems,
      totalPages,
      totalShops,
      relatedSearches: relatedSearches.slice(0, 12),
      nativeToggles,
    };
  },
};
