// Smart multilingual, punctuation-aware & unit-aware tokenizer
// Handles messy LV wholesaler titles like:
//   "Kingston FURY Beast 16GB(2x8GB)/DDR5/6000MHz/CL36"
//   "Samsung Galaxy S24 5G,8/256GB,Black(SM-S921B)"
//   "ASUS ROG-STRIX-RTX4070-O12G-GAMING"
//   "Bosch GSR 12V-15 (2x2,0Ah) 3,5mm"

import { CYRILLIC_UNIT_MAP, KNOWN_UNITS } from './constants.js';

const DIACRITICS_MAP = {
  'ā': 'a', 'č': 'c', 'ē': 'e', 'ģ': 'g', 'ī': 'i', 'ķ': 'k',
  'ļ': 'l', 'ņ': 'n', 'š': 's', 'ū': 'u', 'ž': 'z',
  'ä': 'a', 'ö': 'o', 'ü': 'u', 'ß': 'ss', 'õ': 'o',
  'á': 'a', 'é': 'e', 'í': 'i', 'ó': 'o', 'ú': 'u', 'ñ': 'n',
  'ł': 'l', 'ś': 's', 'ć': 'c', 'ź': 'z', 'ż': 'z', 'ą': 'a', 'ę': 'e',
  'ё': 'е', '™': ' ', '®': ' ', '©': ' ',
};

export function stripDiacritics(str) {
  if (!str) return '';
  let out = '';
  const lower = String(str).toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    out += DIACRITICS_MAP[ch] ?? ch;
  }
  return out.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

