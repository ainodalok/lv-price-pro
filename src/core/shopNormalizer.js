// Canonical LV / Baltic shop name & URL normalizer
// Zero external dependencies, zero ES2018 lookbehinds (Safari iOS 15+ safe).

import { stripDiacritics } from './tokenizer.js';

export const SHOP_ALIASES = {
  // Major LV / Baltic electronics & department retailers
  'ksenukai': 'ksenukai.lv',
  'ksenukai.lv': 'ksenukai.lv',
  'k-senukai': 'ksenukai.lv',
  'k-senukai.lv': 'ksenukai.lv',
  'k senukai': 'ksenukai.lv',
  'senukai': 'ksenukai.lv',
  'senukai.lv': 'ksenukai.lv',
  'rde': 'rdveikals.lv',
  'rde.lv': 'rdveikals.lv',
  'rdveikals': 'rdveikals.lv',
  'rdveikals.lv': 'rdveikals.lv',
  'rd electronics': 'rdveikals.lv',
  'rdelectronics': 'rdveikals.lv',
  'rdelectronics.lv': 'rdveikals.lv',
  'baltic data': 'balticdata.lv',
  'baltic-data': 'balticdata.lv',
  'balticdata': 'balticdata.lv',
  'balticdata.lv': 'balticdata.lv',
  'tet': 'tet.lv',
  'tet.lv': 'tet.lv',
  'lattelecom': 'tet.lv',
  'lattelecom.lv': 'tet.lv',
  '1a': '1a.lv',
  '1a.lv': '1a.lv',
  '220': '220.lv',
  '220.lv': '220.lv',
  'pigu': '220.lv',
  'pigu.lv': '220.lv',
  'pigu.lt': '220.lv',
  'dateks': 'dateks.lv',
  'dateks.lv': 'dateks.lv',
  'm79': 'm79.lv',
  'm79.lv': 'm79.lv',
  'aio': 'aio.lv',
  'aio.lv': 'aio.lv',
  'euronics': 'euronics.lv',
  'euronics.lv': 'euronics.lv',
  'capital': 'capital.lv',
  'capital.lv': 'capital.lv',
  'elkor': 'elkor.lv',
  'elkor.lv': 'elkor.lv',
  'elkor plaza': 'elkor.lv',
  'elkorplaza': 'elkor.lv',
  'oreol': 'oreol.eu',
  'oreol.eu': 'oreol.eu',
  'oreol.lv': 'oreol.eu',
  'pta': 'pta.lv',
  'pta.lv': 'pta.lv',
  'ff': 'ff.lv',
  'ff.lv': 'ff.lv',
  'bm': 'bm.lv',
  'bm.lv': 'bm.lv',
  'bm market': 'bm.lv',
  'bmmarket': 'bm.lv',
  '2u': '2u.lv',
  '2u.lv': '2u.lv',
  'tehnoland': 'tehnoland.lv',
  'tehnoland.lv': 'tehnoland.lv',
  'neoshop': 'neoshop.lv',
  'neoshop.lv': 'neoshop.lv',
  'electrobase': 'electrobase.lv',
  'electrobase.lv': 'electrobase.lv',
  'bigbox': 'bigbox.lv',
  'bigbox.lv': 'bigbox.lv',
  'xnet': 'xnet.lv',
  'xnet.lv': 'xnet.lv',
  'cenuklubs': 'cenuklubs.lv',
  'cenuklubs.lv': 'cenuklubs.lv',
  'depo': 'depo.lv',
  'depo.lv': 'depo.lv',
  'online.depo.lv': 'depo.lv',
  'depo online': 'depo.lv',
  'kurshi': 'kurshi.lv',
  'kurshi.lv': 'kurshi.lv',
  'kursi': 'kurshi.lv',
  'kursi.lv': 'kurshi.lv',
  'buvserviss': 'buvserviss.lv',
  'buvserviss.lv': 'buvserviss.lv',
  'prof': 'prof.lv',
  'prof.lv': 'prof.lv',
  'inserv': 'inserv.lv',
  'inserv.lv': 'inserv.lv',
  'insrv': 'inserv.lv',
  'lmt': 'lmt.lv',
  'lmt.lv': 'lmt.lv',
  'lmt veikals': 'lmt.lv',
  'bite': 'bite.lv',
  'bite.lv': 'bite.lv',
  'tele2': 'tele2.lv',
  'tele2.lv': 'tele2.lv',
  'ideal': 'ideal.lv',
  'ideal.lv': 'ideal.lv',
  'c&c': 'ideal.lv',
  'verners': 'verners24.lv',
  'verners24': 'verners24.lv',
  'verners24.lv': 'verners24.lv',
  'semicom': 'semicom.lv',
  'semicom.lv': 'semicom.lv',
  'discover': 'discover.lv',
  'discover.lv': 'discover.lv',
  'intop': 'intop.lv',
  'intop.lv': 'intop.lv',
  'ekoshop': 'ekoshop.lv',
  'ekoshop.lv': 'ekoshop.lv',
  'euroshop': 'euroshop.lv',
  'euroshop.lv': 'euroshop.lv',
  'e-euroshop': 'euroshop.lv',
  'e-euroshop.lv': 'euroshop.lv',
  'datorpasaule': 'datorpasaule.lv',
  'datorpasaule.lv': 'datorpasaule.lv',
  'laptopshop': 'laptopshop.lv',
  'laptopshop.lv': 'laptopshop.lv',
  'masterfoto': 'masterfoto.lv',
  'masterfoto.lv': 'masterfoto.lv',
  'lemona': 'lemona.lv',
  'lemona.lv': 'lemona.lv',
  'lemons': 'lemona.lv',
  'banknote': 'banknote.lv',
  'banknote.lv': 'banknote.lv',
  'veikals.banknote.lv': 'banknote.lv',
  'swappie': 'swappie.com',
  'swappie.com': 'swappie.com',
  'joom': 'joom.com',
  'joom.com': 'joom.com',
  'anete': 'anete.lv',
  'anete.lv': 'anete.lv',
  'fruugo': 'fruugo.lv',
  'fruugo.lv': 'fruugo.lv',
  'fruugo.com': 'fruugo.com',
  'aliexpress': 'aliexpress.com',
  'aliexpress.com': 'aliexpress.com',
  'temu': 'temu.com',
  'temu.com': 'temu.com',
  'kaufland': 'kaufland.de',
  'kaufland.de': 'kaufland.de',
  'barbora': 'barbora.lv',
  'barbora.lv': 'barbora.lv',
  'rimi': 'rimi.lv',
  'rimi.lv': 'rimi.lv',
  'drogas': 'drogas.lv',
  'drogas.lv': 'drogas.lv',
  'douglas': 'douglas.lv',
  'douglas.lv': 'douglas.lv',
  'ikea': 'ikea.lv',
  'ikea.lv': 'ikea.lv',
  'jysk': 'jysk.lv',
  'jysk.lv': 'jysk.lv',
  'trodo': 'trodo.lv',
  'trodo.lv': 'trodo.lv',
  'ic24': 'ic24.lv',
  'ic24.lv': 'ic24.lv',
  'intercars': 'ic24.lv',
  'bigone': 'bigone.lv',
  'bigone.lv': 'bigone.lv',
  'fotoaparatas': 'fotoaparatas.lt',
  'fotoaparatas.lt': 'fotoaparatas.lt',
  'vienmer': 'vienmer.lv',
  'vienmer.lv': 'vienmer.lv',
  'smartnet': 'smartnet.lv',
  'smartnet.lv': 'smartnet.lv',
  'tehno': 'tehno.lv',
  'tehno.lv': 'tehno.lv',
  'mebeles1': 'mebeles1.lv',
  'mebeles1.lv': 'mebeles1.lv',
};

