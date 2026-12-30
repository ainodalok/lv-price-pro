// Default settings, presets, accessory rules, and unit constants

export const APP_VERSION = '1.2.0';
export const RULES_VERSION = 2;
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

// High-precision multilingual accessory / spare-part / insurance stop-words (LV / EN / RU / PL / LT / CZ / DE)
// Trailing "*" means prefix match on normalized tokens.
// Intentionally avoids overly generic terms (like bare "band", "ekrana", "stand", "dock", "akumulators")
// that false-match real electronics (Dual-Band routers, laptops, AirPods Charging Case, Gorilla Glass, etc.).
export const ACCESSORY_STOPWORDS = [
  // Latvian
  'aizsarg*', 'vacin*', 'macin*', 'aizsargstikl*', 'stikl*', 'plev*',
  'kabelis', 'kabeli', 'vads', 'ladetaj*', 'turetaj*', 'siksn*', 'rezerves',
  'detala', 'uzlim*', 'futlar*', 'apvalk*', 'stativ*', 'apdrosinas*',
  'rudits stikls', 'ruditais stikls', 'ekrana aizsargs', 'lecu aizsarg*', 'kameras aizsarg*',
  // English
  'phone case', 'protective case', 'silicone case', 'leather case', 'magsafe case',
  'flip case', 'wallet case', 'book case', 'clear case', 'cover',
  'bumper', 'folio', 'sleeve', 'pouch', 'holster',
  'tempered glass', 'privacy glass', 'screen protector', 'lens protector', 'camera protector',
  'hydrogel', 'cable', 'charger', 'car holder', 'phone holder', 'wall mount',
  'watch strap', 'wristband', 'lanyard', 'replacement', 'spare part', 'servicepack',
  'sticker', 'skin', '9h', '9d', '6d', '5d', '2.5d', '3d glass', 'armour glass', 'armor glass',
  // Russian
  'чехол', 'стекло', 'бронестекл*', 'пленк*', 'кабель', 'зарядк*', 'зарядное',
  'ремеш*', 'держател*', 'накладк*', 'бампер', 'запчаст*', 'наклейк*', 'гидрогел*',
  // Polish / Lithuanian / Czech / German (very common in LV wholesale feeds)
  'etui', 'szklo', 'obudowa', 'folia', 'dekl*', 'stikliuk*',
  'pouzdro', 'ochrann*', 'kryt', 'hulle', 'handyhulle', 'panzerglas', 'schutzfolie',
];

// Brands that exclusively make cases, screen protectors, and device accessories
export const ACCESSORY_BRANDS = [
  'tech-protect', 'spigen', 'ringke', 'nillkin', 'crong', 'panzerglass',
  '3mk', 'esr', 'otterbox', 'uag', 'urban armor gear', 'pitaka', 'dux ducis',
  'wozinsky', 'forcell', 'tfo', 'bizon', 'arc pulse', 'torras', 'supcase',
  'mous', 'burga', 'casetify', 'rhinoshield', 'dbrand', 'moft', 'kwmobile',
  'elago', 'catalyst', 'speck', 'benks', 'imoshion', 'roar',
  'etteri', 'screenor', 'beline', 'goospery', 'zagg', 'skinarma', 'gear4',
  'x-doria', 'krusell', 'ideal of sweden', 'holdit', 'nudient',
  'cellularline', 'celly', 'puro', 'mocolo', 'hofi', 'i-blason',
  'caseology', 'cyrill', 'decoded', 'mujjo',
];

// Multilingual compatibility prepositions ("for iPhone", "priekš iPhone", "do iPhone", "для iPhone")
export const ACCESSORY_PREPOSITIONS = [
  'for', 'priekš', 'do', 'na', 'für', 'для', 'skirtas',
];

// Category leaf keywords that identify accessory / spare-part categories
export const ACCESSORY_CATEGORY_LEAVES = [
  'aksesuar*', 'piederum*', 'aizsarg*', 'vacin*', 'macin*', 'stikl*', 'plev*', 'kabel*', 'ladetaj*',
  'turetaj*', 'siksn*', 'rezerves', 'detal*', 'apvalk*', 'futlar*',
  'cases', 'covers', 'protectors', 'cables', 'chargers', 'accessories',
];