export function normalizeUnit(unit) {
  const u = stripDiacritics(unit).replace(/[^a-zа-я0-9"]/g, '');
  if (u === '"' || u === "''") return 'inch';
  if (CYRILLIC_UNIT_MAP[u]) return CYRILLIC_UNIT_MAP[u];
  if (u === 'mt/s' || u === 'mts') return 'mhz'; // 5600MT/s <-> 5600MHz for RAM searches
  return u;
}

export function normalizeForPhrase(str) {
  return stripDiacritics(str)
    .replace(/(\d+)\s*(?:mt\/s|mts)\b/gi, '$1mhz')
    .replace(/(\d+),(\d{1,2})(?=\s*(?:mm|cm|m|kg|g|l|w|kw|v|a|ah|mah|ghz|mhz|hz|gb|tb|inch|"|''|\b))/gi, '$1.$2')
    .replace(/[""„“«»]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/[/\\,()[\]{}|:;_+@~•·]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const SYNONYM_RULES = [
  [/\b(?:usb[\s-]?c|type[\s-]?c|usbc|typec)\b/g, 'usbc'],
  [/\b(?:wi[\s-]?fi|wifi)\b/g, 'wifi'],
  [/\b(?:micro[\s-]?sd|microsd)\b/g, 'microsd'],
  [/\b(?:so[\s-]?dimm|sodimm)\b/g, 'sodimm'],
  [/\b(?:blue[\s-]?tooth|bluetooth)\b/g, 'bluetooth'],
  [/\b(?:full[\s-]?hd|fhd|1080p)\b/g, 'fhd'],
  [/\b(?:4k|uhd|2160p)\b/g, '4k'],
  [/\b(?:m\.?2|m2)\b/g, 'm2'],
];

/**
 * Tokenize a product title/category into a rich searchable index:
 * - tokens: Set of normalized tokens, split on punctuation & alpha<->digit boundaries,
 *           plus joined unit pairs (e.g. "8gb", "6000mhz"), slash RAM/ROM pairs ("8/256GB" -> "8gb", "256gb"),
 *           kit pairs ("2x8GB" -> "2x8gb", "8gb"), and common tech synonyms ("usb-c" -> "usbc").
 * - ordered: Ordered sequence of base tokens for phrase/proximity matching.
 * - phraseText: Normalized text for exact phrase matching.
 * - compactText: Alphanumeric-only compressed string for ultra-fuzzy fallback checks.
 */
export function buildSearchIndex(text) {
  const clean = stripDiacritics(text || '');
  const tokens = new Set();
  const ordered = [];

  // Normalize inch marks like 27" or 15.6" -> 27inch / 15.6inch
  let pre = clean
    .replace(/(\d+(?:[.,]\d+)?)\s*(?:"|''|″|”)/g, '$1inch ')
    .replace(/(\d+)\s*mt\/s\b/g, '$1mhz $1mts')
    .replace(/[–—−]/g, '-');

  // Preserve decimal commas like 3,5mm or 2,0Ah or 15,6inch (not 8,256GB)
  pre = pre.replace(
    /(\d+),(\d{1,2})(?!\d)/g,
    (match, a, b, offset, full) => {
      const rest = full.slice(offset + match.length);
      // If followed by unit or end/space/punct AND second part looks decimal (1-2 digits), treat as decimal
      // Unless it looks like RAM,ROM like 8,16GB or 8,64GB -> check if power-of-two capacity
      const afterUnit = /^\s*(gb|tb|mb|гб|тб|мб)\b/i.test(rest);
      const bNum = Number(b);
      if (afterUnit && (bNum === 16 || bNum === 32 || bNum === 64)) {
        return `${a} ${b}`;
      }
      return `${a}.${b}`;
    }
  );

  // Extract RAM/Storage slash patterns: "8/256GB", "12/512 GB", "16/1TB"
  const slashCapRe = /\b(\d+(?:\.\d+)?)\s*[/+]\s*(\d+(?:\.\d+)?)\s*(gb|tb|mb|гб|тб|мб)\b/g;
  let m;
  while ((m = slashCapRe.exec(pre)) !== null) {
    const first = m[1];
    const second = m[2];
    const unit = normalizeUnit(m[3]);
    tokens.add(`${first}/${second}`);
    tokens.add(`${first}/${second}${unit}`);
    tokens.add(`${second}${unit}`);
    // If first is small (RAM in GB, e.g. 4..64) and second is GB or TB, first is GB
    const firstNum = Number(first);
    if (firstNum >= 1 && firstNum <= 128 && (unit === 'gb' || unit === 'tb')) {
      tokens.add(`${first}gb`);
    } else {
      tokens.add(`${first}${unit}`);
    }
  }

  // Extract kit patterns: "2x8GB", "2x16 GB", "2x2.0Ah"
  const kitRe = /\b(\d+)\s*[xх×*]\s*(\d+(?:\.\d+)?)\s*([a-zа-я]+)\b/g;
  while ((m = kitRe.exec(pre)) !== null) {
    const count = m[1];
    const val = m[2];
    const unit = normalizeUnit(m[3]);
    if (KNOWN_UNITS.has(unit)) {
      tokens.add(`${count}x${val}${unit}`);
      tokens.add(`${val}${unit}`);
      tokens.add(`${count}x${val}`);
    }
  }

  // Apply synonym canonical tags
  for (const [re, canonical] of SYNONYM_RULES) {
    if (re.test(pre)) {
      tokens.add(canonical);
    }
    re.lastIndex = 0;
  }

  // Split on punctuation separators, keeping dots inside numbers (e.g. 3.5, 15.6)
  // Replace dots that are NOT between digits with spaces
  const sepClean = pre
    .replace(/(?<!\d)\.(?!\d)|(?<=\d)\.(?!\d)|(?<!\d)\.(?=\d)/g, ' ')
    .replace(/[^a-zа-я0-9.]+/g, ' ')
    .trim();

  const rawParts = sepClean ? sepClean.split(/\s+/) : [];

  for (let i = 0; i < rawParts.length; i++) {
    let part = rawParts[i];
    if (!part) continue;

    // Map Cyrillic standalone units
    const mappedUnit = CYRILLIC_UNIT_MAP[part];
    if (mappedUnit) {
      tokens.add(mappedUnit);
    }

    tokens.add(part);
    ordered.push(mappedUnit || part);

    // Split alpha<->digit boundaries inside a token:
    // "rtx4070" -> "rtx", "4070"
    // "16gb" -> "16", "gb", plus canonical unit
    // "kf560c36bbeak2" -> subparts
    // "ddr5" -> "ddr", "5"
    // "o12g" -> "o", "12", "g", "12g"
    const subParts = part.match(/\d+(?:\.\d+)?|[a-zа-я]+/g);
    if (subParts && subParts.length > 1) {
      for (let s = 0; s < subParts.length; s++) {
        const sp = subParts[s];
        const spUnit = CYRILLIC_UNIT_MAP[sp] || sp;
        tokens.add(sp);
        if (spUnit !== sp) tokens.add(spUnit);

        // Pair adjacent number + unit inside same token: "16" + "гб" -> "16gb", "12" + "g" -> "12g"
        if (s + 1 < subParts.length) {
          const nextSp = subParts[s + 1];
          const nextUnit = normalizeUnit(nextSp);
          if (/^\d+(?:\.\d+)?$/.test(sp) && KNOWN_UNITS.has(nextUnit)) {
            const joined = `${sp}${nextUnit}`;
            tokens.add(joined);
            addUnitAliases(tokens, sp, nextUnit);
          }
          // Pair adjacent alpha + digit: "rtx" + "4070" -> "rtx4070"
          if (/^[a-zа-я]+$/.test(sp) && /^\d+$/.test(nextSp)) {
            tokens.add(`${sp}${nextSp}`);
          }
        }
      }
    }

    // Also handle adjacent separated tokens:
    // "8" + "gb" -> "8gb"
    // "rtx" + "4070" -> "rtx4070"
    // "ddr" + "5" -> "ddr5"
    // "cl" + "36" -> "cl36"
    // "iphone" + "15" -> "iphone15"
    if (i + 1 < rawParts.length) {
      const nextPart = rawParts[i + 1];
      const nextUnit = normalizeUnit(nextPart);
      if (/^\d+(?:\.\d+)?$/.test(part) && KNOWN_UNITS.has(nextUnit)) {
        const joined = `${part}${nextUnit}`;
        tokens.add(joined);
        addUnitAliases(tokens, part, nextUnit);
      } else if (/^[a-zа-я]{1,12}$/.test(part) && /^\d+(?:\.\d+)?$/.test(nextPart)) {
        tokens.add(`${part}${nextPart}`);
      } else if (/^[a-zа-я]{2,12}$/.test(part) && /^[a-zа-я]{1,6}$/.test(nextPart)) {
        // e.g. "type" + "c" -> "typec", "wi" + "fi" -> "wifi"
        if ((part === 'type' && nextPart === 'c') || (part === 'usb' && nextPart === 'c')) {
          tokens.add('usbc');
          tokens.add(`${part}${nextPart}`);
        } else if (part === 'wi' && nextPart === 'fi') {
          tokens.add('wifi');
        }
      }
    }
  }

  return {
    tokens,
    ordered,
    phraseText: normalizeForPhrase(clean),
    rawLower: clean,
  };
}

function addUnitAliases(tokens, numStr, unit) {
  const n = Number(numStr);
  if (!Number.isFinite(n)) return;
  if (unit === 'tb') {
    if (n === 1) { tokens.add('1000gb'); tokens.add('1024gb'); }
    else if (n === 2) { tokens.add('2000gb'); tokens.add('2048gb'); }
    else if (n === 4) { tokens.add('4000gb'); tokens.add('4096gb'); }
  } else if (unit === 'gb') {
    if (n === 1000 || n === 1024) tokens.add('1tb');
    else if (n === 2000 || n === 2048) tokens.add('2tb');
    else if (n === 4000 || n === 4096) tokens.add('4tb');
  }
}

// Common spec/marketing tokens that look alphanumeric but are NOT SKUs
const NON_SKU_PATTERNS = [
  /^\d+(?:GB|TB|MB|KB|MHZ|GHZ|HZ|MT|W|KW|V|A|AH|MAH|MM|CM|KG|MP|FPS|RPM|DB|LM|NM|K)$/i,
  /^\d+X\d+(?:GB|TB|MB|AH|W|MM)?$/i,
  /^(?:DDR[3456]|GDDR[567]X?|LPDDR[45]X?|PCI[E]?[345]|GEN[345]|USB[234]|HDMI\d|DP\d|WIFI\dE?|BT\d|5G|4G|LTE|4K|8K|2K|QHD|UHD|FHD|HD|IP\d{2}|CL\d{2}|ATX\d|WIN\d{1,2}|OS\d+|M[1234]|A\d{2}|S\d{2}|I[3579]-\d{4,5}[A-Z]{0,2}|R[3579]-\d{4}[A-Z]{0,2})$/i,
  /^(?:RTX|GTX|RX|ARC)\d{3,4}(?:TI|XT|XTX|SUPER)?$/i,
  /^\d{3,4}X\d{3,4}$/i, // resolutions like 1920x1080
  /^20\d{2}$/, // years
];

/**
 * Extract likely manufacturer SKU / part numbers from a product title.
 * Example: "Kingston Fury Beast KF560C36BBEAK2-16" -> ["KF560C36BBEAK2-16"]
 * Example: "Samsung Galaxy S24 (SM-S921B/DS)" -> ["SM-S921B"]
 */
export function extractSkus(title) {
  if (!title) return [];
  // Match uppercase/digit code-like sequences (allowing hyphens and Apple-style /A suffixes)
  const candidates = title.match(/\b[A-Z0-9][A-Z0-9-]{4,24}(?:\/[A-Z]{1,2})?\b/g) || [];
  const skus = [];
  const seen = new Set();

  for (const raw of candidates) {
    const core = raw.replace(/\/[A-Z]{1,2}$/, '');
    if (core.length < 6) continue;
    const letters = (core.match(/[A-Z]/g) || []).length;
    const digits = (core.match(/\d/g) || []).length;
    if (letters < 2 || digits < 2) continue;
    if (core.includes('--')) continue;
    // Skip pure specs
    if (NON_SKU_PATTERNS.some((re) => re.test(core))) continue;
    // Skip short non-hyphenated tokens unless they have strong SKU density (e.g. MTP03PX or 3+ digits)
    if (!core.includes('-') && digits < 3 && (letters < 4 || core.length < 7)) continue;
    // Skip common CPU/GPU/phone brand tokens like "RYZEN7700X", "COREI7", "IPHONE15"
    if (/^(?:IPHONE|GALAXY|XIAOMI|REDMI|POCO|PIXEL|RYZEN|INTEL|CORE|GEFORCE|RADEON|THINKPAD|IDEAPAD|MACBOOK|PROBOOK|ELITEBOOK)\d+[A-Z]*$/i.test(core)) {
      continue;
    }

    const key = raw.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      skus.push(raw);
    }
  }
  return skus.slice(0, 2);
}

/**
 * Generate smart upstream query variants for words that may be written joined or split
 * on legacy aggregators (e.g., "rtx 4070" <-> "rtx4070", "8 gb" <-> "8gb").
 */
export function generateQueryVariants(baseQuery) {
  const q = (baseQuery || '').trim();
  if (!q) return [];
  const variants = new Set([q]);

  // 1. Join number + unit: "16 gb" -> "16gb", "6000 mhz" -> "6000mhz"
  const joinedUnits = q.replace(/\b(\d+(?:\.\d+)?)\s+(gb|tb|mb|mhz|ghz|hz|w|mm|cm|mah|ah|v)\b/gi, '$1$2');
  if (joinedUnits !== q) variants.add(joinedUnits);

  // 2. Split number + unit: "16gb" -> "16 gb"
  const splitUnits = q.replace(/\b(\d+(?:\.\d+)?)(gb|tb|mb|mhz|ghz|hz|w|mm|cm|mah|ah)\b/gi, '$1 $2');
  if (splitUnits !== q) variants.add(splitUnits);

  // 3. Join alpha + model number: "rtx 4070" -> "rtx4070", "ddr 5" -> "ddr5"
  const joinedAlphaNum = q.replace(/\b([a-z]{2,6})\s+(\d{1,5}[a-z]?)\b/gi, '$1$2');
  if (joinedAlphaNum !== q) variants.add(joinedAlphaNum);

  // 4. Split alpha + model number: "rtx4070" -> "rtx 4070"
  const splitAlphaNum = q.replace(/\b([a-z]{2,6})(\d{2,5})\b/gi, '$1 $2');
  if (splitAlphaNum !== q) variants.add(splitAlphaNum);

  // Limit to at most 2 extra variants (3 total including original)
  return [...variants].slice(0, 3);
}
