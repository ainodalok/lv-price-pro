// Desktop hover-zoom preview (smart viewport clamping, progressive thumb->hi-res swap, zero blank-box flash)
// + Mobile/Keyboard/Click Lightbox. Pure DOM APIs (zero innerHTML).

import { h, safeUrl } from './dom.js';

const BLANK_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function releaseDecodedImage(img) {
  if (!img) return;
  img.onload = null;
  img.onerror = null;
  img.src = BLANK_GIF;
  img.removeAttribute('src');
}

export class HoverZoomController {
  constructor(shadowRoot, getEnabled) {
    this.root = shadowRoot;
    this.getEnabled = getEnabled;
    this.popover = null;
    this.popImg = null;
    this.popCaption = null;
    this.popPrice = null;
    this.lightbox = null;
    this.lbImgWrap = null;
    this.lbImg = null;
    this.lbTitle = null;
    this.lbShop = null;
    this.lbPrice = null;
    this.lbLink = null;
    this.activeTarget = null;
    this.hideTimer = null;
    this._popToken = 0;
    this._lbToken = 0;

    this._onWindowScroll = () => this.hidePopover();
    this._onWindowKeydown = (e) => {
      if (e.key === 'Escape') {
        this.hidePopover();
        this.closeLightbox();
      }
    };

    this.initElements();
    this.bindEvents();
  }

  initElements() {
    this.popImg = h('img', {
      className: 'lvpp-zoom-img',
      alt: '',
      referrerPolicy: 'no-referrer',
    });
    this.popCaption = h('div', { className: 'lvpp-zoom-caption' });
    this.popPrice = h('div', { className: 'lvpp-zoom-price' });
    this.popover = h(
      'div',
      { className: 'lvpp-zoom-pop' },
      h('div', { className: 'lvpp-zoom-img-wrap' }, this.popImg),
      h('div', { className: 'lvpp-zoom-meta' }, this.popCaption, this.popPrice)
    );
    this.root.appendChild(this.popover);

    this.lbImg = h('img', {
      className: 'lvpp-lightbox-img',
      alt: '',
      referrerPolicy: 'no-referrer',
    });
    this.lbImgWrap = h('div', { className: 'lvpp-lightbox-img-wrap' }, this.lbImg);
    this.lbTitle = h('div', { className: 'lvpp-lightbox-title' });
    this.lbShop = h('span', { className: 'lvpp-lightbox-shop' });
    this.lbPrice = h('span', { className: 'lvpp-lightbox-price' });
    this.lbLink = h(
      'a',
      {
        className: 'lvpp-btn lvpp-btn-primary lvpp-lightbox-link',
        target: '_blank',
        rel: 'nofollow noopener noreferrer',
      },
      'Открыть в магазине ↗'
    );

    this.lightbox = h(
      'div',
      { className: 'lvpp-lightbox' },
      h(
        'div',
        { className: 'lvpp-lightbox-card' },
        h('button', { className: 'lvpp-lightbox-close', type: 'button', 'aria-label': 'Закрыть' }, '✕'),
        this.lbImgWrap,
        h(
          'div',
          { className: 'lvpp-lightbox-info' },
          this.lbTitle,
          h('div', { className: 'lvpp-lightbox-row' }, this.lbShop, this.lbPrice),
          this.lbLink
        )
      )
    );
    this.root.appendChild(this.lightbox);

    this.lightbox.addEventListener('click', (e) => {
      if (e.target === this.lightbox || e.target.closest('.lvpp-lightbox-close')) {
        this.closeLightbox();
      }
    });
  }

  _extractPayload(thumb) {
    return {
      zoomSrc: thumb.getAttribute('data-zoom-src') || '',
      thumbSrc: thumb.getAttribute('data-thumb-src') || '',
      title: thumb.getAttribute('data-zoom-title') || '',
      price: thumb.getAttribute('data-zoom-price') || '',
      shop: thumb.getAttribute('data-zoom-shop') || '',
      url: thumb.getAttribute('data-zoom-url') || '',
    };
  }

  _openFromThumb(thumb) {
    this.hidePopover();
    this.openLightbox(this._extractPayload(thumb));
  }

