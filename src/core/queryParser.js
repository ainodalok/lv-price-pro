// Google-style boolean query parser & evaluator
// Supports:
//   word                      - smart token / compound / prefix match
//   "exact phrase"            - normalized exact phrase match
//   -word / -"phrase"         - exclusion (NOT)
//   (a | b) / a OR b          - grouping & logical OR
//   /regex/i                  - regular expression against title+category
//   price:50..300 / >50 / <300 / >=100 / <=200
//   shop:dateks,1a / -shop:joom,anete
//   rating>=4 / rating:4.5
//   cat:ram / -cat:aksesuari
//   stock:yes / fast:yes

import { KNOWN_UNITS } from './constants.js';
import { normalizeForPhrase, normalizeUnit, stripDiacritics } from './tokenizer.js';

/**
 * Lex raw query string into structured tokens.
 */
function lexQuery(raw) {
  const tokens = [];
  const src = String(raw || '').trim();
  let i = 0;

  while (i < src.length) {
    // Skip whitespace
    if (/\s/.test(src[i])) {
      i++;
      continue;
    }

    // Parentheses and pipe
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

    // Negation prefix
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

    // Regex literal /pattern/flags
    if (src[i] === '/') {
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
      if (foundEnd && j > start) {
        const pattern = src.slice(start, j);
        j++;
        let flags = '';
        while (j < src.length && /[gimsuy]/.test(src[j])) {
          flags += src[j++];
        }
        if (!flags.includes('i')) flags += 'i';
        i = j;
        tokens.push({ type: 'REGEX', pattern, flags, negated });
        continue;
      }
    }

    // Read bare word / operator token until whitespace or ()|
    let word = '';
    while (i < src.length && !/[\s()|]/.test(src[i])) {
      // Allow quoted value after operator like shop:"220.lv"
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
      continue; // implicit AND
    }

    // Check structured operators
    const op = tryParseOperator(word, negated);
    if (op) {
      tokens.push(op);
    } else {
      tokens.push({ type: 'WORD', value: word, negated });
    }
  }

  return collapseAdjacentUnits(tokens);
}

/**
 * Merge adjacent NUMBER + UNIT tokens like `8` `gb` or `8` `гб` into a single UNIT_WORD `8gb`,
 * so `8 gb` matches `8GB`/`8 GB`/`2x8GB`/`8/256GB` without falsely matching `8-core ... 512GB`.
 */
