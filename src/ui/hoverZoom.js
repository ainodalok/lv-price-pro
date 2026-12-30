// Desktop hover-zoom preview (smart viewport clamping, zero detached-node leaks, hybrid-touchscreen safe)
// + Mobile/Click Lightbox. Pure DOM APIs (zero innerHTML).

import { h, safeUrl } from './dom.js';

export class HoverZoomController {
  constructor(shadowRoot, getEnabled) {
    this.root = shadowRoot;
    this.getEnabled = getEnabled;
    this.popover = null;
    this.popImg = null;
    this.popCaption = null;
    this.popPrice = null;
    this.lightbox = null;
    this.lbImg = null;
    this.lbTitle = null;
    this.lbShop = null;
    this.lbPrice = null;
    this.lbLink = null;
    this.activeTarget = null;
    this.hideTimer = null;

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
    this.popImg = h('img', { className: 'lvpp-zoom-img', alt: '' });
    this.popCaption = h('div', { className: 'lvpp-zoom-caption' });
    this.popPrice = h('div', { className: 'lvpp-zoom-price' });
    this.popover = h(
      'div',
      { className: 'lvpp-zoom-pop' },
      h('div', { className: 'lvpp-zoom-img-wrap' }, this.popImg),
      h('div', { className: 'lvpp-zoom-meta' }, this.popCaption, this.popPrice)
    );
    this.root.appendChild(this.popover);

    this.lbImg = h('img', { className: 'lvpp-lightbox-img', alt: '' });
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
        h('div', { className: 'lvpp-lightbox-img-wrap' }, this.lbImg),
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

  bindEvents() {
    // Rely strictly on e.pointerType === 'mouse' so hybrid touchscreens never permanently break hover-zoom
    this.root.addEventListener('pointerover', (e) => {
      if (e.pointerType !== 'mouse' || !this.getEnabled()) return;
      const thumb = e.target?.closest?.('[data-zoom-src]');
      if (!thumb) return;
      const src = thumb.getAttribute('data-zoom-src');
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
      const leftThumb = e.target?.closest?.('[data-zoom-src]');
      if (leftThumb === this.activeTarget) {
        const rel = e.relatedTarget?.closest?.('[data-zoom-src]');
        if (rel !== this.activeTarget) {
          this.hideTimer = setTimeout(() => this.hidePopover(), 40);
        }
      }
    });

    this.root.addEventListener('click', (e) => {
      const thumb = e.target?.closest?.('[data-zoom-src]');
      if (!thumb) return;
      e.preventDefault();
      e.stopPropagation();
      this.hidePopover();
      this.openLightbox({
        src: thumb.getAttribute('data-zoom-src') || '',
        title: thumb.getAttribute('data-zoom-title') || '',
        price: thumb.getAttribute('data-zoom-price') || '',
        shop: thumb.getAttribute('data-zoom-shop') || '',
        url: thumb.getAttribute('data-zoom-url') || '',
      });
    });

    window.addEventListener('scroll', this._onWindowScroll, { passive: true });
    window.addEventListener('keydown', this._onWindowKeydown);
  }

  destroy() {
    clearTimeout(this.hideTimer);
    this.hidePopover();
    this.closeLightbox();
    window.removeEventListener('scroll', this._onWindowScroll);
    window.removeEventListener('keydown', this._onWindowKeydown);
  }

  showPopover(thumb, cx, cy) {
    const src = safeUrl(thumb.getAttribute('data-zoom-src'), true);
    if (!src) return;
    if (this.popImg.getAttribute('src') !== src) {
      this.popImg.removeAttribute('src');
      this.popImg.setAttribute('src', src);
    }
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

  hidePopover() {
    clearTimeout(this.hideTimer);
    this.activeTarget = null;
    this.popover?.classList.remove('is-visible');
  }

  openLightbox({ src, title, price, shop, url }) {
    const cleanSrc = safeUrl(src, true);
    if (!cleanSrc) return;
    if (this.lbImg.getAttribute('src') !== cleanSrc) {
      this.lbImg.removeAttribute('src');
      this.lbImg.setAttribute('src', cleanSrc);
    }
    this.lbTitle.textContent = title;
    this.lbShop.textContent = shop;
    this.lbPrice.textContent = price;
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
    this.lightbox?.classList.remove('is-open');
  }
}