  bindEvents() {
    // Rely strictly on e.pointerType === 'mouse' so hybrid touchscreens never permanently break hover-zoom
    this.root.addEventListener('pointerover', (e) => {
      if (e.pointerType !== 'mouse' || !this.getEnabled()) return;
      const thumb = e.target?.closest?.('.lvpp-thumb-btn, [data-zoom-src]');
      if (!thumb) return;
      const src = thumb.getAttribute('data-zoom-src') || thumb.getAttribute('data-thumb-src');
      if (!src) return;
      clearTimeout(this.hideTimer);
      this.activeTarget = thumb;
      this.showPopover(thumb, e.clientX, e.clientY);
    });

    this.root.addEventListener('pointermove', (e) => {
      if (!this.activeTarget || e.pointerType !== 'mouse') return;
      // Guard against detached node if background page load re-rendered the list mid-hover
      if (!this.activeTarget.isConnected) {
        this.hidePopover();
        return;
      }
      this.positionPopover(e.clientX, e.clientY);
    });

    this.root.addEventListener('pointerout', (e) => {
      if (!this.activeTarget) return;
      const leftThumb = e.target?.closest?.('.lvpp-thumb-btn, [data-zoom-src]');
      if (leftThumb === this.activeTarget) {
        const rel = e.relatedTarget?.closest?.('.lvpp-thumb-btn, [data-zoom-src]');
        if (rel !== this.activeTarget) {
          this.hideTimer = setTimeout(() => this.hidePopover(), 40);
        }
      }
    });

    this.root.addEventListener('click', (e) => {
      const thumb = e.target?.closest?.('.lvpp-thumb-btn, [data-zoom-src]');
      if (!thumb) return;
      if (!thumb.getAttribute('data-zoom-src') && !thumb.getAttribute('data-thumb-src')) return;
      e.preventDefault();
      e.stopPropagation();
      this._openFromThumb(thumb);
    });

    this.root.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const thumb = e.target?.closest?.('.lvpp-thumb-btn, [data-zoom-src]');
      if (!thumb) return;
      if (!thumb.getAttribute('data-zoom-src') && !thumb.getAttribute('data-thumb-src')) return;
      e.preventDefault();
      e.stopPropagation();
      this._openFromThumb(thumb);
    });

    window.addEventListener('scroll', this._onWindowScroll, { passive: true });
    window.addEventListener('keydown', this._onWindowKeydown);
  }

  destroy() {
    clearTimeout(this.hideTimer);
    this._popToken++;
    this._lbToken++;
    this.hidePopover();
    this.closeLightbox();
    window.removeEventListener('scroll', this._onWindowScroll);
    window.removeEventListener('keydown', this._onWindowKeydown);
  }

  _loadProgressiveImage(imgEl, { zoomSrc, thumbSrc, isCurrent, onBothFailed }) {
    const cleanZoom = safeUrl(zoomSrc, true);
    const cleanThumb = safeUrl(thumbSrc, true);
    const initialSrc = cleanThumb || cleanZoom;
    if (!initialSrc) {
      onBothFailed?.();
      return false;
    }

    imgEl.referrerPolicy = 'no-referrer';
    imgEl.style.display = '';
    imgEl.onerror = () => {
      if (!isCurrent()) return;
      const cur = imgEl.getAttribute('src') || '';
      if (cleanThumb && cur !== cleanThumb) {
        imgEl.setAttribute('src', cleanThumb);
      } else {
        onBothFailed?.();
      }
    };

    if (imgEl.getAttribute('src') !== initialSrc) {
      imgEl.setAttribute('src', initialSrc);
    }

    if (cleanZoom && cleanZoom !== initialSrc) {
      const preload = new Image();
      preload.referrerPolicy = 'no-referrer';
      preload.onload = () => {
        if (!isCurrent()) return;
        if (preload.naturalWidth > 0) {
          imgEl.setAttribute('src', cleanZoom);
        }
      };
      preload.onerror = () => {
        // Silently keep cached thumbnail without flashing a white box
      };
      preload.src = cleanZoom;
    }
    return true;
  }

  showPopover(thumb, cx, cy) {
    const token = ++this._popToken;
    const ok = this._loadProgressiveImage(this.popImg, {
      zoomSrc: thumb.getAttribute('data-zoom-src') || '',
      thumbSrc: thumb.getAttribute('data-thumb-src') || '',
      isCurrent: () => this._popToken === token && this.activeTarget === thumb && thumb.isConnected,
      onBothFailed: () => {
        if (this._popToken === token) this.hidePopover();
      },
    });
    if (!ok) return;

    this.popCaption.textContent = thumb.getAttribute('data-zoom-title') || '';
    this.popPrice.textContent = thumb.getAttribute('data-zoom-price') || '';
    this.popover.classList.add('is-visible');
    this.positionPopover(cx, cy);
  }

  positionPopover(cx, cy) {
    const popW = 360;
    const popH = 400;
    const pad = 18;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = cx + pad;
    if (left + popW > vw - 12) {
      left = cx - popW - pad;
    }
    if (left < 12) {
      left = Math.max(12, (vw - popW) / 2);
    }

    let top = cy - popH * 0.35;
    if (top + popH > vh - 12) {
      top = vh - popH - 12;
    }
    if (top < 12) {
      top = 12;
    }

    this.popover.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }

  isOpen() {
    return Boolean(
      this.popover?.classList.contains('is-visible') ||
      this.lightbox?.classList.contains('is-open')
    );
  }

  hidePopover() {
    clearTimeout(this.hideTimer);
    this._popToken++;
    this.activeTarget = null;
    this.popover?.classList.remove('is-visible');
    releaseDecodedImage(this.popImg);
  }

  openLightbox({ zoomSrc, thumbSrc, src, title, price, shop, url }) {
    const token = ++this._lbToken;
    this.lbImgWrap.style.display = '';
    const ok = this._loadProgressiveImage(this.lbImg, {
      zoomSrc: zoomSrc || src || '',
      thumbSrc: thumbSrc || '',
      isCurrent: () => this._lbToken === token && this.lightbox?.classList.contains('is-open'),
      onBothFailed: () => {
        if (this._lbToken === token) {
          this.lbImgWrap.style.display = 'none';
        }
      },
    });
    if (!ok) return;

    this.lbTitle.textContent = title || '';
    this.lbShop.textContent = shop || '';
    this.lbPrice.textContent = price || '';
    const cleanUrl = safeUrl(url, false);
    if (cleanUrl) {
      this.lbLink.setAttribute('href', cleanUrl);
      this.lbLink.style.display = '';
    } else {
      this.lbLink.style.display = 'none';
    }
    this.lightbox.classList.add('is-open');
  }

  closeLightbox() {
    this._lbToken++;
    this.lightbox?.classList.remove('is-open');
    releaseDecodedImage(this.lbImg);
  }
}
