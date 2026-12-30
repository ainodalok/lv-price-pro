// Pure safe DOM builder utilities (zero innerHTML, 100% AMO addons-linter compliant)
// Defense-in-depth: strips control whitespace, blocks protocol-relative // / /\,
// restricts data:image/* to <img> only, blocks dangerous attrs & unsafe SVG tags.

const SVG_NS = 'http://www.w3.org/2000/svg';
const SAFE_SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g']);

function isLocalTestHost() {
  try {
    const h = window.location.hostname;
    return h === '127.0.0.1' || h === 'localhost';
  } catch {
    return false;
  }
}

export function safeUrl(url, allowDataImage = false) {
  const s = String(url || '').replace(/[\u0000-\u001f]/g, '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) return s;
  if (allowDataImage) {
    if (/^data:image\/(?:png|jpeg|webp|gif);/i.test(s)) return s;
    if (isLocalTestHost() && /^data:image\/svg\+xml;/i.test(s)) return s;
  }
  return '';
}

export function appendChildren(parent, children) {
  for (const child of children) {
    if (child == null || child === false || child === true) continue;
    if (Array.isArray(child)) {
      appendChildren(parent, child);
    } else if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }
}

const BLOCKED_ATTRS = new Set(['srcdoc', 'formaction', 'action', 'srcset', 'data', 'xlink:href']);

export function h(tag, props = null, ...children) {
  const tagLower = String(tag || '').toLowerCase();
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      const lower = k.toLowerCase();
      if (k === 'className' || lower === 'class') {
        el.className = String(v);
      } else if (lower === 'style' && typeof v === 'object') {
        Object.assign(el.style, v);
      } else if (lower === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv != null) el.dataset[dk] = String(dv);
        }
      } else if (lower.startsWith('on')) {
        if (typeof v === 'function') {
          el.addEventListener(lower.slice(2), v);
        }
        // Never allow string-valued inline event handler attributes
      } else if (BLOCKED_ATTRS.has(lower)) {
        continue;
      } else if (lower === 'value') {
        el.value = String(v);
      } else if (lower === 'checked' || lower === 'disabled' || lower === 'selected' || lower === 'autofocus') {
        el[lower] = Boolean(v);
        if (v) el.setAttribute(lower, '');
      } else if (lower === 'referrerpolicy') {
        el.referrerPolicy = String(v);
        el.setAttribute('referrerpolicy', String(v));
      } else if (lower === 'href') {
        const clean = safeUrl(v, false);
        if (clean) el.setAttribute('href', clean);
      } else if (lower === 'src') {
        const clean = safeUrl(v, tagLower === 'img');
        if (clean) el.setAttribute('src', clean);
      } else {
        el.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  appendChildren(el, children);
  return el;
}

export function mountChildren(container, ...children) {
  if (!container) return;
  container.textContent = '';
  appendChildren(container, children);
}

export function svgEl(tag, attrs = {}, ...children) {
  const cleanTag = String(tag || '').toLowerCase();
  if (!SAFE_SVG_TAGS.has(cleanTag)) return null;
  const el = document.createElementNS(SVG_NS, cleanTag);
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null) continue;
      const lower = k.toLowerCase();
      if (lower.startsWith('on') || lower === 'href' || lower === 'xlink:href') continue;
      el.setAttribute(k, String(v));
    }
  }
  for (const c of children) {
    if (c instanceof Node) el.appendChild(c);
  }
  return el;
}