// Additions introduced in rulesVersion 2 (union-merged once for existing v1.0/v1.1 users)
export const V2_ADDED_STOPWORDS = [
  'stikl*', 'ruditais stikls', 'flip case', 'wallet case', 'book case', 'clear case', 'cover',
  'privacy glass', '9d', '6d', '5d',
];
export const V2_ADDED_BRANDS = [
  'etteri', 'screenor', 'beline', 'goospery', 'zagg', 'skinarma', 'gear4',
  'x-doria', 'krusell', 'ideal of sweden', 'holdit', 'nudient',
  'cellularline', 'celly', 'puro', 'mocolo', 'hofi', 'i-blason',
  'caseology', 'cyrill', 'decoded', 'mujjo',
];

export const VALID_PER_PAGE = [0, 30, 50, 100, 200];
export const VALID_VIEW_MODES = ['table', 'list', 'grid'];
export const VALID_SORT_MODES = ['price_asc', 'price_desc', 'relevance', 'rating_desc', 'shop_asc'];
export const VALID_THEMES = ['dark', 'light'];

export const DEFAULT_SETTINGS = {
  enabled: true,
  theme: 'dark',
  viewMode: 'table',
  perPage: 100,
  autoLoadPages: 4,
  hideSponsored: true,
  hideAccessories: false,
  hideUsed: false,
  deduplicate: true,
  maxPerShop: 0,
  includeDeliveryInPrice: false,
  hoverZoom: true,
  onlyTrustedShops: false,
  onlyInStock: false,
  minRating: 0,
  sortBy: 'price_asc',
  blacklistedShops: ['joom.com', 'anete.lv'],
  trustedShops: [...TRUSTED_LV_SHOPS],
  rulesVersion: RULES_VERSION,
  accessoryRulesCustom: false,
  accessoryStopwords: [...ACCESSORY_STOPWORDS],
  accessoryBrands: [...ACCESSORY_BRANDS],
  accessoryPrepositions: [...ACCESSORY_PREPOSITIONS],
  accessoryCategories: [...ACCESSORY_CATEGORY_LEAVES],
  accessoryCheckPrepositions: true,
  accessoryCheckCategory: true,
  pinnedItems: [],
  savedSearches: [],
};

// All recognized physical/computing units (used when attached to a number like "12v", "500w", "2m", "16gb")
export const KNOWN_UNITS = new Set([
  'gb', 'tb', 'mb', 'kb',
  'mhz', 'ghz', 'hz', 'mts',
  'w', 'kw', 'mw', 'mah', 'ah', 'v', 'a', 'wh',
  'mm', 'cm', 'm', 'km', 'inch',
  'kg', 'g', 'mg', 'l', 'ml',
  'db', 'lm', 'k', 'mp', 'fps', 'rpm', 'nm', 'bar', 'psi', 'btu', 'va',
]);

// Units safe to collapse across a SPACE in user queries ("8 gb" -> "8gb", "500 w" -> "500w").
// Excludes single-letter ambiguous words like "a", "v", "m", "g", "l", "k" (and Cyrillic "в", "а", "м", "г", "л")
// so phrases like "iphone 15 в риге" or "iphone 15 a grade" or "2024 г" are NEVER corrupted into "15v"/"15a"/"2024g".
export const SPACE_COLLAPSE_UNITS = new Set([
  'gb', 'tb', 'mb', 'kb',
  'mhz', 'ghz', 'hz', 'mts',
  'kw', 'mw', 'mah', 'ah', 'wh',
  'mm', 'cm', 'km', 'inch',
  'kg', 'mg', 'ml',
  'db', 'lm', 'mp', 'fps', 'rpm', 'nm', 'bar', 'psi', 'btu', 'va',
]);

// Cyrillic -> canonical Latin unit mappings (when attached to number or explicit multi-letter unit)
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
  'colla': 'inch',
  'collas': 'inch',
  'collu': 'inch',
  'inches': 'inch',
};

// Multi-letter Cyrillic units safe to collapse across a space ("8 гб" -> "8gb", "500 вт" -> "500w")
export const SPACE_COLLAPSE_CYRILLIC_RAW = new Set([
  'гб', 'тб', 'мб', 'кб', 'мгц', 'ггц', 'гц', 'вт', 'квт', 'мач', 'ач',
  'мм', 'см', 'кг', 'гр', 'мл', 'дб', 'лм', 'мп',
  'дюйм', 'дюйма', 'дюймов', 'colla', 'collas', 'collu', 'inches',
]);