const KNOWN_TLD_RE = /\.(?:lv|eu|com|lt|ee|de|net|org|co|shop|store|online|info|biz|io|cash|fund)$/i;
const LEADING_SUBDOMAIN_RE = /^(?:www|m|veikals|shop|e-veikals|online|store)\./i;
const LEGAL_NOISE_RE =
  /(?:^|\s)(?:sia|as|uab|ou|ltd|gmbh|internetveikals|e-veikals|veikals|latvia|latvija)(?=$|\s)/gi;

function safeDecode(val) {
  try {
    return decodeURIComponent(String(val || '').replace(/\+/g, ' '));
  } catch {
    return String(val || '');
  }
}

function extractSlugFromShopUrl(shopUrl) {
  if (!shopUrl || typeof shopUrl !== 'string') return '';
  // Ignore outbound redirect links (e.g. KurPirkt promo cards pointing to /out.php?pid=...)
  if (/\/out\.php(?:[?#]|$)/i.test(shopUrl)) return '';

  const salMatch = shopUrl.match(/\/veikals\/([^/?#]+)/i);
  if (salMatch && salMatch[1]) {
    return safeDecode(salMatch[1]).trim();
  }

  const kpMatch = shopUrl.match(/[?&]shop=([^&#]+)/i);
  if (kpMatch && kpMatch[1]) {
    return safeDecode(kpMatch[1]).trim();
  }

  return '';
}

function normalizeCandidate(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = stripDiacritics(raw)
    .replace(/^https?:\/\//i, '')
    .replace(/["'«»„”`]/g, ' ')
    .trim();

  if (!s) return null;

  // Strip path/query/hash/port when candidate looks like a URL/domain
  if (/^[a-z0-9.-]+\.[a-z]{2,24}(?::\d+)?(?:[/?#]|$)/i.test(s)) {
    s = s.split(/[/?#]/, 1)[0].split(':', 1)[0];
  }

  s = s.replace(/\s+/g, ' ').trim();

  // Keep raw alias key before stripping leading subdomain (for keys like online.depo.lv)
  const rawLower = s;

  // Remove legal entity & store noise words
  let cleaned = s.replace(LEGAL_NOISE_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) cleaned = s;

  // Collapse spaces around dots ("dateks . lv" -> "dateks.lv")
  cleaned = cleaned.replace(/\s*\.\s*/g, '.');

  // Strip leading subdomain prefixes (www., m., veikals., shop., e-veikals., online.)
  while (LEADING_SUBDOMAIN_RE.test(cleaned)) {
    const stripped = cleaned.replace(LEADING_SUBDOMAIN_RE, '');
    if (!stripped || !stripped.includes('.')) break;
    cleaned = stripped;
  }

  cleaned = cleaned.replace(/^\.+|\.+$/g, '').trim();
  if (!cleaned) return null;

  const domainKey = cleaned;
  const bareKey = domainKey.replace(KNOWN_TLD_RE, '').trim();
  const compactKey = bareKey.replace(/[\s_-]+/g, '');
  const compactDomainKey = domainKey.replace(/[\s]+/g, '');

  return {
    rawLower,
    domainKey,
    bareKey,
    compactKey,
    compactDomainKey,
    isDomainLike: /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,24}$/.test(
      compactDomainKey
    ),
  };
}

/**
 * Normalize a shop name + optional shop profile URL into a canonical identifier
 * (e.g. "kSenukai.lv " / "k-senukai.lv" -> "ksenukai.lv", "RD Electronics" / "rde.lv" -> "rdveikals.lv").
 */
export function canonicalShop(shopName, shopUrl = '') {
  const candidates = [];
  const slug = extractSlugFromShopUrl(shopUrl);
  if (slug) candidates.push(slug);
  if (shopName && typeof shopName === 'string' && shopName.trim()) {
    candidates.push(shopName.trim());
  }

  if (candidates.length === 0) return '';

  const parsed = candidates.map(normalizeCandidate).filter(Boolean);
  if (parsed.length === 0) return '';

  // Pass 1: Alias lookup across all candidates
  for (const c of parsed) {
    if (SHOP_ALIASES[c.rawLower]) return SHOP_ALIASES[c.rawLower];
    if (SHOP_ALIASES[c.domainKey]) return SHOP_ALIASES[c.domainKey];
    if (SHOP_ALIASES[c.compactDomainKey]) return SHOP_ALIASES[c.compactDomainKey];
    if (c.bareKey && SHOP_ALIASES[c.bareKey]) return SHOP_ALIASES[c.bareKey];
    if (c.compactKey && SHOP_ALIASES[c.compactKey]) return SHOP_ALIASES[c.compactKey];
  }

  // Pass 2: Prefer first domain-like candidate (e.g. "electrobase.lv")
  for (const c of parsed) {
    if (c.isDomainLike) return c.compactDomainKey;
  }

  // Pass 3: Fallback to first normalized name
  return parsed[0].domainKey;
}
