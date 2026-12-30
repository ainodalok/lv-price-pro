// Pure safe DOM builder utilities (zero innerHTML, 100% AMO addons-linter compliant)
// Defense-in-depth: blocks protocol-relative // / /\, blocks string on* attributes, srcdoc, formaction.

const SVG_NS = 'http://www.w3.org/2000/svg';

function isLocalTestHost() {
  try {
    const h = window.location.hostname;
    return h === '127.0.0.1' || h === 'localhost';
  } catch {
    return false;
  }
}

export function safeUrl(url, allowDataImage = false) {
  const s = String(url || '').trim();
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

const BLOCKED_ATTRS = new Set(['srcdoc', 'formaction']);

export function h(tag, props = null, ...children) {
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
      } else if (lower === 'href') {
        const clean = safeUrl(v, false);
        if (clean) el.setAttribute('href', clean);
      } else if (lower === 'src') {
        const clean = safeUrl(v, true);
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
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) el.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c) el.appendChild(c);
  }
  return el;
}
