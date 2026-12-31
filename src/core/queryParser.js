// Hardened Google-style boolean query parser & evaluator
// - Zero ES2018 lookbehinds (Safari iOS 15+ safe)
// - ReDoS guard + recursion depth cap + query length cap
// - Stateless regex flags (no /g or /y alternating skips)
// - AST-based extractUpstreamQuery & extractMinPriceFromQuery (properly handles OR & NOT_GROUP)
// - Bidirectional tech synonyms + graceful handling of mid-typing trailing "-" / "shop:" / stray ")"

import {
  KNOWN_UNITS,
  SPACE_COLLAPSE_CYRILLIC_RAW,
  SPACE_COLLAPSE_UNITS,
} from './constants.js';
import { isFuzzySafePair, isOsaLe1, repairMixedScript, stemToken } from './stemmer.js';
import {
  canonicalizeSynonym,
  cleanNonDecimalDots,
  normalizeForPhrase,
  normalizeUnit,
  stripDiacritics,
} from './tokenizer.js';

const MAX_QUERY_LEN = 512;
const MAX_PARSE_DEPTH = 32;
const MAX_REGEX_LEN = 100;
const MAX_REGEX_QUANTIFIERS = 8;
const MAX_REGEX_QUANTIFIED_WILDCARDS = 2;
const MAX_REGEX_PAREN_DEPTH = 6;

/**
 * Reject regex patterns prone to catastrophic backtracking (ReDoS):
 * - length > 100
 * - backreferences (\1..\9, \k<...>)
 * - lookaround assertions (lookahead / lookbehind)
 * - nested quantified groups (((a+))+, (?:(a+))+, ((a|a)){25}, (a|aa)+)
 * - excessive quantifiers or wildcard chains (a?a?a?..., .*.*.*.*)
 * - huge bounded repetitions like {100,} or {1,999}
 */
export function isSafeRegexPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_REGEX_LEN) {
    return false;
  }
  // Reject backreferences & lookarounds
  if (/\\(?:[1-9]|k<)/.test(pattern)) return false;
  if (/\(\?[=!<]/.test(pattern)) return false;

  const stack = [];
  let inClass = false;
  let totalQuantifiers = 0;
  let quantifiedWildcards = 0;
  let prevAtomWasWildcard = false;
  let prevWasQuantifier = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    if (ch === '\\') {
      if (i + 1 >= pattern.length) return false;
      i++;
      prevAtomWasWildcard = false;
      prevWasQuantifier = false;
      continue;
    }

    if (inClass) {
      if (ch === ']') {
        inClass = false;
        prevAtomWasWildcard = false;
        prevWasQuantifier = false;
      }
      continue;
    }

    if (ch === '[') {
      inClass = true;
      prevAtomWasWildcard = false;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      if (stack.length > MAX_REGEX_PAREN_DEPTH) return false;
      if (pattern[i + 1] === '?' && pattern[i + 2] === ':') {
        i += 2;
      }
      prevAtomWasWildcard = false;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === ')') {
      if (stack.length === 0) return false;
      const frame = stack.pop();
      // Peek past whitespace? Regex doesn't ignore spaces, check immediate next char
      const next = pattern[i + 1];
      const isRepetition = next === '+' || next === '*' || next === '{';
      const isQuantified = isRepetition || next === '?';
      if (isQuantified && frame.hasQuantifier) return false;
      if (isRepetition && frame.hasAlternation) return false;
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (frame.hasQuantifier || isQuantified) parent.hasQuantifier = true;
        if (frame.hasAlternation) parent.hasAlternation = true;
      }
      prevAtomWasWildcard = false;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === '|') {
      if (stack.length > 0) {
        stack[stack.length - 1].hasAlternation = true;
      }
      prevAtomWasWildcard = false;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === '.') {
      prevAtomWasWildcard = true;
      prevWasQuantifier = false;
      continue;
    }

    if (ch === '+' || ch === '*' || ch === '?') {
      // Non-greedy modifier right after a quantifier (e.g. "+?", "*?", "??", "}?")
      if (ch === '?' && prevWasQuantifier) {
        prevWasQuantifier = false;
        prevAtomWasWildcard = false;
        continue;
      }
      totalQuantifiers++;
      if (totalQuantifiers > MAX_REGEX_QUANTIFIERS) return false;
      if (prevAtomWasWildcard) {
        quantifiedWildcards++;
        if (quantifiedWildcards > MAX_REGEX_QUANTIFIED_WILDCARDS) return false;
      }
      if (stack.length > 0) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      prevWasQuantifier = true;
      prevAtomWasWildcard = false;
      continue;
    }

    if (ch === '{') {
      const m = pattern.slice(i).match(/^\{(\d+)(?:,(\d*))?\}/);
      if (m) {
        const minRep = Number(m[1]);
        const maxRep = m[2] ? Number(m[2]) : minRep;
        if (minRep > 30 || maxRep > 30) return false;
        totalQuantifiers++;
        if (totalQuantifiers > MAX_REGEX_QUANTIFIERS) return false;
        if (prevAtomWasWildcard) {
          quantifiedWildcards++;
          if (quantifiedWildcards > MAX_REGEX_QUANTIFIED_WILDCARDS) return false;
        }
        if (stack.length > 0) {
          stack[stack.length - 1].hasQuantifier = true;
        }
        i += m[0].length - 1;
        prevWasQuantifier = true;
        prevAtomWasWildcard = false;
        continue;
      }
    }

    prevAtomWasWildcard = false;
    prevWasQuantifier = false;
  }

  if (inClass || stack.length !== 0) return false;
  return true;
}

