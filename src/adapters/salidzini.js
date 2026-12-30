// Hardened live DOM & HTML parser + URL builder for salidzini.lv

import { extractSkus } from '../core/tokenizer.js';

const PAGE_SIZE = 38;

function absUrl(href, origin = 'https://www.salidzini.lv', allowDataImage = false) {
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

/**
 * Parse Euro prices accurately across European & international formats:
 * "349,99 €", "1 429,00 €", "1,429.00 €", "1.429,00 €", "3099.00 €*", "PVN 0% 349,99 €"
 */
export function parseEuroNumber(text) {
  if (!text) return null;
  const normalized = String(text).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  // Prefer a numeric price directly adjacent to € / EUR
  const euroMatch =
    normalized.match(/(\d[\d\s.,]*\d|\d)\s*(?:€|eur\b)/i) ||
    normalized.match(/(?:€|eur\b)\s*(\d[\d\s.,]*\d|\d)/i) ||
    normalized.match(/(\d[\d\s.,]*\d|\d)/);
  if (!euroMatch) return null;

  let numStr = euroMatch[1].replace(/\s+/g, '');
  // Thousands separators: "1,429.00" or "1.429,00" or "1,299" / "1.299"
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(numStr)) {
    numStr = numStr.replace(/,/g, '');
  } else if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(numStr)) {
    numStr = numStr.replace(/\./g, '').replace(',', '.');
  } else {
    numStr = numStr.replace(',', '.');
  }

  const val = Number(numStr);
  return Number.isFinite(val) && val >= 0 ? val : null;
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
        badges.push({ label: 'PVN 0%', title: 'PVN 0% (пометка Salidzini.lv)', tone: 'warn' });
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

  const price = parseEuroNumber(leadText.trim() || dataEl.textContent);
  return { price, badges };
}

