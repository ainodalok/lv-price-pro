// Pure safe DOM builder utilities (zero innerHTML, 100% AMO addons-linter compliant)

const SVG_NS = 'http://www.w3.org/2000/svg';

export function safeUrl(url, allowDataImage = false) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s;
  if (allowDataImage && /^data:image\/(?:svg\+xml|png|jpeg|webp|gif);/i.test(s)) return s;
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

export function h(tag, props = null, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'className' || k === 'class') {
        el.className = String(v);
      } else if (k === 'style' && typeof v === 'object') {
        Object.assign(el.style, v);
      } else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv != null) el.dataset[dk] = String(dv);
        }
      } else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'value') {
        el.value = String(v);
      } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'autofocus') {
        el[k] = Boolean(v);
        if (v) el.setAttribute(k, '');
      } else if (k === 'href') {
        const clean = safeUrl(v, false);
        if (clean) el.setAttribute('href', clean);
      } else if (k === 'src') {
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