/**
 * Lex raw query string into structured tokens.
 */
function lexQuery(raw) {
  const tokens = [];
  const src = repairMixedScript(String(raw || '').trim().slice(0, MAX_QUERY_LEN));
  let i = 0;

  while (i < src.length) {
    if (/\s/.test(src[i])) {
      i++;
      continue;
    }

    if (src[i] === '(') {
      tokens.push({ type: 'LPAREN' });
      i++;
      continue;
    }
    if (src[i] === ')') {
      tokens.push({ type: 'RPAREN' });
      i++;
      continue;
    }
    if (src[i] === '|') {
      tokens.push({ type: 'OR' });
      i++;
      continue;
    }

    // Negation prefix (must be followed by a non-whitespace char)
    let negated = false;
    if (src[i] === '-' && i + 1 < src.length && !/\s/.test(src[i + 1])) {
      negated = true;
      i++;
      if (src[i] === '(') {
        tokens.push({ type: 'NOT_GROUP' });
        tokens.push({ type: 'LPAREN' });
        i++;
        continue;
      }
    }

    // Spaced inch quote after a number token (e.g. `2.5 " ssd` or `27 "`): treat as inch unit, not phrase!
    if (src[i] === '"') {
      const prevTok = tokens[tokens.length - 1];
      const afterQuoteIsBoundary = i + 1 >= src.length || /[\s()|]/.test(src[i + 1]);
      if (
        !negated &&
        prevTok &&
        prevTok.type === 'WORD' &&
        /^\d+(?:[.,]\d+)?$/.test(prevTok.value) &&
        afterQuoteIsBoundary
      ) {
        tokens.push({ type: 'WORD', value: '"', negated: false });
        i++;
        continue;
      }
      i++;
      let phrase = '';
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < src.length) {
          i++;
        }
        phrase += src[i++];
      }
      if (i < src.length && src[i] === '"') i++;
      if (phrase.trim()) {
        tokens.push({ type: 'PHRASE', value: phrase.trim(), negated });
      }
      continue;
    }

    // Regex literal /pattern/flags — require non-space immediately after opening "/"
    // so spaced slashes like "DDR4 / DDR5 / DDR6" are NOT misparsed as regexes!
    if (src[i] === '/' && i + 1 < src.length && !/\s/.test(src[i + 1])) {
      const start = i + 1;
      let j = start;
      let foundEnd = false;
      while (j < src.length) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === '/') {
          foundEnd = true;
          break;
        }
        j++;
      }
      if (foundEnd && j > start && !/\s/.test(src[j - 1])) {
        const pattern = src.slice(start, j);
        j++;
        let rawFlags = '';
        while (j < src.length && /[gimsuy]/i.test(src[j])) {
          rawFlags += src[j++].toLowerCase();
        }
        // Only allow stateless flags (strip 'g' and 'y' so .test() never alternates!)
        const flagSet = new Set(['i']);
        for (const ch of rawFlags) {
          if (ch === 'i' || ch === 'm' || ch === 's' || ch === 'u') flagSet.add(ch);
        }
        i = j;
        tokens.push({ type: 'REGEX', pattern, flags: [...flagSet].join(''), negated });
        continue;
      }
    }

    // Read bare word / operator token until whitespace or ()|
    let word = '';
    while (i < src.length && !/[\s()|]/.test(src[i])) {
      if (src[i] === '"' && word.includes(':')) {
        i++;
        while (i < src.length && src[i] !== '"') {
          word += src[i++];
        }
        if (i < src.length && src[i] === '"') i++;
        continue;
      }
      word += src[i++];
    }

    if (!word) continue;

    if (!negated && (word === 'OR' || word === '||')) {
      tokens.push({ type: 'OR' });
      continue;
    }
    if (!negated && (word === 'AND' || word === '&&')) {
      continue;
    }
    if (!negated && word === 'NOT') {
      tokens.push({ type: 'NOT_OP' });
      continue;
    }

    // Ignore incomplete trailing operator prefixes while user is actively typing ("shop:", "price:", "cat:", "days<=")
    if (/^(?:(?:price|cena|цена|shop|store|veikals|магаз|rating|reitings|рейтинг|cat|category|kat|pvn0|pickup|days):|days<=?)$/i.test(word)) {
      continue;
    }

    const op = tryParseOperator(word, negated);
    if (op) {
      tokens.push(op);
    } else {
      tokens.push({ type: 'WORD', value: word, negated });
    }
  }

  return collapseAdjacentTokens(tokens);
}