function collapseAdjacentUnits(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    const next = tokens[i + 1];
    if (
      cur.type === 'WORD' &&
      next &&
      next.type === 'WORD' &&
      !next.negated &&
      /^\d+(?:[.,]\d+)?$/.test(cur.value)
    ) {
      const unit = normalizeUnit(next.value);
      if (KNOWN_UNITS.has(unit)) {
        const num = cur.value.replace(',', '.');
        out.push({
          type: 'UNIT_WORD',
          value: `${num}${unit}`,
          raw: `${cur.value} ${next.value}`,
          negated: cur.negated,
        });
        i++; // skip next
        continue;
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
  // Shorthand price comparisons: >100, >=100, <300, <=300
  if (!negated) {
    const cmp = word.match(/^(>=|<=|>|<)(\d+(?:[.,]\d+)?)[€]?$/);
    if (cmp) {
      const val = parsePriceNum(cmp[2]);
      if (val !== null) {
        return { type: 'PRICE', op: cmp[1], value: val };
      }
    }
  }

  // price:50..300 | price:50-300 | price:>50 | price:<300 | price:100
  const priceMatch = word.match(/^(?:price|cena|цена):(.+)$/i);
  if (priceMatch) {
    const expr = priceMatch[1];
    const range = expr.match(/^(\d*(?:[.,]\d+)?)(?:\.\.|-)(\d*(?:[.,]\d+)?)$/);
    if (range) {
      const min = range[1] ? parsePriceNum(range[1]) : null;
      const max = range[2] ? parsePriceNum(range[2]) : null;
      if (min !== null || max !== null) {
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
  }

  // shop:dateks,1a | -shop:joom,anete
  const shopMatch = word.match(/^(?:shop|store|veikals|магаз):(.+)$/i);
  if (shopMatch) {
    const shops = shopMatch[1]
      .split(',')
      .map((s) => s.toLowerCase().trim())
      .filter(Boolean);
    if (shops.length > 0) {
      return { type: 'SHOP', shops, negated };
    }
  }

  // rating>=4 | rating:4 | rating:4.5+
  const ratingMatch = word.match(/^(?:rating|reitings|рейтинг)(?:>=|:)(\d+(?:[.,]\d+)?)\+?$/i);
  if (ratingMatch) {
    const val = Number(ratingMatch[1].replace(',', '.'));
    if (Number.isFinite(val)) {
      return { type: 'RATING', min: val, negated };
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
 * Recursive descent parser:
 *   expr := orExpr
 *   orExpr := andExpr ( OR andExpr )*
 *   andExpr := factor+
 *   factor := LPAREN expr RPAREN | NOT_GROUP LPAREN expr RPAREN | LEAF
 */
export function parseQuery(raw) {
  const tokens = lexQuery(raw);
  let pos = 0;

  // Separate global meta-filters vs boolean text AST
  // Actually keep everything inside the AST so even -(shop:joom) or (a | b) works seamlessly!
  function parseOr() {
    const branches = [parseAnd()];
    while (pos < tokens.length && tokens[pos].type === 'OR') {
      pos++;
      const next = parseAnd();
      if (next) branches.push(next);
    }
    const valid = branches.filter(Boolean);
    if (valid.length === 0) return null;
    if (valid.length === 1) return valid[0];
    return { type: 'OR', children: valid };
  }

  function parseAnd() {
    const items = [];
    while (pos < tokens.length && tokens[pos].type !== 'OR' && tokens[pos].type !== 'RPAREN') {
      const f = parseFactor();
      if (f) items.push(f);
    }
    if (items.length === 0) return null;
    if (items.length === 1) return items[0];
    return { type: 'AND', children: items };
  }

  function parseFactor() {
    if (pos >= tokens.length) return null;
    const tok = tokens[pos];

    if (tok.type === 'NOT_GROUP') {
      pos++;
      if (pos < tokens.length && tokens[pos].type === 'LPAREN') {
        pos++;
        const inner = parseOr();
        if (pos < tokens.length && tokens[pos].type === 'RPAREN') pos++;
        return inner ? { type: 'NOT', child: inner } : null;
      }
      return null;
    }

    if (tok.type === 'LPAREN') {
      pos++;
      const inner = parseOr();
      if (pos < tokens.length && tokens[pos].type === 'RPAREN') pos++;
      return inner;
    }

    pos++;
    const compiled = compileLeaf(tok);
    if (tok.negated) {
      return { type: 'NOT', child: compiled };
    }
    return compiled;
  }

  const ast = parseOr();
  return {
    raw: String(raw || '').trim(),
    tokens,
    ast,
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

function compileLeaf(tok) {
  if (tok.type === 'WORD') {
    const clean = stripDiacritics(tok.value).replace(/(\d+),(\d{1,2})(?!\d)/g, '$1.$2');
    // Check if single token is itself number+unit like "16гб" or "16gb" or "3.5mm"
    const numUnit = clean.match(/^(\d+(?:\.\d+)?)([a-zа-я"]+)$/);
    if (numUnit) {
      const unit = normalizeUnit(numUnit[2]);
      if (KNOWN_UNITS.has(unit)) {
        return { type: 'UNIT_WORD', value: `${numUnit[1]}${unit}`, original: clean };
      }
    }
    // Check if word contains punctuation separators like "usb-c" or "8/256gb" or "rog-strix"
    const parts = clean
      .replace(/(?<!\d)\.(?!\d)|(?<=\d)\.(?!\d)|(?<!\d)\.(?=\d)/g, ' ')
      .replace(/[^a-zа-я0-9.]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const compact = clean.replace(/[^a-zа-я0-9.]+/g, '');
    return { type: 'WORD', value: clean, compact, parts };
  }

  if (tok.type === 'UNIT_WORD') {
    return { type: 'UNIT_WORD', value: tok.value, original: tok.raw };
  }

  if (tok.type === 'PHRASE') {
    return { type: 'PHRASE', value: normalizeForPhrase(tok.value) };
  }

  if (tok.type === 'REGEX') {
    try {
      return { type: 'REGEX', regex: new RegExp(tok.pattern, tok.flags) };
    } catch {
      return { type: 'WORD', value: stripDiacritics(tok.pattern), compact: stripDiacritics(tok.pattern), parts: [stripDiacritics(tok.pattern)] };
    }
  }

  return tok;
}

/**
 * Evaluate parsed query AST against an indexed product item.
 * `effectivePrice` may include delivery if the user enabled that option.
 */
export function evaluateQuery(parsed, item, effectivePrice) {
  if (!parsed || !parsed.ast) return true;
  return evalNode(parsed.ast, item, effectivePrice ?? item.price);
}

function evalNode(node, item, price) {
  switch (node.type) {
    case 'AND':
      return node.children.every((c) => evalNode(c, item, price));
    case 'OR':
      return node.children.some((c) => evalNode(c, item, price));
    case 'NOT':
      return !evalNode(node.child, item, price);

    case 'UNIT_WORD':
      return item._index.tokens.has(node.value);

    case 'WORD': {
      const idx = item._index;
      // Direct token match
      if (idx.tokens.has(node.value) || (node.compact && idx.tokens.has(node.compact))) {
        return true;
      }
      // If word had punctuation (e.g., "rog-strix" or "2x8gb"), check all sub-parts exist
      if (node.parts.length > 1) {
        if (node.parts.every((p) => idx.tokens.has(p))) return true;
      }
      // Prefix/substring match for longer words (length >= 3, non-pure-numeric)
      if (node.compact.length >= 3 && !/^\d+(?:\.\d+)?$/.test(node.compact)) {
        for (const t of idx.tokens) {
          if (t.startsWith(node.compact)) return true;
        }
        // Fallback substring in phraseText for partial model codes (e.g. "s921b" in "sms921b")
        if (node.compact.length >= 4 && idx.phraseText.includes(node.compact)) {
          return true;
        }
      }
      return false;
    }

    case 'PHRASE': {
      if (!node.value) return true;
      return item._index.phraseText.includes(node.value);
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
      const shopLower = (item.shop || '').toLowerCase();
      return node.shops.some((s) => shopLower.includes(s));
    }

    case 'RATING':
      return (item.rating ?? 0) >= node.min;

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

/**
 * Extract a clean base search query safe to send to salidzini.lv / kurpirkt.lv.
 * Strips negations, price/shop/rating/cat/stock/fast operators, regexes, and parens.
 * Example: 'rtx 4070 -super -shop:joom price:400..700 "12gb"' -> 'rtx 4070 12gb'
 */
export function extractUpstreamQuery(raw) {
  const tokens = lexQuery(raw);
  const parts = [];
  let skipDepth = 0;
  let pendingNotGroup = false;

  for (const t of tokens) {
    if (t.type === 'NOT_GROUP') {
      pendingNotGroup = true;
      continue;
    }
    if (t.type === 'LPAREN') {
      if (pendingNotGroup) {
        pendingNotGroup = false;
        skipDepth++;
      } else if (skipDepth > 0) {
        skipDepth++;
      }
      continue;
    }
    pendingNotGroup = false;
    if (t.type === 'RPAREN') {
      if (skipDepth > 0) skipDepth--;
      continue;
    }
    if (skipDepth > 0 || t.negated) continue;

    if (t.type === 'WORD') {
      parts.push(t.value);
    } else if (t.type === 'UNIT_WORD') {
      parts.push(t.value);
    } else if (t.type === 'PHRASE') {
      parts.push(t.value);
    }
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Extract an explicit minimum price floor from operators like `price:500..2000`, `>500`, `>=300`
 * so we can pass it directly to the upstream server (`cn=` / `p1=`) and skip pages of €1 accessories.
 */
export function extractMinPriceFromQuery(raw) {
  const tokens = lexQuery(raw);
  let minPrice = null;
  for (const t of tokens) {
    if (t.negated) continue;
    if (t.type === 'PRICE_RANGE' && t.min != null && t.min > 0) {
      minPrice = minPrice == null ? t.min : Math.max(minPrice, t.min);
    } else if (t.type === 'PRICE' && (t.op === '>' || t.op === '>=') && t.value > 0) {
      minPrice = minPrice == null ? t.value : Math.max(minPrice, t.value);
    }
  }
  return minPrice != null ? Math.floor(minPrice) : null;
}
