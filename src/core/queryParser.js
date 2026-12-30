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
import {
  canonicalizeSynonym,
  cleanNonDecimalDots,
  normalizeForPhrase,
  normalizeUnit,
  stripDiacritics,
} from './tokenizer.js';

const MAX_QUERY_LEN = 512;
const MAX_PARSE_DEPTH = 32;
const MAX_REGEX_LEN = 120;

/**
 * Reject regex patterns prone to catastrophic backtracking (ReDoS):
 * - length > 120
 * - backreferences (\1..\9)
 * - lookaround assertions (lookahead / lookbehind)
 * - nested quantifiers like (a+)+, (a*)*, (a|aa)+, (.*a){20}
 * - huge bounded repetitions like {100,} or {1,999}
 */
export function isSafeRegexPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_REGEX_LEN) {
    return false;
  }
  // Reject backreferences & lookarounds
  if (/\\[1-9]/.test(pattern)) return false;
  if (/\(\?[=!<]/.test(pattern)) return false;
  // Reject huge quantifier bounds (> 30)
  const bounds = pattern.match(/\{(\d+)(?:,(\d*))?\}/g);
  if (bounds) {
    for (const b of bounds) {
      const m = b.match(/\{(\d+)(?:,(\d*))?\}/);
      if (Number(m[1]) > 30 || (m[2] && Number(m[2]) > 30)) return false;
    }
  }
  // Reject nested quantifiers: group containing a quantifier (+, *, {) followed by another quantifier
  if (/\([^)]*(?:[+*]|\{\d+,?\d*\})[^)]*\)\s*(?:[+*?]|\{\d+)/.test(pattern)) {
    return false;
  }
  // Reject quantified alternation inside group followed by quantifier: (a|b)+ or (a|ab)*
  if (/\([^)]*\|[^)]*\)\s*(?:[+*]|\{\d+)/.test(pattern)) {
    return false;
  }
  return true;
}

/**
 * Lex raw query string into structured tokens.
 */
