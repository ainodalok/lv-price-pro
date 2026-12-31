// Shadow DOM styling, Anti-FOUC boot cache sync, VisualViewport CSS vars, and layout-independent keyboard UX.
// - Zero unload listeners (BFCache safe)
// - Safari iOS 15–16.3 safe (adoptedStyleSheets feature detection + <style> fallback)
// - Capture-phase keydown handler beats Firefox Quick Find '/' and works across RU/LV/EN layouts via e.code

const BOOT_DISABLED_CACHE_KEY = 'lvpp_disabled_cache';
const BOOT_THEME_CACHE_KEY = 'lvpp_theme_cache';

/**
 * Attach stylesheet to ShadowRoot using constructable CSSStyleSheet when available,
 * falling back cleanly to <style> on Safari iOS 15–16.3 or sandboxed userscript environments.
 */
export function attachShadowStyles(shadow, cssText) {
  if (!shadow) return null;
  try {
    if (
      'adoptedStyleSheets' in shadow &&
      typeof CSSStyleSheet === 'function' &&
      typeof CSSStyleSheet.prototype?.replaceSync === 'function'
    ) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(cssText);
      shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet];
      return sheet;
    }
  } catch {
    // Fallback to <style> element below
  }

  const styleEl = document.createElement('style');
  styleEl.textContent = cssText;
  shadow.appendChild(styleEl);
  return styleEl;
}

/**
 * Mirror enabled/theme flags to localStorage so src/boot.js (document_start) prevents FOUC on next load.
 */
export function syncBootCache(enabled, theme) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(BOOT_DISABLED_CACHE_KEY, enabled === false ? '1' : '0');
    window.localStorage.setItem(BOOT_THEME_CACHE_KEY, theme === 'light' ? 'light' : 'dark');
  } catch {
    // ignore Safari Private Mode / storage quota errors
  }
}

/**
 * Bind rAF-throttled VisualViewport listeners setting --lvpp-kb-h, --lvpp-vv-h, --lvpp-vv-top
 * and toggling .is-kb-open (when keyboard height > 120px) on hostEl.
 */
export function bindVisualViewportVars(hostEl) {
  if (!hostEl || typeof window === 'undefined' || !window.visualViewport) {
    return () => {};
  }

  const vv = window.visualViewport;
  let rafId = null;

  const update = () => {
    rafId = null;
    try {
      const vvH = Math.max(0, Math.round(vv.height));
      const vvTop = Math.max(0, Math.round(vv.offsetTop || 0));
      const kbH = Math.max(0, Math.round(window.innerHeight - vv.height - vvTop));
      hostEl.style.setProperty('--lvpp-vv-h', `${vvH}px`);
      hostEl.style.setProperty('--lvpp-vv-top', `${vvTop}px`);
      hostEl.style.setProperty('--lvpp-kb-h', `${kbH}px`);
      hostEl.classList.toggle('is-kb-open', kbH > 120);
    } catch {
      // ignore
    }
  };

  const schedule = () => {
    if (rafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(update);
    } else {
      update();
    }
  };

  update();
  vv.addEventListener('resize', schedule, { passive: true });
  vv.addEventListener('scroll', schedule, { passive: true });

  return () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    try {
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
      hostEl.classList.remove('is-kb-open');
    } catch {
      // ignore
    }
  };
}

