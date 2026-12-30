// Smart multilingual, punctuation-aware, unit-aware & Safari-iOS-15-safe tokenizer
// Zero ES2018 lookbehinds (100% compatible with Safari iOS < 16.4 and all modern browsers).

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

/**
 * Lookbehind-free dot cleaner: preserves single dots between digits (e.g. "3.5", "15.6")
 * and replaces all other dots with spaces. Safe on Safari iOS 15+.
 */
export function cleanNonDecimalDots(str) {
  return String(str || '').replace(/\.+/g, (match, offset, full) => {
    if (
      match.length === 1 &&
      offset > 0 &&
      offset + 1 < full.length &&
      /\d/.test(full[offset - 1]) &&
      /\d/.test(full[offset + 1])
    ) {
      return '.';
    }
    return ' ';
  });
}

export function normalizeUnit(unit) {
  const raw = stripDiacritics(unit).trim();
  if (raw === '"' || raw === "''" || raw === '″' || raw === '”') return 'inch';
  if (raw === 'mt/s' || raw === 'mts') return 'mhz';
  const u = raw.replace(/[^a-zа-я0-9"]/g, '');
  if (u === '"') return 'inch';
  if (CYRILLIC_UNIT_MAP[u]) return CYRILLIC_UNIT_MAP[u];
  if (u === 'mts') return 'mhz';
  return u;
}

export function normalizeForPhrase(str) {
  return cleanNonDecimalDots(
    stripDiacritics(str)
      .replace(/(\d+)\s*(?:mt\/s|mts)(?=$|[^a-zа-я0-9])/gi, '$1mhz')
      .replace(/(\d+),(\d{1,2})(?!\d)/g, '$1.$2')
      .replace(/[""„“«»″”]/g, '"')
      .replace(/[–—−-]+/g, ' ')
      .replace(/[/\\,()[\]{}|:;_+@~•·]+/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

// Bidirectional tech synonym canonicalization (applied to BOTH indexed titles AND user queries!)
const SYNONYM_RULES = [
  [/(?:^|[^a-zа-я0-9])(?:usb[\s-]?c|type[\s-]?c|usbc|typec)(?=$|[^a-zа-я0-9])/g, 'usbc'],
  [/(?:^|[^a-zа-я0-9])(?:wi[\s-]?fi|wifi)(?=$|[^a-zа-я0-9])/g, 'wifi'],
  [/(?:^|[^a-zа-я0-9])(?:micro[\s-]?sd|microsd)(?=$|[^a-zа-я0-9])/g, 'microsd'],
  [/(?:^|[^a-zа-я0-9])(?:so[\s-]?dimm|sodimm)(?=$|[^a-zа-я0-9])/g, 'sodimm'],
  [/(?:^|[^a-zа-я0-9])(?:blue[\s-]?tooth|bluetooth)(?=$|[^a-zа-я0-9])/g, 'bluetooth'],
  [/(?:^|[^a-zа-я0-9])(?:full[\s-]?hd|fhd|1080p)(?=$|[^a-zа-я0-9])/g, 'fhd'],
  [/(?:^|[^a-zа-я0-9])(?:4k|uhd|2160p)(?=$|[^a-zа-я0-9])/g, '4k'],
  [/(?:^|[^a-zа-я0-9])(?:m\.?2|m2)(?=$|[^a-zа-я0-9])/g, 'm2'],
];

/**
 * Return canonical synonym token if `term` matches one of our bidirectional tech synonym groups.
 */
export function canonicalizeSynonym(term) {
  const clean = stripDiacritics(term || '').trim();
  if (!clean) return null;
  for (const [re, canonical] of SYNONYM_RULES) {
    re.lastIndex = 0;
    if (re.test(clean)) {
      re.lastIndex = 0;
      return canonical;
    }
  }
  return null;
}

/**
 * Tokenize a product title into a rich searchable index.
 */
export function buildSearchIndex(text) {
  const clean = stripDiacritics(text || '');
  const tokens = new Set();

  let pre = clean
    .replace(/(\d+(?:[.,]\d+)?)\s*(?:''|"|″|”)/g, '$1inch ')
    .replace(/(\d+)\s*mt\/s(?=$|[^a-zа-я0-9])/g, '$1mhz $1mts')
    .replace(/[–—−]/g, '-');

  // Preserve decimal commas like 3,5mm or 2,0Ah or 15,6inch (not 8,16GB / 8,64GB)
  pre = pre.replace(/(\d+),(\d{1,2})(?!\d)/g, (match, a, b, offset, full) => {
    const rest = full.slice(offset + match.length);
    const afterUnit = /^\s*(?:gb|tb|mb|гб|тб|мб)(?=$|[^a-zа-я0-9])/i.test(rest);
    const bNum = Number(b);
    if (afterUnit && (bNum === 16 || bNum === 32 || bNum === 64)) {
      return `${a} ${b}`;
    }
    return `${a}.${b}`;
  });

  // Extract RAM/Storage slash patterns: "8/256GB", "12/512 GB", "8/256гб", "16/1TB"
  const slashCapRe = /(?:^|[^a-zа-я0-9])(\d+(?:\.\d+)?)\s*[/+]\s*(\d+(?:\.\d+)?)\s*(gb|tb|mb|гб|тб|мб)(?=$|[^a-zа-я0-9])/g;
  let m;
  while ((m = slashCapRe.exec(pre)) !== null) {
    const first = m[1];
    const second = m[2];
    const unit = normalizeUnit(m[3]);
    tokens.add(`${first}/${second}`);
    tokens.add(`${first}/${second}${unit}`);
    tokens.add(`${second}${unit}`);
    addUnitAliases(tokens, second, unit);
    const firstNum = Number(first);
    if (firstNum >= 1 && firstNum <= 128 && (unit === 'gb' || unit === 'tb')) {
      tokens.add(`${first}gb`);
    } else {
      tokens.add(`${first}${unit}`);
    }
  }

  // Extract kit patterns: "2x8GB", "2x16 GB", "2х8гб", "2x2.0Ah"
  const kitRe = /(?:^|[^a-zа-я0-9])(\d+)\s*[xх×*]\s*(\d+(?:\.\d+)?)\s*([a-zа-я]+)(?=$|[^a-zа-я0-9])/g;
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

  // Apply bidirectional synonym canonical tags
  for (const [re, canonical] of SYNONYM_RULES) {
    re.lastIndex = 0;
    if (re.test(pre)) {
      tokens.add(canonical);
    }
    re.lastIndex = 0;
  }

  // Split on punctuation separators, preserving decimal dots (lookbehind-free)
  const sepClean = cleanNonDecimalDots(pre)
    .replace(/[^a-zа-я0-9.]+/g, ' ')
    .trim();

  const rawParts = sepClean ? sepClean.split(/\s+/) : [];

  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i];
    if (!part) continue;

    const mappedUnit = CYRILLIC_UNIT_MAP[part];
    if (mappedUnit) {
      tokens.add(mappedUnit);
    }
    tokens.add(part);

    // Split alpha<->digit boundaries inside a token: "rtx4070" -> "rtx", "4070", "16gb" -> "16", "gb"
    const subParts = part.match(/\d+(?:\.\d+)?|[a-zа-я]+/g);
    if (subParts && subParts.length > 1) {
      for (let s = 0; s < subParts.length; s++) {
        const sp = subParts[s];
        const spUnit = CYRILLIC_UNIT_MAP[sp] || sp;
        tokens.add(sp);
        if (spUnit !== sp) tokens.add(spUnit);

        if (s + 1 < subParts.length) {
          const nextSp = subParts[s + 1];
          const nextUnit = normalizeUnit(nextSp);
          if (/^\d+(?:\.\d+)?$/.test(sp) && KNOWN_UNITS.has(nextUnit)) {
            const joined = `${sp}${nextUnit}`;
            tokens.add(joined);
            addUnitAliases(tokens, sp, nextUnit);
          }
          if (/^[a-zа-я]+$/.test(sp) && /^\d+$/.test(nextSp)) {
            tokens.add(`${sp}${nextSp}`);
          }
        }
      }
    }

    // Handle adjacent separated tokens: "8" + "gb" -> "8gb", "rtx" + "4070" -> "rtx4070"
    if (i + 1 < rawParts.length) {
      const nextPart = rawParts[i + 1];
      const nextUnit = normalizeUnit(nextPart);
      if (/^\d+(?:\.\d+)?$/.test(part) && KNOWN_UNITS.has(nextUnit)) {
        const joined = `${part}${nextUnit}`;
        tokens.add(joined);
        addUnitAliases(tokens, part, nextUnit);
      } else if (/^[a-zа-я]{1,12}$/.test(part) && /^\d+(?:\.\d+)?$/.test(nextPart)) {
        tokens.add(`${part}${nextPart}`);
      } else if (/^[a-zа-я]{2,12}$/.test(part) && /^[a-zа-я0-9]{1,6}$/.test(nextPart)) {
        const pairCanon = canonicalizeSynonym(`${part} ${nextPart}`);
        if (pairCanon) {
          tokens.add(pairCanon);
          tokens.add(`${part}${nextPart}`);
        }
      }
    }
  }

  return {
    tokens,
    phraseText: normalizeForPhrase(clean),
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

// Common spec/marketing tokens that look alphanumeric but are NOT manufacturer SKUs
const NON_SKU_PATTERNS = [
  /^\d+(?:GB|TB|MB|KB|MHZ|GHZ|HZ|MT|MTS|W|KW|V|A|AH|MAH|MM|CM|KG|MP|FPS|RPM|DB|LM|NM|K|DPI|MBPS|GBPS|TBW|INCH)$/i,
  /^\d+X\d+(?:GB|TB|MB|AH|W|MM)?$/i,
  /^\d+-\d+(?:HZ|V|W|MM|INCH)$/i,
  /^DDR[3456](?:-\d{3,5})?$/i,
  /^CL\d{2}(?:-\d{2}){1,3}$/i,
  /^80PLUS(?:-[A-Z]+)?$/i,
  /^(?:GDDR[567]X?|LPDDR[45]X?|PCI[E]?[345]|GEN[345]|USB[234]|HDMI\d|DP\d|WIFI\dE?|BT\d|5G|4G|LTE|4K|8K|2K|QHD|UHD|FHD|HD|IP\d{2}|CL\d{2}|ATX\d|WIN\d{1,2}|OS\d+|M[1234]|A\d{2}|S\d{2}|I[3579]-\d{4,5}[A-Z]{0,2}|R[3579]-\d{4}[A-Z]{0,2})$/i,
  /^(?:RTX|GTX|RX|ARC)\d{3,4}(?:TI|XT|XTX|SUPER)?$/i,
  /^\d{3,4}X\d{3,4}[PI]?$/i,
  /^20\d{2}$/,
];

/**
 * Extract likely manufacturer SKU / part numbers from a product title.
 * Handles hyphenated SKUs (KF560C36BBEAK2-16, ROG-STRIX-RTX4070-O12G-GAMING),
 * Apple SKUs (MTP03PX/A), and dotted Acer/HP SKUs (NX.K9XEL.002).
 * Never extracts trailing-hyphen garbage ("RTX4070-", "256GB-") or spec strings ("DDR5-6000").
 */
export function extractSkus(title) {
  if (!title) return [];
  const candidates = title.match(/\b[A-Z0-9][A-Z0-9.-]{4,32}[A-Z0-9](?:\/[A-Z]{1,2})?\b/g) || [];
  const skus = [];
  const seen = new Set();

  for (const raw of candidates) {
    const core = raw.replace(/\/[A-Z]{1,2}$/, '');
    if (core.length < 6) continue;
    if (/[-.]{2}|^[-.]|[-.]$/.test(core)) continue;
    // Skip decimals/IP-like numeric strings
    if (/^\d+(?:\.\d+)+$/.test(core)) continue;

    const letters = (core.match(/[A-Z]/g) || []).length;
    const digits = (core.match(/\d/g) || []).length;
    if (letters < 2 || digits < 2) continue;
    if (NON_SKU_PATTERNS.some((re) => re.test(core))) continue;
    if (!core.includes('-') && !core.includes('.') && digits < 3 && (letters < 4 || core.length < 7)) continue;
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

  const joinedUnits = q.replace(/\b(\d+(?:\.\d+)?)\s+(gb|tb|mb|mhz|ghz|hz|w|mm|cm|mah|ah)\b/gi, '$1$2');
  if (joinedUnits !== q) variants.add(joinedUnits);

  const splitUnits = q.replace(/\b(\d+(?:\.\d+)?)(gb|tb|mb|mhz|ghz|hz|w|mm|cm|mah|ah)\b/gi, '$1 $2');
  if (splitUnits !== q) variants.add(splitUnits);

  const joinedAlphaNum = q.replace(/\b([a-z]{2,6})\s+(\d{1,5}[a-z]?)\b/gi, '$1$2');
  if (joinedAlphaNum !== q) variants.add(joinedAlphaNum);

  const splitAlphaNum = q.replace(/\b([a-z]{2,6})(\d{2,5})\b/gi, '$1 $2');
  if (splitAlphaNum !== q) variants.add(splitAlphaNum);

  return [...variants].slice(0, 3);
}