function lexQuery(raw) {
  const tokens = [];
  const src = String(raw || '').trim().slice(0, MAX_QUERY_LEN);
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

    // Quoted exact phrase "..."
    if (src[i] === '"') {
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

    // Ignore incomplete trailing operator prefixes while user is actively typing ("shop:", "price:", "cat:", "-")
    if (/^(?:price|cena|цена|shop|store|veikals|магаз|rating|reitings|рейтинг|cat|category|kat):$/i.test(word)) {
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

/**
 * Merge adjacent NUMBER + UNAMBIGUOUS UNIT tokens ("8" "gb" -> "8gb", "8" "гб" -> "8gb")
 * and two-word tech synonyms ("usb" "c" -> "usbc", "full" "hd" -> "fhd", "wi" "fi" -> "wifi").
 * Does NOT collapse single-letter ambiguous words ("15 в", "15 a", "2024 г") across a space!
 */
function collapseAdjacentTokens(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    const next = tokens[i + 1];
    if (cur.type === 'WORD' && next && next.type === 'WORD' && !next.negated) {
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
          out.push({
            type: 'UNIT_WORD',
            value: `${num}${unit}`,
            raw: `${cur.value} ${next.value}`,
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

  // rating>=4 | rating>4 | rating<4 | rating:4.5+
  const ratingMatch = word.match(/^(?:rating|reitings|рейтинг)(>=|<=|>|<|:)(\d+(?:[.,]\d+)?)\+?$/i);
  if (ratingMatch) {
    const val = Number(ratingMatch[2].replace(',', '.'));
    if (Number.isFinite(val)) {
      const op = ratingMatch[1] === ':' ? '>=' : ratingMatch[1];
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
        t.type === 'LPAREN'
    ),
  };
}

function compileLeaf(tok, allowRegex, warnings) {
  if (tok.type === 'WORD') {
    const clean = stripDiacritics(tok.value)
      .replace(/(\d+),(\d{1,2})(?!\d)/g, '$1.$2')
      .replace(/(\d+)\s*[х×]\s*(\d+)/g, '$1x$2');

    // Bidirectional synonym check ("type-c" -> "usbc", "1080p" -> "fhd", "uhd" -> "4k")
    const syn = canonicalizeSynonym(clean);
    if (syn) {
      return { type: 'WORD', value: syn, compact: syn, parts: [syn], raw: tok.value };
    }

    // Single token number+unit like "16гб", "16gb", "3.5mm", "5600mt/s", "27''"
    const numUnit = clean.match(/^(\d+(?:\.\d+)?)([a-zа-я"'″”/]+)$/);
    if (numUnit) {
      const unit = normalizeUnit(numUnit[2]);
      if (KNOWN_UNITS.has(unit)) {
        return { type: 'UNIT_WORD', value: `${numUnit[1]}${unit}`, original: clean };
      }
    }

    // Compound slash/kit with Cyrillic unit like "8/256гб" or "2x8гб"
    const compoundCyr = clean.replace(/(гб|тб|мб)(?=$|[^a-zа-я0-9])/g, (_, u) => normalizeUnit(u));
    const parts = cleanNonDecimalDots(compoundCyr)
      .replace(/[^a-zа-я0-9.]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const compact = compoundCyr.replace(/[^a-zа-я0-9.]+/g, '');

    // Ignore pure punctuation tokens (bare "-", "+", "/", "&") so they never wipe out 100% of results!
    if (!compact && parts.length === 0) return null;

    return { type: 'WORD', value: compoundCyr, compact, parts, raw: tok.value };
  }

  if (tok.type === 'UNIT_WORD') {
    return { type: 'UNIT_WORD', value: tok.value, original: tok.raw };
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
      return item._index.tokens.has(node.value);

    case 'WORD': {
      const idx = item._index;
      if (idx.tokens.has(node.value) || (node.compact && idx.tokens.has(node.compact))) {
        return true;
      }
      if (node.parts.length > 1) {
        if (node.parts.every((p) => idx.tokens.has(p))) return true;
      }
      // For negated terms (-pro, -mini, -lite), avoid loose prefix/substring over-matching
      // so -pro never kills "Procesors" and -mini never kills "Alumīnija"!
      if (!inNot && node.compact.length >= 3 && !/^\d+(?:\.\d+)?$/.test(node.compact)) {
        for (const t of idx.tokens) {
          if (t.startsWith(node.compact)) return true;
        }
        // Fallback substring ONLY for model-like codes containing a digit (e.g. "s921b" in "sms921b")
        if (node.compact.length >= 4 && /\d/.test(node.compact) && idx.phraseText.includes(node.compact)) {
          return true;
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
      return node.shops.some((s) => shopNorm.includes(s));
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

    default:
      return true;
  }
}

function collectPositiveTermsFromNode(node, out) {
  if (!node) return;
  switch (node.type) {
    case 'AND':
      for (const c of node.children) {
        // Do NOT flatten OR sub-branches into AND! (e.g. "rtx (4070 | 4070ti)" -> sends "rtx")
        if (c.type !== 'OR' && c.type !== 'NOT') {
          collectPositiveTermsFromNode(c, out);
        }
      }
      break;
    case 'OR':
      // Only reached when OR is the root (no outer required words): pick first branch's positive terms
      if (node.children[0]) collectPositiveTermsFromNode(node.children[0], out);
      break;
    case 'NOT':
      break;
    case 'WORD':
      out.push(node.raw || node.value);
      break;
    case 'UNIT_WORD':
      out.push(node.value);
      break;
    case 'PHRASE':
      out.push(node.raw || node.value);
      break;
    default:
      break;
  }
}

/**
 * AST-based upstream query extractor safe to send to salidzini.lv / kurpirkt.lv.
 * Strips negations, operators, regexes, and does NOT flatten OR branches into implicit AND:
 *   'rtx (4070 | 4070ti) -super -shop:joom price:400..700' -> 'rtx'
 *   'rtx 4070 -super -(ti | laptop) "12gb" price:400..700' -> 'rtx 4070 12gb'
 */
export function extractUpstreamQuery(raw) {
  const parsed = parseQuery(raw);
  if (!parsed.ast) return '';
  const parts = [];
  collectPositiveTermsFromNode(parsed.ast, parts);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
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