function isEditableNode(node) {
  if (!node || typeof node !== 'object') return false;
  const tag = String(node.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (node.isContentEditable) return true;
  return false;
}

function isInteractiveControl(node) {
  if (!node || typeof node.closest !== 'function') return false;
  return Boolean(node.closest('a[href], button, summary, [role="button"]'));
}

function hasBlockingModalOpen(shadow) {
  if (!shadow || typeof shadow.querySelector !== 'function') return false;
  return Boolean(
    shadow.querySelector('.lvpp-backdrop.is-open, .lvpp-lightbox.is-open, .lvpp-sidebar.is-drawer-open')
  );
}

/**
 * Bind capture-phase global power keyboard shortcuts (RU/LV/EN layout-independent via e.code):
 * - Escape: close modals/drawer/help/blur input/clear row focus
 * - Dual Ctrl+F / Cmd+F (results page): 1st press focuses LVPP filter (>2500ms); 2nd press opens native Find
 * - /: focus search/filter input (capture beats Firefox Quick Find + 60ms one-shot beforeinput guard)
 * - ? (Shift+Slash or e.key === '?'): toggle operator help panel
 * - Shift+O: toggle Original site / LV Price Pro overlay
 * - On results page (when no modal open): j/k move row focus, o/Enter open, p pin, x hide shop for session
 */
export function bindPowerKeyboardShortcuts({
  isOverlayActive,
  getPageType,
  shadow,
  onFocusSearch,
  onCtrlFind,
  onMoveSelection,
  onOpenSelected,
  onPinSelected,
  onHideSelectedShop,
  onToggleOriginal,
  onToggleHelp,
  onEscape,
} = {}) {
  if (typeof window === 'undefined') return () => {};

  let lastCtrlFindTs = 0;
  let slashFocusTimer = null;
  let slashGuardTimer = null;
  let activeSlashGuard = null;

  const disarmSlashGuard = () => {
    if (slashGuardTimer !== null) {
      clearTimeout(slashGuardTimer);
      slashGuardTimer = null;
    }
    if (activeSlashGuard) {
      window.removeEventListener('beforeinput', activeSlashGuard, { capture: true });
      activeSlashGuard = null;
    }
  };

  const armSlashGuard = () => {
    disarmSlashGuard();
    activeSlashGuard = (ev) => {
      if (ev && ev.data === '/') {
        ev.preventDefault();
        ev.stopPropagation();
        disarmSlashGuard();
      }
    };
    window.addEventListener('beforeinput', activeSlashGuard, { capture: true });
    slashGuardTimer = setTimeout(disarmSlashGuard, 60);
  };

  const handler = (e) => {
    if (e.isComposing) return;

    const trueTarget = typeof e.composedPath === 'function' ? e.composedPath()[0] : e.target;
    const active = Boolean(isOverlayActive?.());

    // Shift+O works even when overlay is temporarily disabled (lets power users toggle back!)
    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.shiftKey && e.code === 'KeyO') {
      if (isEditableNode(trueTarget)) return;
      e.preventDefault();
      e.stopPropagation();
      onToggleOriginal?.();
      return;
    }

    if (!active) return;

    if (e.code === 'Escape' || e.key === 'Escape') {
      onEscape?.(e, trueTarget);
      return;
    }

    // Dual Ctrl+F / Cmd+F (EN/RU/LV via e.code === 'KeyF'):
    // 1st press outside editable inputs (> 2500ms) -> LVPP instant filter (if onCtrlFind returns true);
    // 2nd press within 2500ms (or while inside #lvpp-local-filter-input) -> native browser Find-in-Page.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyF') {
      const now = Date.now();
      if (
        getPageType?.() === 'results' &&
        !hasBlockingModalOpen(shadow) &&
        !isEditableNode(trueTarget) &&
        trueTarget?.id !== 'lvpp-local-filter-input' &&
        now - lastCtrlFindTs > 2500
      ) {
        if (onCtrlFind?.()) {
          e.preventDefault();
          e.stopPropagation();
          lastCtrlFindTs = now;
          return;
        }
      }
      return;
    }

    if (isEditableNode(trueTarget)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (hasBlockingModalOpen(shadow)) return;

    // '?' (works on EN Shift+/ and RU Shift+7)
    if ((e.code === 'Slash' && e.shiftKey) || e.key === '?') {
      e.preventDefault();
      e.stopPropagation();
      onToggleHelp?.();
      return;
    }

    // '/' focuses filter/search (capture phase prevents Firefox Quick Find;
    // deferred focus + 60ms one-shot capture beforeinput guard prevents synthetic/IME '/' leaking)
    if ((e.code === 'Slash' || e.code === 'NumpadDivide' || e.key === '/') && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (slashFocusTimer !== null) clearTimeout(slashFocusTimer);
      slashFocusTimer = setTimeout(() => {
        slashFocusTimer = null;
        onFocusSearch?.();
        armSlashGuard();
      }, 0);
      return;
    }

    if (getPageType?.() !== 'results' || e.shiftKey) return;

    if (e.code === 'KeyJ') {
      e.preventDefault();
      onMoveSelection?.(1);
      return;
    }
    if (e.code === 'KeyK') {
      e.preventDefault();
      onMoveSelection?.(-1);
      return;
    }
    if (e.code === 'KeyO') {
      if (onOpenSelected?.()) {
        e.preventDefault();
      }
      return;
    }
    if (e.code === 'Enter') {
      if (isInteractiveControl(trueTarget)) return;
      if (onOpenSelected?.()) {
        e.preventDefault();
      }
      return;
    }
    if (e.code === 'KeyP') {
      if (onPinSelected?.()) {
        e.preventDefault();
      }
      return;
    }
    if (e.code === 'KeyX') {
      if (onHideSelectedShop?.()) {
        e.preventDefault();
      }
    }
  };

  window.addEventListener('keydown', handler, { capture: true });
  return () => {
    window.removeEventListener('keydown', handler, { capture: true });
    if (slashFocusTimer !== null) {
      clearTimeout(slashFocusTimer);
      slashFocusTimer = null;
    }
    disarmSlashGuard();
  };
}
