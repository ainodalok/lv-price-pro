// Hardened entry point for Extension content script & Userscript
// - Module-scoped mount guard (not spoofable by host-page scripts)
// - Never hides Cloudflare / CAPTCHA / anti-bot verification or active GDPR cookie-consent overlays

import { detectAdapter } from './adapters/index.js';
import { hasBlockingConsentOverlay, isChallengeDocument } from './core/safety.js';
import { LvPriceProApp } from './ui/app.js';
import { STYLES_CSS } from './ui/styles.inline.js';

let isMounted = false;

function tryMount() {
  if (isMounted) return;
  // Never mount inside our own same-origin security-check iframe or third-party frames
  if (window.top !== window.self) return;
  if (isChallengeDocument(document)) return;

  const adapter = detectAdapter(window.location.hostname);
  if (!adapter) return;

  const urlObj = new URL(window.location.href);
  const pageType = adapter.detectPageType(document, urlObj);
  if (pageType === 'other') return;

  // If a GDPR consent dialog is currently covering the screen, wait for the user to dismiss it
  // instead of hiding the consent overlay under `body { display: none }`!
  if (hasBlockingConsentOverlay(document)) {
    const obs = new MutationObserver(() => {
      if (!hasBlockingConsentOverlay(document)) {
        obs.disconnect();
        tryMount();
      }
    });
    obs.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
    return;
  }

  isMounted = true;
  const initialParsed = pageType === 'results' ? adapter.parseDocument(document, window.location.href) : null;
  const app = new LvPriceProApp(adapter, pageType, initialParsed, STYLES_CSS);
  app.mount().catch((err) => {
    console.error('[LV Price Pro] mount failed:', err);
    document.documentElement.classList.remove('lvpp-active');
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', tryMount, { once: true });
} else {
  tryMount();
}
