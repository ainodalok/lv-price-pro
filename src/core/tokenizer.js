// Smart multilingual, punctuation-aware, unit-aware & Safari-iOS-15-safe tokenizer
// Zero ES2018 lookbehinds (100% compatible with Safari iOS < 16.4 and all modern browsers).

import { CYRILLIC_UNIT_MAP, KNOWN_UNITS } from './constants.js';
import { repairMixedScript, stemToken } from './stemmer.js';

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
  const lower = String(str).normalize('NFC').toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    if (ch === 'й') {
      // Preserve Cyrillic 'й' (U+0439) across NFD diacritic stripping
      out += '\uE001';
    } else {
      out += DIACRITICS_MAP[ch] ?? ch;
    }
  }
  return out
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\uE001/g, 'й');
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
  if (/^mt\s*\/\s*s$/.test(raw) || raw === 'mts') return 'mhz';
  const u = raw.replace(/[^a-zа-я0-9"]/g, '');
  if (u === '"') return 'inch';
  if (CYRILLIC_UNIT_MAP[u]) return CYRILLIC_UNIT_MAP[u];
  if (u === 'mts') return 'mhz';
  return u;
}

export function normalizeForPhrase(str) {
  return cleanNonDecimalDots(
    stripDiacritics(str)
      .replace(/(\d+)\s*(?:mt\s*\/\s*s|mts|mhz)(?=$|[^a-zа-я0-9])/gi, '$1mhz')
      .replace(/(\d+),(\d{1,2})(?!\d)/g, '$1.$2')
      .replace(/[""„“«»″”]/g, '"')
      .replace(/[–—−-]+/g, ' ')
      .replace(/[/\\,()[\]{}|:;_+@~•·]+/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

// Bidirectional tech synonym definitions (zero lookbehinds, Safari iOS 15+ safe)
const SYNONYM_DEFS = [
  ['usb[\\s-]?(?:(?:type|veids)[\\s-]?)?c|type[\\s-]?c|usbc|typec', 'usbc'],
  ['wi[\\s-]?fi|wifi', 'wifi'],
  ['micro[\\s-]?sd|microsd', 'microsd'],
  ['so[\\s-]?dimm|sodimm', 'sodimm'],
  ['blue[\\s-]?tooth|bluetooth|bt', 'bluetooth'],
  ['full[\\s-]?hd|fhd|1080p', 'fhd'],
  ['qhd|1440p', 'qhd'],
  ['4k|uhd|2160p', '4k'],
  ['m\\.?2|m2', 'm2'],
];

// Strictly anchored (^...$) rules for canonicalizeSynonym() so multi-word phrases like
// "airpods usb-c", "kingston sodimm", "wifi-6", or "m.2-2280" NEVER collapse/truncate!
const EXACT_SYNONYM_RULES = SYNONYM_DEFS.map(
  ([pat, canonical]) => [new RegExp(`^(?:${pat})$`), canonical]
);

// Phrase-level rules for buildSearchIndex() to tag titles containing tech synonyms
const PHRASE_SYNONYM_RULES = SYNONYM_DEFS.map(
  ([pat, canonical]) => [
    new RegExp(`(?:^|[^a-zа-я0-9])(?:${pat})(?=$|[^a-zа-я0-9])`),
    canonical,
  ]
);

// Short model suffix tokens safe to join after a model number ("5070" + "ti" -> "5070ti", "14900" + "hx" -> "14900hx")
const MODEL_SUFFIX_TOKENS = new Set([
  'ti', 'xt', 'xtx', 'hx', 'hs', 'kf', 'ks', 'oc', 'se', 'fe',
  'pro', 'max', 'ultra', 'mini', 'plus', 'super',
]);

/**
 * Return canonical synonym token ONLY if the entire `term` is an exact synonym match.
 */
export function canonicalizeSynonym(term) {
  const clean = stripDiacritics(term || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  for (const [re, canonical] of EXACT_SYNONYM_RULES) {
    if (re.test(clean)) {
      return canonical;
    }
  }
  return null;
}

/**
 * Tokenize a product title into a rich searchable index.
 */
export function buildSearchIndex(text) {
  const repaired = repairMixedScript(text || '');
  const clean = stripDiacritics(repaired);
  const tokens = new Set();
  const stems = new Set();

  // Pre-diacritic stemming for Latvian & Russian inflections (dual index: tokens + stems)
  const rawLower = repaired.normalize('NFC').toLowerCase();
  const rawWords = rawLower.match(/[a-zāčēģīķļņšūžа-яё0-9]+/g);
  if (rawWords) {
    for (let i = 0; i < rawWords.length; i++) {
      const w = rawWords[i];
      if (w.length >= 4 && !/\d/.test(w)) {
        const st = stemToken(w);
        if (st && st.length >= 3) stems.add(st);
      }
    }
  }

  let pre = clean
    .replace(/(\d+(?:[.,]\d+)?)\s*(?:''|"|″|”)/g, '$1inch ')
    .replace(/(\d+)\s*mt\s*\/\s*s(?=$|[^a-zа-я0-9])/g, '$1mhz $1mts')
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
  // Bound multiplier <= 16 so CPU models like "9600 X 32 GB" never produce bogus "9600x32gb"
  const kitRe = /(?:^|[^a-zа-я0-9])(\d+)\s*[xх×*]\s*(\d+(?:\.\d+)?)\s*([a-zа-я]+)(?=$|[^a-zа-я0-9])/g;
  while ((m = kitRe.exec(pre)) !== null) {
    const count = m[1];
    const countNum = Number(count);
    const val = m[2];
    const unit = normalizeUnit(m[3]);
    if (countNum >= 1 && countNum <= 16 && KNOWN_UNITS.has(unit)) {
      tokens.add(`${count}x${val}${unit}`);
      tokens.add(`${val}${unit}`);
      tokens.add(`${count}x${val}`);
    }
  }

  // Apply bidirectional synonym canonical tags
  for (const [re, canonical] of PHRASE_SYNONYM_RULES) {
    if (re.test(pre)) {
      tokens.add(canonical);
    }
  }

  // Index versioned/form-factor synonym compounds ("Wi-Fi 6" -> "wifi6", "Wi-Fi 6E" -> "wifi6e", "M.2 2280" -> "m22280")
  const wifiVerRe = /(?:^|[^a-zа-я0-9])wi[\s-]?fi[\s-]*(\d+[a-z]?)(?=$|[^a-zа-я0-9])/g;
  while ((m = wifiVerRe.exec(pre)) !== null) {
    tokens.add(`wifi${m[1]}`);
  }
  const m2FormRe = /(?:^|[^a-zа-я0-9])m\.?2[\s-]*(\d{4})(?=$|[^a-zа-я0-9])/g;
  while ((m = m2FormRe.exec(pre)) !== null) {
    tokens.add(`m2${m[1]}`);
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

    // Handle adjacent separated tokens: "8" + "gb" -> "8gb", "5070" + "ti" -> "5070ti", "rtx" + "4070" -> "rtx4070"
    if (i + 1 < rawParts.length) {
      const nextPart = rawParts[i + 1];
      const nextUnit = normalizeUnit(nextPart);
      if (/^\d+(?:\.\d+)?$/.test(part) && KNOWN_UNITS.has(nextUnit)) {
        const joined = `${part}${nextUnit}`;
        tokens.add(joined);
        addUnitAliases(tokens, part, nextUnit);
      } else if (/^\d+$/.test(part) && MODEL_SUFFIX_TOKENS.has(nextPart)) {
        tokens.add(`${part}${nextPart}`);
      } else if (/^[a-zа-я]{1,12}$/.test(part) && /^\d+(?:\.\d+)?$/.test(nextPart)) {
        tokens.add(`${part}${nextPart}`);
      } else if (/^[a-zа-я]{2,12}$/.test(part) && /^[a-zа-я0-9]{1,6}$/.test(nextPart)) {
        const pairCanon = canonicalizeSynonym(`${part} ${nextPart}`);
        if (pairCanon) {
          tokens.add(pairCanon);
          tokens.add(`${part}${nextPart}`);
        }
      }
      if (MODEL_SUFFIX_TOKENS.has(nextPart)) {
        const tailNum = part.match(/^[a-zа-я]{1,12}(\d+)$/);
        if (tailNum) {
          tokens.add(`${tailNum[1]}${nextPart}`);
          tokens.add(`${part}${nextPart}`);
        }
      }
    }
  }

  return {
    tokens,
    stems,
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
  /^\d{2,4}-?BIT$/i,
  /^\d{2,3}-?PIN$/i,
  /^PC[2345]L?-\d{4,5}[A-Z]{0,2}$/i,
  /^(?:(?:SO|U|R|LR)?-?DIMM(?:-\d+)?|\d+-?PIN-?(?:SO)?DIMM)$/i,
  /^(?:LP|G)?DDR[234567]X?(?:-[A-Z0-9]+)*$/i,
  /^CL\d{1,2}(?:-\d{1,3})*$/i,
  /^80\+?PLUS(?:-[A-Z0-9]+)*$/i,
  /^PCI-?E-?\d(?:\.\d)?$/i,
  /^ATX-?\d(?:\.\d)?$/i,
  /^USB-?\d(?:\.\d)?(?:GEN\d)?$/i,
  /^(?:HDMI|DP)-?\d(?:\.\d)?[A-Z]?$/i,
  /^WI-?FI-?\d[A-Z]?$/i,
  /^\d+(?:GB|TB|MB)-\d+(?:GB|TB|MB)$/i,
  /^\d+HZ-\d+(?:\.\d+)?MS$/i,
  /^\d+(?:GB|TB|MB|MHZ|HZ|W)-[A-Z]+$/i,
  /^(?:PCI[E]?[345]|GEN[345]|USB[234]|HDMI\d|DP\d|WIFI\dE?|BT\d|5G|4G|LTE|4K|8K|2K|QHD|UHD|FHD|HD|IP\d{2}|ATX\d|WIN\d{1,2}|OS\d+|M[1234]|A\d{2}|S\d{2}|I[3579]-\d{4,5}[A-Z]{0,2}|R[3579]-\d{4}[A-Z]{0,2})$/i,
  /^(?:RTX|GTX|RX|ARC)\d{3,4}(?:TI|XT|XTX|SUPER)?$/i,
  /^\d{3,4}X\d{3,4}[PI]?$/i,
  /^20\d{2}$/,
];

// Modern Apple SKUs including early-digit models (e.g. MHRX4HX/A, MFHP4ZM/A, MC2L4HX/A, MX2U3ZM/A, MFHP4ZM-A)
const APPLE_SKU_RE = /^(?:M[A-Z0-9]{4}[A-Z]{2}(?:\/[A-Z]|-[A-Z])|[A-Z]{3,5}\d[A-Z0-9]{1,3}(?:\/[A-Z]{1,2}|-[A-Z])?)$/;
const LOGITECH_SKU_RE = /^9\d{2}-\d{6}$/;
const BOSCH_SKU_RE = /^0601[A-Z0-9]{6}$/;
const LENOVO_MTM_RE = /^(?:8[0-3]|2[01]|1[123]|90|ZA)[A-Z0-9]{6}[A-Z]{2}$/;
const ASUS_MPN_RE = /^90[A-Z]{2}[A-Z0-9]{4}-[A-Z0-9]{4,8}$/;
const SPACED_APPLE_SKU_RE = /\b(M[A-Z0-9]{3})\s+(\d)\s+([A-Z]{2}\/[A-Z])\b/gi;

function scoreSku(raw, core, isAppleSku) {
  let score = Math.min(core.length, 20);
  if (/\/(?:[A-Z]{1,2}|\d{1,3}[A-Z]{0,2})$/.test(raw)) score += 25;
  else if (/#[A-Z0-9]{2,4}$/.test(raw)) score += 24;
  else if (isAppleSku && /-[A-Z]$/.test(raw)) score += 20;
  if (core.includes('.')) score += 15;
  if (core.length >= 10) score += 12;
  if (LENOVO_MTM_RE.test(core)) score += 16;
  if (ASUS_MPN_RE.test(core)) score += 16;
  if (LOGITECH_SKU_RE.test(core) || BOSCH_SKU_RE.test(core)) score += 14;
  // Count alpha<->digit transitions (real OEM SKUs like KVR56U46BS8-16 have many)
  const segs = core.match(/[A-Z]+|\d+/g) || [];
  score += Math.min(12, segs.length * 2);
  if (/^[A-Z]{2,5}\d/.test(core)) score += 6;
  // Deprioritize short single-letter distributor codes like A415-21D
  if (/^[A-Z]\d{2,4}-[A-Z0-9]{2,4}$/.test(core) && core.length <= 9) score -= 8;
  return score;
}

/**
 * Extract likely manufacturer SKU / part numbers from a product title.
 * Handles hyphenated/underscored SKUs, spaced/early-digit Apple SKUs (MFHP 4 ZM/A, MC2L4HX/A),
 * numeric slash SKUs (KVR32N22S8/16, HD9252/90), HP #ABB, Logitech 9xx-xxxxxx, Bosch 0601xxxxxx,
 * Lenovo 10-char MTM (82XV006VPB), ASUS 90xx... and dotted Acer SKUs while rejecting spec codes.
 */
export function extractSkus(title) {
  if (!title) return [];
  const prepped = String(title).replace(SPACED_APPLE_SKU_RE, '$1$2$3');
  const candidates =
    prepped.match(
      /\b[A-Za-z0-9][A-Za-z0-9._-]{4,32}[A-Za-z0-9](?:#[A-Za-z0-9]{2,4}|\/(?:[A-Za-z]{1,2}|\d{1,3}[A-Za-z]{0,2}))?(?:-APPLE)?\b/gi
    ) || [];
  const scored = [];
  const seen = new Set();

  for (const rawCand of candidates) {
    const stripped = rawCand.replace(/-APPLE$/i, '');
    const hasUpper = /[A-Z]/.test(stripped);
    const hasLower = /[a-z]/.test(stripped);
    // Reject mixed TitleCase strings ("RTX4070-Gaming", "256GB-Black"); allow lowercase SKUs with >= 3 digits
    if (hasLower) {
      if (hasUpper) continue;
      if ((stripped.match(/\d/g) || []).length < 3) continue;
    }

    const raw = stripped.toUpperCase().replace(/_/g, '-');
    const core = raw.replace(/(?:#[A-Z0-9]{2,4}|\/(?:[A-Z]{1,2}|\d{1,3}[A-Z]{0,2}))$/, '');
    if (core.length < 6) continue;
    if (/[-.]{2}|^[-.]|[-.]$/.test(core)) continue;
    // Skip decimals/IP-like numeric strings
    if (/^\d+(?:\.\d+)+$/.test(core)) continue;

    const letters = (core.match(/[A-Z]/g) || []).length;
    const digits = (core.match(/\d/g) || []).length;
    const isAppleSku = APPLE_SKU_RE.test(raw);
    const isSpecialNumeric = LOGITECH_SKU_RE.test(core) || BOSCH_SKU_RE.test(core);

    if (!isSpecialNumeric && (letters < 2 || (digits < 2 && !(isAppleSku && digits >= 1)))) continue;
    if (NON_SKU_PATTERNS.some((re) => re.test(core))) continue;
    if (
      !isSpecialNumeric &&
      !isAppleSku &&
      !core.includes('-') &&
      !core.includes('.') &&
      digits < 3 &&
      (letters < 4 || core.length < 7)
    ) {
      continue;
    }
    if (/^(?:IPHONE|GALAXY|XIAOMI|REDMI|POCO|PIXEL|RYZEN|INTEL|CORE|GEFORCE|RADEON|THINKPAD|IDEAPAD|MACBOOK|PROBOOK|ELITEBOOK)\d+[A-Z]*$/i.test(core)) {
      continue;
    }

    if (!seen.has(raw)) {
      seen.add(raw);
      scored.push({ raw, score: scoreSku(raw, core, isAppleSku) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 2).map((s) => s.raw);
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