function extractShippingCost(text) {
  if (!text) return null;
  const s = String(text).replace(/\u00a0/g, ' ');
  // "Bezmaksas piegāde no 50€" = free only ABOVE 50€, NOT a 50€ shipping fee!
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

function parseDelivery(deliveryEl) {
  if (!deliveryEl) {
    return {
      deliveryCost: null,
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
  let stockText = '';
  let inStock = false;
  const parts = [];

  const truck = deliveryEl.querySelector('.fa-truck');
  if (truck) {
    const title = truck.getAttribute('title') || '';
    const rawSource = title || (truck.nextSibling?.nodeType === 3 ? truck.nextSibling.textContent : '');
    const daysMatch = rawSource.match(/(\d+(?:\s*[-–]\s*\d+)?)\s*(?:darb|d\.d\.|d(?=$|[^a-zа-я]))/i);
    const daysLabel = daysMatch ? `${daysMatch[1].replace(/\s+/g, '')}d` : null;
    deliveryCost = extractShippingCost(rawSource);

    const lbl = [];
    if (daysLabel) lbl.push(daysLabel);
    if (deliveryCost != null) lbl.push(deliveryCost === 0 ? '0€' : `${deliveryCost.toFixed(2).replace(/\.00$/, '')}€`);
    if (lbl.length) parts.push(`🚚 ${lbl.join(' · ')}`);
    else if (title) parts.push(`🚚 ${title.replace(/^Piegāde:\s*/i, '')}`);
  }

  const shopIcon = deliveryEl.querySelector('.fa-shop');
  if (shopIcon) {
    const title = shopIcon.getAttribute('title') || '';
    const daysMatch = title.match(/(\d+(?:\s*[-–]\s*\d+)?)\s*(?:darb|d\.d\.|d(?=$|[^a-zа-я]))/i);
    if (daysMatch) {
      parts.push(`🏪 ${daysMatch[1].replace(/\s+/g, '')}d`);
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
      inStock = !/^(?:0(?=$|[^0-9])|nav(?=$|[^a-zа-я])|p[eē]c\s+pas[uū]t|out\s+of\s+stock)/i.test(cleanStock);
      parts.push(`📦 ${cleanStock}`);
    } else {
      inStock = true;
      stockText = 'Ir';
      parts.push('📦 Ir');
    }
  }

  return {
    deliveryCost,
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
    rating = code.length === 2 ? Number(code) / 10 : Number(code);
  }
  const reviews = (ratingEl.textContent || '').trim();
  return { rating, reviews };
}

function extractHighResImage(imgEl, origin) {
  if (!imgEl) return { image: '', fullImage: '' };
  const rawSrc = imgEl.getAttribute('src') || '';
  if (!rawSrc || rawSrc.includes('noimage_')) {
    return { image: '', fullImage: '' };
  }
  const image = absUrl(rawSrc, origin, true);
  let fullImage = image;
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

const USED_TITLE_RE =
  /(?:^|[^a-zа-яāčēģīķļņšūž0-9])(?:lietot[aāisu]|atjaunot[aāisu]|used|refurbished|renewed|b\/u|б\/у)(?=$|[^a-zа-яāčēģīķļņšūž0-9])/i;

export const salidziniAdapter = {
  id: 'salidzini',
  name: 'Salidzini.lv',
  supportsRatings: true,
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

    if ((path === '/' || path === '') && !urlObj.searchParams.get('q') && !doc.querySelector('main > article')) {
      return 'home';
    }
    if (/^\/(veikals|veikali|kontakti|par-mums|noteikumi|privatums|reklama|jaunumi|palidziba|katalogs|akcijas)\b/i.test(path)) {
      return 'other';
    }
    // Require actual search-results DOM or /cena path — never hijack arbitrary subpages just because header has #search_form!
    if (doc.querySelector('main > article') || doc.querySelector('main > .search-stats') || /^\/cena\b/i.test(path)) {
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
      try {
        return decodeURIComponent(path).replace(/-/g, ' ').trim();
      } catch {
        return path.replace(/-/g, ' ').trim();
      }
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
    if (serverMinPrice != null && serverMinPrice >= 1) {
      url += `&cn=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  buildServerMinPriceUrl(minPrice, baseUrlObj) {
    const u = new URL(baseUrlObj.href);
    u.hash = '';
    u.searchParams.delete('offset');
    if (minPrice != null && minPrice >= 1) {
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

  buildVariantSearchUrl(variantQuery, origin = 'https://www.salidzini.lv', serverMinPrice = null) {
    let url = `${origin}/cena?q=${encodeURIComponent(variantQuery)}`;
    if (serverMinPrice != null && serverMinPrice >= 1) {
      url += `&cn=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return url;
  },

  buildCrossSiteUrl(query, hashPayload = '', serverMinPrice = null) {
    let url = `https://www.kurpirkt.lv/cena.php?q=${encodeURIComponent(query)}`;
    if (serverMinPrice != null && serverMinPrice >= 1) {
      url += `&p1=${encodeURIComponent(Math.floor(serverMinPrice))}`;
    }
    return hashPayload ? `${url}#${hashPayload}` : url;
  },

  parseDocument(doc, sourceUrl = window.location.href) {
    const urlObj = new URL(sourceUrl);
    const origin = urlObj.origin;
    const currentPageNum = this.getCurrentPageNumber(doc, urlObj);
    const articles = doc.querySelectorAll('main > article');
    const items = [];

    articles.forEach((article) => {
      const shopLink = article.querySelector('a.shop');
      const productLink = article.querySelector('a.product');
      if (!productLink) return;

      const href = productLink.getAttribute('href') || '';
      const titleEl = productLink.querySelector('h2');
      const title = (titleEl?.textContent || '').replace(/\s+/g, ' ').trim();
      if (!title) return;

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
      const shopUrl = absUrl(shopLink?.getAttribute('href') || '', origin, false);
      const { rating, reviews } = parseRating(shopLink);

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
      const isUsed = hasUsedBadge || USED_TITLE_RE.test(title);
      if (isUsed && !badges.some((b) => b.label === 'Lietots')) {
        badges.push({ label: 'Lietots', title: 'Lietota prece (б/у)', tone: 'danger' });
      }

      // Unique stable ID: separate ad namespace + hashed fallback (no cross-page idx collision!)
      const itemIdMatch = href.match(/[?&](?:itemid|id)=([^&]+)/i);
      const id = itemIdMatch
        ? `${isSponsored ? 's_ad_' : 's_'}${itemIdMatch[1]}`
        : `s_${stableHash(`${shop}|${href}|${title}|${price}`)}`;

      items.push({
        id,
        source: 'salidzini',
        title,
        url: absUrl(href, origin, false),
        shop,
        shopUrl,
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

    let totalItems = items.length;
    let totalPages = currentPageNum;

    const statsEl = doc.querySelector('main > .search-stats');
    if (statsEl) {
      const text = statsEl.textContent || '';
      const precesMatch = text.match(/(\d+(?:\s+\d+)*)\s+prece/i);
      if (precesMatch) totalItems = Number(precesMatch[1].replace(/\s+/g, '')) || totalItems;
    }

    const pagingEl = doc.querySelector('main > div.paging');
    if (pagingEl) {
      const pagingText = pagingEl.textContent || '';
      const pagesMatch = pagingText.match(/\((\d+)\s*lapa/i);
      if (pagesMatch) {
        totalPages = Math.max(currentPageNum, Number(pagesMatch[1]));
      } else {
        let maxOffset = 0;
        pagingEl.querySelectorAll('a.page[href*="offset="]').forEach((a) => {
          const m = (a.getAttribute('href') || '').match(/offset=(\d+)/);
          if (m) maxOffset = Math.max(maxOffset, Number(m[1]));
        });
        if (maxOffset > 0) totalPages = Math.max(currentPageNum, Math.floor(maxOffset / PAGE_SIZE) + 1);
      }
      const noMatch = pagingText.match(/no\s+(\d+(?:\s+\d+)*)/i);
      if (noMatch) {
        totalItems = Number(noMatch[1].replace(/\s+/g, '')) || totalItems;
      }
    }

    const relatedSearches = [];
    doc.querySelectorAll('main > div.related-search > a').forEach((a) => {
      const label = (a.textContent || '').trim();
      const href = absUrl(a.getAttribute('href') || '', origin, false);
      if (label && href) relatedSearches.push({ label, href });
    });

    const nativeToggles = [];
    if (statsEl) {
      statsEl.querySelectorAll('a[href*="acc="], a[href*="su="]').forEach((a) => {
        const label = (a.textContent || '').trim();
        const href = absUrl(a.getAttribute('href') || '', origin, false);
        if (label && href) nativeToggles.push({ label, href });
      });
    }

    return {
      items,
      totalItems,
      totalPages,
      relatedSearches: relatedSearches.slice(0, 12),
      nativeToggles,
    };
  },
};