// Single-letter Cyrillic units recognized after a number token.
// 'л' is unambiguous; 'в'/'а'/'м'/'г' keep fallbackPair so "iphone 15 в риге" is never corrupted.
const CYRILLIC_SINGLE_LETTER_UNITS = new Set(['л', 'в', 'а', 'м', 'г']);

/**
 * Merge adjacent NUMBER + UNAMBIGUOUS UNIT tokens ("8" "gb" -> "8gb", "8" "гб" -> "8gb"),
 * spaced "5600mt / s" / "5600 mt / s", standalone Cyrillic single-letter units ("1.5 л" -> "1.5l"),
 * and multi-word tech synonyms ("usb" "c" -> "usbc", "usb" "veids-c" -> "usbc", "full" "hd" -> "fhd").
 * Does NOT corrupt phrases like "iphone 15 в риге" or "iphone 15 a grade"!
 */
function collapseAdjacentTokens(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    const next = tokens[i + 1];
    const next2 = tokens[i + 2];
    const next3 = tokens[i + 3];

    // Spaced "5600 mt / s" (4 tokens)
    if (
      cur.type === 'WORD' &&
      /^\d+(?:[.,]\d+)?$/.test(cur.value) &&
      next?.type === 'WORD' && !next.negated && stripDiacritics(next.value) === 'mt' &&
      next2?.type === 'WORD' && !next2.negated && next2.value === '/' &&
      next3?.type === 'WORD' && !next3.negated && stripDiacritics(next3.value) === 's'
    ) {
      const num = cur.value.replace(',', '.');
      out.push({
        type: 'UNIT_WORD',
        value: `${num}mhz`,
        raw: `${cur.value}mt/s`,
        negated: cur.negated,
      });
      i += 3;
      continue;
    }

    // Spaced "5600mt / s" (3 tokens)
    if (
      cur.type === 'WORD' &&
      /^\d+(?:[.,]\d+)?mt$/i.test(cur.value) &&
      next?.type === 'WORD' && !next.negated && next.value === '/' &&
      next2?.type === 'WORD' && !next2.negated && stripDiacritics(next2.value) === 's'
    ) {
      const num = cur.value.slice(0, -2).replace(',', '.');
      out.push({
        type: 'UNIT_WORD',
        value: `${num}mhz`,
        raw: `${cur.value}/s`,
        negated: cur.negated,
      });
      i += 2;
      continue;
    }

    // 3-word exact tech synonyms ("usb type c", "usb veids c")
    if (
      cur.type === 'WORD' &&
      next?.type === 'WORD' && !next.negated &&
      next2?.type === 'WORD' && !next2.negated
    ) {
      const triCanon = canonicalizeSynonym(`${cur.value} ${next.value} ${next2.value}`);
      if (triCanon) {
        out.push({
          type: 'WORD',
          value: triCanon,
          raw: `${cur.value} ${next.value} ${next2.value}`,
          negated: cur.negated,
        });
        i += 2;
        continue;
      }
    }

    if (cur.type === 'WORD' && next && next.type === 'WORD' && !next.negated) {
      // Spaced slash spec: "18/256 gb" -> "18/256gb" so it compiles as SLASH_SPEC
      if (
        /^\d+(?:[.,]\d+)?[/+]\d+(?:[.,]\d+)?$/.test(cur.value) &&
        /^(?:gb|tb|mb|гб|тб|мб)$/i.test(stripDiacritics(next.value))
      ) {
        out.push({
          type: 'WORD',
          value: `${cur.value}${next.value}`,
          raw: `${cur.value} ${next.value}`,
          negated: cur.negated,
        });
        i++;
        continue;
      }
      if (/^\d+(?:[.,]\d+)?$/.test(cur.value)) {
        const nextRaw = stripDiacritics(next.value).trim();
        const unit = normalizeUnit(next.value);
        const safeToCollapse =
          SPACE_COLLAPSE_UNITS.has(unit) ||
          SPACE_COLLAPSE_CYRILLIC_RAW.has(nextRaw) ||
          nextRaw === '"' ||
          nextRaw === "''" ||
          nextRaw === 'mt/s';
        if (safeToCollapse && KNOWN_UNITS.has(unit)) {
          const num = cur.value.replace(',', '.');
          const rawStr = nextRaw === '"' ? `${cur.value}"` : `${cur.value} ${next.value}`;
          out.push({
            type: 'UNIT_WORD',
            value: `${num}${unit}`,
            raw: rawStr,
            negated: cur.negated,
          });
          i++;
          continue;
        }
        // Standalone Cyrillic single-letter units ("1.5 л", "12 в", "2 а", "2 м", "500 г")
        // Allow 'л' always (unambiguous); allow 'в'/'а'/'м'/'г' on non-negated terms with fallbackPair
        if (
          CYRILLIC_SINGLE_LETTER_UNITS.has(nextRaw) &&
          KNOWN_UNITS.has(unit) &&
          (nextRaw === 'л' || !cur.negated)
        ) {
          const num = cur.value.replace(',', '.');
          out.push({
            type: 'UNIT_WORD',
            value: `${num}${unit}`,
            raw: `${cur.value} ${next.value}`,
            fallbackPair: [num, nextRaw],
            negated: cur.negated,
          });
          i++;
          continue;
        }
      } else {
        const canon = canonicalizeSynonym(`${cur.value} ${next.value}`);
        if (canon) {
          out.push({
            type: 'WORD',
            value: canon,
            raw: `${cur.value} ${next.value}`,
            negated: cur.negated,
          });
          i++;
          continue;
        }
      }
    }
    out.push(cur);
  }
  return out;
}

