// Default settings, presets, accessory stop-words, and constants

export const APP_VERSION = '1.0.3';
export const STORAGE_KEY = 'lv_price_pro_v1';
export const HASH_PREFIX = 'lvpp=';

export const DEFAULT_BLACKLIST_SUGGESTIONS = [
  'joom.com',
  'anete.lv',
  'aliexpress.com',
  'temu.com',
  'fruugo.lv',
  'fruugo.com',
  'kaufland.de',
];

export const TRUSTED_LV_SHOPS = [
  'dateks.lv',
  '1a.lv',
  '220.lv',
  'rdveikals.lv',
  'euronics.lv',
  'tet.lv',
  'balticdata.lv',
  'm79.lv',
  'aio.lv',
  'capital.lv',
  'elkor.lv',
  'ksenukai.lv',
  'k-senukai.lv',
  'oreol.eu',
  'lmt.lv',
  'bite.lv',
  'tele2.lv',
  'depo.lv',
  'cenuklubs.lv',
  'pta.lv',
  'ff.lv',
];

// Multilingual accessory / spare-part / insurance stop-words (LV / EN / RU / PL / LT / CZ / DE)
// Trailing "*" means prefix match on normalized tokens (e.g. "aizsarg*" -> aizsargvāciņš, aizsargstikls, aizsargplēve).
export const ACCESSORY_STOPWORDS = [
  // Latvian
  'aizsarg*', 'vacin*', 'macin*', 'stikl*', 'plev*', 'kabel*', 'vads',
  'ladetaj*', 'adapter*', 'turetaj*', 'siksn*', 'rezerves', 'detala',
  'akumulators', 'baterija', 'uzlim*', 'futlar*', 'apvalk*', 'stativ*',
  'apdrosinas*', 'rudits', 'ekrana', 'lecu', 'vaci*',
  // English
  'case', 'cover', 'bumper', 'folio', 'sleeve', 'pouch', 'holster',
  'tempered', 'screen protector', 'protector', 'film', 'hydrogel', 'cable',
  'charger', 'adapter', 'dock', 'stand', 'holder', 'mount', 'strap', 'band',
  'replacement', 'spare part', 'servicepack', 'sticker', 'skin', 'silicone',
  'protective', 'glass', 'lanyard', 'wristband', '9h', '2.5d', '3d glass',
  // Russian
  'чехол', 'стекло', 'пленк*', 'кабель', 'зарядк*', 'зарядное',
  'ремеш*', 'держател*', 'накладк*', 'бампер', 'запчаст*', 'наклейк*',
  'гидрогел*', 'бронестекл*',
  // Polish / Lithuanian / Czech / German (common in LV wholesale feeds)
  'etui', 'szklo', 'obudowa', 'folia', 'dekl*', 'stikliuk*',
  'pouzdro', 'ochrann*', 'kryt', 'hulle', 'handyhulle', 'panzerglas', 'schutzfolie',
];

// Brands that exclusively make cases, screen protectors, and device accessories
export const ACCESSORY_BRANDS = [
  'tech-protect', 'spigen', 'ringke', 'nillkin', 'crong', 'panzerglass',
  '3mk', 'esr', 'otterbox', 'uag', 'urban armor gear', 'pitaka', 'dux ducis',
  'wozinsky', 'forcell', 'tfo', 'bizon', 'arc pulse', 'torras', 'supcase',
  'mous', 'burga', 'casetify', 'rhinoshield', 'dbrand', 'moft', 'kwmobile',
  'elago', 'catalyst', 'speck', 'benks', 'imoshion', 'roar', 'fixed',
];

// Category leaf keywords that identify accessory / spare-part categories
export const ACCESSORY_CATEGORY_LEAVES = [
  'aksesuar*', 'vacin*', 'macin*', 'stikl*', 'plev*', 'kabel*', 'ladetaj*',
  'turetaj*', 'siksn*', 'rezerves', 'detal*', 'apvalk*', 'futlar*',
  'cases', 'covers', 'protectors', 'cables', 'chargers', 'accessories',
];

export const DEFAULT_SETTINGS = {
  enabled: true,
  theme: 'dark', // 'dark' | 'light'
  viewMode: 'table', // 'table' | 'list' | 'grid'
  perPage: 100, // 30 | 50 | 100 | 200 | 0 (All)
  autoLoadPages: 4, // how many upstream pages to preload automatically (1..10)
  hideSponsored: true,
  hideAccessories: false,
  hideUsed: false,
  deduplicate: true,
  maxPerShop: 0, // 0 = unlimited, 1, 2, 3
  includeDeliveryInPrice: false,
  hoverZoom: true,
  onlyTrustedShops: false,
  onlyInStock: false,
  minRating: 0, // 0..5
  sortBy: 'price_asc', // 'price_asc' | 'price_desc' | 'relevance' | 'rating_desc' | 'shop_asc'
  blacklistedShops: ['joom.com', 'anete.lv'],
  whitelistedShops: [], // empty = disabled unless onlyTrustedShops or custom whitelist active
  trustedShops: [...TRUSTED_LV_SHOPS],
  accessoryStopwords: [...ACCESSORY_STOPWORDS],
  accessoryBrands: [...ACCESSORY_BRANDS],
  accessoryCheckPrepositions: true,
  accessoryCheckCategory: true,
  pinnedItems: [], // compare / saved items
  savedSearches: [],
};

export const KNOWN_UNITS = new Set([
  'gb', 'tb', 'mb', 'kb',
  'mhz', 'ghz', 'hz', 'mts',
  'w', 'kw', 'mw', 'mah', 'ah', 'v', 'a', 'wh',
  'mm', 'cm', 'm', 'km', 'inch',
  'kg', 'g', 'mg', 'l', 'ml',
  'db', 'lm', 'k', 'mp', 'fps', 'rpm', 'nm', 'bar', 'psi', 'btu', 'va',
]);

// Cyrillic -> canonical Latin unit mappings
export const CYRILLIC_UNIT_MAP = {
  'гб': 'gb',
  'тб': 'tb',
  'мб': 'mb',
  'кб': 'kb',
  'мгц': 'mhz',
  'ггц': 'ghz',
  'гц': 'hz',
  'вт': 'w',
  'квт': 'kw',
  'мач': 'mah',
  'ач': 'ah',
  'в': 'v',
  'а': 'a',
  'мм': 'mm',
  'см': 'cm',
  'м': 'm',
  'кг': 'kg',
  'г': 'g',
  'гр': 'g',
  'л': 'l',
  'мл': 'ml',
  'дб': 'db',
  'лм': 'lm',
  'мп': 'mp',
  'дюйм': 'inch',
  'дюйма': 'inch',
  'дюймов': 'inch',
};