function parsePriceNum(s) {
  const n = Number(String(s).replace(',', '.').replace(/[€$]/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function tryParseOperator(word, negated) {
  // Shorthand price comparisons: >100, >=100, <300, <=300 (with optional €/$)
  if (!negated) {
    const cmp = word.match(/^(>=|<=|>|<)(\d+(?:[.,]\d+)?)[€$]?$/);
    if (cmp) {
      const val = parsePriceNum(cmp[2]);
      if (val !== null) {
        return { type: 'PRICE', op: cmp[1], value: val };
      }
    }
  }

  // price:50..300 | price:50€..300€ | price:50-300 | price:>50 | price:<300 | price:100
  const priceMatch = word.match(/^(?:price|cena|цена):(.+)$/i);
  if (priceMatch) {
    const expr = priceMatch[1].replace(/[€$]/g, '');
    const range = expr.match(/^(\d*(?:[.,]\d+)?)(?:\.\.|-)(\d*(?:[.,]\d+)?)$/);
    if (range) {
      let min = range[1] ? parsePriceNum(range[1]) : null;
      let max = range[2] ? parsePriceNum(range[2]) : null;
      if (min !== null || max !== null) {
        // Auto-swap inverted ranges like price:500..100 -> 100..500
        if (min !== null && max !== null && min > max) {
          [min, max] = [max, min];
        }
        return { type: 'PRICE_RANGE', min, max, negated };
      }
    }
    const cmp = expr.match(/^(>=|<=|>|<)(\d+(?:[.,]\d+)?)$/);
    if (cmp) {
      const val = parsePriceNum(cmp[2]);
      if (val !== null) {
        return { type: 'PRICE', op: cmp[1], value: val, negated };
      }
    }
    const exact = parsePriceNum(expr);
    if (exact !== null) {
      return { type: 'PRICE', op: '<=', value: exact, negated };
    }
    // Invalid price syntax (e.g. price:abc): ignore gracefully instead of breaking whole search
    return { type: 'INVALID_OP', raw: word };
  }

  // shop:dateks,1a | -shop:joom,anete (diacritic-insensitive)
  const shopMatch = word.match(/^(?:shop|store|veikals|магаз):(.+)$/i);
  if (shopMatch) {
    const shops = shopMatch[1]
      .split(',')
      .map((s) => stripDiacritics(s).trim())
      .filter(Boolean);
    if (shops.length > 0) {
      return { type: 'SHOP', shops, negated };
    }
  }

  // rating>=4 | rating>4 | rating:>4 | rating:>=4 | rating<4 | rating:4.5+
  const ratingMatch = word.match(/^(?:rating|reitings|рейтинг)(?::(>=|<=|>|<)?|(>=|<=|>|<))(\d+(?:[.,]\d+)?)\+?$/i);
  if (ratingMatch) {
    const val = Number(ratingMatch[3].replace(',', '.'));
    if (Number.isFinite(val)) {
      const op = ratingMatch[1] || ratingMatch[2] || '>=';
      return { type: 'RATING', op, value: val, negated };
    }
  }

  // cat:ram | -cat:aksesuari
  const catMatch = word.match(/^(?:cat|category|kat):(.+)$/i);
  if (catMatch) {
    return { type: 'CATEGORY', value: stripDiacritics(catMatch[1]), negated };
  }

  // stock:yes / in:stock
  if (/^(?:stock:(?:yes|1|true)|in:stock)$/i.test(word)) {
    return { type: 'STOCK', negated };
  }

  // fast:yes / deliv:fast
  if (/^(?:fast:(?:yes|1|true)|deliv:fast|delivery:fast)$/i.test(word)) {
    return { type: 'FAST_DELIVERY', negated };
  }

  // pvn0:no / pvn0:yes / -pvn0
  if (negated && /^pvn0$/i.test(word)) {
    return { type: 'VAT_ZERO', expectVatZero: true, negated: true };
  }
  const pvnMatch = word.match(/^pvn0:(.+)$/i);
  if (pvnMatch) {
    const val = pvnMatch[1].toLowerCase();
    if (/^(?:no|false|0)$/.test(val)) {
      return { type: 'VAT_ZERO', expectVatZero: false, negated };
    }
    if (/^(?:yes|true|1)$/.test(val)) {
      return { type: 'VAT_ZERO', expectVatZero: true, negated };
    }
    return { type: 'INVALID_OP', raw: word };
  }

  // pickup:yes / pickup:no
  const pickupMatch = word.match(/^pickup:(.+)$/i);
  if (pickupMatch) {
    const val = pickupMatch[1].toLowerCase();
    if (/^(?:yes|true|1)$/.test(val)) {
      return { type: 'PICKUP', wantPickup: true, negated };
    }
    if (/^(?:no|false|0)$/.test(val)) {
      return { type: 'PICKUP', wantPickup: false, negated };
    }
    return { type: 'INVALID_OP', raw: word };
  }

  // days<=N | days<N | days:N | days:<=N | days:<N
  const daysMatch = word.match(/^days(?::(<=|<)?|(<=|<))(\d+)$/i);
  if (daysMatch) {
    const val = Number(daysMatch[3]);
    if (Number.isFinite(val) && val >= 0) {
      const op = daysMatch[1] || daysMatch[2] || '<=';
      return { type: 'DELIVERY_DAYS', op, value: val, negated };
    }
    return { type: 'INVALID_OP', raw: word };
  }
  if (/^days:/i.test(word)) {
    return { type: 'INVALID_OP', raw: word };
  }

  return null;
}

/**
 * Recursive descent parser with bounded recursion depth & resilience against stray `)`.
 */
export function parseQuery(raw, options = {}) {
  const allowRegex = options.allowRegex !== false;
  const tokens = lexQuery(raw).filter((t) => t.type !== 'INVALID_OP');
  let pos = 0;
  let warnings = [];

  function parseTopLevel() {
    const clauses = [];
    while (pos < tokens.length) {
      if (tokens[pos].type === 'RPAREN') {
        pos++; // skip stray closing paren instead of truncating trailing clauses!
        continue;
      }
      const expr = parseOr(0);
      if (expr) clauses.push(expr);
      else pos++;
    }
    if (clauses.length === 0) return null;
    if (clauses.length === 1) return clauses[0];
    return { type: 'AND', children: clauses };
  }

  function parseOr(depth) {
    if (depth > MAX_PARSE_DEPTH) return null;
    const branches = [parseAnd(depth)];
    while (pos < tokens.length && tokens[pos].type === 'OR') {
      pos++;
      const next = parseAnd(depth);
      if (next) branches.push(next);
    }
    const valid = branches.filter(Boolean);
    if (valid.length === 0) return null;
    if (valid.length === 1) return valid[0];
    return { type: 'OR', children: valid };
  }

  function parseAnd(depth) {
    if (depth > MAX_PARSE_DEPTH) return null;
    const items = [];
    while (pos < tokens.length && tokens[pos].type !== 'OR' && tokens[pos].type !== 'RPAREN') {
      const f = parseFactor(depth);
      if (f) items.push(f);
    }
    if (items.length === 0) return null;
    if (items.length === 1) return items[0];
    return { type: 'AND', children: items };
  }

  function parseFactor(depth) {
    if (pos >= tokens.length || depth > MAX_PARSE_DEPTH) return null;
    const tok = tokens[pos];

    if (tok.type === 'NOT_OP') {
      pos++;
      const inner = parseFactor(depth + 1);
      return inner ? { type: 'NOT', child: inner } : null;
    }

    if (tok.type === 'NOT_GROUP') {
      pos++;
      if (pos < tokens.length && tokens[pos].type === 'LPAREN') {
        pos++;
        const inner = parseOr(depth + 1);
        if (pos < tokens.length && tokens[pos].type === 'RPAREN') pos++;
        return inner ? { type: 'NOT', child: inner } : null;
      }
      return null;
    }

    if (tok.type === 'LPAREN') {
      pos++;
      const inner = parseOr(depth + 1);
      if (pos < tokens.length && tokens[pos].type === 'RPAREN') pos++;
      return inner;
    }

    pos++;
    const compiled = compileLeaf(tok, allowRegex, warnings);
    if (!compiled) return null;
    if (tok.negated) {
      return { type: 'NOT', child: compiled };
    }
    return compiled;
  }

  const ast = parseTopLevel();
  return {
    raw: String(raw || '').trim().slice(0, MAX_QUERY_LEN),
    tokens,
    ast,
    warnings,
    hasOperators: tokens.some(
      (t) =>
        t.negated ||
        t.type === 'NOT_OP' ||
        t.type === 'NOT_GROUP' ||
        t.type === 'OR' ||
        t.type === 'PHRASE' ||
        t.type === 'REGEX' ||
        t.type === 'PRICE' ||
        t.type === 'PRICE_RANGE' ||
        t.type === 'SHOP' ||
        t.type === 'RATING' ||
        t.type === 'CATEGORY' ||
        t.type === 'STOCK' ||
        t.type === 'FAST_DELIVERY' ||
        t.type === 'VAT_ZERO' ||
        t.type === 'PICKUP' ||
        t.type === 'DELIVERY_DAYS' ||
        t.type === 'LPAREN'
    ),
  };
}

function compileLeaf(tok, allowRegex, warnings) {
  if (tok.type === 'WORD') {
    const clean = stripDiacritics(tok.value)
      .replace(/(\d+),(\d{1,2})(?!\d)/g, '$1.$2')
      .replace(/(\d+)\s*[х×]\s*(\d+)/g, '$1x$2');

    // Exact bidirectional synonym check ("type-c" -> "usbc", "1080p" -> "fhd", "uhd" -> "4k")
    const syn = canonicalizeSynonym(clean);
    if (syn) {
      return { type: 'WORD', value: syn, compact: syn, parts: [syn], raw: tok.raw || tok.value };
    }

    // Single token number+unit like "16гб", "16gb", "3.5mm", "5600mt/s", "27''"
    const numUnit = clean.match(/^(\d+(?:\.\d+)?)([a-zа-я"'″”/]+)$/);
    if (numUnit) {
      const unit = normalizeUnit(numUnit[2]);
      if (KNOWN_UNITS.has(unit)) {
        return { type: 'UNIT_WORD', value: `${numUnit[1]}${unit}`, original: tok.raw || tok.value };
      }
    }

    // Slash RAM/storage specs like "18/256gb", "8/256гб", "16/1tb":
    // Require exact slash token OR explicit RAM+storage capacities ("18gb" + "256gb")
    // so "18/256gb" NEVER falsely matches "Apple iPhone 18 Pro 256GB"!
    const slashSpec = clean.match(/^(\d+(?:\.\d+)?)[/+](\d+(?:\.\d+)?)(gb|tb|mb|гб|тб|мб)$/);
    if (slashSpec) {
      const first = slashSpec[1];
      const second = slashSpec[2];
      const unit = normalizeUnit(slashSpec[3]);
      const firstNum = Number(first);
      const firstUnit = firstNum >= 1 && firstNum <= 128 && (unit === 'gb' || unit === 'tb') ? 'gb' : unit;
      return {
        type: 'SLASH_SPEC',
        slashToken: `${first}/${second}${unit}`,
        firstCap: `${first}${firstUnit}`,
        secondCap: `${second}${unit}`,
        raw: tok.raw || tok.value,
      };
    }

    // Compound kit with Cyrillic unit like "2x8гб"
    const compoundCyr = clean.replace(/(гб|тб|мб)(?=$|[^a-zа-я0-9])/g, (_, u) => normalizeUnit(u));
    const parts = cleanNonDecimalDots(compoundCyr)
      .replace(/[^a-zа-я0-9.]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const compact = compoundCyr.replace(/[^a-zа-я0-9.]+/g, '');

    // Ignore pure punctuation tokens (bare "-", "+", "/", "&") so they never wipe out 100% of results!
    if (!compact && parts.length === 0) return null;

    // Pre-diacritic stem for LV/RU morphological matching on single alpha words
    const rawSingle = String(tok.value || '').replace(
      /^[^a-zA-ZāčēģīķļņšūžĀČĒĢĪĶĻŅŠŪŽа-яА-ЯёЁ0-9]+|[^a-zA-ZāčēģīķļņšūžĀČĒĢĪĶĻŅŠŪŽа-яА-ЯёЁ0-9]+$/g,
      ''
    );
    const stem =
      rawSingle.length >= 4 && !/\d/.test(rawSingle) && !/[\s/\\-]/.test(rawSingle)
        ? stemToken(rawSingle)
        : '';

    return { type: 'WORD', value: compoundCyr, compact, parts, stem, raw: tok.raw || tok.value };
  }

  if (tok.type === 'UNIT_WORD') {
    return {
      type: 'UNIT_WORD',
      value: tok.value,
      original: tok.raw || tok.value,
      fallbackPair: tok.fallbackPair || null,
    };
  }

  if (tok.type === 'PHRASE') {
    const norm = normalizeForPhrase(tok.value);
    return norm ? { type: 'PHRASE', value: norm, raw: tok.value } : null;
  }

  if (tok.type === 'REGEX') {
    if (!allowRegex || !isSafeRegexPattern(tok.pattern)) {
      warnings.push(`Небезопасное регулярное выражение проигнорировано: /${tok.pattern}/`);
      return null;
    }
    try {
      return { type: 'REGEX', regex: new RegExp(tok.pattern, tok.flags) };
    } catch {
      warnings.push(`Ошибка в регулярном выражении: /${tok.pattern}/`);
      return null;
    }
  }

  return tok;
}

/**
 * Evaluate parsed query AST against an indexed product item.
 */
export function evaluateQuery(parsed, item, effectivePrice) {
  if (!parsed || !parsed.ast) return true;
  return evalNode(parsed.ast, item, effectivePrice ?? item.price, false);
}

function evalNode(node, item, price, inNot) {
  switch (node.type) {
    case 'AND':
      return node.children.every((c) => evalNode(c, item, price, inNot));
    case 'OR':
      return node.children.some((c) => evalNode(c, item, price, inNot));
    case 'NOT':
      return !evalNode(node.child, item, price, true);

    case 'UNIT_WORD':
      if (item._index.tokens.has(node.value)) return true;
      if (node.fallbackPair) {
        return (
          item._index.tokens.has(node.fallbackPair[0]) &&
          item._index.tokens.has(node.fallbackPair[1])
        );
      }
      return false;

    case 'SLASH_SPEC': {
      const toks = item._index.tokens;
      if (toks.has(node.slashToken)) return true;
      return toks.has(node.firstCap) && toks.has(node.secondCap);
    }

    case 'WORD': {
      const idx = item._index;
      if (idx.tokens.has(node.value) || (node.compact && idx.tokens.has(node.compact))) {
        return true;
      }
      // For hyphenated word+short-version compounds like "wifi-6", "wifi-6e", "usb-3.2", "ddr-5",
      // require the joined version token (node.compact) instead of loose non-adjacent parts
      // so "wifi-6" does NOT falsely match "Archer C6 Wi-Fi 5"!
      const isAlphaVersionCompound =
        node.parts.length === 2 &&
        /^[a-zа-я]+$/.test(node.parts[0]) &&
        /^\d{1,2}(?:\.\d+)?[a-z]?$/.test(node.parts[1]);
      if (node.parts.length > 1 && !isAlphaVersionCompound) {
        if (node.parts.every((p) => idx.tokens.has(p))) return true;
      }
      // For negated terms (-pro, -mini, -lite), avoid loose prefix/stem/fuzzy over-matching
      // so -pro never kills "Procesors" and -mini never kills "Alumīnija"!
      if (!inNot) {
        if (node.compact.length >= 3 && !/^\d+(?:\.\d+)?$/.test(node.compact)) {
          for (const t of idx.tokens) {
            if (t.startsWith(node.compact)) return true;
          }
          // Fallback substring ONLY for model-like codes containing a digit (e.g. "s921b" in "sms921b")
          if (node.compact.length >= 4 && /\d/.test(node.compact) && idx.phraseText.includes(node.compact)) {
            return true;
          }
        }
        // Pre-diacritic LV/RU stem match (never inside NOT or PHRASE)
        if (node.stem && node.stem.length >= 3 && idx.stems && idx.stems.has(node.stem)) {
          return true;
        }
        // Guarded O(L) OSA <= 1 typo match (len >= 5, no digits, brand-safe)
        if (node.compact.length >= 5 && !/\d/.test(node.compact)) {
          for (const t of idx.tokens) {
            if (isFuzzySafePair(node.compact, t) && isOsaLe1(node.compact, t)) {
              return true;
            }
          }
        }
      }
      return false;
    }

    case 'PHRASE': {
      if (!node.value) return true;
      // Space-padded word-boundary phrase check so "8gb" NEVER matches "128gb" and "pro" NEVER matches "processor"
      return ` ${item._index.phraseText} `.includes(` ${node.value} `);
    }

    case 'REGEX':
      return node.regex.test(`${item.title} ${item.category || ''} ${item.shop || ''}`);

    case 'PRICE': {
      if (price == null || !Number.isFinite(price)) return false;
      switch (node.op) {
        case '>': return price > node.value;
        case '>=': return price >= node.value;
        case '<': return price < node.value;
        case '<=': return price <= node.value;
        default: return true;
      }
    }

    case 'PRICE_RANGE': {
      if (price == null || !Number.isFinite(price)) return false;
      if (node.min != null && price < node.min) return false;
      if (node.max != null && price > node.max) return false;
      return true;
    }

    case 'SHOP': {
      const shopNorm = stripDiacritics(item.shop || '');
      const canonNorm = stripDiacritics(item.canonicalShop || '');
      return node.shops.some((s) => shopNorm.includes(s) || (canonNorm && canonNorm.includes(s)));
    }

    case 'RATING': {
      const r = item.rating ?? 0;
      switch (node.op) {
        case '>': return r > node.value;
        case '>=': return r >= node.value;
        case '<': return r < node.value;
        case '<=': return r <= node.value;
        default: return r >= node.value;
      }
    }

    case 'CATEGORY':
      return stripDiacritics(item.category || '').includes(node.value);

    case 'STOCK':
      return Boolean(item.inStock);

    case 'FAST_DELIVERY':
      return item.deliverySpeed === 'fast';

    case 'VAT_ZERO':
      return node.expectVatZero ? Boolean(item.isVatZero) : !item.isVatZero;

    case 'PICKUP':
      return node.wantPickup ? Boolean(item.pickupAvailable) : !item.pickupAvailable;

    case 'DELIVERY_DAYS': {
      const maxDays = item.deliveryDaysMax;
      if (maxDays == null || !Number.isFinite(maxDays)) return false;
      if (node.op === '<') return maxDays < node.value;
      return maxDays <= node.value;
    }

    default:
      return true;
  }
}

function collectPositiveTermsFromNode(node, state) {
  if (!node) return;
  switch (node.type) {
    case 'AND': {
      const local = { terms: [], hasWord: false };
      let firstOr = null;
      for (const c of node.children) {
        // Do NOT flatten OR sub-branches into AND when outer words exist ("rtx (4070 | 4070ti)" -> "rtx")
        if (c.type === 'OR') {
          if (!firstOr) firstOr = c;
        } else if (c.type !== 'NOT') {
          collectPositiveTermsFromNode(c, local);
        }
      }
      // If AND contains an OR and NO non-unit positive words (only operators or bare unit like 256gb),
      // keep the first OR branch's words rather than returning empty or bare "256gb"!
      if (!local.hasWord && firstOr && firstOr.children[0]) {
        const orFirst = { terms: [], hasWord: false };
        collectPositiveTermsFromNode(firstOr.children[0], orFirst);
        state.terms.push(...orFirst.terms, ...local.terms);
        if (orFirst.hasWord) state.hasWord = true;
      } else {
        state.terms.push(...local.terms);
        if (local.hasWord) state.hasWord = true;
      }
      break;
    }
    case 'OR':
      // Only reached when OR is the root (no outer required words): pick first branch's positive terms
      if (node.children[0]) collectPositiveTermsFromNode(node.children[0], state);
      break;
    case 'NOT':
      break;
    case 'WORD':
      state.terms.push(node.raw || node.value);
      state.hasWord = true;
      break;
    case 'UNIT_WORD':
      state.terms.push(node.original || node.value);
      break;
    case 'SLASH_SPEC':
      state.terms.push(node.raw || node.slashToken);
      break;
    case 'PHRASE':
      state.terms.push(node.raw || node.value);
      state.hasWord = true;
      break;
    default:
      break;
  }
}

/**
 * AST-based upstream query extractor safe to send to salidzini.lv / kurpirkt.lv.
 * Strips negations, operators, regexes, preserves original unit spelling (2.5", 5600mt/s),
 * and does NOT flatten OR branches into implicit AND:
 *   'rtx (4070 | 4070ti) -super -shop:joom price:400..700' -> 'rtx'
 *   'rtx 4070 -super -(ti | laptop) "12gb" price:400..700' -> 'rtx 4070 12gb'
 */
export function extractUpstreamQuery(raw) {
  const parsed = parseQuery(raw);
  if (!parsed.ast) return '';
  const state = { terms: [], hasWord: false };
  collectPositiveTermsFromNode(parsed.ast, state);
  return state.terms.join(' ').replace(/\s+/g, ' ').trim();
}

function extractMinPriceFromAst(node) {
  if (!node) return null;
  switch (node.type) {
    case 'NOT':
      return null;
    case 'AND': {
      let best = null;
      for (const c of node.children) {
        const v = extractMinPriceFromAst(c);
        if (v != null) best = best == null ? v : Math.max(best, v);
      }
      return best;
    }
    case 'OR': {
      // Only safe to send a server min price if EVERY OR-branch enforces a floor (take minimum!)
      let lowest = null;
      for (const c of node.children) {
        const v = extractMinPriceFromAst(c);
        if (v == null) return null;
        lowest = lowest == null ? v : Math.min(lowest, v);
      }
      return lowest;
    }
    case 'PRICE_RANGE':
      return node.min != null && node.min >= 1 ? node.min : null;
    case 'PRICE':
      return (node.op === '>' || node.op === '>=') && node.value >= 1 ? node.value : null;
    default:
      return null;
  }
}

/**
 * AST-based server min-price extractor: respects NOT_GROUP `-(price:500..900)` and OR branches!
 */
export function extractMinPriceFromQuery(raw) {
  const parsed = parseQuery(raw);
  const val = extractMinPriceFromAst(parsed.ast);
  return val != null && val >= 1 ? Math.floor(val) : null;
}
